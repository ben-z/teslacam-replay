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
    await index.readDay(type, date, async () => ({ events: null, etag: "a" }));
    expect(index.get(type, event.id)).toBe(event);
    await index.readDay(type, date, async () => ({ events: null, etag: "b" }));
    expect(index.get(type, event.id)).toBeUndefined();
    expect(index.get(type, event.clips[1].timestamp)).toBeUndefined();
  });

  it("does not resurrect a removed day from an outstanding scan", async () => {
    const index = new RecordingIndex();
    const event = recording();
    const scan = index.readDay(type, date, async () => ({ events: [event] }));
    index.retain(type, new Map());
    await scan;
    expect(index.get(type, event.id)).toBeUndefined();
  });
});
