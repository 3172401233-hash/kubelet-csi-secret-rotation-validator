import { CSIController } from "../src/index.js";
import { runFullRotationChaos } from "../src/scenarios.js";

const controller = new CSIController();
const outcome = await runFullRotationChaos(controller, {
  volumeId: "vol-payments",
  tenantId: "tenant-a",
  oldSecretRef: "secret-v1",
  newSecretRef: "secret-v2",
  oldNodeId: "node-1",
  otherNodeId: "node-2",
  oldPodUid: "pod-abc",
  newPodUid: "pod-abc-restarted",
  otherTenantId: "tenant-rogue",
});

const report = controller.report();
const summary = {
  rejectedMounts: outcome.concurrent.rejected.map((error) => error.code),
  lateUnmount: outcome.lateUnmountError?.code ?? "RELEASED(UNEXPECTED)",
  recovery: outcome.recovery,
  probeAfterRecovery: outcome.probeAfterRecovery,
  rePublishedFenceKey: outcome.rePublished.fenceKey,
  finalProbe: controller.probe("vol-payments", "node-1"),
  crossPodSensitiveUses: report.crossPodSensitiveUses,
  mountP95Ms: report.metrics.mountLatencyP95Ms,
  resourcePeak: report.resources.peak,
};

console.log(JSON.stringify(summary, null, 2));
