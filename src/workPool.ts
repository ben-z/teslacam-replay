// Work already waiting in the pool can follow a selected date to
// the front without cancelling and recreating hundreds of reads.
type Priority = number | { readonly priority: number };

function rank(value: Priority) {
  return typeof value === "number" ? value : value.priority;
}

interface Admission {
  signal?: AbortSignal;
  /** Lower numbers go first, with direct requests at zero. */
  priority?: Priority;
}

/** Share a limit without queuing an interactive request behind bulk reads.
 * Each queue is FIFO. A cancelled waiter immediately frees its place. */
export class WorkPool {
  private active = 0;
  private readonly queues = new Map<Priority, Set<() => void>>();
  private queued = 0;

  constructor(private readonly limit: number, private readonly queueLimit = Infinity) {}

  get waiting() {
    return this.queued;
  }

  async acquire({ signal, priority = 0 }: Admission = {}): Promise<(() => void) | null> {
    signal?.throwIfAborted();
    if (this.active < this.limit) {
      this.active++;
    } else {
      if (this.queued >= this.queueLimit) return null;
      const queue = this.queues.get(priority) ?? new Set<() => void>();
      this.queues.set(priority, queue);
      this.queued++;
      await new Promise<void>((resolve, reject) => {
        const remove = () => {
          if (!queue.delete(admit)) return false;
          this.queued--;
          if (!queue.size) this.queues.delete(priority);
          return true;
        };
        const admit = () => {
          remove();
          signal?.removeEventListener("abort", cancel);
          resolve();
        };
        const cancel = () => {
          if (remove()) reject(signal!.reason);
        };
        queue.add(admit);
        signal?.addEventListener("abort", cancel, { once: true });
      });
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      let first: Priority | undefined;
      for (const key of this.queues.keys()) {
        if (first === undefined || rank(key) < rank(first)) first = key;
      }
      const next = first === undefined ? undefined : this.queues.get(first)?.values().next().value;
      if (next) next();
      else this.active--;
    };
  }
}
