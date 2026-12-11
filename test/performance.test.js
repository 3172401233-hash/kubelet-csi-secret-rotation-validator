import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { CSIController, ResourceLimitError } from "../src/index.js";

describe("performance and hard resource limits", () => {
  it("keeps the new-mount P95 under 100 ms for a warm controller", async () => {
    const controller = new CSIController();
    controller.registerNode("node-a");
    const total = 500;
    for (let index = 0; index < total; index += 1) {
      controller.issueSecret(`secret-${index}`, "tenant-a", { token: `t-${index}` });
    }
    for (let index = 0; index < total; index += 1) {
      await controller.nodePublishVolume({
        volumeId: `vol-${index}`,
        nodeId: "node-a",
        podUid: `pod-${index}`,
        secretRef: `secret-${index}`,
        tenantId: "tenant-a",
      });
    }
    const p95 = controller.percentileLatency(95);
    assert.ok(p95 <= 100, `mount P95 was ${p95.toFixed(3)} ms`);
  });

  it("restarts and replays the durable log within 3 seconds", () => {
    const controller = new CSIController();
    controller.registerNode("node-a");
    for (let index = 0; index < 200; index += 1) {
      controller.issueSecret(`secret-${index}`, "tenant-a", { token: `t-${index}` });
    }
    for (let index = 0; index < 200; index += 1) {
      controller.attachments.attachments.set(`vol-${index}@node-a`, {
        attachmentId: `att-${index}`,
        volumeId: `vol-${index}`,
        nodeId: "node-a",
        tenantId: "tenant-a",
        secretRef: `secret-${index}`,
        nodeGeneration: 1,
        fenceKey: `key-${index}`,
        podUid: `pod-${index}`,
        fenced: false,
        published: true,
      });
      controller.wal.append({
        type: "ATTACHMENT_PUBLISH",
        volumeId: `vol-${index}`,
        nodeId: "node-a",
        attachmentId: `att-${index}`,
        tenantId: "tenant-a",
        secretRef: `secret-${index}`,
        nodeGeneration: 1,
        fenceKey: `key-${index}`,
        podUid: `pod-${index}`,
      });
      controller.wal.append({
        type: "ATTACHMENT_PUBLISHED",
        volumeId: `vol-${index}`,
        nodeId: "node-a",
        fenceKey: `key-${index}`,
      });
    }
    const result = controller.restartController();
    assert.ok(result.recoveryMs <= 3000, `recovery took ${result.recoveryMs.toFixed(3)} ms`);
    assert.equal(result.restored, 200);
  });

  it("enforces hard caps on attachments, sessions, secrets and waiting pods", async () => {
    const controller = new CSIController({
      secretRefs: 3,
      attachments: 2,
      mountSessions: 2,
      waitingPods: 2,
    });
    controller.registerNode("node-a");
    controller.issueSecret("s0", "tenant-a", { token: "0" });
    controller.issueSecret("s1", "tenant-a", { token: "1" });
    controller.issueSecret("s2", "tenant-a", { token: "2" });
    assert.throws(
      () => controller.issueSecret("s3", "tenant-a", { token: "3" }),
      ResourceLimitError,
    );

    for (const index of [0, 1]) {
      await controller.nodePublishVolume({
        volumeId: `vol-${index}`,
        nodeId: "node-a",
        podUid: `pod-${index}`,
        secretRef: `s${index}`,
        tenantId: "tenant-a",
      });
    }
    await assert.rejects(
      controller.nodePublishVolume({
        volumeId: "vol-overflow",
        nodeId: "node-a",
        podUid: "pod-overflow",
        secretRef: "s2",
        tenantId: "tenant-a",
      }),
      ResourceLimitError,
    );

    controller.enqueueWaitingPod("wait-1", { volumeId: "vol-w1" });
    controller.enqueueWaitingPod("wait-2", { volumeId: "vol-w2" });
    assert.throws(
      () => controller.enqueueWaitingPod("wait-3", { volumeId: "vol-w3" }),
      ResourceLimitError,
    );

    const report = controller.report();
    assert.equal(report.resources.rejected >= 3, true);
    assert.equal(report.crossPodSensitiveUses, 0);
  });
});
