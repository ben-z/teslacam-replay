import { ArchiveIssue } from "../src/archiveIssue.js";
import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DriveFileSource } from "./gdrive-lite.js";
import { sourceIdentity } from "./source-identity.js";
import { InFlight } from "./in-flight.js";
import { countHeaderRange } from "./server-timing.js";
import type { ClockHandoff } from "./clock-handoff.js";

// Small windows avoid downloading video data while following MP4 box headers.
// The total budget bounds remote IO even for a malformed chain of boxes.
const HEADER_CONFIG = {
  windowBytes: 4096, tailBytes: 48 * 1024, maximumReadBytes: 64 * 1024,
  minimumTailSize: 1024 * 1024, sampleSize: 8, tailSampleSize: 24,
} as const;
const MP4_EPOCH_MS = Date.UTC(1904, 0, 1);

type ReadRange = (source: DriveFileSource, start: number, end: number) => Promise<Buffer>;
type ReadOptions = { readRange?: ReadRange; preferTail?: boolean; bulk?: boolean; cachedOnly?: boolean };

// The same camera usually produces similarly sized, trailing movie boxes.
// Learn where to look, never what time to return. Stop probing when the
// layout changes or the extra request would cost more than it saves.
class MovieLocations {
  private readonly recent: number[] = [];

  get learning(): boolean {
    return this.recent.length < 4;
  }

  observe(bytesFromEnd: number): void {
    this.recent.push(bytesFromEnd);
    if (this.recent.length > 64) this.recent.shift();
  }

  predict(wide: boolean): number | undefined {
    if (this.learning) return wide ? HEADER_CONFIG.tailBytes : undefined;
    // Center the probe on the densest cluster, even if it straddles a
    // block boundary. Reserve space through the version 1 track header.
    const width = HEADER_CONFIG.windowBytes - (8 + 120 + 8);
    const offsets = this.recent.filter((n) => n > 0).sort((a, b) => a - b);
    // Event folders mix partial minutes and different encoder layouts. A
    // short trailer in one folder must not narrow the next folder's read.
    if (wide && offsets.length && offsets.at(-1)! <= HEADER_CONFIG.tailBytes) return HEADER_CONFIG.tailBytes;
    let result, best = this.recent.length / 2;
    for (let left = 0, right = 0; right < offsets.length; right++) {
      while (offsets[right] - offsets[left] > width) left++;
      const count = right - left + 1;
      if (count <= best) continue;
      best = count;
      result = Math.max(HEADER_CONFIG.windowBytes, Math.floor((offsets[left] + offsets[right] + width) / 2));
    }
    return wide && offsets.length ? Math.max(result ?? 0, HEADER_CONFIG.tailBytes) : result;
  }
}

export class CaptureTimeReader {
  private readonly pending = new InFlight<number>();
  private readonly locations = new MovieLocations();
  // A Saved/Sentry folder can complete dozens of wide probes just as a
  // Recent page starts. Different layouts must not steer a whole page of
  // narrow probes away from its own sample.
  private readonly bulkLocations = new MovieLocations();
  private readonly samples = new Set<Promise<number>>();

  constructor(private readonly readRange: ReadRange, private readonly cache: string | ClockHandoff) {}

  async read(source: DriveFileSource, options: ReadOptions = {}): Promise<number> {
    if (!source.id || !Number.isSafeInteger(source.sizeBytes) || source.sizeBytes! < 8) {
      throw new ArchiveIssue("empty", `Cannot read capture time for ${source.name}: missing valid source ID or size`);
    }
    if (!source.modifiedTime || !Number.isFinite(Date.parse(source.modifiedTime))) {
      throw new ArchiveIssue("movie", `Cannot read capture time for ${source.name}: missing valid source revision`);
    }
    const revision = createHash("sha256").update(sourceIdentity(source)).digest();
    // Deployment previews may only use verified, in-memory clocks. Do not
    // join a live range request or publish this miss to other readers.
    if (options.cachedOnly) {
      const hit = typeof this.cache === "string" ? undefined : this.cache.get(revision);
      if (hit === undefined) throw new Error("Capture time unavailable for preview");
      return hit;
    }
    const key = revision.toString("hex");
    return this.pending.run(key, async () => {
      if (typeof this.cache === "string") return this.readCached(source, path.join(this.cache, `${key}.json`), options);
      const hit = this.cache.get(revision);
      if (hit !== undefined) return hit;
      const time = await this.readRemote(source, options);
      this.cache.set(revision, time);
      return time;
    }).catch((cause: unknown) => {
      const kind = cause instanceof ArchiveIssue ? cause.kind : "movie";
      const detail = `Cannot read capture time for ${source.name}: ${cause instanceof Error ? cause.message : String(cause)}`;
      throw new ArchiveIssue(kind, detail, cause instanceof ArchiveIssue ? cause.upstream : undefined, { cause });
    });
  }

  private async readCached(source: DriveFileSource, file: string, options: ReadOptions): Promise<number> {
    try {
      let parsed: unknown;
      const text = await readFile(file, "utf8");
      try { parsed = JSON.parse(text); } catch { parsed = null; }
      if (typeof parsed !== "number" || !Number.isSafeInteger(parsed) || !Number.isFinite(new Date(parsed).getTime())) {
        // Surface corruption on this check, then let Retry repair just this
        // derived entry with a fresh header read.
        await unlink(file);
        throw new Error("Invalid cached MP4 capture time");
      }
      return parsed;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    const captureTimeMs = await this.readRemote(source, options);
    await mkdir(path.dirname(file), { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(captureTimeMs));
    await rename(temporary, file);
    return captureTimeMs;
  }

  private async readRemote(source: DriveFileSource, { readRange = this.readRange, preferTail = false, bulk }: ReadOptions) {
    const locations = bulk ? this.bulkLocations : this.locations;
    // Only actual cache misses teach us the layout. Share a small sample
    // across pages and days and let the rest start as soon as it is useful.
    // An interactive recording never waits on a bulk scan.
    if (bulk && source.sizeBytes! > HEADER_CONFIG.windowBytes) {
      // Let a small burst of new minutes finish in one round trip. A
      // large movie can supply its entire trailer in one probe. For short
      // files that start with a box walk, limit speculative extra reads.
      const limit = source.sizeBytes! >= HEADER_CONFIG.minimumTailSize ? HEADER_CONFIG.tailSampleSize : HEADER_CONFIG.sampleSize;
      while (locations.learning && this.samples.size >= limit) {
        // A sample error belongs to that file and its caller.
        await Promise.race(this.samples).catch(() => {});
      }
      if (locations.learning) {
        const sample = readMovieCreationTime(source, readRange, locations, true);
        this.samples.add(sample);
        try { return await sample; } finally { this.samples.delete(sample); }
      }
    }
    return readMovieCreationTime(source, readRange, locations, preferTail);
  }
}

function creationTime(seconds: number): number {
  const captureTimeMs = MP4_EPOCH_MS + seconds * 1000;
  if (seconds === 0 || !Number.isSafeInteger(captureTimeMs) || !Number.isFinite(new Date(captureTimeMs).getTime())) {
    throw new Error("MP4 has no valid creation time");
  }
  return captureTimeMs;
}

// Require a complete, standard mvhd as the first child of a moov ending
// exactly at EOF and followed by a track within that movie. Anything else
// goes through the full box walk, including fast-start and extended boxes.
function trailingMovie(window: Buffer, fromEnd: number): { time: number; bytesFromEnd: number } | undefined {
  const marker = window.indexOf("moov", 4);
  const start = marker - 4;
  if (start < 0 || start + 8 + 108 + 8 > window.length) return;
  const movieLength = window.readUInt32BE(start);
  if (movieLength !== fromEnd - start || window.toString("latin1", start + 12, start + 16) !== "mvhd") return;
  const version = window[start + 16];
  if (version !== 0 && version !== 1) return;
  const headerLength = version === 0 ? 108 : 120;
  const track = start + 8 + headerLength;
  if (track + 8 > window.length || window.readUInt32BE(start + 8) !== headerLength
    || window.toString("latin1", track + 4, track + 8) !== "trak") return;
  const trackLength = window.readUInt32BE(track);
  if (trackLength < 8 || trackLength > movieLength - 8 - headerLength) return;
  const seconds = version === 0 ? window.readUInt32BE(start + 20) : Number(window.readBigUInt64BE(start + 20));
  // A plausible signature may also be payload bytes. Let the regular box
  // walk handle an invalid timestamp before deciding the file is malformed.
  try { return { time: creationTime(seconds), bytesFromEnd: movieLength }; } catch { return undefined; }
}

async function readMovieCreationTime(
  source: DriveFileSource, readRange: ReadRange, locations: MovieLocations, preferTail: boolean,
): Promise<number> {
  const size = source.sizeBytes!;
  let windowStart = 0;
  let window: Buffer = Buffer.alloc(0);
  let readBytes = 0;

  async function bytes(offset: number, length: number, limit: number): Promise<Buffer> {
    if (offset < 0 || offset + length > limit) throw new Error("Truncated MP4 box header");
    if (offset < windowStart || offset + length > windowStart + window.length) {
      const end = Math.min(limit, offset + Math.max(length, HEADER_CONFIG.windowBytes)) - 1;
      const requested = end - offset + 1;
      if (readBytes + requested > HEADER_CONFIG.maximumReadBytes) throw new Error("MP4 headers exceed the capture-time read budget");
      countHeaderRange(requested, readBytes === 0);
      window = await readRange(source, offset, end);
      if (window.length !== requested) throw new Error(`Truncated MP4 range: expected ${requested} bytes, received ${window.length}`);
      windowStart = offset;
      readBytes += requested;
    }
    return window.subarray(offset - windowStart, offset - windowStart + length);
  }

  async function box(offset: number, limit: number): Promise<{ type: string; payload: number; end: number }> {
    const header = await bytes(offset, 8, limit);
    let length = header.readUInt32BE(0);
    const type = header.toString("ascii", 4, 8);
    let headerSize = 8;
    if (length === 1) {
      length = Number((await bytes(offset + 8, 8, limit)).readBigUInt64BE(0));
      headerSize = 16;
    } else if (length === 0) {
      length = limit - offset;
    }
    if (!Number.isSafeInteger(length) || length < headerSize || length > limit - offset) throw new Error(`Invalid MP4 ${type} box size`);
    return { type, payload: offset + headerSize, end: offset + length };
  }

  // Short event folders often start all their reads before a layout has
  // been learned. Trade a few more header bytes for a single round trip,
  // including short last clips with a smaller movie box. Bulk day scans
  // keep the narrow probe. Reserve at least 16 KiB for the fallback walk.
  const wide = preferTail && size >= HEADER_CONFIG.minimumTailSize;
  const fromEnd = locations.predict(wide);
  if (fromEnd && size > fromEnd + HEADER_CONFIG.windowBytes) {
    const length = wide ? HEADER_CONFIG.tailBytes : HEADER_CONFIG.windowBytes;
    const probe = await bytes(size - fromEnd, length, size);
    const found = trailingMovie(probe, fromEnd);
    if (found) {
      locations.observe(found.bytesFromEnd);
      return found.time;
    }
  }

  for (let offset = 0; offset < size;) {
    const movie = await box(offset, size);
    if (movie.type === "moov") {
      for (let childOffset = movie.payload; childOffset < movie.end;) {
        const child = await box(childOffset, movie.end);
        if (child.type === "mvhd") {
          const version = (await bytes(child.payload, 1, child.end))[0];
          if (version !== 0 && version !== 1) throw new Error(`Unsupported MP4 mvhd version: ${version}`);
          if (child.end - child.payload < (version === 0 ? 100 : 112)) throw new Error("Truncated MP4 mvhd box");
          const creation = await bytes(child.payload + 4, version === 0 ? 4 : 8, child.end);
          const seconds = version === 0 ? creation.readUInt32BE(0) : Number(creation.readBigUInt64BE(0));
          const result = creationTime(seconds);
          if (size > HEADER_CONFIG.windowBytes) {
            const trailing = movie.end === size && offset >= HEADER_CONFIG.windowBytes && windowStart === offset
              && trailingMovie(window, size - offset)?.time === result;
            locations.observe(trailing ? size - offset : 0);
          }
          return result;
        }
        childOffset = child.end;
      }
      throw new Error("MP4 has no mvhd creation time");
    }
    offset = movie.end;
  }
  throw new Error("MP4 has no mvhd creation time");
}
