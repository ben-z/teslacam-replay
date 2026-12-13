import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareNextClip } from "./clipPrefetch";
import { GRID_PREVIEW_PATH, type DashcamEvent } from "./types";

const clip = {
  timestamp: "2026-10-21_20-01-00", cameras: ["front", "back"], durationSec: 60, captureTimeMs: 0,
};
const event: DashcamEvent = {
  type: "SavedClips", id: clip.timestamp, timestamp: clip.timestamp,
  clips: [clip], totalDurationSec: 60, hasThumbnail: false,
};
const manifest = "/api/hls/SavedClips/2026-10-21_20-01-00/2026-10-21_20-01-00/front/";
const name = "chunk_0123456789abcdef_000.ts";
const request = vi.fn<typeof fetch>();

beforeEach(() => {
  request.mockReset();
  vi.stubGlobal("navigator", {});
  vi.stubGlobal("location", new URL("https://example.org/"));
  vi.stubGlobal("fetch", request);
});
afterEach(() => vi.unstubAllGlobals());

describe("preparing the next video", () => {
  it("keeps data saver active across file changes", async () => {
    request.mockImplementation(async (url: string | URL | Request) => String(url).includes("stream.m3u8")
      ? new Response("#EXTM3U\n" + name)
      : new Response("video", { headers: { "Content-Length": "5" } }));
    const cancel = prepareNextClip(event, clip, null, true);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
    for (const [url] of request.mock.calls) expect(String(url)).toContain(`/${GRID_PREVIEW_PATH}/`);
    cancel?.();
  });

  it("fetches a fresh playlist and only the first immutable fragment for the focused camera", async () => {
    const response = new Response("video", { headers: { "Content-Length": "5" } });
    request.mockResolvedValueOnce(new Response("#EXTM3U\r\n#EXTINF:1,\r\n" + name + "\r\nchunk_0123456789abcdef_001.ts"))
      .mockResolvedValueOnce(response);
    const cancel = prepareNextClip(event, clip, "front");
    await vi.waitFor(() => expect(response.bodyUsed).toBe(true));
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[0][0]).toContain(manifest + "stream.m3u8");
    expect(request.mock.calls[0][1]).toMatchObject({ cache: "no-store", priority: "low" });
    expect(String(request.mock.calls[1][0])).toBe(location.origin + manifest + name);
    const options = request.mock.calls[1][1]!;
    expect(options.cache).toBeUndefined();
    expect(options).toMatchObject({ priority: "low", redirect: "error", mode: "same-origin" });
    expect(options.signal).toBe(request.mock.calls[0][1]!.signal);
    cancel!();
    expect(options.signal!.aborted).toBe(true);
  });

  it("cancels the whole grid and never starts the fragments for a superseded recording", async () => {
    request.mockImplementation(async () => new Response("#EXTM3U\n" + name));
    prepareNextClip(event, clip, "left_pillar");
    expect(request).not.toHaveBeenCalled();
    const cancel = prepareNextClip(event, clip, null);
    cancel!();
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(request).toHaveBeenCalledTimes(2);
    for (const [, options] of request.mock.calls) expect(options!.signal!.aborted).toBe(true);
  });

  it.each(["../" + name, "https://example.com/" + name, "video.ts", name + "?v=1", ""])(
    "does not follow an unexpected or missing first segment (%s)", async (uri) => {
      request.mockResolvedValueOnce(new Response("#EXTM3U\n" + uri));
      prepareNextClip(event, clip, "front");
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(request).toHaveBeenCalledTimes(1);
    });

  it("declines an oversized chunk without buffering it", async () => {
    const response = new Response("video", { headers: { "Content-Length": String(5 * 1024 * 1024) } });
    const cancel = vi.spyOn(response.body!, "cancel");
    request.mockResolvedValueOnce(new Response("#EXTM3U\n" + name)).mockResolvedValueOnce(response);
    prepareNextClip(event, clip, "front");
    await vi.waitFor(() => expect(cancel).toHaveBeenCalledOnce());
  });

  it.each([{ saveData: true }, { effectiveType: "2g" }, { effectiveType: "slow-2g" }])(
    "avoids speculative work for restricted connections (%j)", (connection) => {
      vi.stubGlobal("navigator", { connection });
      prepareNextClip(event, clip, null);
      expect(request).not.toHaveBeenCalled();
    });
});
