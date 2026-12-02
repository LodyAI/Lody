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
    await Promise.allSettled(this.queues.values());
  }
}
