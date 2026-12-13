import { HTTPException } from "hono/http-exception";
import { describe, expect, it } from "vitest";
import { RecordingIndex } from "./recording-index.js";
import type { DashcamEvent } from "./scan.js";

const type = "RecentClips";
const date = "2026-11-01";

function recording(day = date): DashcamEvent {
  return {
    id: day + "_10-00-00", type, timestamp: day + "T10:00:00", totalDurationSec: 120, cameraCount: 1,
    clips: ["00", "01"].map((minute) => ({
      timestamp: day + "_10-" + minute + "-00",
      captureTimeMs: Date.parse(day + "T10:" + minute + ":00Z"), durationSec: 60, cameras: ["front"],
    })),
  };
}

describe("recording index partitions", () => {
  it("resolves middle-of-session bookmarks and evicts the least recently accessed day with its aliases", async () => {
    const index = new RecordingIndex(2);
    const first = recording();
    const second = recording("2026-11-02");
    const last = recording("2026-11-03");
    for (const event of [first, second]) await index.readDay(type, event.id.slice(0, 10), async () => ({ events: [event] }));
    expect(index.get(type, first.clips[1].timestamp)).toBe(first);
    await index.readDay(type, "2026-11-03", async () => ({ events: [last] }));
    expect(index.get(type, first.id)).toBe(first);
    expect(index.get(type, last.id)).toBe(last);
    expect(index.get(type, second.id)).toBeUndefined();
    expect(index.get(type, second.clips[1].timestamp)).toBeUndefined();
    index.remove(type, first.clips[1].timestamp);
    expect(index.get(type, first.id)).toBeUndefined();
    expect(index.get(type, last.id)).toBe(last);
  });

  it.each([true, false])("ignores outdated reads when a newer day finished first (missing=%s)", async (missing) => {
    const index = new RecordingIndex();
    const latest = recording();
    let resume!: () => void;
    const slow = index.readDay(type, date, async () => {
      await new Promise<void>((resolve) => { resume = resolve; });
      if (missing) throw new HTTPException(404);
      return { events: [recording()] };
    });
    await index.readDay(type, date, async () => ({ events: [latest] }));
    resume();
    if (missing) await expect(slow).rejects.toMatchObject({ status: 404 });
    else await slow;
    expect(index.get(type, latest.id)).toBe(latest);
  });

  it("only retains server file references on a 304 when their revision agrees with the browser", async () => {
    const index = new RecordingIndex();
    const event = recording();
    await index.readDay(type, date, async () => ({ events: [event], etag: "a" }));
    await index.readDay(type, date, async () => ({ events: null, etag: "a", listings: [] }));
    expect(index.get(type, event.id)).toBe(event);
    await index.readDay(type, date, async () => ({ events: null, etag: "b", listings: [] }));
    expect(index.get(type, event.id)).toBeUndefined();
    expect(index.get(type, event.clips[1].timestamp)).toBeUndefined();
  });

  it("keeps verified files scoped to their source, folder and day lifetime", async () => {
    const index = new RecordingIndex(1);
    const folders = [date + "_10-00-00", date + "_11-00-00"];
    const listings = folders.map((name) => ({
      folder: { name, id: name, mimeType: "folder" },
      files: [{ name: "thumb.png", id: name + "/thumb", mimeType: "image/png" }],
    }));
    const source = "SavedClips";
    const thumb = (id: string) => index.listedFile(source, id, "thumb.png");
    await index.readDay(source, date, async () => ({ events: null, etag: "b", listings }));
    expect(index.completeDay(source, date, 0)).toBeUndefined();
    expect(index.listedFile("SentryClips", folders[0], "thumb.png")).toBeUndefined();
    expect(thumb(folders[0])).toBe(listings[0].files[0]);
    await index.readEvent(source, folders[0], async () => null);
    expect(thumb(folders[0])).toBeUndefined();
    expect(thumb(folders[1])).toBe(listings[1].files[0]);
    await index.readDay(type, date, async () => ({ events: [recording()] }));
    expect(thumb(folders[1])).toBeUndefined();
  });

  it("does not resurrect a removed day from an outstanding scan", async () => {
    const index = new RecordingIndex();
    const event = recording();
    const scan = index.readDay(type, date, async () => ({ events: [event] }));
    index.retain(type, new Map());
    await scan;
    expect(index.get(type, event.id)).toBeUndefined();
  });

  it("serves a finished preview while the newer day scan is still in flight", async () => {
    const index = new RecordingIndex();
    const source = "SavedClips";
    const first = { ...recording(), type: source } as const;
    const updated = { ...first, cameraCount: 2 };
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const preview = index.readEvent(source, first.id, async () => first);
    const scan = index.readDay(source, date, async () => { await held; return { events: [updated], etag: "v2" }; });
    await preview;
    expect(index.get(source, first.id)).toBe(first);
    release();
    await scan;
    expect(index.get(source, first.id)).toBe(updated);
    expect(index.completeDay(source, date, 0)?.etag).toBe("v2");
  });

  it.each([true, false])("ignores a preview that finished after a newer day scan (missing=%s)", async (missing) => {
    const index = new RecordingIndex();
    const source = "SavedClips";
    const first = { ...recording(), type: source } as const;
    const updated = { ...first, cameraCount: 2 };
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const preview = index.readEvent(source, first.id, async () => { await held; return first; });
    const scan = index.readDay(source, date, async () => {
      if (missing) throw new HTTPException(404);
      return { events: [updated] };
    });
    if (missing) await expect(scan).rejects.toMatchObject({ status: 404 });
    else await scan;
    release();
    await preview;
    expect(index.get(source, first.id)).toBe(missing ? undefined : updated);
  });

  it("indexes sibling event folders independently even when both finish during a day scan", async () => {
    const index = new RecordingIndex();
    const source = "SavedClips";
    const first = { ...recording(), type: source } as const;
    const second = { ...first, id: date + "_11-00-00" };
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const stale = index.readDay(source, date, async () => { await held; throw new HTTPException(404); });
    const slow = index.readEvent(source, first.id, async () => { await held; return first; });
    await index.readEvent(source, second.id, async () => second);
    release();
    await expect(stale).rejects.toMatchObject({ status: 404 });
    await slow;
    expect(index.get(source, first.id)).toBe(first);
    expect(index.get(source, second.id)).toBe(second);
  });

  it("does not publish an outstanding detail after a catalog deletion or a newer removal", async () => {
    const index = new RecordingIndex();
    const source = "SentryClips";
    const event = { ...recording(), type: source } as const;
    const lookup = () => index.readEvent(source, event.id, async () => event);
    const old = lookup();
    index.retain(source, new Map());
    await old;
    expect(index.get(source, event.id)).toBeUndefined();
    await lookup();
    const slower = lookup();
    await index.readEvent(source, event.id, async () => null);
    await slower;
    expect(index.get(source, event.id)).toBeUndefined();
  });
});
