/**
 * Per-key async mutex: `run(key, fn)` calls with the same key execute one at a time in
 * FIFO order, different keys run concurrently. A rejected `fn` does not poison the
 * queue, and a key's entry is removed once its queue drains.
 */
export class KeyedMutex {
  private readonly queues = new Map<string, Promise<void>>();

  async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.queues.get(key) ?? Promise.resolve();
    let release: (() => void) | undefined;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    const next = prev.then(
      () => gate,
      () => gate,
    );
    this.queues.set(key, next);
    await prev.catch(() => undefined);
    try {
      return await fn();
    } finally {
      release?.();
      if (this.queues.get(key) === next) {
        this.queues.delete(key);
      }
    }
  }
}
