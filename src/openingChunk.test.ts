import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { openingRequest, prepareOpeningChunk } from "./openingChunk";
import type { DashcamEvent } from "./types";

const id = "2026-11-16_04-16-00";
const openingChunk = "chunk_0123456789abcdef_000.ts";
const event: DashcamEvent = {
  type: "SavedClips", id, timestamp: id, totalDurationSec: 60, hasThumbnail: false,
  revision: "a".repeat(43), openingChunk,
  clips: [{ timestamp: id, cameras: ["front"], durationSec: 60, captureTimeMs: 0 }],
};
const url = `https://example.org/api/hls/SavedClips/${id}/${id}/front/${openingChunk}`;
const append = vi.fn();
const connection = (effectiveType?: string, saveData = false) =>
  vi.stubGlobal("navigator", { connection: { effectiveType, saveData } });

beforeEach(() => {
  append.mockClear();
  vi.stubGlobal("location", new URL("https://example.org/"));
  vi.stubGlobal("MediaSource", class {});
  vi.stubGlobal("document", { head: { append }, createElement: () => ({ remove: vi.fn() }) });
  connection("4g");
});
afterEach(() => vi.unstubAllGlobals());

describe("starting the selected video", () => {
  it("uses one browser preload with matching options and preserves cancellation", () => {
    prepareOpeningChunk(event);
    expect(append).toHaveBeenCalledOnce();
    const link = append.mock.calls[0][0];
    expect(link).toMatchObject({ rel: "preload", as: "fetch", href: url });
    expect(link.crossOrigin).toBeUndefined();
    link.onload();
    expect(link.remove).toHaveBeenCalledOnce();
    const controller = new AbortController();
    const request = openingRequest({ url }, { signal: controller.signal });
    expect(request).toMatchObject({ url, mode: "no-cors", credentials: "include", redirect: "error" });
    controller.abort();
    expect(request.signal.aborted).toBe(true);
    expect(openingRequest({ url }, {}).mode).toBe("cors");
  });

  it("leaves other hosts, ranges, obsolete hints and the playlist alone", () => {
    prepareOpeningChunk(event);
    for (const context of [
      { url, rangeEnd: 1234 },
      { url: url.replace("example.org", "elsewhere.org") },
      { url: url.replace(openingChunk, "stream.m3u8") },
    ]) {
      expect(openingRequest(context, {})).toMatchObject({ credentials: "same-origin", mode: "cors" });
    }
    prepareOpeningChunk({ ...event, openingChunk: undefined });
    expect(openingRequest({ url }, {}).mode).toBe("cors");
  });

  it("requires a known revision, a front clip and a valid immutable first chunk", () => {
    prepareOpeningChunk({ ...event, revision: undefined });
    prepareOpeningChunk({ ...event, clips: [] });
    prepareOpeningChunk({ ...event, clips: [{ ...event.clips[0], cameras: ["back"] }] });
    for (const value of [undefined, "x_000.ts", "../" + openingChunk, "//other/" + openingChunk,
      openingChunk + "?key", openingChunk.replace("_000", "_001")]) {
      prepareOpeningChunk({ ...event, openingChunk: value });
    }
    expect(append).not.toHaveBeenCalled();
  });

  it("respects data saver, unknown and slow networks, hidden pages and native-only playback", () => {
    for (const type of [undefined, "slow-2g", "2g", "3g"]) {
      connection(type);
      prepareOpeningChunk(event);
    }
    connection("4g", true);
    prepareOpeningChunk(event);
    connection("4g");
    Object.assign(document, { hidden: true });
    prepareOpeningChunk(event);
    Object.assign(document, { hidden: false });
    vi.stubGlobal("MediaSource", undefined);
    prepareOpeningChunk(event);
    expect(append).not.toHaveBeenCalled();
  });
});
