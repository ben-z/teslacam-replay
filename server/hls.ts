import { execFile, spawn, type ChildProcess } from "child_process";
import { createHash } from "crypto";
import { watch, type FSWatcher } from "fs";
import { mkdir, readFile, writeFile, rename, rm, lstat } from "fs/promises";
import path from "path";
import { promisify } from "util";
import { HLS_CACHE_DIR } from "./paths.js";
import { openMovieStream, type Movie } from "./movie-stream.js";
import { WorkPool } from "../src/workPool.js";
import { HlsCache } from "./hls-cache.js";
import { HLS_CACHE_VERSION, HLS_CHUNK_NAME } from "../src/types.js";

const execFileAsync = promisify(execFile);
const HLS_CONFIG = {
  segmentDurationSeconds: 1,
  seekBufferSeconds: 3,
  seekBufferWaitMs: 25,
  processTimeoutMs: 120_000,
  encoderDetectionTimeoutMs: 5_000,
};

// Re-encoding and scaling are optional; an empty bitrate preserves source video.
const HLS_BITRATE = process.env.HLS_BITRATE || "";
const HLS_WIDTH = process.env.HLS_WIDTH || "";
if (HLS_BITRATE && !/^[1-9]\d*(?:\.\d+)?[kKmM]?$/.test(HLS_BITRATE)) {
  throw new Error("HLS_BITRATE must be a positive bitrate such as 4M");
}
if (HLS_WIDTH && !/^[1-9]\d*$/.test(HLS_WIDTH)) throw new Error("HLS_WIDTH must be a positive integer");

async function detectEncoder(): Promise<string | null> {
  if (!HLS_BITRATE) return null;
  const { stdout } = await execFileAsync("ffmpeg", ["-encoders"], {
    timeout: HLS_CONFIG.encoderDetectionTimeoutMs,
  });
  if (stdout.includes("h264_videotoolbox")) return "h264_videotoolbox";
  if (stdout.includes("libx264")) return "libx264";
  throw new Error("ffmpeg has no supported H.264 encoder");
}

const hlsEncoder = await detectEncoder();
const HLS_ENCODING_LABEL = HLS_BITRATE
  ? `${HLS_BITRATE}${HLS_WIDTH ? `_${HLS_WIDTH}` : ""}`
  : "copy";
const encodingRoot = path.join(HLS_CACHE_DIR, `v${HLS_CACHE_VERSION}`, HLS_ENCODING_LABEL);
const cacheBytes = Number(process.env.HLS_CACHE_MAX_MIB || 8192) * 1024 * 1024;
if (!Number.isSafeInteger(cacheBytes) || cacheBytes <= 0) throw new Error("HLS_CACHE_MAX_MIB must be a positive cache size");
const cache = new HlsCache(cacheBytes);
void cache.restore(encodingRoot).catch(() => console.warn("Could not index the existing HLS cache"));

export function touchHlsCache(dir: string) {
  cache.touch(dir);
}

export function hlsCacheDir(
  type: string,
  eventId: string,
  segment: string,
  camera: string
): string {
  return path.join(encodingRoot, type, eventId, segment, camera);
}

export function hlsManifestPath(
  type: string,
  eventId: string,
  segment: string,
  camera: string
): string {
  return path.join(hlsCacheDir(type, eventId, segment, camera), "stream.m3u8");
}

function codecArgs(): string[] {
  if (!hlsEncoder) return ["-c", "copy"];
  const scale = HLS_WIDTH ? ["-vf", `scale=${HLS_WIDTH}:-2`] : [];
  const preset = hlsEncoder === "libx264" ? ["-preset", "fast"] : [];
  // The HLS muxer can only split on keyframes. Encoder defaults can
  // otherwise keep several seconds in the first fragment, even at 1s HLS.
  return [
    ...scale, "-c:v", hlsEncoder, ...preset, "-b:v", HLS_BITRATE,
    "-force_key_frames", `expr:gte(t,n_forced*${HLS_CONFIG.segmentDurationSeconds})`,
    "-c:a", "aac", "-b:a", "64k",
  ];
}

export interface HlsSource extends Movie {
  identity: string;
}

// FFmpeg publishes an EVENT playlist as chunks are written. A player seeking
// further than its current end would otherwise start at the temporary live edge.
// A client holding a playlist across a cache eviction needs the exact
// fragment. Keyframes can be unevenly spaced, so its number isn't a time.
type Target = number | string;

class HlsJob {
  private published = 0;
  private manifest = "";
  private waiting = new Map<Target, { ready: Promise<boolean>; resolve: (ok: boolean) => void; timer?: NodeJS.Timeout }>();
  private failed = false;

  constructor(readonly sourceHash: string) {}

  private covers(target: Target) {
    if (typeof target === "number") return this.published > target;
    return this.published === Infinity || this.manifest.includes(`\n${target}\n`);
  }

  waitFor(position: Target): Promise<boolean> {
    if (this.failed) return Promise.resolve(false);
    // Round up to share promises between nearby requests. Positions well
    // beyond a minute clip (e.g. a recording gap) need its final duration.
    const target = typeof position === "string" ? position : position > 600 ? Number.MAX_VALUE : Math.ceil(position);
    let entry = this.waiting.get(target);
    if (!entry) {
      if (this.covers(position)) return Promise.resolve(true);
      let resolve!: (ok: boolean) => void;
      const ready = new Promise<boolean>((done) => { resolve = done; });
      entry = { ready, resolve };
      this.waiting.set(target, entry);
    }
    return entry.ready;
  }

  advance(seconds: number, manifest = "") {
    if (this.failed || this.published >= seconds) return;
    this.published = seconds;
    this.manifest = manifest;
    for (const [target, entry] of this.waiting) {
      if (!this.covers(target)) continue;
      // A cold seek landing on the last published chunk can run out of
      // frames at 2x before the browser polls the EVENT playlist again.
      // Include the next two seconds if FFmpeg is writing a burst of chunks.
      // Limit the extra wait on slow sources and skip it on ordinary opens.
      if (typeof target === "number" && target > 0 && seconds < target + HLS_CONFIG.seekBufferSeconds) {
        entry.timer ??= setTimeout(() => {
          entry.resolve(true);
          this.waiting.delete(target);
        }, HLS_CONFIG.seekBufferWaitMs);
        continue;
      }
      clearTimeout(entry.timer);
      entry.resolve(true);
      this.waiting.delete(target);
    }
  }

  fail() {
    this.failed = true;
    for (const entry of this.waiting.values()) {
      clearTimeout(entry.timer);
      entry.resolve(false);
    }
    this.waiting.clear();
  }
}

const activeJobs = new Map<string, HlsJob>();
// Allow a full grid and two additional conversions. Requests for the same
// file share a job; validated caches do not need an encoder slot.
const encoders = new WorkPool(8, 16);

function isMissing(error: unknown): boolean {
  return error instanceof Error && "code" in error && error.code === "ENOENT";
}

interface HlsChunk {
  name: string;
  size: number;
}

// Only the local MPEG-TS media playlist emitted by our ffmpeg command is supported.
function completedChunkNames(manifest: string, sourceHash: string): string[] | null {
  const lines = manifest.trimEnd().split(/\r?\n/);
  if (lines.shift() !== "#EXTM3U" || lines.pop() !== "#EXT-X-ENDLIST") return null;
  const names: string[] = [];
  const filename = new RegExp(`^chunk_${sourceHash}_\\d{3,}\\.ts$`);
  let needsUri = false;
  for (const line of lines) {
    if (needsUri) {
      if (!filename.test(line) || names.includes(line)) return null;
      names.push(line);
      needsUri = false;
    } else if (line.startsWith("#EXTINF:")) {
      const duration = /^#EXTINF:([0-9]+(?:\.[0-9]+)?),$/.exec(line);
      if (!duration || !Number.isFinite(Number(duration[1])) || Number(duration[1]) <= 0) return null;
      needsUri = true;
    } else if (!/^#EXT-X-(?:VERSION|TARGETDURATION|MEDIA-SEQUENCE):\d+$/.test(line)
      && line !== "#EXT-X-PLAYLIST-TYPE:EVENT") {
      return null;
    }
  }
  return names.length > 0 && !needsUri ? names : null;
}

async function chunkReceipt(cacheDir: string, names: string[]): Promise<HlsChunk[] | null> {
  const chunks = await Promise.all(names.map(async (name) => {
    const file = await lstat(path.join(cacheDir, name));
    return file.isFile() && Number.isSafeInteger(file.size) && file.size > 0
      ? { name, size: file.size } : null;
  }));
  return chunks.every((chunk) => chunk !== null) ? chunks : null;
}

function registerComplete(cacheDir: string, chunks: HlsChunk[]) {
  cache.complete(cacheDir, chunks.reduce((bytes, chunk) => bytes + chunk.size, 0));
}

async function isCompleteCache(cacheDir: string, sourceHash: string): Promise<boolean> {
  try {
    const [manifest, receipt] = await Promise.all([
      readFile(path.join(cacheDir, "stream.m3u8"), "utf-8"),
      readFile(path.join(cacheDir, "source.json"), "utf-8"),
    ]);
    const source = JSON.parse(receipt) as { sourceHash?: string; chunks?: HlsChunk[] } | null;
    const names = completedChunkNames(manifest, sourceHash);
    if (source?.sourceHash !== sourceHash || !names || !Array.isArray(source.chunks)
      || source.chunks.length !== names.length) return false;
    const chunks = await chunkReceipt(cacheDir, names);
    if (!chunks || !chunks.every((chunk, index) => {
      const recorded = source.chunks![index];
      return recorded?.name === chunk.name && recorded.size === chunk.size;
    })) return false;
    registerComplete(cacheDir, chunks);
    return true;
  } catch (error) {
    if (isMissing(error) || error instanceof SyntaxError) return false;
    throw error;
  }
}

async function runSegmentation(
  source: HlsSource,
  cacheDir: string,
  job: HlsJob,
): Promise<void> {
  let release: (() => void) | null = null;
  let movie: Awaited<ReturnType<typeof openMovieStream>> | undefined;
  let watcher: FSWatcher | undefined;
  let child: ChildProcess | undefined;
  let killTimer: ReturnType<typeof setTimeout> | undefined;
  let observationError: unknown;
  let timedOut = false;
  const manifestFile = path.join(cacheDir, "stream.m3u8");

  try {
    await cache.checkout(cacheDir);
    if (await isCompleteCache(cacheDir, job.sourceHash)) {
      job.advance(Infinity);
      return;
    }
    release = await encoders.acquire();
    if (!release) {
      job.fail();
      return;
    }
    await rm(cacheDir, { recursive: true, force: true });
    await mkdir(cacheDir, { recursive: true });

    const observeManifest = () => {
      void readFile(manifestFile, "utf-8").then(
        (content) => {
          let duration = 0;
          for (const [, seconds] of content.matchAll(/^#EXTINF:(\d+(?:\.\d+)?),/gm)) {
            duration += Number(seconds);
          }
          if (Number.isFinite(duration)) job.advance(duration, content);
        },
        (error: unknown) => {
          if (isMissing(error)) return;
          observationError = error;
          job.fail();
          child?.kill("SIGKILL");
        },
      );
    };
    watcher = watch(cacheDir, (_event, filename) => {
      if (filename === "stream.m3u8") observeManifest();
    });
    watcher.on("error", (error) => {
      observationError = error;
      job.fail();
      child?.kill("SIGKILL");
    });

    movie = await openMovieStream(source);
    const args = [
      "-seekable", "1",
      "-reconnect", "1",
      "-reconnect_on_network_error", "1",
      "-reconnect_delay_max", "5",
      "-i", movie.url,
      ...codecArgs(),
      "-hls_time", String(HLS_CONFIG.segmentDurationSeconds),
      "-hls_segment_filename", path.join(cacheDir, `chunk_${job.sourceHash}_%03d.ts`),
      "-hls_playlist_type", "event",
      "-hls_list_size", "0",
      "-hls_flags", "temp_file+omit_endlist",
      "-f", "hls",
      "-v", "error",
      manifestFile,
    ];
    child = spawn("ffmpeg", args, { stdio: ["ignore", "ignore", "pipe"] });
    // Drain the pipe but never retain or log FFmpeg's URLs and headers.
    let stderr = false;
    child.stderr!.on("data", (chunk: Buffer) => { if (chunk.toString().trim()) stderr = true; });
    const exited = new Promise<number | null>((resolve, reject) => {
      child!.once("error", reject);
      child!.once("close", resolve);
    });
    killTimer = setTimeout(() => {
      timedOut = true;
      job.fail();
      child!.kill("SIGKILL");
    }, HLS_CONFIG.processTimeoutMs);
    observeManifest();

    const exitCode = await exited;
    if (observationError) throw observationError;
    if (timedOut) throw new Error(`ffmpeg exceeded ${HLS_CONFIG.processTimeoutMs}ms`);
    if (exitCode !== 0 || stderr) {
      throw new Error(`ffmpeg failed (exit ${exitCode})`);
    }
    const manifest = await readFile(manifestFile, "utf-8");
    const finalManifest = `${manifest.trimEnd()}\n#EXT-X-ENDLIST\n`;
    const names = completedChunkNames(finalManifest, job.sourceHash);
    if (!names) throw new Error("ffmpeg produced an invalid or empty HLS media playlist");
    const chunks = await chunkReceipt(cacheDir, names);
    if (!chunks) throw new Error("ffmpeg produced an empty or non-file HLS segment");
    await writeFile(path.join(cacheDir, "source.json"), JSON.stringify({ sourceHash: job.sourceHash, chunks }));
    await writeFile(`${manifestFile}.tmp`, finalManifest);
    await rename(`${manifestFile}.tmp`, manifestFile);
    registerComplete(cacheDir, chunks);
    job.advance(Infinity);
  } catch (error) {
    job.fail();
    await rm(cacheDir, { recursive: true, force: true });
    throw error;
  } finally {
    movie?.close();
    watcher?.close();
    clearTimeout(killTimer);
    release?.();
  }
}

function sourceHashFor(identity: string) {
  // Chunk URLs are immutable across builds. Keep existing stream-copy
  // URLs when re-encoding is disabled.
  const variant = [HLS_CACHE_VERSION, HLS_ENCODING_LABEL, hlsEncoder, HLS_CONFIG.segmentDurationSeconds, identity];
  if (hlsEncoder) variant.push(...codecArgs());
  return createHash("sha256").update(JSON.stringify(variant)).digest("hex").slice(0, 16);
}

// Bind conditional day responses to the same profile as their hints.
export const hlsProfile = sourceHashFor("");

export function openingChunk(identity: string) {
  return `chunk_${sourceHashFor(identity)}_000.ts`;
}

/** Wait for a position or immutable fragment, or the end of the source. */
export function ensureHlsSegments(
  source: HlsSource,
  type: string,
  eventId: string,
  segment: string,
  camera: string,
  target: Target = 0,
): Promise<boolean> {
  const cacheKey = `${type}/${eventId}/${segment}/${camera}`;
  const sourceHash = sourceHashFor(source.identity);
  // A stale URL must never regenerate new bytes under an old revision.
  if (typeof target === "string" && (!HLS_CHUNK_NAME.test(target) || !target.startsWith(`chunk_${sourceHash}_`))) {
    return Promise.resolve(false);
  }
  const existing = activeJobs.get(cacheKey);
  if (existing) {
    return existing.sourceHash !== sourceHash
      ? Promise.resolve(false)
      : existing.waitFor(target);
  }

  const job = new HlsJob(sourceHash);
  activeJobs.set(cacheKey, job);
  void runSegmentation(source, hlsCacheDir(type, eventId, segment, camera), job)
    .catch((error: unknown) => {
      job.fail();
      const code = error instanceof Error && "code" in error ? error.code : "CONVERSION_FAILED";
      console.error("HLS: failed to prepare video", { code });
    })
    .finally(() => activeJobs.delete(cacheKey));
  return job.waitFor(target);
}
