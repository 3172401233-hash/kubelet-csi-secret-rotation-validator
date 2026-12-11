import assert from "node:assert/strict";
import { describe, it, beforeEach } from "node:test";
import { CSIController, RecoveryCorruptionError, WriteAheadLog } from "../src/index.js";

describe("controller restart recovery", () => {
  let controller;

  beforeEach(async () => {
    controller = new CSIController();
    controller.registerNode("node-a");
    controller.issueSecret("secret-v1", "tenant-a", { token: "v1" });
    await controller.nodePublishVolume({
      volumeId: "vol-1",
      nodeId: "node-a",
      podUid: "pod-1",
      secretRef: "secret-v1",
      tenantId: "tenant-a",
    });
  });

  it("rebuilds attachments from the durable log within the recovery budget", () => {
    const result = controller.restartController();
    assert.equal(result.restored, 1);
    assert.equal(result.fenced, 0);
    assert.ok(result.recoveryMs <= 3000);
    const context = controller.readVolumeContext("vol-1", "node-a");
    assert.equal(context.tenantId, "tenant-a");
    assert.equal(context.secretRef, "secret-v1");
  });

  it("fences restored attachments whose secret was revoked while the controller was down", () => {
    controller.secretStore.rotate("secret-v1", "secret-v2", { token: "v2" });
    const result = controller.restartController();
    assert.equal(result.fenced, 1);
    assert.equal(controller.probe("vol-1", "node-a").accessible, false);
    assert.equal(
      controller.attachments.find("vol-1", "node-a").fenceReason,
      "STALE_SECRET_ON_RECOVERY",
    );
  });

  it("refuses to recover a log that mixes tenant identities for one volume", () => {
    const wal = new WriteAheadLog();
    wal.append({
      type: "ATTACHMENT_PUBLISH",
      volumeId: "vol-x",
      nodeId: "node-a",
      attachmentId: "att-1",
      tenantId: "tenant-a",
      secretRef: "s1",
      nodeGeneration: 1,
      fenceKey: "k1",
      podUid: "p1",
    });
    wal.append({
      type: "ATTACHMENT_PUBLISH",
      volumeId: "vol-x",
      nodeId: "node-b",
      attachmentId: "att-2",
      tenantId: "tenant-b",
      secretRef: "s2",
      nodeGeneration: 1,
      fenceKey: "k2",
      podUid: "p2",
    });
    assert.throws(() => wal.replay(), RecoveryCorruptionError);
  });

  it("does not resurrect a session whose fence key no longer matches", () => {
    controller.upgradeNodePlugin("node-a");
    controller.restartController();
    assert.equal(controller.sessions.find("vol-1", "node-a"), null);
    assert.equal(controller.probe("vol-1", "node-a").accessible, false);
  });
});
