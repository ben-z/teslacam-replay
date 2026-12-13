/** Completed, immutable values. Use InFlight or SharedDownload for
 * pending work, which has a different lifetime and cancellation policy. */
export class LruCache<T extends {}> {
  private readonly values = new Map<string, T>();

  private used = 0;

  get size() {
    return this.values.size;
  }

  completed() {
    return this.values.values();
  }

  constructor(
    private readonly limit: number,
    private readonly budget = Infinity,
    private readonly cost: (value: T) => number = () => 1,
  ) {
    if (!(limit >= 0 && budget >= 0)) throw new Error("Invalid cache limits");
  }

  peek(key: string) {
    return this.values.get(key);
  }

  get(key: string) {
    const value = this.peek(key);
    if (value !== undefined) {
      this.values.delete(key);
      this.values.set(key, value);
    }
    return value;
  }

  delete(key: string) {
    const value = this.peek(key);
    if (value !== undefined) {
      this.values.delete(key);
      this.used -= this.cost(value);
    }
  }

  set(key: string, value: T) {
    this.delete(key);
    const cost = this.cost(value);
    if (!Number.isFinite(cost) || cost < 0 || cost > this.budget) return;
    this.values.set(key, value);
    this.used += cost;
    while (this.values.size > this.limit || this.used > this.budget) this.delete(this.values.keys().next().value!);
  }
}
