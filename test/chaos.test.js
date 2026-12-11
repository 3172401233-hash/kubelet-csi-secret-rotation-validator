import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CSIController, GenerationFencedError } from "../src/index.js";
import { expectRejected, runFullRotationChaos } from "../src/scenarios.js";

describe("concurrent secret rotation, pod restart and node-plugin upgrade", () => {
  it("fences every stale identity and only restores access through the rotated secret", async () => {
    const controller = new CSIController();
    const outcome = await runFullRotationChaos(controller, {
      volumeId: "vol-chaos",
      tenantId: "tenant-a",
      oldSecretRef: "secret-old",
      newSecretRef: "secret-new",
      oldNodeId: "node-a",
      otherNodeId: "node-b",
      oldPodUid: "pod-old",
      newPodUid: "pod-new",
      otherTenantId: "tenant-rogue",
    });

    expectRejected(
      outcome.concurrent,
      "STALE_SECRET",
      "GENERATION_FENCED",
      "ATTACHMENT_FENCED",
      "SENSITIVE_PARAMETER_LEASED",
      "TENANT_MISMATCH",
    );

    assert.ok(
      outcome.lateUnmountError instanceof GenerationFencedError,
      "late unmount carrying the old fence key must be rejected",
    );
    assert.equal(outcome.probeAfterRecovery.accessible, false);
    assert.equal(outcome.rePublished.secretRef, "secret-new");
    assert.equal(outcome.rePublished.tenantId, "tenant-a");
    assert.notEqual(outcome.rePublished.fenceKey, outcome.oldFenceKey);
    assert.equal(controller.probe("vol-chaos", "node-a").accessible, true);
    assert.equal(
      controller.secretStore.liveMaterialization.has("pod-old"),
      false,
      "the restarted pod must not retain a sensitive-parameter lease",
    );
    assert.equal(
      controller.secretStore.liveMaterialization.get("pod-new")?.secretRef,
      "secret-new",
    );
  });

  it("keeps volumes unrelated to the churn fully accessible", async () => {
    const controller = new CSIController();
    controller.registerNode("node-a");
    controller.registerNode("node-c");
    controller.issueSecret("secret-calm", "tenant-calm", { token: "calm" });
    const calm = await controller.nodePublishVolume({
      volumeId: "vol-calm",
      nodeId: "node-c",
      podUid: "pod-calm",
      secretRef: "secret-calm",
      tenantId: "tenant-calm",
    });

    await runFullRotationChaos(controller, {
      volumeId: "vol-chaos-2",
      tenantId: "tenant-a",
      oldSecretRef: "secret-old",
      newSecretRef: "secret-new",
      oldNodeId: "node-a",
      otherNodeId: "node-b",
      oldPodUid: "pod-old",
      newPodUid: "pod-new",
      otherTenantId: "tenant-rogue",
    });

    const probe = controller.probe("vol-calm", "node-c");
    assert.equal(probe.accessible, true);
    assert.equal(probe.fenceKey, calm.fenceKey);
    assert.equal(controller.readVolumeContext("vol-calm", "node-c").tenantId, "tenant-calm");
  });
});
