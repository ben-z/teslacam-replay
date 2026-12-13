import { ArchiveIssue } from "../src/archiveIssue.js";
import { serve } from "@hono/node-server";
import { serveStatic } from "@hono/node-server/serve-static";
import { Hono } from "hono";
import { RequestTiming, timeDrive } from "./server-timing.js";
import { hasSourceRevision } from "./source-identity.js";
import { recordingRevision } from "./archive-revision.js";
import { cors } from "hono/cors";
import { compress } from "hono/compress";
import { HTTPException } from "hono/http-exception";
import { constants } from "node:fs";
import { createHash, randomUUID } from "node:crypto";
import { open, readFile } from "fs/promises";
import path from "path";
import { Readable } from "stream";
import { getEventThumbnail, type DashcamEvent, type EventType } from "./scan.js";
import { createRecordingLibrary, EVENT_FOLDER_PATTERN } from "./recording-library.js";
import { DrivingData } from "./driving-data.js";
import { CLOCK_LIMIT_HEADER, CLOCK_PATH, ClockHandoff } from "./clock-handoff.js";
import { ensureHlsSegments, hlsManifestPath, hlsCacheDir, hlsProfile, openingChunk, touchHlsCache } from "./hls.js";
import { createGDriveLiteFromEnv, type DriveThumbnailSource } from "./gdrive-lite.js";
import { basicAuthConfigFromEnv, isBasicAuthAuthorized } from "./basic-auth.js";
import { GridPreviews } from "./grid-preview.js";
import { assertArchiveDate, isRecordingType, RECORDING_TYPES } from "../src/archive.js";
import { recordingWallTimeMs } from "../src/playback.js";
import { ALL_CAMERAS, GRID_PREVIEW_PATH, HLS_CHUNK_NAME, type DashcamEvent as PublicDashcamEvent } from "../src/types.js";

const appOrigin = process.env.APP_ORIGIN;
if (appOrigin !== undefined) {
  const url = new URL(appOrigin);
  if (!["http:", "https:"].includes(url.protocol) || url.origin !== appOrigin) {
    throw new Error("APP_ORIGIN must be an HTTP(S) origin without credentials, path, query, or fragment.");
  }
}

const clockPeer = process.env.CLOCK_HANDOFF_ORIGIN;
const clocks = clockPeer ? new ClockHandoff() : undefined;
const drive = createGDriveLiteFromEnv(clocks);

async function verifyDrive(): Promise<void> {
  try {
    await drive.healthCheck();
    const rootEntries = (await drive.listRoot()).files;
    const found = RECORDING_TYPES.filter((name) => rootEntries.some((entry) => entry.name === name));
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

const [, inheritedClocks] = await Promise.all([verifyDrive(), clockPeer && clocks?.restore(clockPeer)]);
const startupPreviews = new Set(inheritedClocks ? ["SavedClips", "SentryClips"] : []);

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
  if (!isRecordingType(type)) return next();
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
    exposeHeaders: ["ETag", "X-Archive-Catalog", "X-Archive-Preview", "X-Archive-Issue"],
  }));
}
app.use("/api/*", async (c, next) => {
  const path = c.req.path;
  // A direct opening fragment can own segmentation before the manifest.
  // Grid previews provide their own queue and encoder timings.
  const opening = path.endsWith("_000.ts") && !path.includes("/grid-v");
  if (!opening && path !== "/api/archive" && !path.startsWith("/api/archive/") && !path.startsWith("/api/events/") &&
      !path.endsWith("/stream.m3u8") && !path.endsWith("/telemetry")) {
    return next();
  }
  const timing = new RequestTiming();
  await timing.run(next);
  const handoff = path === "/api/archive" && clocks
    ? `, handoff;desc="restored=${inheritedClocks || 0} entries=${clocks.size}"` : "";
  c.header("Server-Timing", timing.header() + handoff);
});
// A rolling replacement reads only the bounded binary snapshot, never
// a video, Drive reference, plaintext timestamp or session credential.
if (clocks) app.get(CLOCK_PATH, (c) => clocks.snapshot(c.req.header(CLOCK_LIMIT_HEADER)));
app.use("*", compress());

const EVENT_PAGE_SIZE = positiveInt(process.env.EVENT_PAGE_SIZE, 48);
const EVENT_PAGE_SCAN_CONCURRENCY = positiveInt(process.env.EVENT_PAGE_SCAN_CONCURRENCY, 8);
const EVENT_FOLDER_ORDER_BY = process.env.GDRIVE_EVENT_ORDER_BY ?? "name desc";
if (EVENT_FOLDER_ORDER_BY !== "name desc") {
  throw new Error("GDRIVE_EVENT_ORDER_BY must be 'name desc' for chronological archive paging");
}
const library = createRecordingLibrary(drive, EVENT_PAGE_SCAN_CONCURRENCY, hlsProfile);

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function thumbnailVersion(thumbnail: DriveThumbnailSource): string {
  return createHash("sha256").update(JSON.stringify([drive.streamSource(thumbnail).identity, thumbnail.version])).digest("hex").slice(0, 16);
}

function publicEvent(event: DashcamEvent): PublicDashcamEvent {
  const thumbnail = getEventThumbnail(event);
  const view: PublicDashcamEvent = {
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
  view.revision = recordingRevision(event, view);
  // The hint is optional and depends on the current encoder. Only the
  // playlist determines which fragment the player actually presents.
  const front = event.clips[0]?.sourceByCamera?.front;
  if (front && view.revision) view.openingChunk = openingChunk(drive.streamSource(front).identity);
  return view;
}

function publicEvents(events: DashcamEvent[]): PublicDashcamEvent[] {
  return events.map(publicEvent);
}

// --- Validation ---
const SAFE_PARAM = /^[\w-]+$/;
function validateParams(...params: string[]): boolean {
  return params.every((p) => SAFE_PARAM.test(p));
}

function validTimestamp(value: string) {
  if (!EVENT_FOLDER_PATTERN.test(value)) return false;
  try {
    recordingWallTimeMs(value);
    return true;
  } catch {
    return false;
  }
}

function validRecording(type: string, id: string): type is EventType {
  return isRecordingType(type) && validTimestamp(id);
}

function validMedia(type: string, id: string, segment: string, camera: string): type is EventType {
  return validRecording(type, id) && validTimestamp(segment)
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

app.get("/api/archive", (c) => {
  c.header("Cache-Control", "private, no-store");
  const current = library.preview();
  return c.json({
    catalogs: current.map(({ type, dates }) => ({ type, dates })),
    days: current.map(({ type, date, events, etag }) => ({ type, date, events: publicEvents(events), etag })),
  });
});

app.get("/api/archive/:type", async (c) => {
  const { type } = c.req.param();
  if (!isRecordingType(type)) return c.json({ error: "Invalid event type" }, 400);
  c.header("Cache-Control", "no-cache");
  const catalog = await library.archiveCatalog(type);
  if (c.req.query("prepare") === "1" && type !== "RecentClips" && startupPreviews.delete(type)) {
    // Keep readiness, catalog validation and interactive requests independent
    // of this one bounded, metadata-only attempt per source.
    void library.preparePreview(type, catalog);
  }
  c.header("X-Archive-Catalog", catalog.token);
  return c.json({ type, dates: catalog.dates });
});

app.get("/api/archive/RecentClips/:date/listing", async (c) => {
  const { date } = c.req.param();
  const order = c.req.query("order");
  if (order !== "default" && order !== "recent") return c.json({ error: "Invalid listing order" }, 400);
  try {
    assertArchiveDate(date);
  } catch {
    return c.json({ error: "Invalid archive date" }, 400);
  }
  const { files, etag, joined } = await library.recentListing(date, order);
  c.header("Cache-Control", "private, no-store");
  if (etag) c.header("ETag", etag);
  return c.json({ files, joined });
});

app.get("/api/archive/:type/:date", async (c) => {
  const { type, date } = c.req.param();
  if (!isRecordingType(type)) return c.json({ error: "Invalid event type" }, 400);
  try {
    assertArchiveDate(date);
  } catch {
    return c.json({ error: "Invalid archive date" }, 400);
  }
  // Only a viewer explicitly prepared to revalidate can get a preview.
  // A miss takes the normal path without an extra request or Drive scan.
  const previous = c.req.header("If-None-Match");
  const preview = !previous && c.req.query("preview") === "1" ? library.previewDay(type, date) : undefined;
  c.header("Cache-Control", preview ? "private, no-store" : "no-cache");
  if (preview) c.header("X-Archive-Preview", "1");
  try {
    const { events, etag } = preview ?? await library.archiveDay(type, date, {
      token: c.req.query("catalog"), previous, background: c.req.query("batch") === "1",
    });
    if (etag) c.header("ETag", etag);
    if (events === null) return c.body(null, 304);
    return c.json({ type, date, events: publicEvents(events) });
  } catch (error) {
    if (!(error instanceof ArchiveIssue)) throw error;
    c.header("Cache-Control", "private, no-store");
    c.header("X-Archive-Issue", error.kind);
    if (error.upstream) c.header("X-Archive-Upstream", String(error.upstream));
    return c.json({ error: "Archive day unavailable" }, 500);
  }
});

// A cold viewer asks for one event folder while large catalogs are loading.
// Older clients also use this route to page through the entire library.
app.get("/api/events/page", async (c) => {
  c.header("Cache-Control", "no-cache");
  const type = c.req.query("type");
  if (!isRecordingType(type)) {
    return c.json({ error: "Invalid event type" }, 400);
  }

  const limit = Math.min(1000, positiveInt(c.req.query("limit"), EVENT_PAGE_SIZE));
  try {
    const page = await library.getEventPage(type, c.req.query("pageToken") || undefined, limit);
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
  const event = await library.findEvent(type, id, refresh === "1");
  if (!event) return c.json({ error: "Event not found" }, 404);
  return c.json(publicEvent(event));
});

app.get("/api/events/:type/:id/thumbnail", async (c) => {
  const { type, id } = c.req.param();
  const segment = c.req.query("segment");
  if (!validRecording(type, id) || (segment !== undefined && (type !== "RecentClips" || !validMedia(type, id, segment, "front")))) {
    return c.json({ error: "Invalid params" }, 400);
  }
  const source = await library.findThumbnail(type, id, segment);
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

const drivingData = new DrivingData(drive);

app.get("/api/video/:type/:eventId/:segment/telemetry", async (c) => {
  c.header("Cache-Control", "no-cache");
  const { type, eventId, segment } = c.req.param();
  let camera = c.req.query("camera");
  const refresh = c.req.query("refresh");
  if (refresh !== undefined && refresh !== "1") return c.json({ error: "Invalid refresh flag" }, 400);
  if (!validMedia(type, eventId, segment, camera ?? "front")) {
    return c.json({ error: "Invalid params" }, 400);
  }

  if (!camera) {
    const result = await library.telemetryCamera(type, eventId, segment);
    if ("error" in result) return c.json(result, 404);
    camera = result.camera;
  }
  const source = await library.findClipSource(type, eventId, segment, camera);
  if (!source) return c.json({ error: "Video source not found" }, 404);
  try {
    return c.json(await drivingData.read(source, c.req.raw.signal, refresh === "1"));
  } catch (error) {
    if (error instanceof HTTPException) return c.json({ error: error.message }, error.status);
    return c.json({ error: error instanceof Error ? error.message : String(error) }, 502);
  }
});

// --- HLS streaming ---

const previews = new GridPreviews();
const playlistBase = "/api/hls/:type/:eventId/:segment/:camera";
// Keep open viewers working through a rollout. New viewers get a fresh
// immutable URL. Older viewers can finish without caching new bytes as v1.
const previewBase = `${playlistBase}/:variant{(?:grid-v1|${GRID_PREVIEW_PATH})}` as const;

async function prepareVideo(type: EventType, eventId: string, segment: string, camera: string, target: number | string) {
  const source = await library.findClipSource(type, eventId, segment, camera);
  if (!source) return null;
  if (!source.sizeBytes || !Number.isSafeInteger(source.sizeBytes) || source.sizeBytes < 0) {
    throw new HTTPException(502, { res: Response.json({ error: "Video size is missing or invalid" }, { status: 502 }) });
  }
  const stream = drive.streamSource(source);
  const observe = camera === "front" && hasSourceRevision(source) ? drivingData.observe(stream.identity, source.sizeBytes) : undefined;
  return ensureHlsSegments(
    { ...stream, sizeBytes: source.sizeBytes, observe },
    type, eventId, segment, camera, target,
  );
}

// Manifest route: triggers lazy segmentation, then serves .m3u8
// The identical playlist resolves relative chunk names under the selected path.
app.on("GET", [`${playlistBase}/stream.m3u8`, `${previewBase}/stream.m3u8`], async (c) => {
  const { type, eventId, segment, camera } = c.req.param();
  const startPosition = Number(c.req.query("start") ?? 0);
  if (!validMedia(type, eventId, segment, camera) || !Number.isSafeInteger(startPosition) || startPosition < 0) {
    return c.json({ error: "Invalid params" }, 400);
  }

  const ready = await prepareVideo(type, eventId, segment, camera, startPosition);
  if (ready === null) return c.json({ error: "Video not found" }, 404);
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
app.on("GET", [`${playlistBase}/:chunk`, `${previewBase}/:chunk`], async (c) => {
  const { type, eventId, segment, camera, chunk } = c.req.param();
  if (!validMedia(type, eventId, segment, camera) || !HLS_CHUNK_NAME.test(chunk)) {
    return c.json({ error: "Invalid params" }, 400);
  }

  const dir = hlsCacheDir(type, eventId, segment, camera);
  touchHlsCache(dir);
  // An open file descriptor remains valid if a different camera finishes
  // converting and reclaims this file during a slow download.
  let file;
  try {
    const openChunk = (name = chunk) => open(path.join(dir, name), constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      file = await openChunk();
    } catch (error) {
      // A browser may outlive the server that issued its playlist. Rebuild
      // a missing fragment once, only for the matching source and profile.
      if (!(error instanceof Error && "code" in error && error.code === "ENOENT")) throw error;
      if (!await prepareVideo(type, eventId, segment, camera, chunk)) throw error;
      file = await openChunk();
    }
    const fileStat = await file.stat();
    if (!fileStat.isFile()) throw new Error("Invalid HLS chunk");
    const headers = {
      "Content-Type": "video/mp2t",
      "Cache-Control": "private, max-age=86400, immutable",
    };
    const variant = c.req.param("variant");
    if (variant) {
      if (variant !== GRID_PREVIEW_PATH) headers["Cache-Control"] = "private, no-store";
      try {
        const background = c.req.header("X-Playback-Prefetch") === "1";
        const requested = previews.read(chunk, file, fileStat.size, c.req.raw.signal, background);
        if (!background && camera === "front" && fileStat.size >= 1024 * 1024 && c.req.header("X-Grid-Playing") === "1") {
          void previews.prepareNext(chunk, openChunk, c.req.raw.signal);
        }
        const { data, timing } = await requested;
        return new Response(data, {
          headers: { ...headers, "Content-Length": String(data.length), "Server-Timing": timing },
        });
      } catch {
        return c.json({ error: "Grid preview unavailable. Try standard quality." }, 503);
      } finally {
        await file.close();
      }
    }
    return new Response(Readable.toWeb(file.createReadStream()) as ReadableStream, {
      headers: {
        ...headers,
        "Content-Length": String(fileStat.size),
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
  // Stop accepting requests, then let active downloads finish while the
  // pod's Drive sidecar is still available. Bound slow clients on shutdown.
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 10_000).unref();
}
process.once("SIGTERM", shutdown);
process.once("SIGINT", shutdown);
