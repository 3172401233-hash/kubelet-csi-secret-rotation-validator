import { ResourceLimitError } from "./errors.js";

export class WaitQueue {
  constructor(resourceTracker) {
    this.resourceTracker = resourceTracker;
    this.waiting = new Map();
  }

  enqueue(podUid, request) {
    if (!this.waiting.has(podUid) && !this.resourceTracker.check("waitingPods", this.waiting.size)) {
      throw new ResourceLimitError("waitingPods", this.resourceTracker.limits.waitingPods);
    }
    this.waiting.set(podUid, { podUid, request, enqueuedAt: Date.now() });
  }

  dequeue(podUid) {
    const item = this.waiting.get(podUid);
    if (item) {
      this.waiting.delete(podUid);
    }
    return item ?? null;
  }

  drain() {
    const items = [...this.waiting.values()];
    this.waiting.clear();
    return items;
  }

  size() {
    return this.waiting.size;
  }
}
