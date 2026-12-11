import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import { CSIController } from "../src/index.js";
import {
  GenerationFencedError,
  SensitiveParameterLeaseError,
  StaleSecretError,
  TenantMismatchError,
} from "../src/index.js";

describe("CSI attachment isolation invariants", () => {
  let controller;

  beforeEach(() => {
    controller = new CSIController();
    controller.registerNode("node-a");
    controller.registerNode("node-b");
    controller.issueSecret("secret-v1", "tenant-a", { token: "v1" });
  });

  it("rejects a new mount that presents a revoked secret", async () => {
    await controller.nodePublishVolume({
      volumeId: "vol-1",
      nodeId: "node-a",
      podUid: "pod-1",
      secretRef: "secret-v1",
      tenantId: "tenant-a",
    });
    controller.rotateSecret("secret-v1", "secret-v2", { token: "v2" });

    await assert.rejects(
      controller.nodePublishVolume({
        volumeId: "vol-2",
        nodeId: "node-b",
        podUid: "pod-2",
        secretRef: "secret-v1",
        tenantId: "tenant-a",
      }),
      StaleSecretError,
    );
    assert.equal(controller.crossPodSensitiveUses(), 0);
  });

  it("rejects a secret whose tenant does not match the requesting workload", async () => {
    controller.issueSecret("secret-tenant-b", "tenant-b", { token: "b" });
    await assert.rejects(
      controller.nodePublishVolume({
        volumeId: "vol-3",
        nodeId: "node-a",
        podUid: "pod-3",
        secretRef: "secret-tenant-b",
        tenantId: "tenant-a",
      }),
      TenantMismatchError,
    );
  });

  it("fences an attachment after a node-plugin upgrade and rejects stale generation traffic", async () => {
    const attachment = await controller.nodePublishVolume({
      volumeId: "vol-4",
      nodeId: "node-a",
      podUid: "pod-4",
      secretRef: "secret-v1",
      tenantId: "tenant-a",
    });
    const oldFenceKey = attachment.fenceKey;

    controller.upgradeNodePlugin("node-a");

    assert.equal(controller.probe("vol-4", "node-a").accessible, false);
    await assert.rejects(
      controller.nodeUnpublishVolume("vol-4", "node-a", oldFenceKey),
      GenerationFencedError,
    );
    assert.equal(controller.metrics.lateUnmountsRejected, 1);
  });

  it("never hands one secret's sensitive parameters to a second pod", async () => {
    await controller.nodePublishVolume({
      volumeId: "vol-5",
      nodeId: "node-a",
      podUid: "pod-5a",
      secretRef: "secret-v1",
      tenantId: "tenant-a",
    });
    await assert.rejects(
      controller.nodePublishVolume({
        volumeId: "vol-6",
        nodeId: "node-b",
        podUid: "pod-5b",
        secretRef: "secret-v1",
        tenantId: "tenant-a",
      }),
      SensitiveParameterLeaseError,
    );
    assert.equal(controller.crossPodSensitiveUses(), 1);
  });

  it("a late unmount cannot release a newer attachment on the same volume and node", async () => {
    const first = await controller.nodePublishVolume({
      volumeId: "vol-7",
      nodeId: "node-a",
      podUid: "pod-7",
      secretRef: "secret-v1",
      tenantId: "tenant-a",
    });
    controller.rotateSecret("secret-v1", "secret-v2", { token: "v2" });

    const rePublished = await controller.reattachVolume({
      volumeId: "vol-7",
      nodeId: "node-a",
      podUid: "pod-7-new",
      secretRef: "secret-v2",
      tenantId: "tenant-a",
    });

    await assert.rejects(
      controller.nodeUnpublishVolume("vol-7", "node-a", first.fenceKey),
      GenerationFencedError,
    );
    const probe = controller.probe("vol-7", "node-a");
    assert.equal(probe.accessible, true);
    assert.equal(probe.fenceKey, rePublished.fenceKey);
  });
});
