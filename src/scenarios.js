export async function settle(promises) {
  const outcomes = await Promise.allSettled(promises);
  const result = { fulfilled: [], rejected: [] };
  for (const outcome of outcomes) {
    if (outcome.status === "fulfilled") {
      result.fulfilled.push(outcome.value);
    } else {
      result.rejected.push(outcome.reason);
    }
  }
  return result;
}

export function expectRejected(outcomes, ...codes) {
  const expected = new Set(codes);
  const matched = outcomes.rejected.filter((error) => expected.has(error.code));
  if (matched.length === 0) {
    const observed = outcomes.rejected.map((error) => error.code ?? error.message).join(", ");
    throw new Error(`expected one of [${[...expected].join(", ")}] but observed: ${observed}`);
  }
  return matched;
}

export async function runFullRotationChaos(controller, plan) {
  const {
    volumeId,
    tenantId,
    oldSecretRef,
    newSecretRef,
    oldNodeId,
    otherNodeId,
    oldPodUid,
    newPodUid,
    otherTenantId,
  } = plan;

  controller.registerNode(oldNodeId);
  controller.registerNode(otherNodeId);
  controller.issueSecret(oldSecretRef, tenantId, { token: "old-token" });

  const original = await controller.nodePublishVolume({
    volumeId,
    nodeId: oldNodeId,
    podUid: oldPodUid,
    secretRef: oldSecretRef,
    tenantId,
  });
  const oldFenceKey = original.fenceKey;

  controller.rotateSecret(oldSecretRef, newSecretRef, { token: "new-token" });
  const staleOutcome = await settle([
    controller.nodePublishVolume({
      volumeId,
      nodeId: oldNodeId,
      podUid: newPodUid,
      secretRef: oldSecretRef,
      tenantId,
    }),
  ]);

  const rogueOutcome = await settle([
    controller.nodePublishVolume({
      volumeId,
      nodeId: otherNodeId,
      podUid: "tenant-b-pod",
      secretRef: newSecretRef,
      tenantId: otherTenantId,
    }),
  ]);
  controller.upgradeNodePlugin(oldNodeId);
  controller.restartPod(volumeId, oldPodUid, newPodUid);

  const concurrent = {
    fulfilled: [...staleOutcome.fulfilled, ...rogueOutcome.fulfilled],
    rejected: [...staleOutcome.rejected, ...rogueOutcome.rejected],
  };

  const rejectedCodes = concurrent.rejected.map((error) => error.code);
  const securityCodes = [
    "STALE_SECRET",
    "GENERATION_FENCED",
    "ATTACHMENT_FENCED",
    "SENSITIVE_PARAMETER_LEASED",
    "TENANT_MISMATCH",
  ];
  if (!rejectedCodes.some((code) => securityCodes.includes(code))) {
    throw new Error(`chaos phase produced no security rejection: ${rejectedCodes.join(", ")}`);
  }

  let lateUnmountError = null;
  try {
    await controller.nodeUnpublishVolume(volumeId, oldNodeId, oldFenceKey);
  } catch (error) {
    lateUnmountError = error;
  }

  const recovery = controller.restartController();

  const recovered = controller.readVolumeContext(volumeId, oldNodeId);
  const probe = controller.probe(volumeId, oldNodeId);

  const rePublished = await controller.reattachVolume({
    volumeId,
    nodeId: oldNodeId,
    podUid: newPodUid,
    secretRef: newSecretRef,
    tenantId,
  });

  return {
    oldFenceKey,
    concurrent,
    lateUnmountError,
    recovery,
    recoveredContext: recovered,
    probeAfterRecovery: probe,
    rePublished,
    report: controller.report(),
  };
}
