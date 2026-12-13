import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { RequestTiming, timeDrive } from "./server-timing.js";
import { cors } from "hono/cors";
import { compress } from "hono/compress";
import { HTTPException } from "hono/http-exception";
import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { open, readFile } from "fs/promises";
import path from "path";
import { Readable } from "stream";
import {
  scanEventFolder,
  getClipSource,
  getEventThumbnail,
  type DashcamEvent,
  type EventType,
} from "./scan.js";
import { extractTelemetryFromBuffer, type TelemetryData } from "./sei.js";
import { ensureHlsSegments, hlsManifestPath, hlsCacheDir, touchHlsCache } from "./hls.js";
import { createGDriveLiteFromEnv, DriveNotFoundError, type DriveEntry, type DriveFileSource, type DriveThumbnailSource } from "./gdrive-lite.js";
import { basicAuthConfigFromEnv, isBasicAuthAuthorized } from "./basic-auth.js";
import { RecentArchive } from "./recent-archive.js";
import { RecordingIndex } from "./recording-index.js";
import { archiveRevision, type DayRead } from "./archive-revision.js";
import { compareRecordingOrder, mergeRecentFragments } from "../src/events.js";
import { oldestArchiveDate } from "./archive-date-bounds.js";
import { mapLimit } from "./map-limit.js";
import { InFlight, SharedDownload } from "./in-flight.js";
import { WorkPool } from "./work-pool.js";
import { readVideo, MAX_TELEMETRY_BYTES } from "./video-read.js";
import { assertArchiveDate, isDayETag, RECORDING_TYPES } from "../src/archive.js";
import { recordingWallTimeMs } from "../src/playback.js";
import { ALL_CAMERAS, type DashcamEvent as PublicDashcamEvent } from "../src/types.js";

const appOrigin = process.env.APP_ORIGIN;
if (appOrigin !== undefined) {
  const url = new URL(appOrigin);
  if (!["http:", "https:"].includes(url.protocol) || url.origin !== appOrigin) {
    throw new Error("APP_ORIGIN must be an HTTP(S) origin without credentials, path, query, or fragment.");
  }
}

const drive = createGDriveLiteFromEnv();

async function verifyDrive(): Promise<void> {
  try {
    await drive.healthCheck();
    const rootEntries = (await drive.listRoot()).files;
    const expected = ["SavedClips", "SentryClips", "RecentClips"];
    const found = expected.filter((name) => rootEntries.some((entry) => entry.name === name));
    if (found.length === 0) {
      console.warn("Warning: No TeslaCam folders (SavedClips, SentryClips, RecentClips) found.");
      console.warn("Check that gdrive-serve-lite is serving the TeslaCam folder root.");
    } else {
      console.log(`Found TeslaCam folders: ${found.join(", ")}`);
    }
  } catch (err) {
    console.error("Error: Failed to access gdrive-serve-lite:", err instanceof Error ? err.message : err);
    console.error("Set GDRIVE_BASE_URL, GDRIVE_USER, and GDRIVE_PASS to match gdrive-serve-lite.");
    process.exit(1);
  }
}

await verifyDrive();
const recentArchive = new RecentArchive(drive);

const app = new Hono();
const basicAuth = basicAuthConfigFromEnv();
const appVersion = process.env.APP_VERSION || "dev";

app.use("*", async (c, next) => {
  if (!basicAuth || c.req.path === "/healthz" || c.req.path === "/api/version") {
    return next();
  }
  if (isBasicAuthAuthorized(c.req.header("Authorization"), basicAuth)) {
    return next();
  }

  c.header("WWW-Authenticate", 'Basic realm="TeslaCam Replay", charset="UTF-8"');
  return c.text("Authentication required", 401);
});

app.get("/healthz", async (c) => {
  try {
    await drive.healthCheck();
    return c.json({ status: "ok" });
  } catch (err) {
    const message = err instanceof Error ? err.message : "Drive health check failed";
    return c.json({ status: "error", error: message }, 503);
  }
});

app.get("/api/version", (c) => c.json({ version: appVersion }));

app.use("/api/*", async (c, next) => {
  const parts = c.req.path.split("/");
  const type = parts[3] === "page" ? c.req.query("type") : parts[3];
  if (type !== "SavedClips" && type !== "SentryClips" && type !== "RecentClips") return next();
  let route: "catalog" | "day" | "page" | "recording" | undefined;
  if (parts[2] === "archive") {
    if (parts.length === 4) route = "catalog";
    else if (parts.length === 5) route = "day";
  } else if (parts[2] === "events") {
    if (parts[3] === "page" && parts.length === 4) route = "page";
    else if (parts.length === 5 && validateParams(type, parts[4])) route = "recording";
  }
  if (!route) return next();
  const context = {
    event: "archive_request", requestId: randomUUID(), route, type,
    ...(route === "day" ? { date: parts[4] } : {}),
    startedAt: new Date().toISOString(),
  };
  const started = performance.now();
  console.info(JSON.stringify({ ...context, phase: "start" }));
  try {
    await next();
  } finally {
    console.info(JSON.stringify({
      ...context, phase: "complete", elapsedMs: performance.now() - started, status: c.res.status,
    }));
  }
});

if (appOrigin !== undefined) {
  app.use("/api/*", async (c, next) => {
    c.res.headers.set("Cross-Origin-Resource-Policy", "same-origin");
    c.res.headers.set("Vary", "Origin, Sec-Fetch-Site");
    const origin = c.req.header("Origin");
    const site = c.req.header("Sec-Fetch-Site");
    if ((origin !== undefined && origin !== appOrigin) || site === "cross-site" || site === "same-site") {
      return c.text("Cross-origin API access is forbidden", 403);
    }
    return next();
  });
} else {
  // Separate frontend hosting requires cross-origin API access.
  app.use("/api/*", cors({
    origin: "*",
    allowHeaders: ["Content-Type", "If-None-Match"],
    exposeHeaders: ["ETag", "X-Archive-Catalog"],
  }));
}
app.use("/api/*", async (c, next) => {
  const path = c.req.path;
  if (!path.startsWith("/api/archive/") && !path.startsWith("/api/events/") && !path.endsWith("/stream.m3u8")) {
    return next();
  }
  const timing = new RequestTiming();
  await timing.run(next);
  c.header("Server-Timing", timing.header());
});
app.use("*", compress());

const EVENT_PAGE_SIZE = positiveInt(process.env.EVENT_PAGE_SIZE, 48);
const EVENT_PAGE_SCAN_CONCURRENCY = positiveInt(process.env.EVENT_PAGE_SCAN_CONCURRENCY, 8);
const EVENT_FOLDER_ORDER_BY = process.env.GDRIVE_EVENT_ORDER_BY ?? "name desc";
if (EVENT_FOLDER_ORDER_BY !== "name desc") {
  throw new Error("GDRIVE_EVENT_ORDER_BY must be 'name desc' for chronological archive paging");
}
const EVENT_FOLDER_PATTERN = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/;

const eventIndex = new RecordingIndex();
const pendingEventScans = new InFlight<DashcamEvent | null>();
const pendingCatalogs = new InFlight<FolderCatalog>();
const pendingDays = new InFlight<DayRead>();

interface FolderCatalog {
  token: string;
  expires: number;
  dates: string[];
  byDay: Map<string, DriveEntry[]>;
}

// Retain only the latest listing per source. A browser can explicitly reuse
// it for the following day reads within Drive-lite's default listing TTL.
const folderCatalogs = new Map<EventType, FolderCatalog>();
const CATALOG_REUSE_MS = 30_000;

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function mergeEvent(existing: DashcamEvent, incoming: DashcamEvent): DashcamEvent {
  const clipsByTimestamp = new Map(existing.clips.map((clip) => [clip.timestamp, clip]));
  for (const clip of incoming.clips) {
    const prev = clipsByTimestamp.get(clip.timestamp);
    if (!prev) {
      clipsByTimestamp.set(clip.timestamp, clip);
      continue;
    }
    clipsByTimestamp.set(clip.timestamp, {
      ...prev,
      ...clip,
      cameras: Array.from(new Set([...prev.cameras, ...clip.cameras])),
      sourceByCamera: {
        ...prev.sourceByCamera,
        ...clip.sourceByCamera,
      },
      thumbnailSource: clip.cameras.includes("front") ? clip.thumbnailSource : prev.thumbnailSource,
      durationSec: Math.max(prev.durationSec, clip.durationSec),
    });
  }
  const clips = Array.from(clipsByTimestamp.values())
    .sort((a, b) => a.captureTimeMs - b.captureTimeMs);
  const cameraCount = new Set(clips.flatMap((clip) => clip.cameras)).size;
  return {
    ...existing,
    ...incoming,
    id: existing.id,
    timestamp: clips[0].timestamp.replace("_", "T").replace(/-(\d{2})-(\d{2})$/, ":$1:$2"),
    clips,
    totalDurationSec: clips.reduce((sum, clip) => sum + clip.durationSec, 0),
    cameraCount,
  };
}

function rememberEvents(events: DashcamEvent[], mode: "page" | "snapshot"): DashcamEvent[] {
  // Compatibility pages and single-recording refreshes can contain partial
  // Recent sessions. Matching timestamps cannot cross a Recent date folder.
  const touched: { day: Map<string, DashcamEvent>; id: string }[] = [];
  for (const event of events) {
    const day = eventIndex.partition(event.type, event.id);
    touched.push({ day, id: event.id });
    if (event.type !== "RecentClips") {
      day.set(event.id, event);
      continue;
    }
    const canonical = [...new Set(day.values())];
    const known = day.get(event.id);
    const fragment = known ? { ...event, id: known.id } : event;
    const { merged, originalIds } = mergeRecentFragments(canonical, fragment, mode === "page"
      ? mergeEvent
      : (first, snapshot) => ({ ...snapshot, id: first.id }));
    originalIds.push(event.id);
    const absorbedIds = new Set(originalIds);
    for (const [alias, previous] of day) {
      if (absorbedIds.has(previous.id)) day.set(alias, merged);
    }
    for (const id of originalIds) day.set(id, merged);
  }
  return [...new Set(touched.map(({ day, id }) => day.get(id)!))];
}

function thumbnailVersion(thumbnail: DriveThumbnailSource): string {
  return createHash("sha256").update(JSON.stringify([drive.streamSource(thumbnail).identity, thumbnail.version])).digest("hex").slice(0, 16);
}

function publicEvent(event: DashcamEvent): PublicDashcamEvent {
  const thumbnail = getEventThumbnail(event);
  return {
    id: event.id,
    type: event.type,
    timestamp: event.timestamp,
    city: event.city,
    lat: event.lat,
    lon: event.lon,
    reason: event.reason,
    camera: event.camera,
    hasThumbnail: thumbnail !== undefined,
    totalDurationSec: event.totalDurationSec,
    cameraCount: event.cameraCount,
    thumbnailVersion: thumbnail && thumbnailVersion(thumbnail),
    thumbnailSegment: event.type === "RecentClips" ? event.clips.find((clip) => clip.thumbnailSource)?.timestamp : undefined,
    clips: event.clips.map((clip) => ({
      timestamp: clip.timestamp,
      captureTimeMs: clip.captureTimeMs,
      cameras: clip.cameras,
      durationSec: clip.durationSec,
    })),
  };
}

function publicEvents(events: DashcamEvent[]): PublicDashcamEvent[] {
  return events.map(publicEvent);
}

async function eventFolders(type: "SavedClips" | "SentryClips"): Promise<DriveEntry[]> {
  const root = await drive.resolvePath(`/${type}`, "folder");
  const entries = (await drive.listFolder(drive.folderRef(root))).files;
  const folders = entries.filter((entry) => drive.isFolder(entry) && EVENT_FOLDER_PATTERN.test(entry.name));
  const names = new Set<string>();
  for (const folder of folders) {
    recordingWallTimeMs(folder.name);
    if (names.has(folder.name)) throw new Error(`Duplicate ${type} recording folder: ${folder.name}`);
    names.add(folder.name);
  }
  return folders;
}

function archiveCatalog(type: EventType): Promise<FolderCatalog> {
  return pendingCatalogs.run(type, async () => {
    const expires = Date.now() + CATALOG_REUSE_MS;
    const folders = type === "RecentClips" ? await recentArchive.dateFolders() : await eventFolders(type);
    const byDay = new Map<string, DriveEntry[]>();
    for (const folder of folders) {
      const date = folder.name.slice(0, 10);
      if (!byDay.has(date)) byDay.set(date, []);
      byDay.get(date)!.push(folder);
    }
    eventIndex.retain(type, byDay);
    const catalog = { token: randomUUID(), expires, dates: [...byDay.keys()].sort().reverse(), byDay };
    folderCatalogs.set(type, catalog);
    return catalog;
  });
}

async function scanFolder(type: "SavedClips" | "SentryClips", folder: DriveEntry, listed?: DriveEntry[]) {
  const ref = drive.folderRef(folder);
  const files = listed ?? (await drive.listFolder(ref)).files;
  // A refresh may observe a replacement during an older scan. Only share
  // scans of the same listing so an ETag never describes different clips.
  return pendingEventScans.run(JSON.stringify([type, folder.name, ref, files]),
    () => scanEventFolder(drive, type, folder, files));
}

function archiveDay(type: EventType, date: string, token?: string, previous?: string): Promise<DayRead> {
  const catalog = folderCatalogs.get(type);
  const reuse = catalog && catalog.token === token && Date.now() < catalog.expires && catalog.byDay.has(date);
  const known = reuse ? catalog : undefined;
  const validator = isDayETag(previous) ? previous : undefined;
  return pendingDays.run(`${type}/${date}/${known?.token ?? ""}/${validator ?? ""}`,
    () => eventIndex.readDay(type, date, () => readDay(type, date, known, validator)));
}

async function readDay(type: EventType, date: string, catalog?: FolderCatalog, previous?: string): Promise<DayRead> {
  if (type === "RecentClips") return recentArchive.snapshot(date, catalog?.byDay.get(date)?.[0], previous);
  const folders = (catalog ?? await archiveCatalog(type)).byDay.get(date) ?? [];
  if (folders.length === 0) throw new HTTPException(404, { message: `${type} archive day not found` });
  // On cold loads, continue scanning each folder as soon as its list arrives.
  // A return visit can validate the entire day without reading a single MP4.
  const groups = await mapLimit(folders, EVENT_PAGE_SCAN_CONCURRENCY, async (folder) => {
    const { files } = await drive.listFolder(drive.folderRef(folder));
    const event = previous ? null : await scanFolder(type, folder, files);
    return { folder, files, event };
  });
  const etag = archiveRevision(type, date, groups);
  if (etag && previous === etag) return { events: null, etag };
  const scanned = previous
    ? await mapLimit(groups, EVENT_PAGE_SCAN_CONCURRENCY, ({ folder, files }) => scanFolder(type, folder, files))
    : groups.map(({ event }) => event);
  return { events: scanned.filter((event): event is DashcamEvent => event !== null).sort(compareRecordingOrder), etag };
}

async function getEventPage(
  type: EventType,
  pageToken: string | undefined,
  limit: number
): Promise<{ events: DashcamEvent[]; nextPageToken?: string; nextPageDate: string | null }> {
  if (type === "RecentClips") {
    const page = await recentArchive.page(pageToken);
    return { ...page, events: rememberEvents(page.events, "page") };
  }

  const folder = await drive.resolvePath(`/${type}`, "folder");
  const page = await drive.listFolderPage(drive.folderRef(folder), {
    type: "folders",
    pageToken,
    pageSize: Math.min(1000, limit),
    limit: Math.min(1000, limit),
    orderBy: EVENT_FOLDER_ORDER_BY,
  });
  const folders = page.files.filter((entry) =>
    drive.isFolder(entry) && EVENT_FOLDER_PATTERN.test(entry.name)
  );
  const scanned = await mapLimit(
    folders,
    EVENT_PAGE_SCAN_CONCURRENCY,
    (entry) => scanFolder(type, entry)
  );
  const events = scanned
    .filter((event): event is DashcamEvent => Boolean(event))
    .sort(compareRecordingOrder);
  rememberEvents(events, "snapshot");
  return {
    events,
    nextPageToken: page.nextPageToken,
    nextPageDate: page.nextPageToken ? oldestArchiveDate(folders.map((entry) => entry.name)) : null,
  };
}

async function findEvent(type: string, id: string): Promise<DashcamEvent | null> {
  const indexed = eventIndex.get(type, id);
  if (indexed) return indexed;

  if (type === "SavedClips" || type === "SentryClips") {
    return readEventFolder(type, id);
  }

  if (type === "RecentClips") {
    const event = await recentArchive.findEvent(id);
    if (!event) return null;
    const [canonical] = rememberEvents([event], "page");
    eventIndex.partition(type, id).set(id, canonical);
    return canonical;
  }

  return null;
}

async function readEventFolder(type: "SavedClips" | "SentryClips", id: string): Promise<DashcamEvent | null> {
  let folder: DriveEntry;
  try {
    folder = await drive.resolvePath(`/${type}/${id}`, "folder");
  } catch (error) {
    if (!(error instanceof DriveNotFoundError)) throw error;
    eventIndex.remove(type, id);
    return null;
  }
  const event = await scanFolder(type, folder);
  if (event) rememberEvents([event], "snapshot");
  else eventIndex.remove(type, id);
  return event;
}

async function findClipSource(
  type: string,
  eventId: string,
  segment: string,
  camera: string
): Promise<DriveFileSource | null> {
  const indexed = eventIndex.get(type, eventId);
  const indexedSource = indexed ? getClipSource(indexed, segment, camera) : null;
  if (indexedSource) return indexedSource;
  if (type === "RecentClips") return recentArchive.findClipSource(segment, camera);

  if (indexed || (type !== "SavedClips" && type !== "SentryClips")) return null;
  return resolveFile(`/${type}/${eventId}/${segment}-${camera}.mp4`);
}

async function resolveFile(path: string) {
  try {
    return drive.fileSource(await drive.resolvePath(path, "file"));
  } catch (error) {
    if (error instanceof DriveNotFoundError) return null;
    throw error;
  }
}

async function findThumbnail(type: EventType, id: string, segment?: string) {
  const event = eventIndex.get(type, id);
  if (event) return getEventThumbnail(event);
  // The browser can retain a day across server restarts. Fetch only its
  // exact preview instead of reading every video header to redraw one card.
  if (type !== "RecentClips") return resolveFile(`/${type}/${id}/thumb.png`);
  if (segment) return recentArchive.findThumbnail(segment);
  // Older clients don't identify the first clip with a native preview.
  const legacy = await findEvent(type, id);
  return legacy ? getEventThumbnail(legacy) : undefined;
}

// --- Validation ---
const SAFE_PARAM = /^[\w-]+$/;
function validateParams(...params: string[]): boolean {
  return params.every((p) => SAFE_PARAM.test(p));
}

function validRecording(type: string, id: string): type is EventType {
  return isEventType(type) && EVENT_FOLDER_PATTERN.test(id);
}

function validMedia(type: string, id: string, segment: string, camera: string): boolean {
  return validRecording(type, id) && EVENT_FOLDER_PATTERN.test(segment)
    && ALL_CAMERAS.some((name) => name === camera)
    && (type !== "RecentClips" || id.slice(0, 10) === segment.slice(0, 10));
}

// --- API Routes ---

app.get("/api/status", (c) => {
  return c.json({
    storageBackend: "gdrive-serve-lite",
    storagePath: drive.baseUrl,
  });
});

function isEventType(type: string): type is EventType {
  return RECORDING_TYPES.some((supported) => supported === type);
}

app.get("/api/archive/:type", async (c) => {
  const { type } = c.req.param();
  if (!isEventType(type)) return c.json({ error: "Invalid event type" }, 400);
  c.header("Cache-Control", "no-cache");
  const catalog = await archiveCatalog(type);
  c.header("X-Archive-Catalog", catalog.token);
  return c.json({ type, dates: catalog.dates });
});

app.get("/api/archive/:type/:date", async (c) => {
  const { type, date } = c.req.param();
  if (!isEventType(type)) return c.json({ error: "Invalid event type" }, 400);
  try {
    assertArchiveDate(date);
  } catch {
    return c.json({ error: "Invalid archive date" }, 400);
  }
  c.header("Cache-Control", "no-cache");
  const { events, etag } = await archiveDay(type, date, c.req.query("catalog"), c.req.header("If-None-Match"));
  if (etag) c.header("ETag", etag);
  if (events === null) return c.body(null, 304);
  return c.json({ type, date, events: publicEvents(events) });
});

// Already-open clients from the previous release still page through this route.
app.get("/api/events/page", async (c) => {
  c.header("Cache-Control", "no-cache");
  const type = c.req.query("type") as EventType | undefined;
  if (type !== "SavedClips" && type !== "SentryClips" && type !== "RecentClips") {
    return c.json({ error: "Invalid event type" }, 400);
  }

  const limit = Math.min(1000, positiveInt(c.req.query("limit"), EVENT_PAGE_SIZE));
  try {
    const page = await getEventPage(type, c.req.query("pageToken") || undefined, limit);
    return c.json({
      type,
      events: publicEvents(page.events),
      nextPageToken: page.nextPageToken ?? null,
      nextPageDate: page.nextPageDate,
    });
  } catch (err) {
    if (err instanceof HTTPException) throw err;
    const msg = err instanceof Error ? err.message : "Failed to load event page";
    return c.json({ error: msg }, 500);
  }
});

app.get("/api/events/:type/:id", async (c) => {
  const { type, id } = c.req.param();
  if (!validRecording(type, id)) return c.json({ error: "Invalid params" }, 400);
  const refresh = c.req.query("refresh");
  if (refresh !== undefined && refresh !== "1") return c.json({ error: "Invalid refresh flag" }, 400);
  c.header("Cache-Control", "no-cache");
  let event: DashcamEvent | null;
  if (!refresh) event = await findEvent(type, id);
  else if (type === "SavedClips" || type === "SentryClips") event = await readEventFolder(type, id);
  else if (type === "RecentClips") {
    const snapshot = await recentArchive.findEvent(id);
    event = snapshot ? rememberEvents([snapshot], "snapshot")[0] : null;
    if (event) eventIndex.partition(type, id).set(id, event);
    else eventIndex.remove(type, id);
  } else event = null;
  if (!event) return c.json({ error: "Event not found" }, 404);
  return c.json(publicEvent(event));
});

app.get("/api/events/:type/:id/thumbnail", async (c) => {
  const { type, id } = c.req.param();
  const segment = c.req.query("segment");
  if (!validRecording(type, id) || (segment !== undefined && (type !== "RecentClips" || !validMedia(type, id, segment, "front")))) {
    return c.json({ error: "Invalid params" }, 400);
  }
  const source = await findThumbnail(type, id, segment);
  if (!source) return c.json({ error: "Thumbnail not found" }, 404);

  const endPreview = timeDrive("preview");
  const res = await drive.fetchSource(source, c.req.raw.signal).finally(endPreview);
  if (!res.ok || !res.body) {
    await res.body?.cancel();
    return c.json({ error: `Cannot read thumbnail: HTTP ${res.status}` }, 502);
  }

  const headers = readHeaders(res);
  // A sidecar error page or mislabeled upload should never run as a
  // document in the app's origin, even when opened in a separate tab.
  if (!/^image\/(png|jpeg|webp|gif|avif|svg\+xml)(;|$)/i.test(headers.get("Content-Type") ?? "")) {
    headers.set("Content-Type", type === "RecentClips" ? "image/jpeg" : "image/png");
  }
  headers.set("X-Content-Type-Options", "nosniff");
  headers.set("Content-Security-Policy", "sandbox; default-src 'none'");
  headers.set("Cache-Control", c.req.query("v") === thumbnailVersion(source) ? "private, max-age=86400" : "private, no-cache");
  return new Response(res.body, { status: res.status, headers });
});

// --- Telemetry (SEI extraction with in-memory cache) ---
type TelemetryResult =
  | { hasSei: true; frameTimesMs: number[]; frames: TelemetryData["frames"] }
  | { hasSei: false };

const TELEMETRY_CACHE_MAX = 24;
const pendingTelemetry = new SharedDownload<TelemetryResult>();
const telemetryReaders = new WorkPool(2, 6);
const telemetryCache = new Map<string, TelemetryResult>();
const NO_SEI: TelemetryResult = { hasSei: false };

function telemetryCacheSet(key: string, value: TelemetryResult): void {
  // LRU eviction: Map preserves insertion order, delete oldest if at capacity
  if (telemetryCache.size >= TELEMETRY_CACHE_MAX) {
    const oldest = telemetryCache.keys().next().value!;
    telemetryCache.delete(oldest);
  }
  telemetryCache.set(key, value);
}

app.get("/api/video/:type/:eventId/:segment/telemetry", async (c) => {
  c.header("Cache-Control", "no-cache");
  const { type, eventId, segment } = c.req.param();
  let camera = c.req.query("camera");
  if (!validMedia(type, eventId, segment, camera ?? "front")) {
    return c.json({ error: "Invalid params" }, 400);
  }

  // Older clients do not send the preferred source angle.
  if (!camera) {
    const event = type === "RecentClips" ? eventIndex.get(type, eventId) : await findEvent(type, eventId);
    if (!event && type !== "RecentClips") return c.json({ error: "Event not found" }, 404);
    const clip = event?.clips.find((cl) => cl.timestamp === segment);
    if (!clip && type !== "RecentClips") return c.json({ error: "Segment not found" }, 404);
    camera = clip?.cameras.includes("front") ? "front" : clip?.cameras[0] ?? "front";
  }
  const source = await findClipSource(type, eventId, segment, camera);
  if (!source) return c.json({ error: "Video source not found" }, 404);
  if (source.sizeBytes && source.sizeBytes > MAX_TELEMETRY_BYTES) {
    return c.json({ error: "Video exceeds the driving data size limit" }, 413);
  }
  const cacheKey = drive.streamSource(source).identity;
  const cached = telemetryCache.get(cacheKey);
  if (cached) {
    telemetryCache.delete(cacheKey);
    telemetryCache.set(cacheKey, cached);
    return c.json(cached);
  }

  try {
    const result = await pendingTelemetry.run(cacheKey, c.req.raw.signal, async (signal) => {
      const release = await telemetryReaders.acquire();
      if (!release) throw new HTTPException(503, { message: "Driving data is busy. Retry shortly." });
      try {
        signal.throwIfAborted();
        const res = await drive.fetchSource(source, signal);
        if (!res.ok) {
          await res.body?.cancel();
          throw new Error(`Cannot read video for vehicle data: HTTP ${res.status}`);
        }
        const data = await extractTelemetryFromBuffer(await readVideo(res));
        const value: TelemetryResult = data
          ? { hasSei: true, frameTimesMs: data.frameTimesMs, frames: data.frames }
          : NO_SEI;
        telemetryCacheSet(cacheKey, value);
        return value;
      } finally {
        release();
      }
    });
    return c.json(result);
  } catch (error) {
    if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 502);
  }
});

// --- HLS streaming ---

// Manifest route: triggers lazy segmentation, then serves .m3u8
app.get("/api/hls/:type/:eventId/:segment/:camera/stream.m3u8", async (c) => {
  const { type, eventId, segment, camera } = c.req.param();
  const startPosition = Number(c.req.query("start") ?? 0);
  if (!validMedia(type, eventId, segment, camera) || !Number.isSafeInteger(startPosition) || startPosition < 0) {
    return c.json({ error: "Invalid params" }, 400);
  }

  const source = await findClipSource(type, eventId, segment, camera);
  if (!source) return c.json({ error: "Video not found" }, 404);
  if (!source.sizeBytes || !Number.isSafeInteger(source.sizeBytes) || source.sizeBytes < 0) {
    return c.json({ error: "Video size is missing or invalid" }, 502);
  }

  // Ensure HLS segments are ready (lazy segmentation)
  const ready = await ensureHlsSegments(
    { ...drive.streamSource(source), sizeBytes: source.sizeBytes },
    type, eventId, segment, camera, startPosition,
  );
  if (!ready) {
    return c.json({ error: "Failed to process video" }, 500);
  }

  const manifestFile = hlsManifestPath(type, eventId, segment, camera);
  const manifestContent = await readFile(manifestFile, "utf-8");
  return new Response(manifestContent, {
    headers: {
      "Content-Type": "application/vnd.apple.mpegurl",
      // In-progress manifests must not be cached so hls.js can poll for new segments
      "Cache-Control": "no-cache",
    },
  });
});

// Chunk route: serves .ts segment files from cache
app.get("/api/hls/:type/:eventId/:segment/:camera/:chunk", async (c) => {
  const { type, eventId, segment, camera, chunk } = c.req.param();
  if (!validMedia(type, eventId, segment, camera) || !/^chunk_[0-9a-f]{16}_\d{3,}\.ts$/.test(chunk)) {
    return c.json({ error: "Invalid params" }, 400);
  }

  const dir = hlsCacheDir(type, eventId, segment, camera);
  touchHlsCache(dir);
  // An open file descriptor remains valid if a different camera finishes
  // converting and reclaims this file during a slow download.
  let file;
  try {
    file = await open(path.join(dir, chunk), constants.O_RDONLY | constants.O_NOFOLLOW);
    const fileStat = await file.stat();
    if (!fileStat.isFile()) throw new Error("Invalid HLS chunk");
    const stream = file.createReadStream();
    return new Response(Readable.toWeb(stream) as ReadableStream, {
      headers: {
        "Content-Length": String(fileStat.size),
        "Content-Type": "video/mp2t",
        "Cache-Control": "private, max-age=86400, immutable",
      },
    });
  } catch (error) {
    await file?.close();
    if (error instanceof Error && "code" in error && error.code === "ENOENT") {
      return c.json({ error: "Chunk not found" }, 404);
    }
    throw error;
  }
});

// Serve static files when SERVE_FRONTEND is enabled
if (process.env.SERVE_FRONTEND === "true") {
  app.use("/*", serveStatic({
    root: "./dist",
    precompressed: true,
    onFound: (_path, c) => {
      c.header("Cache-Control", c.req.path.startsWith("/assets/") ? "private, max-age=31536000, immutable" : "no-cache");
    },
  }));
  // SPA fallback - only for non-API routes
  app.get("*", (c, next) => {
    if (c.req.path.startsWith("/api/") || c.req.path.startsWith("/assets/")) return next();
    c.header("Cache-Control", "no-cache");
    return serveStatic({ path: "./dist/index.html" })(c, next);
  });
}

function readHeaders(res: Response): Headers {
  const headers = new Headers();
  for (const key of [
    "Content-Type",
    "Content-Length",
    "Content-Range",
    "Accept-Ranges",
    "ETag",
    "Last-Modified",
    "Cache-Control",
    "Expires",
  ]) {
    const value = res.headers.get(key);
    if (value) headers.set(key, value);
  }
  return headers;
}

const port = parseInt(process.env.PORT || "3001");
console.log(`TeslaCam Replay server starting on http://localhost:${port}`);

export const server = serve({ fetch: app.fetch, port, hostname: process.env.BIND_HOST || undefined }, (info) => {
  console.log(`Server running on http://localhost:${info.port}`);
});

function shutdown() {
  server.close();
  process.exit(0);
}
process.on("SIGTERM", shutdown);
process.on("SIGINT", shutdown);
