import { describe, expect, it, vi } from "vitest";
import { WorkPool } from "./work-pool.js";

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
});
