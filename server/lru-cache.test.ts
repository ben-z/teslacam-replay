import { describe, it, expect } from "vitest";
import { LruCache } from "./lru-cache.js";

describe("completed value cache", () => {
  it("touches reads but leaves probes in place", () => {
    const cache = new LruCache<string>(2);
    cache.set("a", "");
    cache.set("b", "second");
    expect(cache.get("a")).toBe("");
    expect(cache.peek("b")).toBe("second");
    cache.set("c", "third");
    expect(cache.get("b")).toBeUndefined();
    expect(cache.get("a")).toBe("");
  });

  it("reclaims weight on replacement, deletion and eviction", () => {
    const cache = new LruCache<string>(4, 6, (value) => value.length);
    cache.set("a", "aaaaa");
    cache.set("a", "aa");
    cache.set("b", "bb");
    cache.set("c", "cc");
    expect(cache.peek("a")).toBe("aa");
    cache.delete("b");
    cache.set("d", "ddd");
    expect(cache.peek("a")).toBeUndefined();
    expect(cache.peek("c")).toBe("cc");
    cache.set("d", "too long");
    expect(cache.peek("d")).toBeUndefined();
    expect(cache.peek("c")).toBe("cc");
  });

  it("enforces both limits even with zero-cost entries", () => {
    const cache = new LruCache<number>(2, 0, (cost) => cost);
    for (const key of ["a", "b", "c"]) cache.set(key, 0);
    cache.set("d", 1);
    expect(cache.get("a")).toBeUndefined();
    expect(cache.get("b")).toBe(0);
    expect(cache.get("d")).toBeUndefined();
    expect(() => new LruCache(-1)).toThrow();
  });
});
