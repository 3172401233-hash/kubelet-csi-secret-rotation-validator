import { randomUUID } from "node:crypto";
import {
  AttachmentFencedError,
  GenerationFencedError,
  ResourceLimitError,
  RollbackError,
  StaleSecretError,
  TenantMismatchError,
} from "./errors.js";

export class AttachmentManager {
  constructor({ secretStore, nodeRegistry, sessions, resourceTracker, wal }) {
    this.secretStore = secretStore;
    this.nodeRegistry = nodeRegistry;
    this.sessions = sessions;
    this.resourceTracker = resourceTracker;
    this.wal = wal;
    this.attachments = new Map();
  }

  static fenceKey(volumeId, tenantId, secretRef, nodeId, nodeGeneration) {
    return [volumeId, tenantId, secretRef, nodeId, `gen${nodeGeneration}`].join("|");
  }

  find(volumeId, nodeId) {
    return this.attachments.get(`${volumeId}@${nodeId}`) ?? null;
  }

  fence(attachment, reason) {
    if (!attachment.fenced) {
      attachment.fenced = true;
      attachment.fenceReason = reason;
      this.wal?.append({
        type: "ATTACHMENT_FENCED",
        volumeId: attachment.volumeId,
        nodeId: attachment.nodeId,
        fenceKey: attachment.fenceKey,
        reason,
      });
    }
  }

  async publish(request) {
    const { volumeId, nodeId, podUid, secretRef, tenantId, failAfterSessionOpen = false } = request;
    const mapKey = `${volumeId}@${nodeId}`;
    const existing = this.attachments.get(mapKey);
    const nodeGeneration = this.nodeRegistry.generationOf(nodeId);
    const reject = (error) => {
      if (existing && !existing.fenced) {
        this.fence(existing, error.code);
      }
      throw error;
    };

    if (existing?.fenced) {
      throw new AttachmentFencedError(volumeId);
    }

    const secret = this.secretStore.secrets.get(secretRef);
    if (!secret || secret.revoked) {
      reject(new StaleSecretError(secretRef, volumeId));
    }
    if (secret.tenantId !== tenantId) {
      reject(new TenantMismatchError(tenantId, secret.tenantId, volumeId));
    }
    if (!nodeGeneration) {
      reject(new GenerationFencedError(nodeId, 1, 0, volumeId));
    }
    const expectedKey = AttachmentManager.fenceKey(
      volumeId,
      tenantId,
      secretRef,
      nodeId,
      nodeGeneration,
    );
    if (existing && existing.fenceKey !== expectedKey) {
      reject(
        new GenerationFencedError(
          nodeId,
          this.nodeRegistry.generationOf(nodeId),
          existing.nodeGeneration,
          volumeId,
        ),
      );
    }

    if (!existing && !this.resourceTracker.check("attachments", this.attachments.size)) {
      throw new ResourceLimitError("attachments", this.resourceTracker.limits.attachments);
    }

    const fenceKey = AttachmentManager.fenceKey(
      volumeId,
      tenantId,
      secretRef,
      nodeId,
      nodeGeneration,
    );
    const attachment = existing ?? {
      attachmentId: randomUUID(),
      volumeId,
      nodeId,
      tenantId: null,
      secretRef: null,
      nodeGeneration: null,
      fenceKey: null,
      podUid: null,
      fenced: false,
      published: false,
    };
    const createdHere = !existing;

    try {
      this.secretStore.materialize(secretRef, podUid, tenantId);
      attachment.tenantId = tenantId;
      attachment.secretRef = secretRef;
      attachment.nodeGeneration = nodeGeneration;
      attachment.fenceKey = fenceKey;
      attachment.podUid = podUid;

      this.wal?.append({
        type: "ATTACHMENT_PUBLISH",
        volumeId,
        nodeId,
        attachmentId: attachment.attachmentId,
        tenantId,
        secretRef,
        nodeGeneration,
        fenceKey,
        podUid,
      });
      this.attachments.set(mapKey, attachment);

      this.sessions.open({
        sessionId: randomUUID(),
        volumeId,
        nodeId,
        nodeGeneration,
        podUid,
        fenceKey,
      });

      if (failAfterSessionOpen) {
        throw new Error("injected node-plugin failure after NodeStageVolume");
      }

      attachment.published = true;
      this.wal?.append({
        type: "ATTACHMENT_PUBLISHED",
        volumeId,
        nodeId,
        fenceKey,
      });
      return attachment;
      } catch (error) {
      await this.rollback(attachment, mapKey, error, createdHere);
    }
  }

  async rollback(attachment, mapKey, cause, createdHere) {
    try {
      const session = this.sessions.find(attachment.volumeId, attachment.nodeId);
      if (session && session.fenceKey === attachment.fenceKey) {
        this.sessions.close(attachment.volumeId, attachment.nodeId, attachment.fenceKey);
      }
      this.secretStore.releasePod(attachment.podUid);
      if (createdHere && !attachment.published) {
        this.attachments.delete(mapKey);
      }
      this.wal?.append({
        type: "ATTACHMENT_ROLLBACK",
        volumeId: attachment.volumeId,
        nodeId: attachment.nodeId,
        fenceKey: attachment.fenceKey,
      });
    } catch (rollbackCause) {
      throw new RollbackError(attachment.volumeId, rollbackCause);
    }
    throw cause instanceof Error ? cause : new Error(String(cause));
  }

  unpublish(volumeId, nodeId, presentedFenceKey) {
    const mapKey = `${volumeId}@${nodeId}`;
    const attachment = this.attachments.get(mapKey);
    if (!attachment) {
      return null;
    }
    const currentGeneration = this.nodeRegistry.generationOf(nodeId);
    const expectedFenceKey = AttachmentManager.fenceKey(
      volumeId,
      attachment.tenantId,
      attachment.secretRef,
      nodeId,
      currentGeneration,
    );
    if (presentedFenceKey && presentedFenceKey !== expectedFenceKey) {
      throw new GenerationFencedError(nodeId, currentGeneration, attachment.nodeGeneration, volumeId);
    }
    if (attachment.fenced) {
      throw new AttachmentFencedError(volumeId);
    }
    this.sessions.close(volumeId, nodeId, attachment.fenceKey);
    this.secretStore.releasePod(attachment.podUid);
    this.attachments.delete(mapKey);
    this.wal?.append({
      type: "ATTACHMENT_UNPUBLISH",
      volumeId,
      nodeId,
      fenceKey: attachment.fenceKey,
    });
    return attachment;
  }

  activeCount() {
    return this.attachments.size;
  }
}
