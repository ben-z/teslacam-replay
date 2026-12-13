/** Share only work that is still running. A later request always rechecks its source. */
export class InFlight<T> {
  private readonly pending = new Map<string, Promise<T>>();

  run(key: string, load: () => Promise<T>): Promise<T> {
    const current = this.pending.get(key);
    if (current) return current;
    const task = load().finally(() => this.pending.delete(key));
    this.pending.set(key, task);
    return task;
  }
}

/** A large media download is useful only while at least one viewer remains. */
export class SharedDownload<T> {
  private readonly pending = new Map<string, { task: Promise<T>; controller: AbortController; users: number }>();

  async run(key: string, signal: AbortSignal, load: (signal: AbortSignal) => Promise<T>): Promise<T> {
    signal.throwIfAborted();
    let current = this.pending.get(key);
    if (!current) {
      const controller = new AbortController();
      const task = load(controller.signal).finally(() => {
        if (this.pending.get(key)?.controller === controller) this.pending.delete(key);
      });
      current = { task, controller, users: 0 };
      this.pending.set(key, current);
    }
    const entry = current;
    entry.users++;
    const leave = () => {
      if (--entry.users === 0) {
        if (this.pending.get(key) === entry) this.pending.delete(key);
        entry.controller.abort();
      }
    };
    signal.addEventListener("abort", leave, { once: true });
    try {
      return await entry.task;
    } finally {
      signal.removeEventListener("abort", leave);
    }
  }
}
