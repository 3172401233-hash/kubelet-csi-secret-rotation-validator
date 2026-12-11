export class NodeRegistry {
  constructor() {
    this.generations = new Map();
  }

  register(nodeId) {
    if (!this.generations.has(nodeId)) {
      this.generations.set(nodeId, 1);
    }
    return this.generations.get(nodeId);
  }

  upgrade(nodeId) {
    const next = (this.generations.get(nodeId) ?? 0) + 1;
    this.generations.set(nodeId, next);
    return next;
  }

  generationOf(nodeId) {
    return this.generations.get(nodeId);
  }

  isCurrent(nodeId, generation) {
    return this.generations.get(nodeId) === generation;
  }
}
