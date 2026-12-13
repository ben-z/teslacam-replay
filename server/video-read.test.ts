import { describe, expect, it, vi } from "vitest";
import { SharedDownload } from "./in-flight.js";
import { readVideo } from "./video-read.js";

describe("bounded telemetry reads", () => {
  it("reads declared and chunked media identically", async () => {
    const bytes = Buffer.from("0123456789");
    const declared = new Response(bytes, { headers: { "Content-Length": "10" } });
    expect(await readVideo(declared, 10)).toEqual(bytes);
    const chunked = new Response(new ReadableStream({
      start(controller) {
        controller.enqueue(bytes.subarray(0, 4));
        controller.enqueue(bytes.subarray(4));
        controller.close();
      },
    }));
    expect(await readVideo(chunked, 10)).toEqual(bytes);
  });

  it.each(["0", "2", "6", "9", "NaN"])("rejects a mismatched or invalid length %s", async (length) => {
    const response = new Response("test", { headers: { "Content-Length": length } });
    await expect(readVideo(response, 8)).rejects.toThrow();
  });

  it("cancels an oversized chunked read before decoding it", async () => {
    const cancel = vi.fn();
    const response = new Response(new ReadableStream({
      start(controller) { controller.enqueue(Buffer.alloc(9)); },
      cancel,
    }));
    await expect(readVideo(response, 8)).rejects.toThrow("Oversized");
    expect(cancel).toHaveBeenCalledOnce();
  });

  it("cancels only on the last disconnect and handles an immediate retry", async () => {
    const pending = new SharedDownload<string>();
    const a = new AbortController();
    const b = new AbortController();
    const load = vi.fn((signal: AbortSignal) => new Promise<string>((resolve) => {
      signal.addEventListener("abort", () => resolve("cancelled"), { once: true });
    }));
    const first = pending.run("video", a.signal, load);
    const second = pending.run("video", b.signal, load);
    expect(load).toHaveBeenCalledTimes(1);
    a.abort();
    expect(load.mock.calls[0][0].aborted).toBe(false);
    b.abort();
    const retry = pending.run("video", new AbortController().signal, async () => "ok");
    expect(load.mock.calls[0][0].aborted).toBe(true);
    expect(await Promise.all([first, second, retry])).toEqual(["cancelled", "cancelled", "ok"]);
  });
});
