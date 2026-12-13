import { once } from "node:events";
import { HTTPException } from "hono/http-exception";
import type { DriveFileSource, GDriveLiteClient } from "./gdrive-lite.js";
import { LruCache } from "./lru-cache.js";
import { SharedDownload } from "./in-flight.js";
import { collectTelemetry } from "./playback-telemetry.js";
import { extractTelemetryFromBuffer, type TelemetryData, type TelemetryPackets } from "./sei.js";
import { hasSourceRevision } from "./source-identity.js";
import { timeDrive } from "./server-timing.js";
import { readVideo, MAX_TELEMETRY_BYTES } from "./video-read.js";
import { WorkPool } from "../src/workPool.js";

type Result = (TelemetryData & { hasSei: true }) | { hasSei: false };
type Entry = { packets: TelemetryPackets } | Result;

/** A single budget covers compressed messages from playback, decoded
 * frames and verified absences. Each key is an exact camera revision. */
export class DrivingData {
  private readonly cache = new LruCache<Entry>(24, 65_536,
    (entry) => "packets" in entry ? entry.packets.count : entry.hasSei ? entry.frames.length : 0);
  private readonly pending = new SharedDownload<Result>();
  private readonly collecting = new Map<string, AbortSignal>();
  private readonly readers = new WorkPool(2, 6);

  constructor(private readonly drive: Pick<GDriveLiteClient, "streamSource" | "fetchSource">) {}

  observe(key: string, size: number) {
    if (size > MAX_TELEMETRY_BYTES || this.cache.peek(key)) return;
    return (prefix: Buffer, trailer: Buffer, closed: AbortSignal) => {
      const complete = new AbortController();
      const collect = collectTelemetry(size, (packets) => {
        if (!this.cache.peek(key) && !closed.aborted) this.cache.set(key, { packets });
        complete.abort();
      });
      // Only wait on playback once both ends have arrived and we know
      // the index is usable. Closing a partial stream releases waiters.
      const feed = collect(prefix, trailer);
      const done = AbortSignal.any([closed, complete.signal]);
      if (!done.aborted) {
        this.collecting.set(key, done);
        done.addEventListener("abort", () => {
          if (this.collecting.get(key) === done) this.collecting.delete(key);
        }, { once: true });
      }
      return (chunk: Uint8Array) => {
        try {
          feed(chunk);
        } catch (error) {
          complete.abort();
          throw error;
        }
      };
    };
  }

  private async download(source: DriveFileSource, signal: AbortSignal) {
    const endRead = timeDrive("movie-read");
    try {
      const response = await this.drive.fetchSource(source, signal);
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`Cannot read video for vehicle data: HTTP ${response.status}`);
      }
      return await readVideo(response);
    } finally {
      endRead?.();
    }
  }

  async read(source: DriveFileSource, signal: AbortSignal, refresh = false): Promise<Result> {
    if (source.sizeBytes && source.sizeBytes > MAX_TELEMETRY_BYTES) {
      throw new HTTPException(413, { message: "Video exceeds the driving data size limit" });
    }
    const { identity } = this.drive.streamSource(source);
    const reusable = hasSourceRevision(source);
    const collecting = this.collecting.get(identity);
    if (!refresh && collecting && !collecting.aborted && !this.cache.peek(identity)) {
      // Don't duplicate a nearly finished movie. A slow stream must
      // still allow a separate, bounded read of the original.
      const deadline = AbortSignal.any([signal, AbortSignal.timeout(2500)]);
      await once(collecting, "abort", { signal: deadline }).catch(() => signal.throwIfAborted());
    }
    const cached = refresh || !reusable ? undefined : this.cache.get(identity);
    if (cached && "hasSei" in cached) return cached;
    const key = (cached ? "packets/" : "source/") + identity;
    return this.pending.run(key, signal, async (interested) => {
      const release = await this.readers.acquire({ signal: interested });
      if (!release) throw new HTTPException(503, { message: "Driving data is busy. Retry shortly." });
      try {
        interested.throwIfAborted();
        const data = cached ? await cached.packets.decode()
          : await extractTelemetryFromBuffer(await this.download(source, interested));
        const result: Result = data
          ? { hasSei: true, frameTimesMs: data.frameTimesMs, frames: data.frames }
          : { hasSei: false };
        if (reusable && (!cached || this.cache.peek(identity) === cached)) this.cache.set(identity, result);
        return result;
      } catch (error) {
        if (cached && this.cache.peek(identity) === cached) this.cache.delete(identity);
        throw error;
      } finally {
        release();
      }
    });
  }
}
