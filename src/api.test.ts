import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchArchiveCatalog, fetchArchiveDay, fetchNewestEvent, fetchArchivePreview, fetchEvent } from "./api";

afterEach(() => vi.unstubAllGlobals());
const key = { type: "RecentClips", date: "2026-11-01" } as const;
function reply(data: unknown, status: number) {
  const fetch = vi.fn().mockResolvedValue(Response.json(data, { status }));
  vi.stubGlobal("fetch", fetch);
  return fetch;
}

describe("archive resource API", () => {
  it.each([
    ["header", "Drive couldn’t return the requested video data"],
    ["conflict", "Two recordings have the same capture time"],
    ["constructor", "HTTP 500"],
    ["private-source.mp4", "HTTP 500"],
  ])("uses only known archive issue codes (%s) and releases the body", async (issue, message) => {
    const cancelled = vi.fn();
    const body = new ReadableStream({ cancel: cancelled });
    const response = new Response(body, { status: 500, headers: { "X-Archive-Issue": issue } });
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(response));
    await expect(fetchArchiveDay(key)).rejects.toThrow(message);
    expect(cancelled).toHaveBeenCalledOnce();
  });

  it("requests at most one folder and validates its identity and clips", async () => {
    const type = "SavedClips";
    const id = "2026-11-01_12-00-00";
    const event = { id, type, timestamp: id, hasThumbnail: true, totalDurationSec: 60,
      clips: [{ timestamp: id, cameras: ["front"], durationSec: 60, captureTimeMs: Date.parse("2026-11-01T20:00:00Z") }] };
    const fetch = reply({ type, events: [event] }, 200);
    expect(await fetchNewestEvent(type)).toEqual(event);
    expect(fetch).toHaveBeenCalledExactlyOnceWith("/api/events/page?type=SavedClips&limit=1", { cache: "no-store" });
    reply({ type, events: [] }, 200);
    expect(await fetchNewestEvent(type)).toBeUndefined();
    for (const events of [[event, event], [{ ...event, type: "SentryClips" }], [{ ...event, clips: [{}] }]]) {
      reply({ type, events }, 200);
      await expect(fetchNewestEvent(type)).rejects.toThrow();
    }
  });

  it("accepts only complete, revalidatable preview days matching their newest catalog dates", async () => {
    const catalogs = [{ type: key.type, dates: [key.date] }];
    const day = { ...key, events: [], etag: 'W/"archive-1-' + "a".repeat(43) + '"' };
    const content = { catalogs, days: [day] };
    const fetch = reply(content, 200);
    expect(await fetchArchivePreview()).toEqual(content);
    expect(fetch).toHaveBeenCalledWith("/api/archive", { cache: "no-store" });
    for (const invalid of [
      {}, { catalogs, days: [] }, { catalogs, days: [{ ...day, etag: "" }] },
      { catalogs, days: [{ ...day, date: "2026-10-31" }] }, { catalogs, days: [{ ...day, events: [{}] }] },
      { catalogs: [...catalogs, ...catalogs], days: [day, day] },
    ]) {
      reply(invalid, 200);
      await expect(fetchArchivePreview()).rejects.toThrow();
    }
  });

  it("validates an early response and never downloads a failed or malformed preview twice", async () => {
    const fetch = reply({}, 200);
    const empty = { catalogs: [], days: [] };
    await expect(fetchArchivePreview(Promise.resolve(Response.json(empty)))).resolves.toEqual(empty);
    for (const response of [null, Response.json({}, { status: 503 }), Response.json({})]) {
      await expect(fetchArchivePreview(Promise.resolve(response))).rejects.toThrow();
    }
    expect(fetch).not.toHaveBeenCalled();
  });

  it("fetches independently addressed catalogs and days without browser HTTP cache", async () => {
    const fetch = reply({ type: "RecentClips", dates: ["2026-11-01", "2026-10-31"] }, 200);
    expect((await fetchArchiveCatalog("RecentClips")).dates).toHaveLength(2);
    expect(fetch).toHaveBeenLastCalledWith("/api/archive/RecentClips", { cache: "no-store" });
    fetch.mockResolvedValue(Response.json({ ...key, events: [] }));
    expect(await fetchArchiveDay(key)).toEqual({ ...key, events: [] });
    expect(fetch).toHaveBeenLastCalledWith("/api/archive/RecentClips/2026-11-01", { cache: "no-store" });
  });

  it.each([["http/1.1", 5], ["h2", 8], ["h3", 8], ["", 8]] as const)(
    "leaves room for a foreground request during a bulk scan over %s", async (nextHopProtocol, count) => {
      vi.stubGlobal("performance", { getEntriesByType: () => [{ nextHopProtocol }] });
      let finish!: () => void;
      const gate = new Promise<void>((resolve) => { finish = resolve; });
      const fetch = vi.fn(async (_url: string, init: RequestInit) => {
        if (init.priority === "low") await gate;
        return Response.json({ ...key, events: [] });
      });
      vi.stubGlobal("fetch", fetch);
      const batch = Array.from({ length: 8 }, () => fetchArchiveDay(key, { priority: "low" }));
      await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(count));
      await expect(fetchArchiveDay(key)).resolves.toMatchObject(key);
      expect(fetch).toHaveBeenCalledTimes(count + 1);
      finish();
      await Promise.all(batch);
      expect(fetch).toHaveBeenCalledTimes(9);
    },
  );

  it.each(["http/1.1", "h2"])("promotes a selected date before its headers arrive on %s", async (nextHopProtocol) => {
    vi.stubGlobal("performance", { getEntriesByType: () => [{ nextHopProtocol }] });
    const click = new AbortController();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    const fetch = vi.fn(async (_url: string, init: RequestInit) => {
      if (init.signal) await new Promise((_, reject) => {
        init.signal!.addEventListener("abort", () => reject(init.signal!.reason));
      });
      else if (init.priority === "low") await gate;
      return Response.json({ ...key, events: [] });
    });
    vi.stubGlobal("fetch", fetch);
    const others = Array.from({ length: 5 }, () => fetchArchiveDay(key, { priority: "low" }));
    const selected = fetchArchiveDay(key, { priority: "low", promote: click.signal });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(nextHopProtocol === "h2" ? 6 : 5));
    click.abort();
    await expect(selected).resolves.toMatchObject(key);
    expect(fetch).toHaveBeenLastCalledWith("/api/archive/RecentClips/2026-11-01", { cache: "no-store" });
    release();
    await Promise.all(others);
    expect(fetch).toHaveBeenCalledTimes(nextHopProtocol === "h2" ? 7 : 6);
  });

  it("keeps an in-progress response body after the user selects its date", async () => {
    const click = new AbortController();
    const json = vi.fn(async () => {
      click.abort();
      return { ...key, events: [] };
    });
    const response = Object.assign(new Response(), { json });
    const fetch = vi.fn(async (_url: string, _init: RequestInit) => response);
    vi.stubGlobal("fetch", fetch);
    await expect(fetchArchiveDay(key, { priority: "low", promote: click.signal })).resolves.toMatchObject(key);
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch.mock.calls[0][1].signal?.aborted).toBe(false);
  });

  it("releases every queued slot on network errors", async () => {
    vi.stubGlobal("performance", { getEntriesByType: () => [{ nextHopProtocol: "http/1.1" }] });
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("offline")));
    const result = await Promise.allSettled(Array.from({ length: 10 }, () => fetchArchiveDay(key, { priority: "low" })));
    expect(result.every((entry) => entry.status === "rejected" && entry.reason.message === "offline")).toBe(true);
  });

  it("reuses only a matching, validated day on a 304 response", async () => {
    const tag = 'W/"archive-1-' + "a".repeat(43) + '"';
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ ...key, events: [] }, { headers: { ETag: tag } }));
    vi.stubGlobal("fetch", fetch);
    const saved = await fetchArchiveDay(key);
    expect(saved.etag).toBe(tag);
    fetch.mockResolvedValue(new Response(null, { status: 304, headers: { ETag: tag } }));
    expect(await fetchArchiveDay(key, { previous: saved })).toBe(saved);
    expect(fetch).toHaveBeenLastCalledWith("/api/archive/RecentClips/2026-11-01", {
      cache: "no-store", headers: { "If-None-Match": tag },
    });
    await expect(fetchArchiveDay(key, { previous: { ...saved, date: "2026-11-02" } })).rejects.toThrow("HTTP 304");
    expect(fetch.mock.calls.at(-1)![1]).toEqual({ cache: "no-store" });
    await expect(fetchArchiveDay(key, { previous: { ...saved, etag: "corrupt" } })).rejects.toThrow("HTTP 304");
    expect(fetch.mock.calls.at(-1)![1]).toEqual({ cache: "no-store" });
    fetch.mockResolvedValue(new Response(null, { status: 304, headers: { ETag: tag.replace("1-", "2-") } }));
    await expect(fetchArchiveDay(key, { previous: saved })).rejects.toThrow("HTTP 304");
  });

  it("immediately checks a requested preview against Drive and keeps its identity on a match", async () => {
    const tag = 'W/"archive-1-' + "a".repeat(43) + '"';
    const fetch = vi.fn()
      .mockResolvedValueOnce(Response.json({ type: key.type, dates: [key.date] }, { headers: { "X-Archive-Catalog": "latest" } }))
      .mockResolvedValueOnce(Response.json({ ...key, events: [] }, { headers: { "X-Archive-Preview": "1", ETag: tag } }))
      .mockResolvedValueOnce(new Response(null, { status: 304, headers: { ETag: tag } }));
    vi.stubGlobal("fetch", fetch);
    await fetchArchiveCatalog(key.type);
    const show = vi.fn((_day: unknown) => { expect(fetch).toHaveBeenCalledTimes(2); });
    const day = await fetchArchiveDay(key, { showPreview: show, priority: "low" });
    expect(show).toHaveBeenCalledOnce();
    expect(show.mock.calls[0][0]).toBe(day);
    expect(fetch.mock.calls.slice(1)).toEqual([
      ["/api/archive/RecentClips/2026-11-01?catalog=latest&preview=1&batch=1", { cache: "no-store", priority: "low" }],
      ["/api/archive/RecentClips/2026-11-01?catalog=latest&batch=1", { cache: "no-store", priority: "low", headers: { "If-None-Match": tag } }],
    ]);
    fetch.mockResolvedValueOnce(Response.json({ type: key.type, dates: [key.date] }));
    await fetchArchiveCatalog(key.type);
  });

  it("accepts a live day in one request on a preview miss", async () => {
    const fetch = reply({ ...key, events: [] }, 200);
    const show = vi.fn();
    expect(await fetchArchiveDay(key, { showPreview: show })).toEqual({ ...key, events: [] });
    expect(show).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledWith("/api/archive/RecentClips/2026-11-01?preview=1", { cache: "no-store" });
  });

  it("refuses unsolicited, unverifiable or repeated previews", async () => {
    const tag = 'W/"archive-1-' + "a".repeat(43) + '"';
    const preview = (etag: string) => Response.json({ ...key, events: [] }, { headers: { "X-Archive-Preview": "1", ETag: etag } });
    const fetch = vi.fn()
      .mockResolvedValueOnce(preview(tag)).mockResolvedValueOnce(preview("broken"))
      .mockResolvedValueOnce(preview(tag)).mockResolvedValueOnce(preview(tag));
    vi.stubGlobal("fetch", fetch);
    const show = vi.fn();
    await expect(fetchArchiveDay(key)).rejects.toThrow("Invalid archive preview");
    await expect(fetchArchiveDay(key, { showPreview: show })).rejects.toThrow("Invalid archive preview");
    expect(show).not.toHaveBeenCalled();
    await expect(fetchArchiveDay(key, { showPreview: show })).rejects.toThrow("Invalid archive preview");
    expect(show).toHaveBeenCalledOnce();
    expect(fetch).toHaveBeenCalledTimes(4);
  });

  it("rejects incomplete or incorrectly ordered date catalogs", async () => {
    reply({ type: "RecentClips", dates: ["2026-10-31", "2026-11-01"] }, 200);
    await expect(fetchArchiveCatalog("RecentClips")).rejects.toThrow("sorted newest first");
    reply({ type: "RecentClips" }, 200);
    await expect(fetchArchiveCatalog("RecentClips")).rejects.toThrow("Invalid archive catalog");
  });

  it("passes the latest catalog hint only to its own source and drops it when refreshing", async () => {
    const fetch = vi.fn().mockResolvedValueOnce(Response.json({ type: "SavedClips", dates: [key.date] }, {
      headers: { "X-Archive-Catalog": "newest" },
    }));
    vi.stubGlobal("fetch", fetch);
    const saved = { ...key, type: "SavedClips" } as const;
    await fetchArchiveCatalog("SavedClips");
    fetch.mockResolvedValueOnce(Response.json({ ...saved, events: [] }));
    await fetchArchiveDay(saved);
    expect(fetch.mock.calls.at(-1)![0]).toBe("/api/archive/SavedClips/2026-11-01?catalog=newest");
    fetch.mockResolvedValueOnce(Response.json({ ...key, events: [] }));
    await fetchArchiveDay(key);
    expect(fetch.mock.calls.at(-1)![0]).toBe("/api/archive/RecentClips/2026-11-01");
    fetch.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await expect(fetchArchiveCatalog("SavedClips")).rejects.toThrow("HTTP 503");
    fetch.mockResolvedValueOnce(Response.json({ ...saved, events: [] }));
    await fetchArchiveDay(saved);
    expect(fetch.mock.calls.at(-1)![0]).toBe("/api/archive/SavedClips/2026-11-01");
  });

  it("rejects a response belonging to another source or day", async () => {
    reply({ type: "SavedClips", dates: [] }, 200);
    await expect(fetchArchiveCatalog("RecentClips")).rejects.toThrow("Expected RecentClips");
    reply({ ...key, date: "2026-10-31", events: [] }, 200);
    await expect(fetchArchiveDay(key)).rejects.toThrow("Expected RecentClips/2026-11-01");
  });

  it("accepts a canonical Recent link only when it includes the requested clip", async () => {
    const timestamp = "2026-11-01_10-00-00";
    const id = "2026-11-01_09-59-00";
    const event = {
      type: "RecentClips", id, timestamp: id, hasThumbnail: false, totalDurationSec: 120,
      clips: [id, timestamp].map((value, i) => ({
        timestamp: value, captureTimeMs: Date.parse("2026-11-01T09:59:00Z") + i * 60000,
        durationSec: 60, cameras: ["front"],
      })),
    };
    reply(event, 200);
    expect(await fetchEvent(key.type, timestamp, false)).toEqual(event);
    reply(event, 200);
    await expect(fetchEvent(key.type, "2026-11-01_20-00-00", false)).rejects.toThrow("different recording");
    reply({ ...event, clips: [{}] }, 200);
    await expect(fetchEvent(key.type, id, false)).rejects.toThrow("Invalid archive clip");
    reply({}, 404);
    await expect(fetchEvent(key.type, id, true)).rejects.toThrow("no longer available");
  });

  it("reports catalog and day failures rather than treating them as empty resources", async () => {
    reply({}, 503);
    await expect(fetchArchiveCatalog("RecentClips")).rejects.toThrow("HTTP 503");
    reply({}, 404);
    await expect(fetchArchiveDay(key)).rejects.toThrow("HTTP 404");
  });
});
