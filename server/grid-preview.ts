import { spawn } from "node:child_process";
import { once } from "node:events";
import type { FileHandle } from "node:fs/promises";
import { SharedDownload } from "./in-flight.js";
import { LruCache } from "./lru-cache.js";
import { ALL_CAMERAS, HLS_CHUNK_NAME } from "../src/types.js";
import { WorkPool } from "../src/workPool.js";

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
    // MPEG-TS clocks run at 90 kHz. Keep the first frame and take at
    // most 18 per second (5,000 ticks apart on the sampling clock).
    // Re-timing the first picture can put a paused seek in a gap after
    // audio begins, especially with B-frames or a low input frame rate.
    "-vf", "select='gte(pts-start_pts,selected_n*5000)',scale='min(512,iw)':-2:flags=fast_bilinear",
    "-fps_mode:v", "passthrough", "-enc_time_base:v", "1:90000",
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
  private readonly ahead = new Set<string>();
  private readonly encoders = new WorkPool(3, 15);
  private readonly recent: LruCache<Buffer<ArrayBuffer>>;

  constructor(budget = 64 * 1024 * 1024) {
    this.recent = new LruCache(Infinity, budget, (bytes) => bytes.length);
  }

  // At 2×, a large Front fragment can take the entire half-second
  // available for delivery. Start one more local conversion while the
  // browser waits. Only advance when it asks for the one we started.
  async prepareNext(chunk: string, open: (name: string) => Promise<FileHandle>, signal: AbortSignal) {
    // Skip optional work when a full grid is already waiting.
    if (signal.aborted || this.encoders.waiting >= ALL_CAMERAS.length) return;
    if (this.ahead.size > 1 || (this.ahead.size === 1 && !this.ahead.has(chunk))) return;
    const next = chunk.replace(/_(\d{3,6})\.ts$/, (_, n) => "_" + String(Number(n) + 1).padStart(3, "0") + ".ts");
    if (next === chunk || !HLS_CHUNK_NAME.test(next) || this.recent.peek(next)) return;
    this.ahead.add(next);
    try {
      // Never repair a missing neighbor. Only real requests may use Drive.
      const file = await open(next);
      try {
        const stat = await file.stat();
        if (stat.isFile()) {
          await this.read(next, file, stat.size, AbortSignal.any([signal, AbortSignal.timeout(2_300)]));
        }
      } finally {
        await file.close();
      }
    } catch {
      // A seek, unfinished playlist or busy worker must not affect playback.
    } finally {
      this.ahead.delete(next);
    }
  }

  async read(name: string, file: FileHandle, sourceBytes: number, signal: AbortSignal, background = false) {
    const cached = this.recent.get(name);
    if (cached) return { data: cached, timing: "grid-cache" };
    // Each viewer has its own measurement. Only the one starting the
    // shared conversion gets charged for its queue and encoder time.
    let timing = "grid-join";
    const data = await this.pending.run(name, signal, async (interested) => {
      const start = performance.now();
      const release = await this.encoders.acquire({ signal: interested, priority: background ? 1 : 0 });
      if (!release) throw new Error("Grid preview workers are busy");
      try {
        const ready = performance.now();
        const bytes = await encode(file, sourceBytes, interested);
        interested.throwIfAborted();
        const queue = (ready - start).toFixed(1);
        const encodeTime = (performance.now() - ready).toFixed(1);
        timing = `grid-queue;dur=${queue}, grid-encode;dur=${encodeTime}`;
        this.recent.set(name, bytes);
        return bytes;
      } finally {
        release();
      }
    });
    return { data, timing };
  }
}
