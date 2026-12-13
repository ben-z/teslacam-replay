import { afterEach, describe, expect, it, vi } from "vitest";
import { countHeaderRange, recordGateway, RequestTiming, timeDrive } from "./server-timing.js";

afterEach(() => { vi.restoreAllMocks(); });

describe("performance headers", () => {
  it("separates upstream transport sums from elapsed time, local hits and unrelated requests", async () => {
    const request = new RequestTiming();
    const reply = (value: string) => new Response(null, { headers: { "X-Replay-Drive-Timing": value } });
    await request.run(async () => {
      recordGateway("list", reply("2 1 12500 300000 332000"));
      recordGateway("list", reply("0 0 0 0 1000"));
      await Promise.resolve();
      recordGateway("header", reply("1 0 25 99000 99300"));
      recordGateway("header", reply("1 0 175 101000 102000"));
    });
    recordGateway("list", reply("1 1 30000 100000 140000"));
    expect(request.header()).toContain('up-list;dur=150.0;desc="responses=2 local=1 calls=2 fresh=1 connect=12.5 first=300.0 total=333.0"');
    expect(request.header()).toContain('up-header;dur=100.0;desc="responses=2 local=0 calls=2 fresh=0 connect=0.2 first=200.0 total=201.3"');
  });

  it("drops missing, inconsistent and non-numeric gateway fields", () => {
    const request = new RequestTiming();
    request.run(() => {
      recordGateway("media", new Response(null));
      for (const value of ["0 0 3 5 9", "2 3 0 10 10", "1 0 10 29 35", "1 0 0 1 2 private", "1 0 0 0 99999999999"]) {
        recordGateway("media", new Response(null, { headers: { "X-Replay-Drive-Timing": value } }));
      }
    });
    expect(request.header()).not.toContain("up-");
  });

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
