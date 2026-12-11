import { AttachmentManager } from "./attachment-manager.js";
import { KeyedMutex } from "./mutex.js";
import { NodeRegistry } from "./node-registry.js";
import { MountSessionRegistry } from "./mount-session.js";
import {
  AttachmentFencedError,
  GenerationFencedError,
  StaleSecretError,
} from "./errors.js";
import { ResourceTracker } from "./limits.js";
import { SecretStore } from "./secret-store.js";
import { WaitQueue } from "./wait-queue.js";
import { WriteAheadLog } from "./wal.js";

export class CSIController {
  constructor(limits) {
    this.resourceTracker = new ResourceTracker(limits);
    this.wal = new WriteAheadLog();
    this.secretStore = new SecretStore(this.resourceTracker);
    this.nodeRegistry = new NodeRegistry();
    this.sessions = new MountSessionRegistry(this.nodeRegistry, this.resourceTracker);
    this.attachments = new AttachmentManager({
      secretStore: this.secretStore,
      nodeRegistry: this.nodeRegistry,
      sessions: this.sessions,
      resourceTracker: this.resourceTracker,
      wal: this.wal,
    });
    this.waitQueue = new WaitQueue(this.resourceTracker);
    this.mutex = new KeyedMutex();
    this.metrics = {
      mountRequests: 0,
      mountRejected: 0,
      rollbacks: 0,
      lateUnmountsRejected: 0,
      mountLatencies: [],
      recoveryMs: null,
    };
  }

  registerNode(nodeId) {
    return this.nodeRegistry.register(nodeId);
  }

  issueSecret(secretRef, tenantId, sensitiveParameters) {
    return this.secretStore.issue(secretRef, tenantId, sensitiveParameters);
  }

  rotateSecret(oldRef, newRef, sensitiveParameters) {
    const rotated = this.secretStore.rotate(oldRef, newRef, sensitiveParameters);
    for (const attachment of this.attachments.attachments.values()) {
      if (attachment.secretRef === oldRef && !attachment.fenced) {
        this.attachments.fence(attachment, "SECRET_ROTATED");
        this.sessions.invalidate(attachment.volumeId, attachment.nodeId);
      }
    }
    return rotated;
  }

  upgradeNodePlugin(nodeId) {
    const generation = this.nodeRegistry.upgrade(nodeId);
    for (const attachment of this.attachments.attachments.values()) {
      if (attachment.nodeId === nodeId && !attachment.fenced) {
        this.attachments.fence(attachment, "NODE_PLUGIN_UPGRADED");
        this.sessions.invalidate(attachment.volumeId, attachment.nodeId);
      }
    }
    return generation;
  }

  restartPod(volumeId, oldPodUid, newPodUid) {
    for (const attachment of this.attachments.attachments.values()) {
      if (attachment.volumeId === volumeId && attachment.podUid === oldPodUid && !attachment.fenced) {
        this.attachments.fence(attachment, "POD_RESTARTED");
      }
    }
    this.sessions.invalidatePod(oldPodUid);
    this.secretStore.releasePod(oldPodUid);
    this.waitQueue.dequeue(oldPodUid);
    return { volumeId, oldPodUid, newPodUid };
  }

  async nodePublishVolume(request) {
    const started = process.hrtime.bigint();
    this.metrics.mountRequests += 1;
    try {
      return await this.mutex.run(`volume:${request.volumeId}`, async () => {
        const result = await this.attachments.publish(request);
        const elapsed = Number(process.hrtime.bigint() - started) / 1e6;
        this.metrics.mountLatencies.push(elapsed);
        return result;
      });
    } catch (error) {
      this.metrics.mountRejected += 1;
      if (error.code === "ROLLBACK_FAILED" || error.code === "STALE_SECRET") {
        this.metrics.rollbacks += 1;
      }
      throw error;
    }
  }

  nodeUnpublishVolume(volumeId, nodeId, staleFenceKey) {
    return this.mutex.run(`volume:${volumeId}`, () => {
      try {
        return this.attachments.unpublish(volumeId, nodeId, staleFenceKey);
      } catch (error) {
        if (
          error instanceof GenerationFencedError ||
          error instanceof AttachmentFencedError ||
          error instanceof StaleSecretError
        ) {
          this.metrics.lateUnmountsRejected += 1;
        }
        throw error;
      }
    });
  }

  reattachVolume(request) {
    return this.mutex.run(`volume:${request.volumeId}`, async () => {
      const stale = this.attachments.find(request.volumeId, request.nodeId);
      if (stale?.fenced) {
        this.attachments.attachments.delete(`${request.volumeId}@${request.nodeId}`);
        this.wal.append({
          type: "ATTACHMENT_UNPUBLISH",
          volumeId: request.volumeId,
          nodeId: request.nodeId,
          fenceKey: stale.fenceKey,
        });
      }
      return this.attachments.publish(request);
    });
  }

  enqueueWaitingPod(podUid, request) {
    this.waitQueue.enqueue(podUid, request);
  }

  probe(volumeId, nodeId) {
    const attachment = this.attachments.find(volumeId, nodeId);
    if (!attachment || attachment.fenced) {
      return { accessible: false, reason: attachment?.fenceReason ?? "NO_ATTACHMENT" };
    }
    const session = this.sessions.find(volumeId, nodeId);
    if (!session || !session.active || session.fenceKey !== attachment.fenceKey) {
      return { accessible: false, reason: "SESSION_FENCED" };
    }
    return { accessible: true, tenantId: attachment.tenantId, fenceKey: attachment.fenceKey };
  }

  readVolumeContext(volumeId, nodeId) {
    const attachment = this.attachments.find(volumeId, nodeId);
    if (!attachment || attachment.fenced) {
      return null;
    }
    return {
      volumeId,
      tenantId: attachment.tenantId,
      secretRef: attachment.secretRef,
      nodeId,
      nodeGeneration: attachment.nodeGeneration,
      fenceKey: attachment.fenceKey,
    };
  }

  restartController() {
    const started = process.hrtime.bigint();
    const { attachments } = this.wal.replay();
    this.attachments.attachments = attachments;
    for (const [key, session] of this.sessions.sessions) {
      const attachment = attachments.get(key);
      if (!attachment || attachment.fenced || session.fenceKey !== attachment.fenceKey) {
        this.sessions.invalidate(session.volumeId, session.nodeId);
      }
    }
    const stale = [...attachments.values()].filter((attachment) => {
      const secret = this.secretStore.get(attachment.secretRef);
      return !secret || secret.revoked || secret.tenantId !== attachment.tenantId;
    });
    for (const attachment of stale) {
      this.attachments.fence(attachment, "STALE_SECRET_ON_RECOVERY");
      this.sessions.invalidate(attachment.volumeId, attachment.nodeId);
    }
    const recoveryMs = Number(process.hrtime.bigint() - started) / 1e6;
    this.metrics.recoveryMs = recoveryMs;
    return {
      recoveryMs,
      restored: attachments.size,
      fenced: [...attachments.values()].filter((attachment) => attachment.fenced).length,
    };
  }

  crossPodSensitiveUses() {
    return this.secretStore.crossPodUses();
  }

  percentileLatency(percentile) {
    const samples = [...this.metrics.mountLatencies].sort((a, b) => a - b);
    if (samples.length === 0) {
      return 0;
    }
    const index = Math.min(samples.length - 1, Math.ceil((percentile / 100) * samples.length) - 1);
    return samples[index];
  }

  report() {
    return {
      metrics: {
        ...this.metrics,
        mountLatencyP95Ms: this.percentileLatency(95),
        recoveryMs: this.metrics.recoveryMs,
      },
      resources: this.resourceTracker.snapshot(),
      activeAttachments: this.attachments.activeCount(),
      activeSessions: this.sessions.activeCount(),
      waitingPods: this.waitQueue.size(),
      crossPodSensitiveUses: this.crossPodSensitiveUses(),
    };
  }
}
