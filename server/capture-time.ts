import { createHash, randomUUID } from "node:crypto";
import { mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import path from "node:path";
import type { DriveFileSource } from "./gdrive-lite.js";
import { sourceIdentity } from "./source-identity.js";

// Small windows avoid downloading video data while following MP4 box headers.
// The total budget bounds remote IO even for a malformed chain of boxes.
const HEADER_CONFIG = { windowBytes: 4096, tailBytes: 48 * 1024, maximumReadBytes: 64 * 1024 } as const;
const MP4_EPOCH_MS = Date.UTC(1904, 0, 1);

type ReadRange = (source: DriveFileSource, start: number, end: number) => Promise<Buffer>;
type ReadOptions = { readRange?: ReadRange; preferTail?: boolean };

// The same camera usually produces similarly sized, trailing movie boxes.
// Learn where to look, never what time to return. Stop probing when the
// layout changes or the extra request would cost more than it saves.
class MovieLocations {
  private readonly recent: number[] = [];

  get learning(): boolean {
    return this.recent.length < 4;
  }

  observe(bytesFromEnd: number): void {
    const band = Math.ceil(bytesFromEnd / HEADER_CONFIG.windowBytes) * HEADER_CONFIG.windowBytes;
    this.recent.push(band);
    if (this.recent.length > 64) this.recent.shift();
  }

  predict(): number | undefined {
    if (this.learning) return;
    const counts = new Map<number, number>();
    for (const band of this.recent) {
      if (band === 0) continue;
      const count = (counts.get(band) ?? 0) + 1;
      if (count > this.recent.length / 2) return band;
      counts.set(band, count);
    }
  }
}

export class CaptureTimeReader {
  private readonly pending = new Map<string, Promise<number>>();
  private readonly locations = new MovieLocations();

  constructor(private readonly readRange: ReadRange, private readonly cacheDirectory: string) {}

  get learning(): boolean {
    return this.locations.learning;
  }

  async read(source: DriveFileSource, options: ReadOptions = {}): Promise<number> {
    if (!source.id || !Number.isSafeInteger(source.sizeBytes) || source.sizeBytes! < 8) {
      throw new Error(`Cannot read capture time for ${source.name}: missing valid source ID or size`);
    }
    if (!source.modifiedTime || !Number.isFinite(Date.parse(source.modifiedTime))) {
      throw new Error(`Cannot read capture time for ${source.name}: missing valid source revision`);
    }
    const key = createHash("sha256").update(sourceIdentity(source)).digest("hex");
    const existing = this.pending.get(key);
    if (existing) return existing;
    const promise = this.readCached(source, key, options).catch((cause: unknown) => {
      throw new Error(`Cannot read capture time for ${source.name}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    }).finally(() => this.pending.delete(key));
    this.pending.set(key, promise);
    return promise;
  }

  private async readCached(source: DriveFileSource, key: string, { readRange = this.readRange, preferTail = false }: ReadOptions): Promise<number> {
    const file = path.join(this.cacheDirectory, `${key}.json`);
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
    const captureTimeMs = await readMovieCreationTime(source, readRange, this.locations, preferTail);
    await mkdir(this.cacheDirectory, { recursive: true });
    const temporary = `${file}.${randomUUID()}.tmp`;
    await writeFile(temporary, JSON.stringify(captureTimeMs));
    await rename(temporary, file);
    return captureTimeMs;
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
  const wide = preferTail && size >= 1024 * 1024;
  const fromEnd = locations.predict() ?? (wide && locations.learning ? HEADER_CONFIG.tailBytes : undefined);
  if (fromEnd && size > fromEnd + HEADER_CONFIG.windowBytes) {
    const length = wide ? Math.min(fromEnd, HEADER_CONFIG.tailBytes) : HEADER_CONFIG.windowBytes;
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
