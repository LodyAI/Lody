export class KeyedSerializer {
  private readonly queues = new Map<string, Promise<unknown>>();

  run<T>(key: string, action: () => Promise<T>): Promise<T> {
    const previous = this.queues.get(key) ?? Promise.resolve();
    const pending = previous.then(action, action);
    this.queues.set(key, pending);
    const clear = () => {
      if (this.queues.get(key) === pending) this.queues.delete(key);
    };
    void pending.then(clear, clear);
    return pending;
  }

  async drain(): Promise<void> {
    while (this.queues.size > 0) {
      await Promise.allSettled([...this.queues.values()]);
    }
  }

  async drainPrefix(prefix: string): Promise<void> {
    while (true) {
      const pending: Promise<unknown>[] = [];
      for (const [key, promise] of this.queues) {
        if (key.startsWith(prefix)) pending.push(promise);
      }
      if (pending.length === 0) return;
      await Promise.allSettled(pending);
    }
  }
}
