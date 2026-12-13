import { spawn } from "node:child_process";
import { once } from "node:events";
import type { FileHandle } from "node:fs/promises";
import { SharedDownload } from "./in-flight.js";
import { WorkPool } from "./work-pool.js";

const MAX_SEGMENT_BYTES = 4 * 1024 * 1024;

/** Encode only the requested local fragment. Keeping the original timestamps
 * lets a seek start at any keyframe without converting the preceding minute.
 * The input is an open descriptor for our own remuxed MPEG-TS output. */
async function encode(file: FileHandle, sourceBytes: number, signal: AbortSignal) {
  signal.throwIfAborted();
  // Our target fragment is one second. Use roughly a quarter of that
  // bitrate for small inputs so reducing resolution doesn't inflate them.
  // Allow for the first keyframe, TS overhead and any copied audio.
  const rate = Math.min(500_000, Math.max(96_000, sourceBytes * 2));
  const child = spawn("ffmpeg", [
    "-nostdin", "-loglevel", "error", "-copyts", "-threads", "1",
    "-skip_frame", "noref", "-skip_loop_filter", "all", "-flags2", "+fast",
    "-f", "mpegts", "-protocol_whitelist", "pipe", "-i", "pipe:0",
    "-map", "0:v:0", "-map", "0:a:0?", "-filter_threads", "1",
    "-vf", "fps=18,scale='min(512,iw)':-2:flags=fast_bilinear",
    "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
    "-crf", "25", "-maxrate", String(rate), "-bufsize", String(rate / 2),
    "-bf", "0", "-threads", "1", "-c:a", "copy",
    "-muxdelay", "0", "-muxpreload", "0", "-f", "mpegts", "pipe:1",
  ], { stdio: [file.fd, "pipe", "ignore"], timeout: 15_000, killSignal: "SIGKILL" });
  const stop = () => child.kill("SIGKILL");
  signal.addEventListener("abort", stop, { once: true });
  try {
    const chunks: Buffer[] = [];
    let size = 0;
    child.stdout!.on("error", stop);
    child.stdout!.on("data", (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_SEGMENT_BYTES) stop();
      else chunks.push(chunk);
    });
    const [code] = await once(child, "close");
    signal.throwIfAborted();
    if (code !== 0 || !size || size > MAX_SEGMENT_BYTES) throw new Error("Cannot encode grid preview");
    return Buffer.concat(chunks, size);
  } finally {
    signal.removeEventListener("abort", stop);
  }
}

/** A short rewind cache shared by viewers. Chunk names include the source
 * revision. No preview files or extra Drive downloads are needed. */
export class GridPreviews {
  private readonly pending = new SharedDownload<Buffer<ArrayBuffer>>();
  private readonly encoders = new WorkPool(3, 15);
  private readonly recent = new Map<string, Buffer<ArrayBuffer>>();
  private bytes = 0;

  constructor(private readonly budget = 64 * 1024 * 1024) {}

  async read(name: string, file: FileHandle, sourceBytes: number, signal: AbortSignal, background = false) {
    const cached = this.recent.get(name);
    if (cached) {
      this.recent.delete(name);
      this.recent.set(name, cached);
      return cached;
    }
    return this.pending.run(name, signal, async (interested) => {
      const release = await this.encoders.acquire({ signal: interested, background });
      if (!release) throw new Error("Grid preview workers are busy");
      try {
        const bytes = await encode(file, sourceBytes, interested);
        interested.throwIfAborted();
        this.recent.set(name, bytes);
        this.bytes += bytes.length;
        while (this.bytes > this.budget && this.recent.size) {
          const [key, oldest] = this.recent.entries().next().value!;
          this.recent.delete(key);
          this.bytes -= oldest.length;
        }
        return bytes;
      } finally {
        release();
      }
    });
  }
}
