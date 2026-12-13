interface Admission {
  signal?: AbortSignal;
  background?: boolean;
}

/** Share a limit without queuing an interactive request behind bulk reads.
 * Each priority is FIFO. A cancelled waiter immediately frees its place. */
export class WorkPool {
  private active = 0;
  private readonly foreground = new Set<() => void>();
  private readonly background = new Set<() => void>();

  constructor(private readonly limit: number, private readonly queueLimit = Infinity) {}

  async acquire({ signal, background }: Admission = {}): Promise<(() => void) | null> {
    signal?.throwIfAborted();
    if (this.active < this.limit) {
      this.active++;
    } else {
      if (this.foreground.size + this.background.size >= this.queueLimit) return null;
      const queue = background ? this.background : this.foreground;
      await new Promise<void>((resolve, reject) => {
        const admit = () => {
          queue.delete(admit);
          signal?.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = () => {
          if (queue.delete(admit)) reject(signal!.reason);
        };
        queue.add(admit);
        signal?.addEventListener("abort", cancel, { once: true });
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const next = this.foreground.values().next().value ?? this.background.values().next().value;
      if (next) next();
      else this.active--;
    };
  }
}
