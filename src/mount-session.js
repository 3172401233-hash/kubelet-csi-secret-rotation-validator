import { GenerationFencedError, ResourceLimitError } from "./errors.js";

export class MountSessionRegistry {
  constructor(nodeRegistry, resourceTracker) {
    this.nodeRegistry = nodeRegistry;
    this.resourceTracker = resourceTracker;
    this.sessions = new Map();
  }

  static key(volumeId, nodeId) {
    return `${volumeId}@${nodeId}`;
  }

  open({ sessionId, volumeId, nodeId, nodeGeneration, podUid, fenceKey }) {
    if (!this.nodeRegistry.isCurrent(nodeId, nodeGeneration)) {
      throw new GenerationFencedError(
        nodeId,
        this.nodeRegistry.generationOf(nodeId),
        nodeGeneration,
        volumeId,
      );
    }
    const key = MountSessionRegistry.key(volumeId, nodeId);
    if (!this.sessions.has(key) && !this.resourceTracker.check("mountSessions", this.sessions.size)) {
      throw new ResourceLimitError(
        "mountSessions",
        this.resourceTracker.limits.mountSessions,
      );
    }
    const session = {
      sessionId,
      volumeId,
      nodeId,
      nodeGeneration,
      podUid,
      fenceKey,
      active: true,
      openedAt: Date.now(),
      closedAt: null,
    };
    this.sessions.set(key, session);
    return session;
  }

  close(volumeId, nodeId, fenceKey) {
    const key = MountSessionRegistry.key(volumeId, nodeId);
    const session = this.sessions.get(key);
    if (!session || !session.active) {
      return null;
    }
    if (session.fenceKey !== fenceKey) {
      throw new GenerationFencedError(
        nodeId,
        this.nodeRegistry.generationOf(nodeId),
        session.nodeGeneration,
        volumeId,
      );
    }
    session.active = false;
    session.closedAt = Date.now();
    this.sessions.delete(key);
    return session;
  }

  invalidatePod(podUid) {
    let count = 0;
    for (const [key, session] of this.sessions) {
      if (session.podUid === podUid && session.active) {
        session.active = false;
        session.closedAt = Date.now();
        this.sessions.delete(key);
        count += 1;
      }
    }
    return count;
  }

  invalidateNode(nodeId) {
    let count = 0;
    for (const [key, session] of this.sessions) {
      if (session.nodeId === nodeId && session.active) {
        session.active = false;
        session.closedAt = Date.now();
        this.sessions.delete(key);
        count += 1;
      }
    }
    return count;
  }

  invalidate(volumeId, nodeId) {
    const key = MountSessionRegistry.key(volumeId, nodeId);
    const session = this.sessions.get(key);
    if (session && session.active) {
      session.active = false;
      session.closedAt = Date.now();
      this.sessions.delete(key);
      return true;
    }
    return false;
  }

  find(volumeId, nodeId) {
    return this.sessions.get(MountSessionRegistry.key(volumeId, nodeId)) ?? null;
  }

  activeCount() {
    return this.sessions.size;
  }
}
