import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { prepareGridChunk, prepareNextClip } from "./clipPrefetch";
import type { DashcamEvent } from "./types";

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

describe("preparing a short grid seek", () => {
  const directory = "https://example.org" + manifest + "grid-v1/";
  const playlist = directory + "stream.m3u8";
  const next = directory + "chunk_0123456789abcdef_007.ts";
  const xhr = () => Object.assign(new EventTarget(), { open: vi.fn() }) as unknown as XMLHttpRequest;

  it("hands the already downloaded bytes to the player and releases them after use", async () => {
    request.mockResolvedValueOnce(new Response("video", { headers: { "Content-Length": "5" } }));
    const prepared = prepareGridChunk(playlist, next)!;
    const target = xhr();
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    try {
      await prepared.attach(target);
      expect(request).toHaveBeenCalledTimes(1);
      expect(request.mock.calls[0][1]).toMatchObject({ priority: "low", headers: { "X-Playback-Prefetch": "1" } });
      expect(target.open).toHaveBeenCalledWith("GET", expect.stringMatching(/^blob:/), true);
      const retry = xhr();
      await prepared.attach(retry);
      expect(retry.open).not.toHaveBeenCalled();
      target.dispatchEvent(new Event("loadend"));
      prepared.cancel();
      expect(revoke).toHaveBeenCalledOnce();
    } finally {
      revoke.mockRestore();
    }
  });

  it("releases the local URL even if the angle closes before the player starts reading", async () => {
    request.mockResolvedValueOnce(new Response("video", { headers: { "Content-Length": "5" } }));
    const prepared = prepareGridChunk(playlist, next)!;
    const target = xhr();
    const revoke = vi.spyOn(URL, "revokeObjectURL");
    try {
      await prepared.attach(target);
      prepared.cancel();
      expect(revoke).toHaveBeenCalledWith(vi.mocked(target.open).mock.calls[0][1]);
      target.dispatchEvent(new Event("loadend"));
      expect(revoke).toHaveBeenCalledOnce();
    } finally {
      revoke.mockRestore();
    }
  });

  it("leaves a failed or truncated response to the normal player loader", async () => {
    request.mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(new Response("partial", { headers: { "Content-Length": "40" } }))
      .mockResolvedValueOnce(new Response("error", { status: 503, headers: { "Content-Length": "5" } }));
    for (let i = 0; i < 3; i++) {
      const target = xhr();
      await prepareGridChunk(playlist, next)!.attach(target);
      expect(target.open).not.toHaveBeenCalled();
    }
  });

  it("aborts a superseded angle and ignores its late response", async () => {
    request.mockResolvedValueOnce(new Response("video", { headers: { "Content-Length": "5" } }));
    const prepared = prepareGridChunk(playlist, next)!;
    const target = xhr();
    const attaching = prepared.attach(target);
    prepared.cancel();
    await attaching;
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
    expect(target.open).not.toHaveBeenCalled();
  });

  it("accepts only a neighboring immutable chunk and respects the network preference", () => {
    for (const url of [next + "?v=1", playlist, next.replace("front", "back"), next.replace("example.org", "example.com")]) {
      expect(prepareGridChunk(playlist, url)).toBeUndefined();
    }
    vi.stubGlobal("navigator", { connection: { saveData: true } });
    expect(prepareGridChunk(playlist, next)).toBeUndefined();
    expect(request).not.toHaveBeenCalled();
  });
});

describe("preparing the next video", () => {
  it("keeps data saver active across file changes", async () => {
    request.mockImplementation(async (url: string | URL | Request) => String(url).includes("stream.m3u8")
      ? new Response("#EXTM3U\n" + name)
      : new Response("video", { headers: { "Content-Length": "5" } }));
    const cancel = prepareNextClip(event, clip, null, true);
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(4));
    for (const [url] of request.mock.calls) expect(String(url)).toContain("/grid-v1/");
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
