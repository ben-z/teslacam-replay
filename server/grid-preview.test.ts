import { EventEmitter } from "node:events";
import type { FileHandle } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { GridPreviews } from "./grid-preview.js";

const { spawn } = vi.hoisted(() => ({ spawn: vi.fn() }));
vi.mock("node:child_process", () => ({ spawn }));

class Encoder extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly kill = vi.fn(() => this.emit("close", null));

  finish(bytes: string, code = 0) {
    this.stdout.end(bytes);
    this.emit("close", code);
  }
}

const file = { fd: 42 } as FileHandle;
function localFiles() {
  const close = vi.fn();
  const open = vi.fn(async () => ({
    fd: file.fd + 1, stat: async () => ({ size: 2_000_000, isFile: () => true }), close,
  }) as unknown as FileHandle);
  return { open, close };
}

let encoders: Encoder[];
beforeEach(() => {
  encoders = [];
  spawn.mockReset().mockImplementation(() => {
    const encoder = new Encoder();
    encoders.push(encoder);
    return encoder;
  });
});

describe("on-demand grid fragments", () => {
  it("shares one local file conversion and cancels only when all subscribers leave", async () => {
    const previews = new GridPreviews();
    const viewers = [new AbortController(), new AbortController()];
    const pending = Promise.allSettled(viewers.map((viewer) => previews.read("source", file, 500_000, viewer.signal)));
    await vi.waitFor(() => expect(encoders).toHaveLength(1));
    expect(spawn).toHaveBeenCalledWith("ffmpeg",
      expect.arrayContaining(["pipe:0", "pipe:1", "-copyts", "-fps_mode:v", "passthrough", "-enc_time_base:v", "1:90000"]),
      expect.objectContaining({ stdio: [file.fd, "pipe", "ignore"], timeout: 15000 }));
    viewers[0].abort();
    expect(encoders[0].kill).not.toHaveBeenCalled();
    viewers[1].abort();
    expect(encoders[0].kill).toHaveBeenCalledOnce();
    expect((await pending).map(({ status }) => status)).toEqual(["rejected", "rejected"]);
    const next = previews.read("source", file, 500_000, new AbortController().signal);
    await vi.waitFor(() => expect(encoders).toHaveLength(2));
    const joined = previews.read("source", file, 500_000, new AbortController().signal);
    encoders[1].finish("grid");
    const data = Buffer.from("grid");
    expect(await next).toEqual({ data, timing: expect.stringMatching(/^grid-queue;dur=\d+\.\d, grid-encode;dur=\d+\.\d$/) });
    expect(await joined).toEqual({ data, timing: "grid-join" });
  });

  it.each([[4_000, 96_000], [60_000, 120_000], [2_000_000, 500_000]])(
    "limits preview bitrate for a %i byte input",
    async (bytes, rate) => {
      const previews = new GridPreviews();
      const pending = previews.read("clip", file, bytes, new AbortController().signal);
      await vi.waitFor(() => expect(encoders).toHaveLength(1));
      const args = spawn.mock.calls[0][1] as string[];
      expect(args[args.indexOf("-maxrate") + 1]).toBe(String(rate));
      expect(args[args.indexOf("-bufsize") + 1]).toBe(String(rate / 2));
      encoders[0].finish("grid");
      await pending;
    },
  );

  it("bounds work and discards a cancelled seek without starting FFmpeg", async () => {
    const previews = new GridPreviews();
    const viewers = Array.from({ length: 19 }, () => new AbortController());
    const pending = Promise.allSettled(viewers.map(({ signal }, index) => previews.read(String(index), file, 500_000, signal)));
    await vi.waitFor(() => expect(encoders).toHaveLength(3));
    for (const controller of viewers.slice(3)) controller.abort();
    for (const encoder of encoders) encoder.finish("grid");
    const results = await pending;
    expect(encoders).toHaveLength(3);
    expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(3);
    expect(results.at(-1)).toMatchObject({ status: "rejected", reason: { message: expect.stringContaining("busy") } });
  });

  it("gives a visible frame priority over speculative conversions waiting in the queue", async () => {
    const previews = new GridPreviews();
    const signal = new AbortController().signal;
    const requests = Array.from({ length: 5 }, (_, i) =>
      previews.read(String(i), { fd: file.fd + i } as FileHandle, 500_000, signal, i === 3));
    await vi.waitFor(() => expect(encoders).toHaveLength(3));
    encoders[0].finish("visible");
    await vi.waitFor(() => expect(encoders).toHaveLength(4));
    expect(spawn.mock.calls[3][2].stdio[0]).toBe(file.fd + 4);
    encoders[1].finish("visible");
    await vi.waitFor(() => expect(encoders).toHaveLength(5));
    expect(spawn.mock.calls[4][2].stdio[0]).toBe(file.fd + 3);
    for (const encoder of encoders.slice(2)) encoder.finish("grid");
    await Promise.all(requests);
  });

  it("retains recently requested fragments within the byte budget", async () => {
    const previews = new GridPreviews(6);
    const signal = new AbortController().signal;
    const load = async (name: string) => {
      const count = encoders.length;
      const read = previews.read(name, file, 500_000, signal);
      await vi.waitFor(() => expect(encoders).toHaveLength(count + 1));
      encoders[count].finish(name);
      expect((await read).data).toEqual(Buffer.from(name));
    };
    const cached = { data: Buffer.from("one"), timing: "grid-cache" };
    await load("one");
    await load("two");
    expect(await previews.read("one", file, 500_000, signal)).toEqual(cached);
    await load("new");
    expect(await previews.read("one", file, 500_000, signal)).toEqual(cached);
    await load("two");
    expect(encoders).toHaveLength(4);
  });

  it("skips the next fragment when a full grid is already queued", async () => {
    const previews = new GridPreviews();
    const { open } = localFiles();
    const viewer = new AbortController();
    const requests = Promise.allSettled(Array.from({ length: 9 }, (_, i) =>
      previews.read(String(i), file, 500_000, viewer.signal)));
    await vi.waitFor(() => expect(encoders).toHaveLength(3));
    await previews.prepareNext("chunk_0123456789abcdef_000.ts", open, viewer.signal);
    expect(open).not.toHaveBeenCalled();
    viewer.abort();
    await requests;
    expect(encoders).toHaveLength(3);
  });

  it("prepares only the next local fragment and shares it with the viewer", async () => {
    const previews = new GridPreviews();
    const signal = new AbortController().signal;
    const chunk = (n: string) => `chunk_0123456789abcdef_${n}.ts`;
    const { open, close } = localFiles();
    const first = previews.prepareNext(chunk("998"), open, signal);
    await vi.waitFor(() => expect(encoders).toHaveLength(1));
    expect(open).toHaveBeenCalledExactlyOnceWith(chunk("999"));
    // No competing viewer or duplicate hint can occupy the spare slot.
    await previews.prepareNext(chunk("001"), open, signal);
    await previews.prepareNext(chunk("998"), open, signal);
    const visible = previews.read(chunk("999"), file, 2_000_000, signal);
    const following = previews.prepareNext(chunk("999"), open, signal);
    await vi.waitFor(() => expect(encoders).toHaveLength(2));
    await previews.prepareNext(chunk("1000"), open, signal);
    expect(open).toHaveBeenCalledTimes(2);
    expect(open).toHaveBeenLastCalledWith(chunk("1000"));
    encoders[0].finish("first");
    encoders[1].finish("following");
    await Promise.all([first, following]);
    expect((await visible).timing).toBe("grid-join");
    expect(close).toHaveBeenCalledTimes(2);
    await previews.prepareNext(chunk("998"), open, signal);
    expect((await previews.read(chunk("1000"), file, 2_000_000, signal)).timing).toBe("grid-cache");
    expect(open).toHaveBeenCalledTimes(2);
  });

  it("abandons a disconnected hint and closes its file even after a failed conversion", async () => {
    const previews = new GridPreviews();
    const controller = new AbortController();
    const { open, close } = localFiles();
    const chunk = "chunk_0123456789abcdef_008.ts";
    await previews.prepareNext("../" + chunk, open, controller.signal);
    expect(open).not.toHaveBeenCalled();
    const result = previews.prepareNext(chunk, open, controller.signal);
    await vi.waitFor(() => expect(encoders).toHaveLength(1));
    controller.abort();
    await result;
    expect(encoders[0].kill).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledOnce();
    const retry = previews.prepareNext(chunk, open, new AbortController().signal);
    await vi.waitFor(() => expect(encoders).toHaveLength(2));
    encoders[1].finish("partial", 1);
    await retry;
    expect(close).toHaveBeenCalledTimes(2);
  });

  it("rejects failed, empty and oversized output and never caches it", async () => {
    const previews = new GridPreviews();
    for (const [text, code] of [["partial", 1], ["", 0], ["x".repeat(4 * 1024 * 1024 + 1), 0]] as const) {
      const count = encoders.length;
      const read = previews.read("repeated", file, 500_000, new AbortController().signal);
      await vi.waitFor(() => expect(encoders).toHaveLength(count + 1));
      encoders[count].finish(text, code);
      await expect(read).rejects.toThrow("Cannot encode");
    }
    expect(encoders[2].kill).toHaveBeenCalledOnce();
  });
});
