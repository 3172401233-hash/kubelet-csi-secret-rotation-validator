export class KeyedMutex {
  constructor() {
    this.queues = new Map();
  }

  async run(key, task) {
    const queue = this.queues.get(key) ?? Promise.resolve();
    let release;
    const acquired = new Promise((resolve) => {
      release = resolve;
    });
    const next = queue.then(() => acquired, () => acquired);
    this.queues.set(key, next);
    await queue;
    try {
      return await task();
    } finally {
      release();
      if (this.queues.get(key) === next) {
        this.queues.delete(key);
      }
    }
  }
}
