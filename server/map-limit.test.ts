import { describe, expect, it, vi } from "vitest";
import { mapBatches, mapLimit } from "./map-limit";

function deferred() {
  let resolve!: () => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<void>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe("bounded recording work", () => {
  it("preserves input order while running no more than the requested workers", async () => {
    const held = Array.from({ length: 3 }, deferred);
    const started: number[] = [];
    let active = 0;
    let maximum = 0;
    const work = mapLimit([0, 1, 2], 2, async (item) => {
      started.push(item);
      active++;
      maximum = Math.max(maximum, active);
      await held[item].promise;
      active--;
      return item * 2;
    });
    expect(started).toEqual([0, 1]);
    held[1].resolve();
    await vi.waitFor(() => expect(started).toEqual([0, 1, 2]));
    held[2].resolve();
    held[0].resolve();
    expect(await work).toEqual([0, 2, 4]);
    expect(maximum).toBe(2);
    expect(active).toBe(0);
  });

  it("stops pending work after the first failure and drains running workers", async () => {
    const held = [deferred(), deferred()];
    const started: number[] = [];
    const first = new Error("First recording header failed");
    const later = new Error("Another running header failed");
    let active = 0;
    let settled = false;
    const work = mapLimit([0, 1, 2, 3, 4], 2, async (item) => {
      started.push(item);
      active++;
      try {
        await held[item].promise;
        return item;
      } finally {
        active--;
      }
    }).then(
      () => { settled = true; throw new Error("Expected failure"); },
      (error: unknown) => { settled = true; return error; },
    );
    expect(started).toEqual([0, 1]);
    held[0].reject(first);
    await vi.waitFor(() => expect(active).toBe(1));
    expect(settled).toBe(false);
    expect(started).toEqual([0, 1]);
    held[1].reject(later);
    expect(await work).toBe(first);
    expect(active).toBe(0);
    expect(started).toEqual([0, 1]);
  });

  it("does not launch other work after a synchronous failure", async () => {
    const failure = new Error("Cannot start header read");
    const run = vi.fn((): Promise<number> => { throw failure; });
    await expect(mapLimit([0, 1, 2], 2, run)).rejects.toBe(failure);
    expect(run).toHaveBeenCalledOnce();
  });

  it("reuses a slot from a later page while two earlier pages are still pending", async () => {
    const slow = [deferred(), deferred()];
    const more = deferred();
    const seen: number[] = [];
    const work = mapBatches(async (submit) => {
      submit([0, 1]);
      submit([2, 3]);
      await more.promise;
      submit([]);
      submit([4, 5, 6]);
      return "listed";
    }, 3, async (item: number) => {
      seen.push(item);
      if (item === 0 || item === 2) await slow[item / 2].promise;
      return item * 10;
    });
    await vi.waitFor(() => expect(seen).toEqual([0, 1, 2, 3]));
    more.resolve();
    await vi.waitFor(() => expect(seen).toEqual([0, 1, 2, 3, 4, 5, 6]));
    slow[1].resolve();
    slow[0].resolve();
    expect(await work).toEqual({ source: "listed", results: [0, 10, 20, 30, 40, 50, 60] });
  });

  it("stops admitting later pages on worker failure and retains the first error", async () => {
    const first = deferred();
    const more = deferred();
    const failure = new Error("header");
    const seen: number[] = [];
    const result = mapBatches(async (submit) => {
      submit([1, 2]);
      await more.promise;
      submit([3]);
      throw new Error("listing should have stopped");
    }, 1, async (item: number) => {
      seen.push(item);
      await first.promise;
    });
    first.reject(failure);
    await new Promise((resolve) => setTimeout(resolve, 0));
    more.resolve();
    await expect(result).rejects.toBe(failure);
    expect(seen).toEqual([1]);
  });

  it("restarts workers after an idle gap between pages", async () => {
    const seen: number[] = [];
    const result = await mapBatches(async (submit) => {
      submit([1]);
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(seen).toEqual([1]);
      submit([2]);
    }, 1, async (item: number) => {
      seen.push(item);
      return item;
    });
    expect(result.results).toEqual([1, 2]);
  });

  it("returns an empty result without starting workers", async () => {
    const run = vi.fn(async () => 1);
    expect(await mapLimit([], 3, run)).toEqual([]);
    expect(run).not.toHaveBeenCalled();
  });

  it.each([0, -1, 1.5, Number.NaN, Infinity])("rejects invalid concurrency %s even for empty work", async (concurrency) => {
    const run = vi.fn(async () => 1);
    await expect(mapLimit([], concurrency, run)).rejects.toThrow("Invalid worker concurrency");
    expect(run).not.toHaveBeenCalled();
  });
});
