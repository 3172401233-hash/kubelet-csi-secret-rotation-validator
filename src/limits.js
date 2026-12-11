export const DEFAULT_LIMITS = Object.freeze({
  secretRefs: 1024,
  attachments: 4096,
  mountSessions: 8192,
  waitingPods: 256,
});

export class ResourceTracker {
  constructor(limits = DEFAULT_LIMITS) {
    this.limits = { ...DEFAULT_LIMITS, ...limits };
    this.peak = { secretRefs: 0, attachments: 0, mountSessions: 0, waitingPods: 0 };
    this.rejected = 0;
  }

  check(resource, currentSize) {
    const limit = this.limits[resource];
    if (currentSize + 1 > limit) {
      this.rejected += 1;
      return false;
    }
    if (currentSize + 1 > this.peak[resource]) {
      this.peak[resource] = currentSize + 1;
    }
    return true;
  }

  snapshot() {
    return {
      limits: { ...this.limits },
      peak: { ...this.peak },
      rejected: this.rejected,
    };
  }
}
