import { RecoveryCorruptionError } from "./errors.js";

export class WriteAheadLog {
  constructor() {
    this.entries = [];
  }

  append(entry) {
    const recorded = { ...entry, seq: this.entries.length, at: Date.now() };
    this.entries.push(recorded);
    return recorded;
  }

  replay() {
    const attachments = new Map();
    const tenantsByVolume = new Map();
    for (const entry of this.entries) {
      const mapKey = entry.nodeId ? `${entry.volumeId}@${entry.nodeId}` : entry.volumeId;
      switch (entry.type) {
        case "ATTACHMENT_PUBLISH": {
          const knownTenant = tenantsByVolume.get(entry.volumeId);
          if (knownTenant && knownTenant !== entry.tenantId) {
            throw new RecoveryCorruptionError(
              entry.volumeId,
              `durable tenant ${knownTenant} conflicts with replayed tenant ${entry.tenantId}`,
            );
          }
          tenantsByVolume.set(entry.volumeId, entry.tenantId);
          attachments.set(mapKey, {
            attachmentId: entry.attachmentId,
            volumeId: entry.volumeId,
            nodeId: entry.nodeId,
            tenantId: entry.tenantId,
            secretRef: entry.secretRef,
            nodeGeneration: entry.nodeGeneration,
            fenceKey: entry.fenceKey,
            podUid: entry.podUid,
            fenced: false,
            published: false,
          });
          break;
        }
        case "ATTACHMENT_PUBLISHED": {
          const attachment = attachments.get(mapKey);
          if (attachment) {
            attachment.published = true;
          }
          break;
        }
        case "ATTACHMENT_FENCED": {
          const attachment = attachments.get(mapKey);
          if (attachment) {
            attachment.fenced = true;
            attachment.fenceReason = entry.reason;
          }
          break;
        }
        case "ATTACHMENT_ROLLBACK":
        case "ATTACHMENT_UNPUBLISH": {
          attachments.delete(mapKey);
          break;
        }
        default:
          break;
      }
    }
    return { attachments, tenantsByVolume };
  }

  size() {
    return this.entries.length;
  }
}
