import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CLOCK_LIMIT_HEADER, CLOCK_PATH, ClockHandoff } from "./clock-handoff.js";
import { RequestTiming } from "./server-timing.js";

afterEach(() => vi.unstubAllGlobals());

const origin = "http://prior.test";
const stamp = Date.UTC(2026, 10, 1, 9, 4);
const revision = (key: string) => createHash("sha256").update(key).digest();

describe("rolling capture-time handoff", () => {
  it("never puts the private revision or a readable clock on the wire", async () => {
    const previous = new ClockHandoff();
    const key = revision("original");
    previous.set(key, stamp);
    const response = previous.snapshot();
    const bytes = Buffer.from(await response.clone().arrayBuffer());
    const plain = Buffer.alloc(8);
    plain.writeDoubleBE(stamp);
    expect(bytes.includes(key)).toBe(false);
    expect(bytes.includes(plain)).toBe(false);
    expect(bytes.length).toBe(Number(response.headers.get("Content-Length")));
    const fetch = vi.fn().mockResolvedValue(response);
    vi.stubGlobal("fetch", fetch);
    const next = new ClockHandoff();
    await next.restore(origin);
    expect(fetch).toHaveBeenCalledWith(new URL(CLOCK_PATH, origin), {
      headers: { "Accept-Encoding": "identity", [CLOCK_LIMIT_HEADER]: "65536" }, redirect: "error", signal: expect.any(AbortSignal),
    });
    expect(next.get(revision("changed"))).toBeUndefined();
    const request = new RequestTiming();
    request.run(() => {
      expect(next.get(key)).toBe(stamp);
      next.set(key, stamp);
      expect(next.get(key)).toBe(stamp);
    });
    expect(request.header()).toContain('clocks;desc="inherited=1 local=1"');
    // The same source can be checked again after eviction or an overlap.
    expect(Buffer.from(await next.snapshot().arrayBuffer()).equals(bytes)).toBe(false);
  });

  it.each(["nonce", "clock", "tag", "wrong key"])("drops a changed %s and retains other records", async (field) => {
    const previous = new ClockHandoff();
    const first = revision("first");
    const second = revision("second");
    previous.set(first, stamp);
    previous.set(second, stamp + 60000);
    const snapshot = previous.snapshot();
    const bytes = Buffer.from(await snapshot.arrayBuffer());
    if (field === "wrong key") bytes.copy(bytes, 16, bytes.length / 2 + 16);
    else bytes[field === "nonce" ? 18 : field === "clock" ? 29 : bytes.length / 2 - 1] ^= 1;
    vi.stubGlobal("fetch", async () => new Response(bytes, { headers: snapshot.headers }));
    const next = new ClockHandoff();
    await next.restore(origin);
    expect(next.get(first)).toBeUndefined();
    expect(next.get(second)).toBe(stamp + 60000);
    expect(Number(next.snapshot().headers.get("Content-Length"))).toBe(bytes.length / 2);
  });

  it("keeps a fixed budget and evicts the least recently used revision", async () => {
    const cache = new ClockHandoff();
    const first = revision("0");
    cache.set(first, stamp);
    const size = Number(cache.snapshot().headers.get("Content-Length"));
    for (let i = 1; i < 65_536; i++) cache.set(revision(String(i)), stamp + i * 1000);
    expect(cache.get(first)).toBe(stamp);
    cache.set(revision("new"), stamp + 1000);
    expect(cache.get(revision("1"))).toBeUndefined();
    expect(cache.get(first)).toBe(stamp);
    expect(cache.size).toBe(65_536);
    const old = cache.snapshot();
    expect(Number(old.headers.get("Content-Length"))).toBe(size * 16_384);
    expect(cache.snapshot("999999").headers.get("Content-Length")).toBe(old.headers.get("Content-Length"));
    const full = cache.snapshot("65536");
    expect(Number(full.headers.get("Content-Length"))).toBe(size * 65_536);
    vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(old).mockResolvedValueOnce(full));
    const legacy = new ClockHandoff();
    expect(await legacy.restore(origin)).toBe(16_384);
    expect(legacy.get(first)).toBe(stamp);
    expect(legacy.get(revision("2"))).toBeUndefined();
    const replacement = new ClockHandoff();
    expect(await replacement.restore(origin)).toBe(65_536);
    expect(replacement.get(first)).toBe(stamp);
    expect(replacement.get(revision("2"))).toBe(stamp + 2000);
  });

  it("starts cold on missing or invalid snapshots and cancels oversized bodies", async () => {
    const old = new ClockHandoff();
    const first = revision("first");
    old.set(first, stamp);
    const valid = old.snapshot();
    const bytes = Buffer.from(await valid.arrayBuffer());
    const cancel = vi.fn();
    const oversized = new Response(new ReadableStream({ cancel }), {
      headers: { "Content-Length": String(65_537 * bytes.length), "Content-Type": "application/octet-stream" },
    });
    const fetch = vi.fn().mockResolvedValueOnce(oversized)
      .mockResolvedValueOnce(new Response(bytes.subarray(1), { headers: valid.headers }))
      .mockResolvedValueOnce(new Response(bytes, { headers: { ...Object.fromEntries(valid.headers), "Content-Encoding": "gzip" } }))
      .mockResolvedValueOnce(new Response(bytes, { status: 503, headers: valid.headers }))
      .mockResolvedValueOnce(new Response(bytes))
      .mockRejectedValueOnce(new Error("timeout"));
    vi.stubGlobal("fetch", fetch);
    const cache = new ClockHandoff();
    for (let i = 0; i < 6; i++) {
      await cache.restore(origin);
      expect(cache.get(first)).toBeUndefined();
    }
    expect(cancel).toHaveBeenCalledOnce();
    expect(cache.snapshot().headers.get("Content-Length")).toBe("0");
  });

  it.each(["https://u:pw@prior.test", "file:///tmp/probe", "https://prior.test/other", "https://prior.test/?id=4"])(
    "rejects an invalid peer before making a request (%s)", async (bad) => {
      const fetch = vi.fn();
      vi.stubGlobal("fetch", fetch);
      await expect(new ClockHandoff().restore(bad)).rejects.toThrow("CLOCK_HANDOFF_ORIGIN");
      expect(fetch).not.toHaveBeenCalled();
    });
});
