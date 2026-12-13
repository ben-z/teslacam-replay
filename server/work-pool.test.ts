import { describe, expect, it, vi } from "vitest";
import { WorkPool } from "../src/workPool.js";
import { SharedDownload } from "./in-flight.js";

describe("media work pool", () => {
  it("keeps slots through completion, limits waiting work, and transfers slots in order", async () => {
    const pool = new WorkPool(2, 2);
    const first = await pool.acquire();
    const second = await pool.acquire();
    const third = pool.acquire();
    const fourth = pool.acquire();
    const ran = vi.fn();
    void fourth.then(ran);
    expect(await pool.acquire()).toBeNull();
    first!();
    const releaseThird = await third;
    expect(ran).not.toHaveBeenCalled();
    second!();
    const releaseFourth = await fourth;
    expect(ran).toHaveBeenCalledOnce();
    releaseThird!();
    releaseFourth!();
    expect(await pool.acquire()).toBeTypeOf("function");
    expect(await pool.acquire()).toBeTypeOf("function");
  });

  it("starts interactive reads before bulk scans and maintains order within each queue", async () => {
    const pool = new WorkPool(1, 3);
    const first = await pool.acquire();
    const order: string[] = [];
    const run = async (name: string, background: boolean) => {
      const release = await pool.acquire({ priority: background ? 1 : 0 });
      order.push(name);
      release!();
    };
    const pending = [run("day one", true), run("day two", true), run("event", false)];
    expect(await pool.acquire()).toBeNull();
    first!();
    await Promise.all(pending);
    expect(order).toEqual(["event", "day one", "day two"]);
  });

  it("moves a selected date's queued pages together while event folders keep priority", async () => {
    const pool = new WorkPool(1, 4);
    const busy = await pool.acquire();
    const selected = { priority: 4 };
    const order: string[] = [];
    const read = async (name: string, priority: number | { priority: number }) => {
      const release = await pool.acquire({ priority });
      order.push(name);
      release!();
    };
    const requests = [
      read("week", { priority: 2 }), read("first", selected), read("second", selected), read("event", 0),
    ];
    selected.priority = 1;
    expect(await pool.acquire()).toBeNull();
    busy!();
    await Promise.all(requests);
    expect(order).toEqual(["event", "first", "second", "week"]);
  });

  it("serves the next page of an older batch ahead of later batches and removes cancelled priorities", async () => {
    const pool = new WorkPool(1, 5);
    const first = await pool.acquire({ priority: 2 });
    const order: string[] = [];
    const run = async (name: string, priority: number) => {
      const release = await pool.acquire({ priority });
      expect(release).toBeTypeOf("function");
      order.push(name);
      release!();
    };
    const queued = [run("later day", 3), run("next page", 2), run("last page", 2)];
    const controller = new AbortController();
    const cancelled = pool.acquire({ signal: controller.signal, priority: 1 });
    queued.push(run("event", 0));
    expect(await pool.acquire()).toBeNull();
    controller.abort();
    await expect(cancelled).rejects.toMatchObject({ name: "AbortError" });
    queued.push(run("single date", 1));
    first!();
    first!();
    await Promise.all(queued);
    expect(order).toEqual(["event", "single date", "next page", "last page", "later day"]);
  });

  it("immediately makes room when the last viewer of a queued download leaves", async () => {
    const pool = new WorkPool(1, 1);
    const running = await pool.acquire();
    const downloads = new SharedDownload<string>();
    const first = new AbortController();
    const second = new AbortController();
    const load = vi.fn(async (signal: AbortSignal) => {
      const release = await pool.acquire({ signal });
      if (!release) return "busy";
      release();
      return "played";
    });
    const waiting = Promise.allSettled([first, second].map(({ signal }) => downloads.run("clip", signal, load)));
    first.abort();
    expect(await pool.acquire()).toBeNull();
    second.abort();
    const retry = downloads.run("clip", new AbortController().signal, load);
    expect(load).toHaveBeenCalledTimes(2);
    running!();
    expect((await waiting).map((result) => result.status)).toEqual(["rejected", "rejected"]);
    expect(await retry).toBe("played");
  });

  it("does not reuse a running permit on cancellation or double release", async () => {
    const pool = new WorkPool(1, 0);
    const controller = new AbortController();
    const permit = await pool.acquire({ signal: controller.signal });
    controller.abort();
    await expect(pool.acquire({ signal: controller.signal })).rejects.toBe(controller.signal.reason);
    expect(await pool.acquire()).toBeNull();
    permit!();
    expect(await pool.acquire()).toBeTypeOf("function");
    permit!();
    expect(await pool.acquire()).toBeNull();
  });
});
