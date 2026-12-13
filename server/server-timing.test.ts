import { afterEach, describe, expect, it, vi } from "vitest";
import { countHeaderRange, RequestTiming, timeDrive } from "./server-timing.js";

afterEach(() => { vi.restoreAllMocks(); });

describe("performance headers", () => {
  it("counts overlapping Drive reads once and measures active work at header publication", async () => {
    let now = 0;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const request = new RequestTiming();
    await request.run(async () => {
      now = 1;
      const list = timeDrive("list-page")!;
      now = 3;
      const first = timeDrive("header")!;
      await Promise.resolve();
      now = 5;
      const second = timeDrive("header")!;
      now = 6;
      list();
      now = 8;
      first();
      now = 10;
      expect(request.header()).toBe('app;dur=10.0, drive;dur=9.0, list-page;dur=5.0;desc="count=1 max=5.0ms", header;dur=7.0;desc="count=2 max=5.0ms"');
      now = 12;
      second();
      now = 15;
      const last = timeDrive("header")!;
      now = 17;
      last();
      expect(request.header()).toContain('drive;dur=13.0');
      expect(request.header()).toContain('header;dur=11.0;desc="count=3 max=7.0ms"');
    });
    expect(timeDrive("resolve")).toBeUndefined();
  });

  it("keeps concurrent request counters separate", async () => {
    const first = new RequestTiming();
    const other = new RequestTiming();
    await Promise.all([first.run(async () => {
      await Promise.resolve();
      timeDrive("preview")!();
      countHeaderRange(4096, true);
      countHeaderRange(1024, false);
      countHeaderRange(4096, true);
    }), other.run(async () => {
      timeDrive("movie")!();
    })]);
    expect(first.header()).toContain("preview;dur=");
    expect(first.header()).not.toContain("movie");
    expect(other.header()).not.toContain("preview");
    expect(first.header()).toContain('ranges;desc="clocks=2 bytes=9216"');
    expect(other.header()).not.toContain("ranges");
    expect(other.header()).toContain("movie;dur=");
  });
});
