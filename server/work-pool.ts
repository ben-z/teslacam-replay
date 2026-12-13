/** A small FIFO for work shared by multiple requests. Refuse excess queueing
 * so a burst of seeks cannot keep the server busy for minutes afterwards. */
export class WorkPool {
  private active = 0;
  private queue: (() => void)[] = [];

  constructor(private readonly limit: number, private readonly queueLimit: number) {}

  async acquire(): Promise<(() => void) | null> {
    if (this.active < this.limit) {
      this.active++;
    } else {
      if (this.queue.length >= this.queueLimit) return null;
      await new Promise<void>((resolve) => this.queue.push(resolve));
    }
    return () => {
      const next = this.queue.shift();
      if (next) next();
      else this.active--;
    };
  }
}
