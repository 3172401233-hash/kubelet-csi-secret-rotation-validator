import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import { CSIController, RollbackError } from "../src/index.js";

describe("failed mount rollback", () => {
  let controller;

  beforeEach(() => {
    controller = new CSIController();
    controller.registerNode("node-a");
    controller.issueSecret("secret-v1", "tenant-a", { token: "v1" });
  });

  it("removes the attachment, session and secret lease when node staging fails", async () => {
    await assert.rejects(
      controller.nodePublishVolume({
        volumeId: "vol-rollback",
        nodeId: "node-a",
        podUid: "pod-rollback",
        secretRef: "secret-v1",
        tenantId: "tenant-a",
        failAfterSessionOpen: true,
      }),
      /injected node-plugin failure/,
    );

    assert.equal(controller.attachments.activeCount(), 0);
    assert.equal(controller.sessions.activeCount(), 0);
    assert.equal(controller.secretStore.liveMaterialization.size, 0);
    assert.equal(controller.probe("vol-rollback", "node-a").accessible, false);
  });

  it("allows a clean retry with a rotated secret after a failed mount", async () => {
    await assert.rejects(
      controller.nodePublishVolume({
        volumeId: "vol-retry",
        nodeId: "node-a",
        podUid: "pod-retry-1",
        secretRef: "secret-v1",
        tenantId: "tenant-a",
        failAfterSessionOpen: true,
      }),
    );
    controller.rotateSecret("secret-v1", "secret-v2", { token: "v2" });

    const attachment = await controller.nodePublishVolume({
      volumeId: "vol-retry",
      nodeId: "node-a",
      podUid: "pod-retry-2",
      secretRef: "secret-v2",
      tenantId: "tenant-a",
    });
    assert.equal(attachment.secretRef, "secret-v2");
    assert.equal(controller.probe("vol-retry", "node-a").accessible, true);
  });

  it("surfaces RollbackError when cleanup itself fails", async () => {
    const originalClose = controller.sessions.close.bind(controller.sessions);
    controller.sessions.close = () => {
      throw new Error("simulated unstage failure");
    };
    await assert.rejects(
      controller.nodePublishVolume({
        volumeId: "vol-bad-cleanup",
        nodeId: "node-a",
        podUid: "pod-bad-cleanup",
        secretRef: "secret-v1",
        tenantId: "tenant-a",
        failAfterSessionOpen: true,
      }),
      RollbackError,
    );
    controller.sessions.close = originalClose;
  });
});
