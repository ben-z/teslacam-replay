import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import type { DriveEntry } from "./gdrive-lite.js";
import { timingMp4, timingRangeResponse } from "./test-mp4";

const { serve, ensureHlsSegments, extractTelemetryFromBuffer } = vi.hoisted(() => ({
  serve: vi.fn(),
  ensureHlsSegments: vi.fn(),
  extractTelemetryFromBuffer: vi.fn(),
}));

vi.mock("@hono/node-server", () => ({ serve }));
vi.mock("./sei.js", () => ({ extractTelemetryFromBuffer }));
vi.mock("./hls.js", () => ({
  ensureHlsSegments,
  get hlsProfile() { return process.env.HLS_BITRATE || "copy"; },
  openingChunk: () => process.env.HLS_BITRATE ? "chunk_abcdef0123456789_000.ts" : "chunk_0123456789abcdef_000.ts",
  touchHlsCache: vi.fn(),
  hlsManifestPath: () => path.join(testDirectory, "stream.m3u8"),
  hlsCacheDir: () => testDirectory,
}));

const FOLDER_MIME = "application/vnd.google-apps.folder";
const TIMING_FILE_SIZE = timingMp4(Date.UTC(2026, 9, 2)).length;
const LEGACY = "RecentClips-before-2026-10-02";
let testDirectory: string;
let provider: DriveProvider;
let priorSignals: Set<unknown>;

class DriveProvider {
  private nextId = 0;
  pageSize = 2;
  readonly entries = new Map<string, DriveEntry>();
  readonly children = new Map<string, DriveEntry[]>([["", []]]);
  readonly requests: URL[] = [];
  readonly resolveFailures = new Map<string, number>();
  readonly reads = new Map<string, { body: string; status: number }>();
  readonly thumbnails = new Map<string, { body: string; status: number }>();
  readonly captureTimes = new Map<string, number>();
  readonly videoReads: URL[] = [];
  readonly headerReads: { url: URL; bytes: number }[] = [];

  add(filePath: string, folder = false): DriveEntry {
    const parentPath = filePath.includes("/") ? filePath.slice(0, filePath.lastIndexOf("/")) : "";
    const parentId = parentPath ? this.entries.get(parentPath)!.id : "";
    const entry: DriveEntry = {
      id: `file-${this.nextId++}`,
      name: filePath.split("/").at(-1)!,
      mimeType: folder ? FOLDER_MIME : "video/mp4",
      size: folder ? undefined : String(TIMING_FILE_SIZE),
      modifiedTime: "2026-11-03T00:00:00Z",
      hasThumbnail: false,
    };
    if (!folder && entry.name.endsWith(".mp4") && /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}/.test(entry.name)) {
      const parsed = Date.parse(entry.name.slice(0, 19).replace("_", "T").replace(/-(\d{2})-(\d{2})$/, ":$1:$2") + "Z");
      this.captureTimes.set(entry.id, Number.isFinite(parsed) ? parsed : Date.UTC(2026, 9, 2));
    }
    this.entries.set(filePath, entry);
    this.children.get(parentId)!.push(entry);
    if (folder) this.children.set(entry.id, []);
    return entry;
  }

  remove(filePath: string): void {
    const entry = this.entries.get(filePath);
    if (!entry) throw new Error(`Cannot remove missing fixture: ${filePath}`);
    this.entries.delete(filePath);
    for (const [id, children] of this.children) this.children.set(id, children.filter((child) => child.id !== entry.id));
    this.children.delete(entry.id);
  }

  async fetch(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const url = new URL(input instanceof Request ? input.url : input);
    this.requests.push(url);
    if (url.pathname === "/healthz") return Response.json({ status: "ok" });
    if (url.pathname.startsWith("/thumbnail/")) {
      const image = this.thumbnails.get(url.pathname.split("/")[2]);
      if (!image) throw new Error(`Missing thumbnail fixture: ${url.pathname}`);
      return new Response(image.body, { status: image.status, headers: { "Content-Type": "image/jpeg" } });
    }
    if (url.pathname.startsWith("/file/")) {
      const id = url.pathname.split("/")[2];
      const headers = new Headers(input instanceof Request ? input.headers : init?.headers);
      if (headers.has("Range")) {
        const capture = this.captureTimes.get(id);
        if (capture === undefined) throw new Error(`Missing video capture fixture: ${url}`);
        const response = timingRangeResponse(timingMp4(capture), input, init);
        this.headerReads.push({ url, bytes: Number(response.headers.get("Content-Length")) });
        return response;
      }
      if (this.captureTimes.has(id)) this.videoReads.push(url);
      const file = this.reads.get(id);
      if (!file) throw new Error(`Missing file-read fixture: ${url}`);
      return new Response(file.body, { status: file.status });
    }
    if (url.pathname === "/api/resolve") {
      const filePath = url.searchParams.get("path")!.replace(/^\//, "");
      const failure = this.resolveFailures.get(filePath);
      if (failure) return new Response("Drive unavailable", { status: failure });
      const file = this.entries.get(filePath);
      return file ? Response.json({ file }) : new Response("Not found", { status: 404 });
    }
    if (url.pathname !== "/api/list") throw new Error(`Unexpected Drive request: ${url}`);
    const folderId = url.searchParams.get("folderId") || "";
    let files = this.children.get(folderId);
    if (!files) return new Response("Not found", { status: 404 });
    const type = url.searchParams.get("type");
    if (type === "files") files = files.filter((file) => file.mimeType !== FOLDER_MIME);
    if (type === "folders") files = files.filter((file) => file.mimeType === FOLDER_MIME);
    files = [...files];
    if (url.searchParams.get("orderBy") === "name desc") {
      files.sort((a, b) => b.name.localeCompare(a.name));
    } else if (url.searchParams.get("orderBy") === "name") {
      files.sort((a, b) => a.name.localeCompare(b.name));
    }
    const offset = Number(url.searchParams.get("pageToken") || "0");
    // Drive may return fewer files than the requested limit, with a continuation token.
    const size = Math.min(this.pageSize, Number(url.searchParams.get("limit")));
    return Response.json({
      folderId,
      files: files.slice(offset, offset + size),
      nextPageToken: offset + size < files.length ? String(offset + size) : undefined,
    });
  }

  listsFor(filePath: string): URL[] {
    const id = this.entries.get(filePath)!.id;
    return this.requests.filter((url) => url.pathname === "/api/list" && url.searchParams.get("folderId") === id);
  }
}

beforeEach(async () => {
  vi.resetModules();
  vi.clearAllMocks();
  vi.stubEnv("GDRIVE_BASE_URL", "http://drive.test");
  vi.stubEnv("APP_ORIGIN", undefined);
  vi.stubEnv("CLOCK_HANDOFF_ORIGIN", undefined);
  vi.stubEnv("GDRIVE_EVENT_ORDER_BY", undefined);
  vi.stubEnv("HLS_BITRATE", "");
  for (const name of ["GDRIVE_USER", "GDRIVE_PASS", "BASIC_AUTH_USER", "BASIC_AUTH_PASSWORD", "SERVE_FRONTEND"]) {
    vi.stubEnv(name, "");
  }
  serve.mockReturnValue({ close: vi.fn() });
  ensureHlsSegments.mockResolvedValue(true);
  extractTelemetryFromBuffer.mockReset();
  extractTelemetryFromBuffer.mockResolvedValue(null);
  testDirectory = await mkdtemp(path.join(tmpdir(), "teslacam-archive-api-"));
  vi.stubEnv("CACHE_DIR", testDirectory);
  await writeFile(path.join(testDirectory, "stream.m3u8"), "#EXTM3U\n#EXT-X-ENDLIST\n");
  priorSignals = new Set([...process.listeners("SIGTERM"), ...process.listeners("SIGINT")]);
  provider = new DriveProvider();
  provider.add("RecentClips", true);
  provider.add(LEGACY, true);
  vi.stubGlobal("fetch", provider.fetch.bind(provider));
});

afterEach(async () => {
  for (const signal of ["SIGTERM", "SIGINT"] as const) {
    for (const listener of process.listeners(signal)) {
      if (!priorSignals.has(listener)) process.removeListener(signal, listener);
    }
  }
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  await rm(testDirectory, { recursive: true });
});

async function start(): Promise<void> {
  await import("./index.js");
}

async function request(route: string, init?: RequestInit): Promise<Response> {
  const handler = serve.mock.calls[0][0].fetch as (request: Request) => Promise<Response>;
  return handler(new Request(`http://app.test${route}`, init));
}

async function page(token?: string) {
  const params = new URLSearchParams({ type: "RecentClips" });
  if (token) params.set("pageToken", token);
  const response = await request(`/api/events/page?${params}`);
  expect(response.status).toBe(200);
  return response.json();
}

function hls(segment: string, camera: string): string {
  return `/api/hls/RecentClips/${segment}/${segment}/${camera}/stream.m3u8`;
}

it("orders background date reads by request and gives individual dates priority", async () => {
  const dates = ["2026-10-03", "2026-10-05", "2026-10-04"];
  for (const date of dates) {
    provider.add(`RecentClips/${date}`, true);
    provider.add(`RecentClips/${date}/${date}_10-00-00-front.mp4`);
  }
  await start();
  const { GDriveLiteClient } = await import("./gdrive-lite.js");
  const clocks = vi.spyOn(GDriveLiteClient.prototype, "captureTime");
  try {
    const responses = await Promise.all(dates.map((date, i) =>
      request(`/api/archive/RecentClips/${date}${i < 2 ? "?batch=1" : ""}`)));
    expect(responses.map((r) => r.status)).toEqual([200, 200, 200]);
    const priorities = new Map(clocks.mock.calls.map(([file, options]) =>
      [file.name.slice(0, 10), typeof options === "object" ? options.priority : undefined]));
    expect(dates.map((date) => priorities.get(date))).toEqual([2, 3, 1]);
  } finally {
    clocks.mockRestore();
  }
});

it("promotes an active day for another viewer without repeating its scan", async () => {
  const date = "2026-10-04";
  provider.add(`RecentClips/${date}`, true);
  const front = provider.add(`RecentClips/${date}/${date}_10-00-00-front.mp4`);
  await start();
  const { GDriveLiteClient } = await import("./gdrive-lite.js");
  let finish!: () => void;
  const hold = new Promise<void>((resolve) => { finish = resolve; });
  const clocks = vi.spyOn(GDriveLiteClient.prototype, "captureTime").mockImplementationOnce(async () => {
    await hold;
    return provider.captureTimes.get(front.id)!;
  });
  try {
    const path = `/api/archive/RecentClips/${date}`;
    const background = request(path + "?batch=1");
    await vi.waitFor(() => expect(clocks).toHaveBeenCalledOnce());
    const order = clocks.mock.calls[0][1];
    expect(order).toMatchObject({ priority: 2 });
    const selected = request(path);
    await vi.waitFor(() => expect(order).toMatchObject({ priority: 1 }));
    finish();
    const [week, day] = await Promise.all([background, selected]);
    expect(day.status).toBe(200);
    expect(await week.json()).toEqual(await day.json());
    expect(clocks).toHaveBeenCalledOnce();

    // A later request on the same date starts at normal batch priority.
    front.modifiedTime = "2026-11-04T01:00:00Z";
    expect((await request(path + "?batch=1")).status).toBe(200);
    expect(clocks.mock.calls.at(-1)![1]).toMatchObject({ priority: 3 });
  } finally {
    finish();
    clocks.mockRestore();
  }
});

describe("conditional archive days", () => {
  const date = "2026-10-02";
  const id = date + "_10-00-00";

  it("keeps a rolling replacement's clock cache opt-in and read-only", async () => {
    await start();
    expect((await request("/api/clock-cache/v1")).status).toBe(404);
  });

  it("checks a listing without publishing a partial day, opening a movie or returning file names", async () => {
    const folder = "RecentClips/" + date;
    provider.add(folder, true);
    provider.add(folder + "/" + id + "-front.mp4");
    const second = provider.add(folder + "/" + id + "-back.mp4");
    await start();
    const base = "/api/archive/" + folder;
    const defaultOrder = await request(base + "/listing?order=default");
    const latestFirst = await request(base + "/listing?order=recent");
    const revision = defaultOrder.headers.get("ETag");
    expect(revision).toMatch(/^W\/"archive-1-/);
    expect(latestFirst.headers.get("ETag")).toBe(revision);
    expect(latestFirst.headers.get("Cache-Control")).toContain("no-store");
    expect(await latestFirst.json()).toEqual({ files: 2, joined: 0 });
    expect(await defaultOrder.json()).toEqual({ files: 2, joined: 0 });
    expect((await request(base + "/listing?order=other")).status).toBe(400);
    expect((await request("/api/archive/RecentClips/2026-02-31/listing?order=recent")).status).toBe(400);
    expect(await (await request("/api/archive")).json()).toEqual({ catalogs: [], days: [] });
    expect(provider.headerReads).toHaveLength(0);
    expect(provider.videoReads).toHaveLength(0);
    expect((await request(base)).headers.get("ETag")).toBe(revision);
    second.md5Checksum = "replaced";
    expect((await request(base + "/listing?order=recent")).headers.get("ETag")).not.toBe(revision);
  });

  it("refreshes cached fragment names across encoding profiles without changing the recording identity", async () => {
    const folder = "RecentClips/" + date;
    provider.add(folder, true);
    provider.add(folder + "/" + id + "-front.mp4");
    await start();
    const path = "/api/archive/" + folder;
    const first = await request(path);
    const tag = first.headers.get("ETag")!;
    expect(tag).toBeTruthy();
    const original = (await first.json()).events[0];
    vi.resetModules();
    serve.mockClear();
    vi.stubEnv("HLS_BITRATE", "4M");
    await start();
    const recheck = await request(path, { headers: { "If-None-Match": tag } });
    expect(recheck.status).toBe(200);
    expect(recheck.headers.get("ETag")).not.toBe(tag);
    const updated = (await recheck.json()).events[0];
    expect(updated.revision).toBe(original.revision);
    expect(updated.openingChunk).not.toBe(original.openingChunk);
  });

  it("checks the new Drive listing and carries over only unchanged clocks across a rollout", async () => {
    const peer = "http://teslacam-replay";
    const cachePath = "/api/clock-cache/v1";
    vi.stubEnv("CLOCK_HANDOFF_ORIGIN", peer);
    vi.stubEnv("APP_ORIGIN", "https://viewer.test");
    provider.add("RecentClips/" + date, true);
    const first = provider.add(`RecentClips/${date}/${id}-front.mp4`);
    const second = provider.add(`RecentClips/${date}/${date}_10-01-00-front.mp4`);
    const removed = `RecentClips/${date}/${date}_10-02-00-front.mp4`;
    provider.add(removed);
    first.resourceKey = "private-key";
    const day = "/api/archive/RecentClips/" + date;
    await start(); // An older pod with no snapshot must not prevent startup.
    expect((await request(day)).status).toBe(200);
    expect((await request(cachePath, { method: "POST" })).status).toBe(404);
    expect((await request(cachePath, { headers: { Origin: "https://other.test" } })).status).toBe(403);
    const snapshot = await request(cachePath);
    expect(snapshot.headers.get("Cache-Control")).toContain("no-store");
    const content = Buffer.from(await snapshot.clone().arrayBuffer());
    expect(content.length).toBeGreaterThan(0);
    expect(content.toString()).not.toMatch(/private-key|drive\.test|file-\d|2026-10/);
    expect(content.includes(Buffer.from(String(provider.captureTimes.get(first.id))))).toBe(false);

    provider.remove(removed);
    second.md5Checksum = "replacement";
    const changed = provider.captureTimes.get(second.id)! + 2000;
    provider.captureTimes.set(second.id, changed);
    provider.headerReads.length = 0;
    provider.requests.length = 0;
    vi.resetModules();
    serve.mockClear();
    const fetch = vi.fn(async (input: string | URL | Request, init?: RequestInit) =>
      String(input) === peer + cachePath ? snapshot : provider.fetch(input, init));
    vi.stubGlobal("fetch", fetch);
    await start();
    expect(fetch).toHaveBeenCalledWith(new URL(peer + cachePath), expect.objectContaining({ redirect: "error" }));
    expect((await request("/api/archive")).headers.get("Server-Timing")).toContain('handoff;desc="restored=3 entries=3"');
    const response = await request(day);
    expect(response.headers.get("Server-Timing")).toContain("inherited=1 local=0");
    const { events } = await response.json();
    expect(events.flatMap((entry: { clips: unknown[] }) => entry.clips).map((clip: { captureTimeMs: number }) => clip.captureTimeMs))
      .toEqual([provider.captureTimes.get(first.id), changed]);
    expect(provider.headerReads.length).toBeGreaterThan(0);
    expect(provider.headerReads.every((read) => read.url.pathname.includes(`/${second.id}/`))).toBe(true);
  });
  it.each(["unchanged", "changed", "another page", "many events", "newer scan"])(
    "prepares at most one small, complete event day per source from inherited clocks (%s)", async (scenario) => {
      const peer = "http://teslacam-replay";
      vi.stubEnv("CLOCK_HANDOFF_ORIGIN", peer);
      const type = "SavedClips";
      const folder = type + "/" + id;
      const catalog = "/api/archive/" + type;
      const day = catalog + "/" + date;
      const prepare = catalog + "?prepare=1";
      provider.add(type, true);
      provider.add(folder, true);
      const video = provider.add(`${folder}/${id}-front.mp4`);
      const json = provider.add(folder + "/event.json");
      provider.reads.set(json.id, { status: 200, body: "{}" });
      await start();
      await request(prepare);
      expect(provider.listsFor(folder)).toHaveLength(0); // No handoff yet.
      const original = await request(day);
      expect(original.status).toBe(200);
      const snapshot = await request("/api/clock-cache/v1");
      if (scenario === "changed") video.md5Checksum = "replaced";
      if (scenario === "another page") provider.add(folder + "/notes.txt");
      if (scenario === "many events") {
        for (let i = 1; i <= 3; i++) provider.add(`${type}/${date}_12-0${i}-00`, true);
      }
      provider.headerReads.length = provider.requests.length = 0;
      vi.resetModules();
      serve.mockClear();
      vi.stubGlobal("fetch", (input: string | URL | Request, init?: RequestInit) =>
        String(input) === peer + "/api/clock-cache/v1" ? snapshot : provider.fetch(input, init));
      await start();
      await request(catalog);
      expect(provider.listsFor(folder)).toHaveLength(0);
      if (scenario === "newer scan") {
        let release!: () => void;
        const held = new Promise<void>((resolve) => { release = resolve; });
        vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
          const response = await provider.fetch(input, init);
          if (new URL(input instanceof Request ? input.url : input).searchParams.get("pageSize") === "128") await held;
          return response;
        });
        await request(prepare);
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(provider.listsFor(folder)).toHaveLength(1);
        video.md5Checksum = "replaced";
        provider.captureTimes.set(video.id, provider.captureTimes.get(video.id)! + 10_000);
        const live = await request(day);
        release();
        await new Promise<void>((resolve) => setImmediate(resolve));
        expect(live.status).toBe(200);
        expect(live.headers.get("ETag")).not.toBe(original.headers.get("ETag"));
        expect((await (await request("/api/archive")).json()).days)
          .toEqual([{ ...await live.json(), etag: live.headers.get("ETag") }]);
        return;
      }
      for (const url of [prepare, prepare]) {
        expect(await (await request(url)).json()).toEqual({ type, dates: [date] });
      }
      // The mock gateway answers within the current turn. Let the optional
      // background task settle before checking negative cases.
      await new Promise<void>((resolve) => setImmediate(resolve));
      const preview = await (await request("/api/archive")).json();
      expect(provider.listsFor(folder)).toHaveLength(scenario === "many events" ? 0 : 1);
      expect(provider.headerReads).toHaveLength(0);
      expect(provider.videoReads).toHaveLength(0);
      if (scenario === "unchanged") {
        expect(preview.days).toEqual([{ ...await original.json(), etag: original.headers.get("ETag") }]);
      } else {
        expect(preview.days).toHaveLength(0);
      }
      expect((await request(day)).status).toBe(200);
      expect(provider.headerReads.length > 0).toBe(scenario === "changed");
    },
  );

  it.each(["RecentClips", "SavedClips", "SentryClips"])("previews an older %s day only on explicit request and rechecks its contents", async (type) => {
    const recent = type === "RecentClips";
    if (!recent) provider.add(type, true);
    const folder = type + "/" + (recent ? date : id);
    provider.add(folder, true);
    provider.add(type + "/" + (recent ? "2026-10-03" : "2026-10-03_10-00-00"), true);
    const camera = provider.add(`${folder}/${id}-front.mp4`);
    camera.resourceKey = "private-camera-key";
    await start();
    const path = `/api/archive/${type}/${date}`;
    const requestPreview = (etag?: string) => request(path + "?preview=1", etag ? { headers: { "If-None-Match": etag } } : {});
    await request("/api/archive/" + type);
    const first = await requestPreview();
    expect(first.status).toBe(200);
    expect(first.headers.has("X-Archive-Preview")).toBe(false);
    const tag = first.headers.get("ETag")!;
    expect(tag).toMatch(/^W\/"archive-1-/);
    const before = provider.requests.length;
    const cached = await requestPreview();
    expect(cached.headers.get("X-Archive-Preview")).toBe("1");
    expect(cached.headers.get("Access-Control-Expose-Headers")).toContain("X-Archive-Preview");
    expect(cached.headers.get("Cache-Control")).toBe("private, no-store");
    expect(cached.headers.get("ETag")).toBe(tag);
    const data = await cached.json();
    expect(data).toEqual(await first.json());
    expect(JSON.stringify(data)).not.toMatch(/sourceByCamera|private-camera-key|drive\.test|file-\d/);
    expect(provider.requests).toHaveLength(before);

    const confirmed = await requestPreview(tag);
    expect(confirmed.status).toBe(304);
    expect(confirmed.headers.has("X-Archive-Preview")).toBe(false);
    expect(provider.requests.length).toBeGreaterThan(before);
    const fresh = await request(path);
    expect(fresh.headers.has("X-Archive-Preview")).toBe(false);
    provider.add(`${folder}/${id}-back.mp4`);
    const changed = await request(path, { headers: { "If-None-Match": tag } });
    expect(changed.status).toBe(200);
    expect(changed.headers.get("ETag")).not.toBe(tag);
    expect((await changed.json()).events[0].clips[0].cameras).toContain("back");
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301_000);
    try {
      // Each side of the preview must be recent independently.
      expect((await requestPreview()).headers.has("X-Archive-Preview")).toBe(false);
      // Saved and Sentry have refreshed the catalog as part of the scan.
      // The direct Recent folder read left its catalog untouched.
      expect((await requestPreview()).headers.has("X-Archive-Preview")).toBe(!recent);
      await request("/api/archive/" + type);
      expect((await requestPreview()).headers.get("X-Archive-Preview")).toBe("1");
      now.mockReturnValue(Date.now() + 301_000);
      await request("/api/archive/" + type);
      expect((await requestPreview()).headers.has("X-Archive-Preview")).toBe(false);
    } finally { now.mockRestore(); }
    provider.remove(folder);
    await request("/api/archive/" + type);
    expect((await requestPreview()).headers.has("X-Archive-Preview")).toBe(false);
  });

  it("offers only recent, complete days from the existing index with public fields and no upstream work", async () => {
    const type = "SavedClips";
    provider.add(type, true);
    provider.add(type + "/" + id, true);
    const file = provider.add(`${type}/${id}/${id}-front.mp4`);
    file.resourceKey = "private-camera-key";
    await start();
    const preview = async () => {
      const before = provider.requests.length;
      const res = await request("/api/archive");
      expect(res.status).toBe(200);
      expect(res.headers.get("Cache-Control")).toBe("private, no-store");
      expect(provider.requests).toHaveLength(before);
      return res.json();
    };
    const empty = { catalogs: [], days: [] };
    expect(await preview()).toEqual(empty);
    await request("/api/archive/" + type);
    await request(`/api/events/${type}/${id}`);
    expect(await preview()).toEqual(empty);
    const path = `/api/archive/${type}/${date}`;
    const day = await request(path);
    const saved = await preview();
    expect(saved).toEqual({ catalogs: [{ type, dates: [date] }], days: [{ ...await day.json(), etag: day.headers.get("ETag") }] });
    expect(JSON.stringify(saved)).not.toMatch(/sourceByCamera|private-camera-key|drive\.test|file-\d/);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 301_000);
    try {
      expect(await preview()).toEqual(empty);
    } finally { now.mockRestore(); }
    await request(`/api/events/${type}/${id}?refresh=1`);
    expect(await preview()).toEqual(empty);
    await request(path);
    expect(await preview()).toEqual(saved);
    provider.remove(`${type}/${id}`);
    await request("/api/archive/" + type);
    expect(await preview()).toEqual(empty);
  });

  it.each(["RecentClips", "SavedClips", "SentryClips"])("reuses a verified %s listing for playback after a restart", async (type) => {
    const recent = type === "RecentClips";
    if (!recent) provider.add(type, true);
    const folder = type + "/" + (recent ? date : id);
    provider.add(folder, true);
    const front = provider.add(`${folder}/${id}-front.mp4`);
    const second = date + "_10-01-00";
    const back = provider.add(`${folder}/${second}-back.mp4`);
    if (recent) {
      front.hasThumbnail = true;
      front.thumbnailUrl = "/thumbnail/" + front.id;
      provider.thumbnails.set(front.id, { body: "preview", status: 200 });
    } else {
      const thumbnail = provider.add(folder + "/thumb.png");
      provider.reads.set(thumbnail.id, { body: "preview", status: 200 });
    }
    await start();
    const route = `/api/archive/${type}/${date}`;
    const day = await request(route);
    const tag = day.headers.get("ETag")!;
    expect(tag).toBeTruthy();

    vi.resetModules();
    serve.mockClear();
    await start();
    provider.headerReads.length = 0;
    const verified = await request(route, { headers: { "If-None-Match": tag } });
    expect(verified.status).toBe(304);
    expect(await (await request("/api/archive")).json()).toEqual({ catalogs: [], days: [] });
    provider.requests.length = 0;
    const manifest = `/api/hls/${type}/${id}/${second}/back/stream.m3u8`;
    expect((await request(manifest)).status).toBe(200);
    expect(ensureHlsSegments.mock.calls.at(-1)![0].url).toContain(`/file/${back.id}/`);
    const preview = await request(`/api/events/${type}/${id}/thumbnail` + (recent ? "?segment=" + id : ""));
    expect(await preview.text()).toBe("preview");
    expect(provider.requests).toHaveLength(1);
    expect(provider.headerReads).toHaveLength(0);

    provider.remove(`${folder}/${second}-back.mp4`);
    const refreshed = await request(route, { headers: { "If-None-Match": tag } });
    expect(refreshed.status).toBe(200);
    expect((await request(manifest)).status).toBe(404);
  });

  it("matches a recording across day and refresh responses and detects a replacement of a secondary camera", async () => {
    const folder = "RecentClips/" + date;
    provider.add(folder, true);
    provider.add(folder + "/" + id + "-front.mp4");
    const rear = provider.add(folder + "/" + id + "-back.mp4");
    rear.md5Checksum = "a".repeat(32);
    await start();
    const day = await (await request("/api/archive/" + folder)).json();
    const original = day.events[0];
    const refresh = async () => (await request("/api/events/RecentClips/" + id + "?refresh=1")).json();
    expect(original.revision).toMatch(/^[\w-]{43}$/);
    expect(original.openingChunk).toBe("chunk_0123456789abcdef_000.ts");
    provider.children.get(provider.entries.get(folder)!.id)!.reverse();
    expect(await refresh()).toEqual(original);
    rear.md5Checksum = "b".repeat(32);
    const changed = await refresh();
    expect(changed.revision).not.toBe(original.revision);
    expect({ ...changed, revision: original.revision }).toEqual(original);
    expect(JSON.stringify(changed)).not.toContain(rear.md5Checksum);
    delete rear.modifiedTime;
    delete rear.md5Checksum;
    const unverifiable = await refresh();
    expect(unverifiable.revision).toBeUndefined();
    expect(unverifiable.openingChunk).toBeUndefined();
  });

  it("checks changed Recent clocks while later pages load and reuses verified clocks without disk reads", async () => {
    const folder = "RecentClips/" + date;
    const day = provider.add(folder, true);
    const first = provider.add(folder + "/" + date + "_10-02-00-front.mp4");
    provider.add(folder + "/" + date + "_10-01-00-front.mp4");
    provider.add(folder + "/" + date + "_10-00-00-front.mp4");
    await start();
    const route = "/api/archive/" + folder;
    const snapshot = await request(route);
    const tag = snapshot.headers.get("ETag")!;
    expect(snapshot.status).toBe(200);
    await rm(path.join(testDirectory, "capture-time"), { recursive: true, force: true });
    provider.headerReads.length = 0;
    first.md5Checksum = "e".repeat(32);
    const changed = provider.captureTimes.get(first.id)! + 1000;
    provider.captureTimes.set(first.id, changed);
    let resume!: () => void;
    const laterPage = new Promise<void>((resolve) => { resume = resolve; });
    let waiting = false;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.searchParams.get("folderId") === day.id && url.searchParams.has("pageToken")) {
        waiting = true;
        await laterPage;
      }
      return provider.fetch(input, init);
    });
    const pending = request(route, { headers: { "If-None-Match": tag } });
    try {
      await vi.waitFor(() => expect(waiting && provider.headerReads.length > 0).toBe(true));
    } finally {
      resume();
    }
    const updated = await pending;
    expect(updated.status).toBe(200);
    expect(updated.headers.get("ETag")).not.toBe(tag);
    expect((await updated.json()).events[0].clips[2].captureTimeMs).toBe(changed);
    expect(provider.headerReads.every(({ url }) => url.pathname.includes(first.id))).toBe(true);

    // A different browser can still have the exact current listing.
    // If the old version reappears, let its validator win without I/O.
    delete first.md5Checksum;
    provider.headerReads.length = 0;
    const previous = await request(route, { headers: { "If-None-Match": tag } });
    expect(previous.status).toBe(304);
    expect(provider.headerReads).toHaveLength(0);
  });

  it("uses a newly arrived Front clock even if a different angle was already timed", async () => {
    const folder = "RecentClips/" + date;
    provider.add(folder, true);
    provider.add(folder + "/" + id + "-back.mp4");
    await start();
    const route = "/api/archive/" + folder;
    const snapshot = await request(route);
    const first = provider.add(folder + "/" + id + "-front.mp4");
    const changed = provider.captureTimes.get(first.id)! + 5000;
    provider.captureTimes.set(first.id, changed);
    const update = await request(route, { headers: { "If-None-Match": snapshot.headers.get("ETag")! } });
    expect(update.status).toBe(200);
    expect((await update.json()).events[0].clips[0].captureTimeMs).toBe(changed);
  });

  it.each(["RecentClips", "SavedClips", "SentryClips"])("revalidates %s from a complete listing without reading media", async (type) => {
    const recent = type === "RecentClips";
    if (!recent) provider.add(type, true);
    const folder = type + "/" + (recent ? date : id);
    provider.add(folder, true);
    const front = provider.add(folder + "/" + id + "-front.mp4");
    provider.add(folder + "/" + id + "-back.mp4");
    const other = folder + "/" + id + "-left_repeater.mp4";
    provider.add(other);
    if (!recent) {
      const json = provider.add(folder + "/event.json");
      provider.reads.set(json.id, { body: '{"city":"Oakland"}', status: 200 });
    }
    await start();
    const route = "/api/archive/" + type + "/" + date;
    const first = await request(route);
    const original = await first.json();
    expect(first.status).toBe(200);
    const tag = first.headers.get("ETag")!;
    expect(tag).toContain('W/"archive-1-');
    const ifSame = (etag: string) => request(route, { headers: { "If-None-Match": etag } });
    expect(provider.headerReads.length).toBeGreaterThan(0);
    await rm(path.join(testDirectory, "capture-time"), { recursive: true, force: true });
    provider.headerReads.length = 0;
    provider.requests.length = 0;
    provider.children.get(provider.entries.get(folder)!.id)!.reverse();
    const same = await ifSame(tag);
    expect(same.status).toBe(304);
    expect(same.headers.get("ETag")).toBe(tag);
    expect(await same.text()).toBe("");
    expect(provider.listsFor(folder)).toHaveLength(2);
    expect(provider.requests.some((url) => url.pathname.startsWith("/file/"))).toBe(false);
    expect(provider.headerReads).toHaveLength(0);
    expect(provider.videoReads).toHaveLength(0);
    // Same length and mtime, different content.
    front.md5Checksum = "d".repeat(32);
    const changed = provider.captureTimes.get(front.id)! + 1000;
    provider.captureTimes.set(front.id, changed);
    const replacement = await ifSame(tag);
    expect(replacement.status).toBe(200);
    expect(replacement.headers.get("ETag")).not.toBe(tag);
    const body = await replacement.json();
    expect(body.events[0].id).toBe(original.events[0].id);
    expect(body.events[0].clips[0].captureTimeMs).toBe(changed);
    expect(provider.headerReads.length).toBeGreaterThan(0);
    provider.remove(other);
    const fewer = await ifSame(replacement.headers.get("ETag")!);
    expect(fewer.status).toBe(200);
    expect((await fewer.json()).events[0].clips[0].cameras.sort()).toEqual(["back", "front"]);
    expect((await ifSame("invalid")).status).toBe(200);
    provider.remove(folder);
    expect((await ifSame(fewer.headers.get("ETag")!)).status).toBe(404);
  });
});

describe("playback without a restored index", () => {
  it.each(["0", "-1", "invalid", "1.5", undefined])("rejects an invalid Saved clip size %s before opening a stream", async (size) => {
    const id = "2026-11-01_01-02-03";
    provider.add("SavedClips", true);
    provider.add("SavedClips/" + id, true);
    const file = provider.add("SavedClips/" + id + "/" + id + "-front.mp4");
    file.size = size;
    await start();
    const response = await request(`/api/hls/SavedClips/${id}/${id}/front/stream.m3u8`);
    expect(response.status).toBe(502);
    expect(ensureHlsSegments).not.toHaveBeenCalled();
    expect(provider.videoReads).toHaveLength(0);
  });
});

describe("RecentClips archive API", () => {
  it("keeps a repeated local hour in capture order and reuses bounded header metadata", async () => {
    const directory = "RecentClips/2026-11-01";
    provider.add(directory, true);
    const samples = [
      ["2026-11-01_01-58-02", "2026-11-01T08:58:02Z"],
      ["2026-11-01_01-59-02", "2026-11-01T08:59:02Z"],
      ["2026-11-01_01-00-03", "2026-11-01T09:00:03Z"],
      ["2026-11-01_01-01-03", "2026-11-01T09:01:03Z"],
    ];
    const files = samples.map(([timestamp, utc]) => {
      const file = provider.add(`${directory}/${timestamp}-front.mp4`);
      provider.captureTimes.set(file.id, Date.parse(utc));
      return file;
    });
    await start();
    const loaded = await page();
    expect(loaded.events).toHaveLength(1);
    expect(loaded.events[0].clips.map((clip: { timestamp: string; captureTimeMs: number }) => [clip.timestamp, clip.captureTimeMs]))
      .toEqual(samples.map(([timestamp, utc]) => [timestamp, Date.parse(utc)]));
    expect(provider.headerReads.length).toBeGreaterThan(0);
    expect(provider.headerReads.every(({ bytes }) => bytes <= 4096)).toBe(true);
    expect(provider.videoReads).toHaveLength(0);
    const headerReads = provider.headerReads.length;
    await page();
    expect(provider.headerReads).toHaveLength(headerReads);
    const eventId = loaded.events[0].id;
    const response = await request(`/api/hls/RecentClips/${eventId}/${samples[2][0]}/front/stream.m3u8`);
    expect(response.status).toBe(200);
    expect(ensureHlsSegments.mock.calls.at(-1)![0].url).toContain(`/file/${files[2].id}/`);
  });

  it("serves native stills using only bounded recording-header reads", async () => {
    const folder = "RecentClips/2026-10-02";
    provider.add(folder, true);
    const ids = ["2026-10-02_10-00-00", "2026-10-02_11-00-00"];
    const files = ids.map((id, index) => {
      const file = provider.add(`${folder}/${id}-front.mp4`);
      file.hasThumbnail = true;
      file.thumbnailVersion = String(index + 1);
      file.thumbnailUrl = `/thumbnail/${file.id}?resourceKey=PREVIEW_PRIVATE`;
      provider.thumbnails.set(file.id, { body: `still-${index}`, status: 200 });
      return file;
    });
    await start();
    const loaded = await page();
    expect(loaded.events).toHaveLength(2);
    expect(provider.requests.some((url) => url.pathname.startsWith("/thumbnail/"))).toBe(false);
    expect(provider.videoReads).toHaveLength(0);
    for (const [index, id] of ids.entries()) {
      const event = loaded.events.find((item: { id: string }) => item.id === id);
      expect(event.hasThumbnail).toBe(true);
      expect(event.thumbnailVersion).toMatch(/^[a-f0-9]{16}$/);
      expect(JSON.stringify(event)).not.toMatch(/PREVIEW_PRIVATE|thumbnailSource|sourceByCamera|thumbnailUrl|drive\.test/);
      const response = await request(`/api/events/RecentClips/${id}/thumbnail?v=${event.thumbnailVersion}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("Content-Type")).toBe("image/jpeg");
      expect(response.headers.get("Cache-Control")).toBe("private, max-age=86400");
      expect(await response.text()).toBe(`still-${index}`);
      expect(provider.requests.some((url) => url.pathname === `/thumbnail/${files[index].id}`
        && url.searchParams.get("resourceKey") === "PREVIEW_PRIVATE")).toBe(true);
    }
    expect(provider.videoReads).toHaveLength(0);
    expect(ensureHlsSegments).not.toHaveBeenCalled();
    expect(extractTelemetryFromBuffer).not.toHaveBeenCalled();
  });

  it("updates a native preview's version without changing its video identity", async () => {
    const id = "2026-10-02_10-00-00";
    provider.add("RecentClips/2026-10-02", true);
    const file = provider.add(`RecentClips/2026-10-02/${id}-front.mp4`);
    provider.add(`RecentClips/2026-10-02/${id}-back.mp4`);
    provider.add(`RecentClips/2026-10-02/${id}-right_repeater.mp4`);
    Object.assign(file, { hasThumbnail: true, thumbnailVersion: "1", thumbnailUrl: `/thumbnail/${file.id}` });
    provider.thumbnails.set(file.id, { body: "old still", status: 200 });
    await start();
    const first = (await page()).events[0];
    expect(first.clips[0].cameras).toEqual(["front", "right_repeater", "back"]);
    expect(await (await request(`/api/events/RecentClips/${id}/thumbnail`)).text()).toBe("old still");
    expect((await request(hls(id, "front"))).status).toBe(200);
    const videoIdentity = ensureHlsSegments.mock.calls.at(-1)![0];
    file.thumbnailVersion = "2";
    provider.thumbnails.set(file.id, { body: "new still", status: 200 });
    const second = (await page()).events[0];
    expect(second.thumbnailVersion).not.toBe(first.thumbnailVersion);
    expect(await (await request(`/api/events/RecentClips/${id}/thumbnail`)).text()).toBe("new still");
    expect((await request(hls(id, "front"))).status).toBe(200);
    expect(ensureHlsSegments.mock.calls.at(-1)![0]).toEqual({ ...videoIdentity, observe: expect.any(Function) });
    file.hasThumbnail = false;
    const absent = (await page()).events[0];
    expect(absent.hasThumbnail).toBe(false);
    expect(absent.thumbnailVersion).toBeUndefined();
    expect((await request(`/api/events/RecentClips/${id}/thumbnail`)).status).toBe(404);
  });

  it("reports native image failures without attempting another representation or video read", async () => {
    const id = "2026-10-02_10-00-00";
    provider.add("RecentClips/2026-10-02", true);
    const file = provider.add(`RecentClips/2026-10-02/${id}-front.mp4`);
    Object.assign(file, { hasThumbnail: true, thumbnailVersion: "1", thumbnailUrl: `/thumbnail/${file.id}` });
    provider.thumbnails.set(file.id, { body: "provider unavailable", status: 503 });
    await start();
    await page();
    const failed = await request(`/api/events/RecentClips/${id}/thumbnail`);
    expect(failed.status).toBe(502);
    expect(await failed.json()).toEqual({ error: "Cannot read thumbnail: HTTP 503" });
    expect(provider.requests.filter((url) => url.pathname.startsWith("/thumbnail/"))).toHaveLength(1);
    expect(provider.videoReads).toHaveLength(0);
  });

  it.each(["missing availability", "external image URL"])("fails explicitly for %s", async (fault) => {
    provider.add("RecentClips/2026-10-02", true);
    const file = provider.add("RecentClips/2026-10-02/2026-10-02_10-00-00-front.mp4");
    if (fault === "missing availability") delete file.hasThumbnail;
    else Object.assign(file, { hasThumbnail: true, thumbnailUrl: "https://lh3.googleusercontent.com/SIGNED_PRIVATE" });
    await start();
    const response = await request("/api/events/page?type=RecentClips");
    expect(response.status).toBe(500);
    expect(JSON.stringify(await response.json())).not.toContain("SIGNED_PRIVATE");
    expect(provider.requests.every((url) => url.origin === "http://drive.test")).toBe(true);
  });

  it("browses dated clips, ignores metadata, and plays the retained file ID", async () => {
    provider.add("RecentClips/metadata", true);
    provider.add("RecentClips/metadata/thumb.png");
    provider.add("RecentClips/2026-10-02", true);
    const segment = "2026-10-02_02-13-03";
    const file = provider.add(`RecentClips/2026-10-02/${segment}-back.mp4`);
    await start();
    expect(provider.listsFor("RecentClips")).toHaveLength(0);
    const result = await page();
    expect(result.events).toMatchObject([{ id: segment, clips: [{ cameras: ["back"] }] }]);
    expect(result.events[0].clips[0].sourceByCamera).toBeUndefined();
    expect(provider.listsFor("RecentClips/metadata")).toHaveLength(0);
    const resolveCount = provider.requests.filter((url) => url.pathname === "/api/resolve").length;
    expect((await request(hls(segment, "back"))).status).toBe(200);
    expect(ensureHlsSegments.mock.calls[0][0].url).toContain(`/file/${file.id}/`);
    expect(ensureHlsSegments.mock.calls[0].at(-1)).toBe(0);
    expect((await request(`${hls(segment, "back")}?start=41`)).status).toBe(200);
    expect(ensureHlsSegments.mock.calls.at(-1)!.at(-1)).toBe(41);
    for (const value of ["-1", "Infinity", "bad", "1.2"]) {
      expect((await request(`${hls(segment, "back")}?start=${value}`)).status).toBe(400);
    }
    expect(provider.requests.filter((url) => url.pathname === "/api/resolve")).toHaveLength(resolveCount);
  });

  it("loads one complete calendar day per page without scanning older days or legacy roots", async () => {
    for (const date of ["2026-10-02", "2026-10-01", "2026-09-30"]) provider.add(`RecentClips/${date}`, true);
    const files = [
      "RecentClips/2026-10-02/2026-10-02_10-00-00-front.mp4",
      "RecentClips/2026-10-02/2026-10-02_09-00-00-front.mp4",
      "RecentClips/2026-10-02/2026-10-02_08-00-00-front.mp4",
      "RecentClips/2026-10-01/2026-10-01_10-00-00-front.mp4",
      "RecentClips/2026-09-30/2026-09-30_11-00-00-front.mp4",
    ];
    for (const file of files) provider.add(file);
    provider.add(`${LEGACY}/2026-09-29_10-00-00-front.mp4`);
    await start();
    const first = await page();
    expect(first.events).toHaveLength(3);
    expect(first.nextPageToken).toBe("2026-10-01");
    expect(first.nextPageDate).toBe("2026-10-02");
    expect(provider.listsFor("RecentClips/2026-10-02")).toHaveLength(2);
    expect(provider.listsFor("RecentClips/2026-10-01")).toHaveLength(0);
    expect(provider.listsFor(LEGACY)).toHaveLength(0);
    const second = await page(first.nextPageToken);
    expect(second.nextPageDate).toBe("2026-10-01");
    const last = await page(second.nextPageToken);
    expect(last.nextPageToken).toBeNull();
    expect(last.nextPageDate).toBeNull();
    expect([...first.events, ...second.events, ...last.events].map((event: { id: string }) => event.id))
      .toEqual(files.map((file) => file.split("/").at(-1)!.slice(0, 19)));
    expect(provider.videoReads).toHaveLength(0);
  });

  it("plays a backfilled recording from its canonical dated path without probing preserved roots", async () => {
    const segment = "2026-08-20_12-00-00";
    provider.add("RecentClips/2026-08-20", true);
    const file = provider.add(`RecentClips/2026-08-20/${segment}-front.mp4`);
    provider.add(`${LEGACY}/${segment}-front.mp4`);
    await start();
    expect((await request(hls(segment, "front"))).status).toBe(200);
    expect(ensureHlsSegments.mock.calls[0][0].url).toContain(`/file/${file.id}/`);
    expect(provider.listsFor(LEGACY)).toHaveLength(0);
    expect(provider.requests.filter((url) => url.pathname === "/api/resolve")).toHaveLength(1);
  });

  it("discovers dates added after startup when the recording list is refreshed", async () => {
    await start();
    expect((await page()).events).toEqual([]);
    provider.add("RecentClips/2026-10-20", true);
    const segment = "2026-10-20_12-00-00";
    provider.add(`RecentClips/2026-10-20/${segment}-front.mp4`);
    expect((await page()).events.map((event: { id: string }) => event.id)).toEqual([segment]);
  });

  it.each(["recording", "video"])("restores a %s from a date added after startup without browsing", async (kind) => {
    await start();
    const date = "RecentClips/2026-10-20";
    const segment = "2026-10-20_12-00-00";
    provider.add(date, true);
    const file = provider.add(`${date}/${segment}-front.mp4`);
    if (kind === "recording") {
      const response = await request(`/api/events/RecentClips/${segment}`);
      expect(response.status).toBe(200);
      expect((await response.json()).clips[0].cameras).toEqual(["front"]);
    }
    expect((await request(hls(segment, "front"))).status).toBe(200);
    expect(ensureHlsSegments.mock.calls[0][0].url).toContain(`/file/${file.id}/`);
  });

  it("surfaces canonical root listing failure instead of serving a stale date list", async () => {
    await start();
    const rootId = provider.entries.get("RecentClips")!.id;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/api/list" && url.searchParams.get("folderId") === rootId) return new Response("Provider failure", { status: 503 });
      return provider.fetch(input, init);
    });
    const response = await request("/api/events/page?type=RecentClips");
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: `Failed to list Drive folder ${rootId}: 503` });
  });

  it("recovers an evicted fragment once and serves later reads directly", async () => {
    const segment = "2026-10-20_12-00-00";
    const chunk = "chunk_0123456789abcdef_042.ts";
    const route = hls(segment, "front").replace("stream.m3u8", chunk);
    provider.add("RecentClips/2026-10-20", true);
    provider.add(`RecentClips/2026-10-20/${segment}-front.mp4`);
    await start();
    ensureHlsSegments.mockImplementationOnce(async () => {
      await writeFile(path.join(testDirectory, chunk), "recovered");
      return true;
    });
    const first = await request(route);
    expect(first.status).toBe(200);
    expect(first.headers.get("Cache-Control")).toBe("private, max-age=86400, immutable");
    expect(await first.text()).toBe("recovered");
    expect(ensureHlsSegments.mock.calls[0].at(-1)).toBe(chunk);
    const cached = await request(route);
    expect(await cached.text()).toBe("recovered");
    expect(cached.headers.get("Server-Timing")).toMatch(/app;dur=[\d.]+, drive;dur=0\.0(?:,|$)/);
    expect(ensureHlsSegments).toHaveBeenCalledTimes(1);
    // A complete movie can be shorter than the request. Do not loop.
    expect((await request(route.replace("042.ts", "777.ts"))).status).toBe(404);
    expect(ensureHlsSegments).toHaveBeenCalledTimes(2);
  });

  it("uses only local large Front fragments for fast Grid hints", async () => {
    await start();
    provider.requests.length = 0; // Exclude the startup folder check.
    const { GridPreviews } = await import("./grid-preview.js");
    const read = vi.spyOn(GridPreviews.prototype, "read").mockResolvedValue({ data: Buffer.from("preview"), timing: "grid-cache" });
    const ahead = vi.spyOn(GridPreviews.prototype, "prepareNext");
    const segment = "2026-10-20_12-00-00";
    const chunk = "chunk_0123456789abcdef_041.ts";
    const route = hls(segment, "front").replace("stream.m3u8", "grid-v2/" + chunk);
    const headers = { "X-Grid-Playing": "1" };
    try {
      await writeFile(path.join(testDirectory, chunk), "small");
      expect((await request(route, { headers })).status).toBe(200);
      await writeFile(path.join(testDirectory, chunk), Buffer.alloc(1024 * 1024));
      expect((await request(route)).status).toBe(200);
      expect((await request(route.replace("/front/", "/back/"), { headers })).status).toBe(200);
      expect((await request(route, { headers: { ...headers, "X-Playback-Prefetch": "1" } })).status).toBe(200);
      expect(ahead).not.toHaveBeenCalled();
      const preview = await request(route, { headers });
      expect(await preview.text()).toBe("preview");
      const timing = preview.headers.get("Server-Timing");
      expect(timing).toContain("grid-cache");
      expect(timing).toContain("app;dur=");
      expect(timing).toContain("drive;dur=0.0");
      expect(ahead).toHaveBeenCalledOnce();
      await ahead.mock.results[0].value;
      // A missing next fragment must never trigger a rebuild or source lookup.
      expect(read).toHaveBeenCalledTimes(5);
      const legacy = await request(route.replace("grid-v2", "grid-v1"));
      expect(await legacy.text()).toBe("preview");
      expect(legacy.headers.get("Cache-Control")).toBe("private, no-store");
      expect(ensureHlsSegments).not.toHaveBeenCalled();
      expect(provider.requests).toHaveLength(0);
    } finally {
      read.mockRestore();
      ahead.mockRestore();
    }
  });

  it("distinguishes missing chunks from a broken cache path", async () => {
    await start();
    const route = "/api/hls/RecentClips/2026-10-20_12-00-00/2026-10-20_12-00-00/front/chunk_0123456789abcdef_000.ts";
    expect((await request(route)).status).toBe(404);
    expect((await request(route.replace("/front/", "/front/grid-v2/"))).status).toBe(404);
    expect((await request(route.replace("/front/", "/front/invalid/"))).status).toBe(404);
    expect((await request(route.replace("/front/", "/invalid/grid-v2/"))).status).toBe(400);
    await rm(testDirectory, { recursive: true });
    await writeFile(testDirectory, "not a cache directory");
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      expect((await request(route)).status).toBe(500);
      expect(log).toHaveBeenCalledWith(expect.objectContaining({ code: "ENOTDIR" }));
    } finally {
      log.mockRestore();
    }
  });

  it.each(["0", "-1", "invalid", undefined])("rejects invalid video size %s before playback", async (size) => {
    const day = "2026-10-20";
    const segment = `${day}_12-00-00`;
    provider.add(`RecentClips/${day}`, true);
    const file = provider.add(`RecentClips/${day}/${segment}-front.mp4`);
    file.size = size;
    await start();
    const listing = await request("/api/events/page?type=RecentClips");
    expect(listing.status).toBe(500);
    expect(await listing.json()).toMatchObject({ error: expect.stringContaining("no valid video size") });
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const playback = await request(hls(segment, "front"));
      expect(playback.status).toBe(500);
      expect(await playback.text()).toBe("Internal Server Error");
      expect(log).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining("no valid video size") }));
    } finally {
      log.mockRestore();
    }
    expect(ensureHlsSegments).not.toHaveBeenCalled();
    expect(provider.videoReads).toHaveLength(0);
  });

  it("rejects unsupported camera files rather than counting footage the player cannot show", async () => {
    provider.add("RecentClips/2026-10-20", true);
    provider.add("RecentClips/2026-10-20/2026-10-20_12-00-00-cabin.mp4");
    await start();
    const response = await request("/api/events/page?type=RecentClips");
    expect(response.status).toBe(500);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining("Unsupported RecentClips camera") });
  });

  it("rejects flat files instead of silently hiding footage uploaded in an unsupported layout", async () => {
    provider.add("RecentClips/2026-10-02_12-00-00-front.mp4");
    await start();
    const response = await request("/api/events/page?type=RecentClips");
    expect(response.status).toBe(500);
    expect((await response.json()).error).toContain("expected YYYY-MM-DD folders");
  });

  it("restores a complete session even when Drive splits its cameras across metadata pages", async () => {
    provider.add("RecentClips/2026-10-02", true);
    const segments = ["2026-10-02_10-00-00", "2026-10-02_10-01-00", "2026-10-02_10-02-00"];
    for (const segment of segments) provider.add(`RecentClips/2026-10-02/${segment}-front.mp4`);
    provider.add(`RecentClips/2026-10-02/${segments[1]}-back.mp4`);
    await start();
    const response = await request(`/api/events/RecentClips/${segments[1]}`);
    expect(response.status).toBe(200);
    const event = await response.json();
    expect(event.clips.map((clip: { timestamp: string }) => clip.timestamp)).toEqual(segments);
    expect(event.clips[1].cameras).toEqual(["front", "back"]);
    expect(provider.listsFor("RecentClips/2026-10-02")).toHaveLength(2);
    const requestsBefore = provider.requests.length;
    expect((await request(`/api/events/RecentClips/${segments[1]}`)).status).toBe(200);
    expect(provider.requests).toHaveLength(requestsBefore);
  });

  it("replaces the entire Recent partition when an older client reloads its page", async () => {
    const date = "2026-10-02";
    const folder = `RecentClips/${date}`;
    const early = date + "_10-00-00";
    const late = date + "_10-01-00";
    provider.add(folder, true);
    provider.add(`${folder}/${early}-front.mp4`);
    provider.add(`${folder}/${late}-front.mp4`);
    provider.add(`${folder}/${late}-back.mp4`);
    await start();
    expect((await page()).events[0].id).toBe(early);
    provider.remove(`${folder}/${early}-front.mp4`);
    provider.remove(`${folder}/${late}-back.mp4`);
    const current = await page();
    expect(current.events).toMatchObject([{ id: late, clips: [{ timestamp: late, cameras: ["front"] }] }]);
    expect((await request(`/api/events/RecentClips/${early}`)).status).toBe(404);
    expect((await request(hls(late, "back"))).status).toBe(404);
  });

  it("indexes all sessions from a bookmark scan and replaces them together after a split", async () => {
    const date = "2026-10-02";
    const folder = `RecentClips/${date}`;
    const [first, bridge, last, other] = ["10-00", "10-02", "10-04", "18-00"].map((time) => `${date}_${time}-00`);
    provider.add(folder, true);
    for (const id of [first, bridge, last, other]) provider.add(`${folder}/${id}-front.mp4`);
    await start();
    const bookmark = (id: string, suffix = "") => request(`/api/events/RecentClips/${id}${suffix}`);
    expect((await (await bookmark(last)).json()).id).toBe(first);
    const count = provider.requests.length;
    expect((await (await bookmark(other)).json()).id).toBe(other);
    expect(provider.requests).toHaveLength(count);
    provider.remove(`${folder}/${bridge}-front.mp4`);
    expect((await (await bookmark(last, "?refresh=1")).json()).id).toBe(last);
    expect((await (await bookmark(first)).json()).clips).toHaveLength(1);
    expect((await bookmark(bridge)).status).toBe(404);
  });

  it("retains session aliases and private sources while refresh replaces removed cameras", async () => {
    const date = "RecentClips/2026-10-02";
    provider.add(date, true);
    const early = "2026-10-02_10-00-00";
    const middle = "2026-10-02_10-01-00";
    const late = "2026-10-02_10-02-00";
    provider.add(`${date}/${early}-front.mp4`);
    const front = provider.add(`${date}/${middle}-front.mp4`);
    const back = provider.add(`${date}/${middle}-back.mp4`);
    provider.add(`${date}/${late}-front.mp4`);
    await start();
    const first = await page();
    expect(first.events).toMatchObject([{ id: early, clips: [
      { timestamp: early }, { timestamp: middle, cameras: ["front", "back"] }, { timestamp: late },
    ] }]);
    expect(first.events[0].clips.every((clip: { sourceByCamera?: unknown }) => clip.sourceByCamera === undefined)).toBe(true);
    for (const alias of [early, middle, late]) {
      const response = await request(`/api/events/RecentClips/${alias}`);
      expect(response.status).toBe(200);
      expect((await response.json()).id).toBe(early);
    }
    const requestsBefore = provider.requests.length;
    for (const [camera, source] of [["front", front], ["back", back]] as const) {
      expect((await request(`/api/hls/RecentClips/${late}/${middle}/${camera}/stream.m3u8`)).status).toBe(200);
      expect(ensureHlsSegments.mock.calls.at(-1)![0].url).toContain(`/file/${source.id}/`);
    }
    expect(provider.requests).toHaveLength(requestsBefore);
    provider.remove(`${date}/${middle}-back.mp4`);
    const refreshed = await request(`/api/events/RecentClips/${middle}?refresh=1`);
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json()).clips[1].cameras).toEqual(["front"]);
    const beforeAliasReads = provider.requests.length;
    for (const alias of [early, middle, late]) {
      const event = await (await request(`/api/events/RecentClips/${alias}`)).json();
      expect(event.clips).toHaveLength(3);
      expect(event.clips[1].cameras).toEqual(["front"]);
    }
    expect(provider.requests).toHaveLength(beforeAliasReads);
    for (const segment of [early, middle, late]) provider.remove(`${date}/${segment}-front.mp4`);
    expect((await request(`/api/events/RecentClips/${late}?refresh=1`)).status).toBe(404);
    for (const alias of [early, middle, late]) expect((await request(`/api/events/RecentClips/${alias}`)).status).toBe(404);
  });

  it("shares telemetry across Recent aliases and invalidates refreshed source versions", async () => {
    const early = "2026-10-02_10-00-00";
    const middle = "2026-10-02_10-01-00";
    const late = "2026-10-02_10-02-00";
    provider.add("RecentClips/2026-10-02", true);
    provider.add(`RecentClips/2026-10-02/${early}-front.mp4`);
    const front = provider.add(`RecentClips/2026-10-02/${middle}-front.mp4`);
    provider.add(`RecentClips/2026-10-02/${middle}-back.mp4`);
    provider.add(`RecentClips/2026-10-02/${late}-front.mp4`);
    provider.reads.set(front.id, { body: "original video bytes", status: 200 });
    await start();
    for (const alias of [early, middle, late]) {
      expect((await request(`/api/events/RecentClips/${alias}`)).status).toBe(200);
    }
    await page();

    const beforeAliases = provider.requests.length;
    for (const alias of [early, middle, late]) {
      const response = await request(`/api/video/RecentClips/${alias}/${middle}/telemetry`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ hasSei: false });
    }
    expect(provider.requests).toHaveLength(beforeAliases + 1);
    expect(extractTelemetryFromBuffer).toHaveBeenCalledTimes(1);
    expect(extractTelemetryFromBuffer).toHaveBeenNthCalledWith(1, Buffer.from("original video bytes"));

    front.modifiedTime = "2026-10-02T11:00:00Z";
    provider.reads.set(front.id, { body: "updated video bytes", status: 200 });
    expect((await request(`/api/events/RecentClips/${middle}?refresh=1`)).status).toBe(200);
    const afterRefresh = provider.requests.length;
    for (const alias of [early, middle, late]) {
      const response = await request(`/api/video/RecentClips/${alias}/${middle}/telemetry`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ hasSei: false });
    }
    expect(provider.requests).toHaveLength(afterRefresh + 1);
    expect(extractTelemetryFromBuffer).toHaveBeenCalledTimes(2);
    expect(extractTelemetryFromBuffer).toHaveBeenNthCalledWith(2, Buffer.from("updated video bytes"));
  });

  it("uses indexed Saved snapshots until explicit refresh replaces removed cameras and folders", async () => {
    const id = "2026-10-02_10-00-00";
    const folder = `SavedClips/${id}`;
    provider.add("SavedClips", true);
    provider.add(folder, true);
    provider.add(`${folder}/${id}-front.mp4`);
    provider.add(`${folder}/${id}-back.mp4`);
    await start();
    expect((await request(`/api/events/SavedClips/${id}`)).status).toBe(200);
    provider.remove(`${folder}/${id}-back.mp4`);
    const before = provider.requests.length;
    const indexed = await request(`/api/events/SavedClips/${id}`);
    expect((await indexed.json()).clips[0].cameras).toEqual(["front", "back"]);
    expect(provider.requests).toHaveLength(before);
    const refreshed = await request(`/api/events/SavedClips/${id}?refresh=1`);
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json()).clips[0].cameras).toEqual(["front"]);
    provider.resolveFailures.set(folder, 503);
    expect((await request(`/api/events/SavedClips/${id}?refresh=1`)).status).toBe(500);
    provider.resolveFailures.delete(folder);
    provider.remove(folder);
    expect((await request(`/api/events/SavedClips/${id}?refresh=1`)).status).toBe(404);
    expect((await request(`/api/events/SavedClips/${id}`)).status).toBe(404);
  });

  it("replaces a Recent refreshed scope, preserves aliases, and never treats provider failure as deletion", async () => {
    const id = "2026-10-02_10-00-00";
    const date = "RecentClips/2026-10-02";
    provider.add(date, true);
    const front = `${date}/${id}-front.mp4`;
    const back = `${date}/${id}-back.mp4`;
    provider.add(front);
    provider.add(back);
    await start();
    expect((await request(`/api/events/RecentClips/${id}`)).status).toBe(200);
    provider.remove(back);
    const before = provider.requests.length;
    expect((await (await request(`/api/events/RecentClips/${id}`)).json()).clips[0].cameras).toEqual(["front", "back"]);
    expect(provider.requests).toHaveLength(before);
    const refreshed = await request(`/api/events/RecentClips/${id}?refresh=1`);
    expect(refreshed.status).toBe(200);
    expect((await refreshed.json()).clips[0].cameras).toEqual(["front"]);
    provider.resolveFailures.set(date, 503);
    expect((await request(`/api/events/RecentClips/${id}?refresh=1`)).status).toBe(500);
    provider.resolveFailures.delete(date);
    expect((await (await request(`/api/events/RecentClips/${id}`)).json()).clips[0].cameras).toEqual(["front"]);
    provider.remove(front);
    expect((await request(`/api/events/RecentClips/${id}?refresh=1`)).status).toBe(404);
    expect((await request(`/api/events/RecentClips/${id}`)).status).toBe(404);
  });

  it("publishes a thumbnail version without leaking private Drive source fields", async () => {
    const id = "2026-10-02_10-00-00";
    provider.add("SavedClips", true);
    provider.add(`SavedClips/${id}`, true);
    const camera = provider.add(`SavedClips/${id}/${id}-front.mp4`);
    camera.resourceKey = "private-camera-key";
    const thumbnail = provider.add(`SavedClips/${id}/thumb.png`);
    thumbnail.resourceKey = "private-thumbnail-key";
    thumbnail.mimeType = "image/png";
    thumbnail.modifiedTime = "2026-10-02T10:00:00Z";
    await start();
    const original = await (await request(`/api/events/SavedClips/${id}`)).json();
    expect(original.thumbnailVersion).toMatch(/^[0-9a-f]{16}$/);
    expect(original).not.toHaveProperty("thumbnailSource");
    expect(original.clips[0]).not.toHaveProperty("sourceByCamera");
    expect(JSON.stringify(original)).not.toMatch(/private-camera-key|private-thumbnail-key|drive\.test|file-\d/);
    thumbnail.modifiedTime = "2026-10-02T11:00:00Z";
    const refreshed = await (await request(`/api/events/SavedClips/${id}?refresh=1`)).json();
    expect(refreshed.thumbnailVersion).toMatch(/^[0-9a-f]{16}$/);
    expect(refreshed.thumbnailVersion).not.toBe(original.thumbnailVersion);
    provider.reads.set(thumbnail.id, { body: "Provider unavailable", status: 503 });
    const failedThumbnail = await request(`/api/events/SavedClips/${id}/thumbnail`);
    expect(failedThumbnail.status).toBe(502);
    expect(await failedThumbnail.json()).toEqual({ error: "Cannot read thumbnail: HTTP 503" });
  });

  it("loads driving data from a restored day without rescanning the folder or reading headers", async () => {
    const id = "2026-10-02_10-00-00";
    provider.add("SavedClips", true);
    provider.add(`SavedClips/${id}`, true);
    const camera = provider.add(`SavedClips/${id}/${id}-back.mp4`);
    provider.reads.set(camera.id, { body: "video bytes", status: 200 });
    await start();
    const route = `/api/video/SavedClips/${id}/${id}/telemetry`;
    expect((await request(`${route}?camera=invalid`)).status).toBe(400);
    const responses = await Promise.all([request(`${route}?camera=back`), request(`${route}?camera=back`)]);
    for (const response of responses) expect(await response.json()).toEqual({ hasSei: false });
    expect(provider.headerReads).toHaveLength(0);
    expect(provider.listsFor(`SavedClips/${id}`)).toHaveLength(0);
    expect(extractTelemetryFromBuffer).toHaveBeenCalledTimes(1);
    camera.size = String(400 * 1024 * 1024);
    expect((await request(`${route}?camera=back`)).status).toBe(413);
    expect(extractTelemetryFromBuffer).toHaveBeenCalledTimes(1);
  });

  it("reports telemetry failures, caches genuine absence, and invalidates it when the refreshed source changes", async () => {
    const id = "2026-10-02_10-00-00";
    provider.add("SavedClips", true);
    provider.add(`SavedClips/${id}`, true);
    const camera = provider.add(`SavedClips/${id}/${id}-front.mp4`);
    provider.reads.set(camera.id, { body: "Provider unavailable", status: 503 });
    await start();
    const route = `/api/video/SavedClips/${id}/${id}/telemetry`;
    const failedRead = await request(route);
    expect(failedRead.status).toBe(502);
    expect(await failedRead.json()).toEqual({ error: "Cannot read video for vehicle data: HTTP 503" });
    expect(extractTelemetryFromBuffer).not.toHaveBeenCalled();
    provider.reads.set(camera.id, { body: "video bytes", status: 200 });
    extractTelemetryFromBuffer.mockRejectedValueOnce(new Error("Invalid SEI payload"));
    const failedExtraction = await request(route);
    expect(failedExtraction.status).toBe(502);
    expect(await failedExtraction.json()).toEqual({ error: "Invalid SEI payload" });
    const first = await request(route);
    expect(await first.json()).toEqual({ hasSei: false });
    expect(first.headers.get("Server-Timing")).toContain("movie-read;dur=");
    const cached = await request(route);
    expect(await cached.json()).toEqual({ hasSei: false });
    expect(cached.headers.get("Server-Timing")).not.toContain("movie-read");
    expect((await request(route + "?refresh=bad")).status).toBe(400);
    expect(extractTelemetryFromBuffer).toHaveBeenCalledTimes(2);
    camera.modifiedTime = "2026-10-02T11:00:00Z";
    expect((await request(`/api/events/SavedClips/${id}?refresh=1`)).status).toBe(200);
    expect(await (await request(route)).json()).toEqual({ hasSei: false });
    expect(extractTelemetryFromBuffer).toHaveBeenCalledTimes(3);
  });

  it("keeps SavedClips event browsing available", async () => {
    const eventId = "2026-10-02_10-00-00";
    provider.add("SavedClips", true);
    provider.add(`SavedClips/${eventId}`, true);
    provider.add(`SavedClips/${eventId}/${eventId}-front.mp4`);
    await start();
    const response = await request("/api/events/page?type=SavedClips");
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ type: "SavedClips", events: [{ id: eventId }] });
  });

  it("resolves dated playback without first loading an event page", async () => {
    provider.add("RecentClips/2026-10-02", true);
    const segment = "2026-10-02_03-14-04";
    const file = provider.add(`RecentClips/2026-10-02/${segment}-left_repeater.mp4`);
    await start();
    expect((await request(hls(segment, "left_repeater"))).status).toBe(200);
    expect(ensureHlsSegments.mock.calls[0][0].url).toContain(`/file/${file.id}/`);
  });

  it("propagates Drive errors instead of treating them as missing footage", async () => {
    const segment = "2026-10-02_03-14-04";
    provider.resolveFailures.set(`RecentClips/2026-10-02/${segment}-front.mp4`, 503);
    await start();
    expect((await request(hls(segment, "front"))).status).toBe(500);
    expect(ensureHlsSegments).not.toHaveBeenCalled();
    expect(provider.requests.filter((url) => url.pathname === "/api/resolve")).toHaveLength(1);
  });

  it("rejects a cursor that selects an unrelated root", async () => {
    const unrelated = provider.add("Private", true);
    await start();
    const token = Buffer.from(JSON.stringify({ root: unrelated.id })).toString("base64url");
    const response = await request(`/api/events/page?type=RecentClips&pageToken=${token}`);
    expect(response.status).toBe(400);
    expect(provider.listsFor("Private")).toHaveLength(0);
  });

  it("records archive request intervals and statuses without request secrets or error bodies", async () => {
    const log = vi.spyOn(console, "info").mockImplementation(() => {});
    try {
      await start();
      log.mockClear();
      expect((await request("/api/events/page?type=RecentClips")).status).toBe(200);
      expect((await request("/api/events/page?type=RecentClips&pageToken=private-cursor", {
        headers: { Authorization: "Bearer private-authorization" },
      })).status).toBe(400);
      expect((await request("/api/events/SavedClips/2026-10-02_10-00-00?private-query=private-value")).status).toBe(404);
      provider.add("RecentClips/2026-02-30_10-00-00-front.mp4");
      const failed = await request("/api/events/page?type=RecentClips");
      expect(failed.status).toBe(500);
      const messages = log.mock.calls.map(([message]) => JSON.parse(message));
      const spans = messages.filter((message) => message.event === "archive_request");
      expect(spans).toHaveLength(8);
      for (let i = 0; i < spans.length; i += 2) {
        const start = spans[i];
        const complete = spans[i + 1];
        expect(start.phase).toBe("start");
        expect(complete).toMatchObject({
          requestId: start.requestId, startedAt: start.startedAt,
          type: start.type, route: start.route, phase: "complete",
        });
        expect(Date.parse(start.startedAt)).not.toBeNaN();
        expect(complete.elapsedMs).toBeGreaterThanOrEqual(0);
      }
      expect(spans.filter((span) => span.phase === "complete").map((span) => span.status)).toEqual([200, 400, 404, 500]);
      expect(spans[4].route).toBe("recording");
      const serialized = JSON.stringify(messages);
      for (const secret of ["private-cursor", "private-authorization", "private-query", "private-value", "2026-02-30", "front.mp4"]) {
        expect(serialized).not.toContain(secret);
      }
    } finally {
      log.mockRestore();
    }
  });
});

describe("remaining archive calendar dates", () => {
  it("bounds Saved pages by listed folder labels even when events are empty or have different metadata times", async () => {
    provider.add("SavedClips", true);
    provider.add("SavedClips/2026-10-24_10-00-00", true);
    const folder = "SavedClips/2026-10-23_10-00-00";
    provider.add(folder, true);
    provider.add(`${folder}/2026-10-12_10-00-00-front.mp4`);
    const metadata = provider.add(`${folder}/event.json`);
    provider.reads.set(metadata.id, { body: JSON.stringify({ timestamp: "1999-01-01T00:00:00" }), status: 200 });
    provider.add("SavedClips/2026-10-22_10-00-00", true);
    await start();
    const first = await (await request("/api/events/page?type=SavedClips")).json();
    expect(first).toMatchObject({
      events: [{ timestamp: "1999-01-01T00:00:00", clips: [{ timestamp: "2026-10-12_10-00-00" }] }],
      nextPageToken: "2", nextPageDate: "2026-10-23",
    });
    const last = await (await request(`/api/events/page?type=SavedClips&pageToken=${first.nextPageToken}`)).json();
    expect(last).toEqual({ type: "SavedClips", events: [], nextPageToken: null, nextPageDate: null });
  });

  it("leaves an ignored Saved page unknown without scanning ahead or treating it as exhaustion", async () => {
    provider.add("SavedClips", true);
    provider.add("SavedClips/metadata-z", true);
    provider.add("SavedClips/metadata-y", true);
    provider.add("SavedClips/2026-10-24_10-00-00", true);
    await start();
    const first = await (await request("/api/events/page?type=SavedClips")).json();
    expect(first).toEqual({ type: "SavedClips", events: [], nextPageToken: "2", nextPageDate: null });
    expect(provider.listsFor("SavedClips")).toHaveLength(1);
    expect(provider.listsFor("SavedClips/2026-10-24_10-00-00")).toHaveLength(0);
  });

  it.each(["name asc", "modifiedTime desc", ""])("rejects nonchronological event ordering: %s", async (order) => {
    vi.stubEnv("GDRIVE_EVENT_ORDER_BY", order);
    await expect(start()).rejects.toThrow("GDRIVE_EVENT_ORDER_BY must be 'name desc'");
    expect(serve).not.toHaveBeenCalled();
  });

  it("keeps the loaded-day bound while the cursor selects the next older day", async () => {
    provider.add("RecentClips/2026-10-24", true);
    provider.add("RecentClips/2026-10-23", true);
    provider.add("RecentClips/2026-10-23/2026-10-23_10-00-00-front.mp4");
    await start();
    const first = await page();
    expect(first).toEqual({ type: "RecentClips", events: [], nextPageToken: "2026-10-23", nextPageDate: "2026-10-24" });
    expect(provider.listsFor("RecentClips/2026-10-23")).toHaveLength(0);
    expect((await page(first.nextPageToken)).nextPageToken).toBeNull();
  });

  it("finishes a dense day with 8064 camera files in one user-visible page", async () => {
    const directory = "RecentClips/2026-10-24";
    const folder = provider.add(directory, true);
    for (let minute = 0; minute < 1344; minute++) {
      const timestamp = new Date(Date.UTC(2026, 9, 24, 0, minute)).toISOString().slice(0, 19).replace("T", "_").replace(/:/g, "-");
      for (const camera of ["front", "back", "left_repeater", "right_repeater", "left_pillar", "right_pillar"]) {
        provider.add(`${directory}/${timestamp}-${camera}.mp4`);
      }
    }
    provider.add("RecentClips/2026-10-23", true);
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/api/list" && url.searchParams.get("folderId") === folder.id) {
        provider.requests.push(url);
        const files = provider.children.get(folder.id)!;
        const offset = Number(url.searchParams.get("pageToken") || "0");
        return Response.json({ folderId: folder.id, files: files.slice(offset, offset + 1000), nextPageToken: offset + 1000 < files.length ? String(offset + 1000) : undefined });
      }
      return provider.fetch(input, init);
    });
    await start();
    const first = await page();
    expect(first.events).toHaveLength(1);
    expect(first.events[0].clips).toHaveLength(1344);
    expect(first.nextPageDate).toBe("2026-10-24");
    expect(first.nextPageToken).toBe("2026-10-23");
    const requests = provider.listsFor(directory);
    expect(requests).toHaveLength(9);
    expect(first.events[0].clips.every((clip: { cameras: string[] }) => clip.cameras.length === 6)).toBe(true);
    expect(requests.map((url) => url.searchParams.get("pageToken"))).toEqual([null, ...Array.from({ length: 8 }, (_, index) => String((index + 1) * 1000))]);
    expect(requests.every((url) => url.searchParams.get("limit") === "1000")).toBe(true);
    expect(provider.listsFor("RecentClips/2026-10-23")).toHaveLength(0);
    expect(provider.videoReads).toHaveLength(0);
  });

  it("rejects repeated provider tokens before publishing a dated page", async () => {
    const directory = "RecentClips/2026-10-24";
    const folder = provider.add(directory, true);
    const file = provider.add(`${directory}/2026-10-24_12-00-00-front.mp4`);
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/api/list" && url.searchParams.get("folderId") === folder.id) {
        provider.requests.push(url);
        return Response.json({ folderId: folder.id, files: [file], nextPageToken: "private-repeated-token" });
      }
      return provider.fetch(input, init);
    });
    await start();
    const response = await request("/api/events/page?type=RecentClips");
    expect(response.status).toBe(500);
    expect(await response.json()).toEqual({ error: "Repeated Drive folder page token" });
    expect(provider.listsFor(directory)).toHaveLength(2);
  });

  it("returns an error after an incomplete day fails, then retries the same date without losing files", async () => {
    const directory = "RecentClips/2026-10-24";
    const folder = provider.add(directory, true);
    for (let hour = 0; hour < 3; hour++) provider.add(`${directory}/2026-10-24_0${hour}-00-00-front.mp4`);
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/api/list" && url.searchParams.get("folderId") === folder.id && url.searchParams.has("pageToken")) return new Response("Provider unavailable", { status: 503 });
      return provider.fetch(input, init);
    });
    await start();
    const failure = await request("/api/events/page?type=RecentClips");
    expect(failure.status).toBe(500);
    expect((await failure.json()).error).toContain("503");
    provider.resolveFailures.set(directory, 503);
    // A partially indexed day would bypass this failing folder lookup.
    expect((await request("/api/events/RecentClips/2026-10-24_00-00-00")).status).toBe(500);
    provider.resolveFailures.delete(directory);
    vi.stubGlobal("fetch", provider.fetch.bind(provider));
    const retried = await page();
    expect(retried.events).toHaveLength(3);
    expect(retried.nextPageToken).toBeNull();
    expect(provider.videoReads).toHaveLength(0);
  });

  it.each(["2026-02-30", "2026-10-25", "private-cursor", Buffer.from(JSON.stringify({ root: "old-root" })).toString("base64url")])(
    "rejects invalid, missing, and legacy cursors with a refresh instruction: %s", async (token) => {
      provider.add("RecentClips/2026-10-24", true);
      await start();
      const response = await request(`/api/events/page?type=RecentClips&pageToken=${encodeURIComponent(token)}`);
      expect(response.status).toBe(400);
      expect(await response.text()).toContain("refresh the event list");
      expect(provider.listsFor("RecentClips/2026-10-24")).toHaveLength(0);
    },
  );

  it("collapses repeated objects and matching copies across pages before indexing a day", async () => {
    const date = "2026-10-24";
    const dir = "RecentClips/" + date;
    const clip = date + "_10-00-00";
    const folder = provider.add(dir, true);
    const first = provider.add(`${dir}/${clip}-front.mp4`);
    first.md5Checksum = "a".repeat(32);
    const rear = provider.add(`${dir}/${clip}-back.mp4`);
    const files = provider.children.get(folder.id)!;
    const copy = { ...first, id: "copy", modifiedTime: "2026-11-23T00:00:00Z" };
    provider.captureTimes.set(copy.id, provider.captureTimes.get(first.id)!);
    files.push(copy, { ...rear }, { ...first, id: "third", md5Checksum: "A".repeat(32) });
    await start();
    const route = "/api/archive/" + dir;
    const response = await request(route);
    expect(response.status).toBe(200);
    const day = await response.json();
    expect(day.events).toHaveLength(1);
    expect(day.events[0].clips).toHaveLength(1);
    expect(day.events[0].clips[0].cameras).toEqual(["front", "back"]);
    expect(JSON.stringify(day)).not.toContain(first.md5Checksum);
    expect(response.headers.get("Server-Timing")).toContain('copies;desc="matched=2 repeated=1"');
    expect(new Set(provider.headerReads.map((read) => read.url.pathname.split("/")[2]))).toEqual(new Set([first.id]));
    const tag = response.headers.get("ETag")!;
    expect(tag).toBeTruthy();
    files.reverse();
    provider.headerReads.length = 0;
    const check = await request(route, { headers: { "If-None-Match": tag } });
    expect(check.status).toBe(304);
    expect(provider.headerReads).toHaveLength(0);
    copy.md5Checksum = "b".repeat(32);
    const changed = await request(route, { headers: { "If-None-Match": tag } });
    expect(changed.status).toBe(500);
    expect(changed.headers.get("X-Archive-Issue")).toBe("different");
    expect((await request(hls(clip, "front"))).status).toBe(200);
    expect(ensureHlsSegments.mock.calls[0][0].url).toContain("/file/copy/");
  });

  it.each(["RecentClips", "SavedClips"] as const)(
    "verifies matching copies before opening a cached %s camera on a new server", async (type) => {
      const date = "2026-10-24";
      const clip = date + "_10-00-00";
      if (type === "SavedClips") provider.add(type, true);
      const dir = type + "/" + (type === "RecentClips" ? date : clip);
      const folder = provider.add(dir, true);
      const path = `${dir}/${clip}-front.mp4`;
      const first = provider.add(path);
      first.md5Checksum = "b".repeat(32);
      provider.add(`${dir}/${clip}-back.mp4`);
      provider.children.get(folder.id)!.push({ ...first, id: "copy" });
      provider.resolveFailures.set(path, 409);
      await start();
      expect((await request(`/api/hls/${type}/${clip}/${clip}/front/stream.m3u8`)).status).toBe(200);
      expect(ensureHlsSegments.mock.calls[0][0].url).toContain("/file/copy/");
      expect(provider.listsFor(dir)).toHaveLength(2);
      expect(provider.headerReads).toHaveLength(0);
    }
  );

  it("rejects unverified duplicate timestamp-camera files across Drive pages", async () => {
    const directory = "RecentClips/2026-10-24";
    const folder = provider.add(directory, true);
    const file = provider.add(`${directory}/2026-10-24_10-00-00-front.mp4`);
    provider.add(`${directory}/2026-10-24_11-00-00-front.mp4`);
    provider.children.get(folder.id)!.push({ ...file, id: "duplicate-file" });
    await start();
    const response = await request("/api/events/page?type=RecentClips");
    expect(response.status).toBe(500);
    expect((await response.json()).error).toBe("Duplicate recording file: 2026-10-24_10-00-00-front.mp4");
    expect(provider.listsFor(directory)).toHaveLength(2);
  });

  it("rejects duplicate day folders instead of choosing an arbitrary recording source", async () => {
    const day = provider.add("RecentClips/2026-10-24", true);
    provider.children.get(provider.entries.get("RecentClips")!.id)!.push({ ...day, id: "duplicate-day" });
    await start();
    const response = await request("/api/events/page?type=RecentClips");
    expect(response.status).toBe(500);
    expect((await response.json()).error).toBe("Duplicate RecentClips date folder: 2026-10-24");
  });

});

describe("hosted API origin policy", () => {
  const origin = "https://teslacam-replay.example.com";

  it.each<Record<string, string>>([
    {},
    { "Sec-Fetch-Site": "none" },
    { "Sec-Fetch-Site": "same-origin" },
    { Origin: origin, "Sec-Fetch-Site": "same-origin" },
  ])("allows direct and same-origin requests without credentials: %j", async (headers) => {
    vi.stubEnv("APP_ORIGIN", origin);
    await start();
    const response = await request("/api/status", { headers });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ storageBackend: "gdrive-serve-lite" });
    expect(response.headers.get("WWW-Authenticate")).toBeNull();
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(response.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
  });

  it.each<Record<string, string>>([
    { Origin: "https://untrusted.example.com" },
    { Origin: "null" },
    { "Sec-Fetch-Site": "cross-site" },
    { "Sec-Fetch-Site": "same-site" },
  ])("rejects cross-origin reads and actions before handlers run: %j", async (headers) => {
    vi.stubEnv("APP_ORIGIN", origin);
    await start();
    const requestsBefore = provider.requests.length;
    for (const [route, method] of [
      ["/api/events/page?type=RecentClips", "GET"],
      ["/api/debug/caches/telemetry/clear", "POST"],
    ]) {
      const response = await request(route, { method, headers });
      expect(response.status).toBe(403);
      expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
      expect(response.headers.get("Vary")).toBe("Origin, Sec-Fetch-Site");
    }
    expect(provider.requests).toHaveLength(requestsBefore);
  });

  it("removes cache mutation endpoints from the viewing app", async () => {
    vi.stubEnv("APP_ORIGIN", origin);
    await start();
    const response = await request("/api/debug/caches/telemetry/clear", {
      method: "POST",
      headers: { Origin: origin, "Sec-Fetch-Site": "same-origin" },
    });
    expect(response.status).toBe(404);
  });

  it.each([
    ["/api/events/SavedClips/2026-10-02_10-00-00/thumbnail", "image/png", "thumbnail bytes"],
    ["/api/hls/SavedClips/2026-10-02_10-00-00/2026-10-02_10-00-00/front/stream.m3u8", "application/vnd.apple.mpegurl", "#EXTM3U\n#EXT-X-ENDLIST\n"],
    ["/api/hls/SavedClips/2026-10-02_10-00-00/2026-10-02_10-00-00/front/grid-v2/stream.m3u8", "application/vnd.apple.mpegurl", "#EXTM3U\n#EXT-X-ENDLIST\n"],
    ["/api/hls/SavedClips/2026-10-02_10-00-00/2026-10-02_10-00-00/front/chunk_0123456789abcdef_000.ts", "video/mp2t", "segment bytes"],
  ])("preserves origin policy headers and streamed bytes for %s", async (route, contentType, body) => {
    vi.stubEnv("APP_ORIGIN", origin);
    provider.add("SavedClips", true);
    provider.add("SavedClips/2026-10-02_10-00-00", true);
    provider.add("SavedClips/2026-10-02_10-00-00/2026-10-02_10-00-00-front.mp4");
    const thumbnail = provider.add("SavedClips/2026-10-02_10-00-00/thumb.png");
    thumbnail.mimeType = "image/png";
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === `/file/${thumbnail.id}/thumb.png`) {
        return new Response("thumbnail bytes", { headers: { "Content-Type": "image/png" } });
      }
      return provider.fetch(input, init);
    });
    await writeFile(path.join(testDirectory, "chunk_0123456789abcdef_000.ts"), "segment bytes");
    await start();
    const response = await request(route, { headers: { Origin: origin, "Sec-Fetch-Site": "same-origin" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("Cross-Origin-Resource-Policy")).toBe("same-origin");
    expect(response.headers.get("Vary")).toBe("Origin, Sec-Fetch-Site");
    expect(response.headers.get("Access-Control-Allow-Origin")).toBeNull();
    expect(response.headers.get("Content-Type")).toBe(contentType);
    expect(await response.text()).toBe(body);
  });

  it("allows a separate frontend when APP_ORIGIN is unset", async () => {
    await start();
    const response = await request("/api/status", { headers: { Origin: "https://frontend.example.com" } });
    expect(response.status).toBe(200);
    expect(response.headers.get("Access-Control-Allow-Origin")).toBe("*");
  });

  it.each([
    "", "null", "ftp://app.test", "https://app.test/", "https://user:password@app.test",
    "https://app.test/path", "https://app.test?query", "https://app.test#fragment",
  ])("fails startup with an invalid APP_ORIGIN: %s", async (value) => {
    vi.stubEnv("APP_ORIGIN", value);
    await expect(start()).rejects.toThrow();
    expect(serve).not.toHaveBeenCalled();
    expect(provider.requests).toHaveLength(0);
  });
});


describe("date-partitioned recording archive", () => {
  it.each(["SavedClips", "SentryClips", "RecentClips"])("reuses only a current %s catalog for the following day read", async (type) => {
    if (type !== "RecentClips") provider.add(type, true);
    const date = "2026-10-22";
    const id = `${date}_12-00-00`;
    const path = `${type}/${type === "RecentClips" ? date : id}`;
    provider.add(path, true);
    provider.add(`${path}/${id}-front.mp4`);
    await start();
    const catalog = await request(`/api/archive/${type}`);
    const token = catalog.headers.get("X-Archive-Catalog");
    expect(token).toMatch(/^[a-f0-9-]{36}$/);
    provider.requests.length = 0;
    const route = `/api/archive/${type}/${date}?catalog=${token}`;
    const [first, second] = await Promise.all([request(route), request(route)]);
    expect(await first.json()).toEqual(await second.json());
    expect(provider.listsFor(type)).toHaveLength(0);
    expect(provider.listsFor(path)).toHaveLength(1);
    expect(provider.requests.some((url) => url.pathname === "/api/resolve")).toBe(false);
    await request(`/api/archive/${type}`);
    provider.requests.length = 0;
    expect((await request(route)).status).toBe(200);
    expect(provider.requests.some((url) => url.pathname === "/api/resolve")).toBe(true);
  });

  it("ignores expired catalog hints and discovers newly uploaded recordings", async () => {
    const date = "2026-10-22";
    provider.add("SavedClips", true);
    const add = (id: string) => {
      provider.add(`SavedClips/${id}`, true);
      provider.add(`SavedClips/${id}/${id}-front.mp4`);
    };
    add(`${date}_12-00-00`);
    await start();
    const token = (await request("/api/archive/SavedClips")).headers.get("X-Archive-Catalog");
    add(`${date}_13-00-00`);
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    try {
      const response = await request(`/api/archive/SavedClips/${date}?catalog=${token}`);
      expect((await response.json()).events).toHaveLength(2);
    } finally {
      now.mockRestore();
    }
  });

  it("loads a cached Recent preview from a later clip without scanning the day", async () => {
    const date = "2026-10-22";
    const id = `${date}_12-00-00`;
    const segment = `${date}_12-01-00`;
    const folder = `RecentClips/${date}`;
    provider.add(folder, true);
    provider.add(`${folder}/${id}-front.mp4`);
    const file = provider.add(`${folder}/${segment}-front.mp4`);
    Object.assign(file, { hasThumbnail: true, thumbnailVersion: "2", thumbnailUrl: `/thumbnail/${file.id}` });
    provider.thumbnails.set(file.id, { body: "native image", status: 200 });
    await start();
    const route = `/api/events/RecentClips/${id}/thumbnail?segment=${segment}`;
    const response = await request(route);
    expect(await response.text()).toBe("native image");
    expect(provider.listsFor(folder)).toHaveLength(0);
    expect(provider.headerReads).toHaveLength(0);
    expect(provider.videoReads).toHaveLength(0);
    const day = await (await request(`/api/archive/RecentClips/${date}`)).json();
    expect(day.events[0].thumbnailSegment).toBe(segment);
    const version = day.events[0].thumbnailVersion;
    expect((await request(`${route}&v=${version}`)).headers.get("Cache-Control")).toBe("private, max-age=86400");
    expect((await request(`${route}&v=stale`)).headers.get("Cache-Control")).toBe("private, no-cache");
  });

  it("opens a Saved preview and camera directly on a fresh server without indexing a partial event", async () => {
    const id = "2026-10-22_00-00-15";
    const clip = "2026-10-21_23-59-30";
    const path = `SavedClips/${id}`;
    provider.add("SavedClips", true);
    provider.add(path, true);
    const video = provider.add(`${path}/${clip}-front.mp4`);
    const thumb = provider.add(`${path}/thumb.png`);
    provider.reads.set(thumb.id, { body: "preview", status: 200 });
    await start();
    const preview = await request(`/api/events/${path}/thumbnail`);
    expect(preview.status).toBe(200);
    expect(preview.headers.get("Content-Type")).toBe("image/png");
    expect(preview.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(preview.headers.get("Content-Security-Policy")).toContain("sandbox");
    expect((await request(`/api/hls/${path}/${clip}/front/stream.m3u8`)).status).toBe(200);
    expect(ensureHlsSegments.mock.calls[0][0].url).toContain(`/file/${video.id}/`);
    expect(provider.listsFor(path)).toHaveLength(0);
    expect(provider.headerReads).toHaveLength(0);
    expect((await request(`/api/events/${path}`)).status).toBe(200);
    expect(provider.listsFor(path)).toHaveLength(1);
  });

  it("rejects unrecognized media selectors before making any provider requests", async () => {
    await start();
    const id = "2026-10-22_12-00-00";
    provider.requests.length = 0;
    for (const route of [
      "/api/events/RecentClips/2026-02-30_12-00-00",
      `/api/hls/SavedClips/${id}/2026-10-22_25-00-00/front/stream.m3u8`,
      `/api/hls/RecentClips/${id}/${id}/unknown/stream.m3u8`,
      `/api/hls/SavedClips/${id}/unknown/front/stream.m3u8`,
      `/api/events/RecentClips/${id}/thumbnail?segment=2026-10-21_12-00-00`,
      `/api/events/SentryClips/${id}/thumbnail?segment=${id}`,
    ]) expect((await request(route)).status).toBe(400);
    expect(provider.requests).toHaveLength(0);
  });

  it("shares one video read and decode between concurrent driving data requests", async () => {
    const id = "2026-10-22_12-00-00";
    const folder = "RecentClips/2026-10-22";
    provider.add(folder, true);
    const video = provider.add(`${folder}/${id}-front.mp4`);
    provider.reads.set(video.id, { body: "test video", status: 200 });
    await start();
    const route = `/api/video/RecentClips/${id}/${id}/telemetry`;
    const results = await Promise.all([request(route), request(route)]);
    for (const result of results) expect(await result.json()).toEqual({ hasSei: false });
    expect(provider.videoReads).toHaveLength(1);
    expect(extractTelemetryFromBuffer).toHaveBeenCalledTimes(1);
  });

  it("catalogs all Saved/Sentry folder dates without scanning recordings", async () => {
    for (const type of ["SavedClips", "SentryClips"] as const) {
      provider.add(type, true);
      for (const timestamp of ["2026-10-22_12-00-00", "2026-10-21_12-00-00", "2026-10-22_14-00-00", "2026-10-20_12-00-00", "2026-10-19_12-00-00"]) {
        provider.add(`${type}/${timestamp}`, true);
        provider.add(`${type}/${timestamp}/${timestamp}-front.mp4`);
      }
      provider.add(`${type}/metadata`, true);
      provider.add(`${type}/notes.txt`);
    }
    await start();
    provider.requests.length = 0;
    for (const type of ["SavedClips", "SentryClips"] as const) {
      const response = await request(`/api/archive/${type}`);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-cache");
      expect(await response.json()).toEqual({ type, dates: ["2026-10-22", "2026-10-21", "2026-10-20", "2026-10-19"] });
      expect(provider.listsFor(type)).toHaveLength(4);
    }
    expect(provider.requests.every((url) => ["/api/resolve", "/api/list"].includes(url.pathname))).toBe(true);
    const rootIds = new Set([provider.entries.get("SavedClips")!.id, provider.entries.get("SentryClips")!.id]);
    expect(provider.requests.filter((url) => url.pathname === "/api/list").every((url) => rootIds.has(url.searchParams.get("folderId")!))).toBe(true);
    expect(provider.headerReads).toEqual([]);
  });

  it.each(["SavedClips", "SentryClips"])("overlaps both ends of a changing %s catalog without dropping dates", async type => {
    provider.pageSize = 1_000;
    provider.add(type, true);
    const dates = Array.from({ length: 1_304 }, (_, i) => new Date(Date.UTC(2022, 0, i + 1)).toISOString().slice(0, 10));
    const folder = (date: string) => `${type}/${date}_12-00-00`;
    for (const date of dates) provider.add(folder(date), true);
    await start();
    const url = "/api/archive/" + type;
    const initial = await request(url);
    expect(await initial.json()).toEqual({ type, dates: [...dates].reverse() });
    expect(provider.listsFor(type).map(u => u.searchParams.get("orderBy"))).toEqual(["name desc", "name desc"]);

    provider.requests.length = 0;
    expect(await (await request(url)).json()).toEqual({ type, dates: [...dates].reverse() });
    expect(provider.listsFor(type).map(u => u.searchParams.get("orderBy"))).toEqual(["name desc", "name desc"]);

    dates.push("2026-11-01", "2026-11-02");
    for (const date of dates.slice(-2)) provider.add(folder(date), true);
    provider.remove(folder(dates.shift()!));
    provider.requests.length = 0;
    const now = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 31_000);
    try {
      const changed = await request(url);
      expect(await changed.json()).toEqual({ type, dates: [...dates].reverse() });
      expect(changed.headers.get("Server-Timing")).toContain('joined;desc="files=305"');
      const queries = provider.listsFor(type).map(u => u.searchParams);
      expect(queries.map(q => q.get("orderBy"))).toEqual(["name desc", "name"]);
      expect(queries.map(q => q.get("pageToken"))).toEqual([null, null]);
      expect(queries.map(q => q.get("limit"))).toEqual(["1000", "368"]);

      provider.requests.length = 0;
      expect(await (await request(url)).json()).toEqual({ type, dates: [...dates].reverse() });
      expect(provider.listsFor(type).map(u => u.search)).toEqual(queries.map(q => "?" + q));
    } finally {
      now.mockRestore();
    }
    expect(provider.headerReads).toEqual([]);
    expect(provider.videoReads).toEqual([]);
  });

  it("catalogs Recent day folders without reading their video listings", async () => {
    for (const date of ["2026-10-20", "2026-10-22", "2026-10-21"]) provider.add(`RecentClips/${date}`, true);
    provider.add("RecentClips/metadata", true);
    await start();
    provider.requests.length = 0;
    const response = await request("/api/archive/RecentClips");
    expect(await response.json()).toEqual({ type: "RecentClips", dates: ["2026-10-22", "2026-10-21", "2026-10-20"] });
    expect(provider.listsFor("RecentClips")).toHaveLength(2);
    expect(provider.listsFor("RecentClips/2026-10-22")).toHaveLength(0);
    expect(provider.headerReads).toEqual([]);
  });

  it("reads a complete Saved day and owns it by folder date across midnight", async () => {
    provider.add("SavedClips", true);
    const day = "2026-10-22";
    const ids = ["2026-10-22_00-00-10", "2026-10-22_12-00-00", "2026-10-22_14-00-00"];
    for (const id of ids) {
      const folder = `SavedClips/${id}`;
      provider.add(folder, true);
      provider.add(`${folder}/${id}-front.mp4`);
    }
    const crossing = provider.add(`SavedClips/${ids[0]}/2026-10-21_23-59-30-back.mp4`);
    const metadata = provider.add(`SavedClips/${ids[0]}/event.json`);
    provider.reads.set(metadata.id, { body: JSON.stringify({ timestamp: "2026-10-21T23:59:59", city: "Across midnight" }), status: 200 });
    const unrelated = "SavedClips/2026-10-21_12-00-00";
    provider.add(unrelated, true);
    provider.add(`${unrelated}/2026-10-21_12-00-00-front.mp4`);
    await start();
    const response = await request(`/api/archive/SavedClips/${day}`);
    expect(response.status).toBe(200);
    const result = await response.json();
    expect(result).toMatchObject({ type: "SavedClips", date: day });
    expect(result.events).toHaveLength(3);
    const event = result.events.find((candidate: { id: string }) => candidate.id === ids[0]);
    expect(event).toMatchObject({ timestamp: "2026-10-21T23:59:59", city: "Across midnight" });
    expect(event.clips[0]).toMatchObject({ timestamp: "2026-10-21_23-59-30", captureTimeMs: provider.captureTimes.get(crossing.id) });
    expect(provider.listsFor(unrelated)).toHaveLength(0);
  });

  it("starts older day reads while another day is still waiting", async () => {
    for (const date of ["2026-10-21", "2026-10-22"]) {
      provider.add(`RecentClips/${date}`, true);
      provider.add(`RecentClips/${date}/${date}_12-00-00-front.mp4`);
    }
    await start();
    let unblock!: () => void;
    const held = new Promise<void>((resolve) => { unblock = resolve; });
    const newestId = provider.entries.get("RecentClips/2026-10-22")!.id;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/api/list" && url.searchParams.get("folderId") === newestId) await held;
      return provider.fetch(input, init);
    });
    const newest = request("/api/archive/RecentClips/2026-10-22");
    const older = await request("/api/archive/RecentClips/2026-10-21");
    expect(older.status).toBe(200);
    expect((await older.json()).events[0].id).toBe("2026-10-21_12-00-00");
    unblock();
    expect((await newest).status).toBe(200);
  });

  it.each([
    ["detail", "day"], ["page", "day"], ["day", "detail"], ["detail", "detail"],
  ] as const)("does not let a slow %s restore a camera removed in a newer %s", async (first, second) => {
    const id = "2026-10-22_12-00-00";
    const folder = "SavedClips/" + id;
    const routes = {
      detail: "/api/events/" + folder + "?refresh=1",
      day: "/api/archive/SavedClips/2026-10-22",
      page: "/api/events/page?type=SavedClips",
    };
    provider.add("SavedClips", true);
    provider.add(folder, true);
    for (const camera of ["front", "back"]) provider.add(folder + "/" + id + "-" + camera + ".mp4");
    const metadata = provider.add(folder + "/event.json");
    provider.reads.set(metadata.id, { body: JSON.stringify({ timestamp: "2026-10-22T12:00:00" }), status: 200 });
    await start();
    let release!: () => void, reading!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const started = new Promise<void>((resolve) => { reading = resolve; });
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const response = await provider.fetch(input, init);
      if (new URL(input instanceof Request ? input.url : input).pathname.endsWith("/event.json")) {
        reading();
        await held;
      }
      return response;
    });
    const slow = request(routes[first]);
    await started;
    provider.remove(folder + "/event.json");
    provider.remove(folder + "/" + id + "-back.mp4");
    try {
      expect((await request(routes[second])).status).toBe(200);
    } finally {
      release();
    }
    expect((await slow).status).toBe(200);
    const before = provider.requests.length;
    const result = await request("/api/events/" + folder);
    expect((await result.json()).clips[0].cameras).toEqual(["front"]);
    expect(provider.requests).toHaveLength(before);
  });

  it("replaces a Saved day's removed recordings and cameras in the recording index", async () => {
    provider.add("SavedClips", true);
    const ids = ["2026-10-22_12-00-00", "2026-10-22_14-00-00"];
    for (const id of ids) {
      provider.add(`SavedClips/${id}`, true);
      for (const camera of ["front", "back"]) provider.add(`SavedClips/${id}/${id}-${camera}.mp4`);
    }
    await start();
    expect((await request("/api/archive/SavedClips/2026-10-22")).status).toBe(200);
    provider.remove(`SavedClips/${ids[0]}/${ids[0]}-back.mp4`);
    provider.remove(`SavedClips/${ids[1]}`);
    const response = await request("/api/archive/SavedClips/2026-10-22");
    const day = await response.json();
    expect(day.events).toHaveLength(1);
    expect(day.events[0].clips[0].cameras).toEqual(["front"]);
    expect((await (await request(`/api/events/SavedClips/${ids[0]}`)).json()).clips[0].cameras).toEqual(["front"]);
    expect((await request(`/api/events/SavedClips/${ids[1]}`)).status).toBe(404);
  });

  it("replaces Recent canonical IDs and removes all stale bookmark aliases", async () => {
    const date = "2026-10-22";
    const directory = `RecentClips/${date}`;
    const [early, middle, late] = ["2026-10-22_12-00-00", "2026-10-22_12-01-00", "2026-10-22_12-02-00"];
    provider.add(directory, true);
    for (const timestamp of [early, middle, late]) {
      for (const camera of ["front", "back"]) provider.add(`${directory}/${timestamp}-${camera}.mp4`);
    }
    await start();
    // A middle-segment bookmark is an alias of the complete driving session.
    expect((await request(`/api/events/RecentClips/${middle}`)).status).toBe(200);
    provider.remove(`${directory}/${early}-front.mp4`);
    provider.remove(`${directory}/${early}-back.mp4`);
    provider.remove(`${directory}/${middle}-back.mp4`);
    const response = await request(`/api/archive/RecentClips/${date}`);
    const day = await response.json();
    expect(day.events[0].id).toBe(middle);
    expect(day.events[0].clips.map((clip: { timestamp: string }) => clip.timestamp)).toEqual([middle, late]);
    expect(day.events[0].clips[0].cameras).toEqual(["front"]);
    const bookmark = await (await request(`/api/events/RecentClips/${middle}`)).json();
    expect(bookmark).toEqual(day.events[0]);
    expect((await request(`/api/events/RecentClips/${early}`)).status).toBe(404);
  });

  it("returns an existing empty Recent day, and evicts an indexed day when it disappears", async () => {
    const date = "2026-10-22";
    const directory = `RecentClips/${date}`;
    const timestamp = `${date}_12-00-00`;
    provider.add(directory, true);
    provider.add(`${directory}/${timestamp}-front.mp4`);
    await start();
    expect((await request(`/api/archive/RecentClips/${date}`)).status).toBe(200);
    provider.remove(`${directory}/${timestamp}-front.mp4`);
    const empty = await request(`/api/archive/RecentClips/${date}`);
    expect(await empty.json()).toEqual({ type: "RecentClips", date, events: [] });
    expect((await request(`/api/events/RecentClips/${timestamp}`)).status).toBe(404);
    provider.add(`${directory}/${timestamp}-front.mp4`);
    expect((await request(`/api/archive/RecentClips/${date}`)).status).toBe(200);
    provider.remove(directory);
    expect((await request(`/api/archive/RecentClips/${date}`)).status).toBe(404);
    expect((await request(`/api/events/RecentClips/${timestamp}`)).status).toBe(404);
  });

  it("prunes indexed dates removed from a successful catalog and retains them on provider failure", async () => {
    const date = "2026-10-22";
    const directory = `RecentClips/${date}`;
    const timestamp = `${date}_12-00-00`;
    provider.add(directory, true);
    provider.add(`${directory}/${timestamp}-front.mp4`);
    await start();
    expect((await request(`/api/archive/RecentClips/${date}`)).status).toBe(200);
    provider.resolveFailures.set("RecentClips", 503);
    expect((await request("/api/archive/RecentClips")).status).toBe(500);
    expect((await request(`/api/events/RecentClips/${timestamp}`)).status).toBe(200);
    provider.resolveFailures.clear();
    provider.remove(directory);
    expect(await (await request("/api/archive/RecentClips")).json()).toEqual({ type: "RecentClips", dates: [] });
    expect((await request(`/api/events/RecentClips/${timestamp}`)).status).toBe(404);
  });

  it.each(["conflict", "offset", "empty", "layout", "duplicate", "drive", "header"] as const)(
    "reports %s with a fixed issue code and no source details", async (kind) => {
      const date = "2026-10-22";
      const dir = `RecentClips/${date}`;
      const filename = `${date}_12-00-00-front.mp4`;
      provider.add(dir, true);
      const first = provider.add(`${dir}/${filename}`);
      const second = provider.add(`${dir}/${date}_12-00-30-front.mp4`);
      if (kind === "conflict") provider.captureTimes.set(second.id, provider.captureTimes.get(first.id)!);
      if (kind === "offset") provider.captureTimes.set(second.id, Date.UTC(2026, 9, 20));
      if (kind === "empty") second.size = "0";
      if (kind === "layout") second.name = "private.txt";
      if (kind === "duplicate") second.name = first.name;
      if (kind === "drive") provider.resolveFailures.set(dir, 503);
      if (kind === "header") provider.captureTimes.delete(second.id);
      await start();
      const response = await request(`/api/archive/RecentClips/${date}`);
      expect(response.status).toBe(500);
      expect(response.headers.get("Cache-Control")).toBe("private, no-store");
      expect(response.headers.get("X-Archive-Issue")).toBe(kind);
      expect(response.headers.get("X-Archive-Upstream")).toBe(kind === "drive" ? "503" : null);
      expect(await response.json()).toEqual({ error: "Archive day unavailable" });
      expect(provider.videoReads).toHaveLength(0);
    }
  );

  it("retains the last indexed day after a failed refresh", async () => {
    const date = "2026-10-22";
    const directory = `RecentClips/${date}`;
    const timestamp = `${date}_12-00-00`;
    provider.add(directory, true);
    provider.add(`${directory}/${timestamp}-front.mp4`);
    await start();
    const original = await (await request(`/api/archive/RecentClips/${date}`)).json();
    provider.resolveFailures.set(directory, 503);
    expect((await request(`/api/archive/RecentClips/${date}`)).status).toBe(500);
    expect(await (await request(`/api/events/RecentClips/${timestamp}`)).json()).toEqual(original.events[0]);
  });

  it.each(["SavedClips", "SentryClips"] as const)("returns404 for a missing %s day without scanning another day", async (type) => {
    provider.add(type, true);
    const existing = `${type}/2026-10-21_12-00-00`;
    provider.add(existing, true);
    provider.add(`${existing}/2026-10-21_12-00-00-front.mp4`);
    await start();
    expect((await request(`/api/archive/${type}/2026-10-22`)).status).toBe(404);
    expect(provider.listsFor(existing)).toEqual([]);
  });

  it("retains the complete Saved snapshot when a refreshed child folder fails", async () => {
    provider.add("SavedClips", true);
    const timestamp = "2026-10-22_12-00-00";
    const folder = `SavedClips/${timestamp}`;
    provider.add(folder, true);
    provider.add(`${folder}/${timestamp}-front.mp4`);
    await start();
    const original = await (await request("/api/archive/SavedClips/2026-10-22")).json();
    const folderId = provider.entries.get(folder)!.id;
    vi.stubGlobal("fetch", async (input: string | URL | Request, init?: RequestInit) => {
      const url = new URL(input instanceof Request ? input.url : input);
      if (url.pathname === "/api/list" && url.searchParams.get("folderId") === folderId) return new Response("Provider failure", { status: 503 });
      return provider.fetch(input, init);
    });
    expect((await request("/api/archive/SavedClips/2026-10-22")).status).toBe(500);
    expect(await (await request(`/api/events/SavedClips/${timestamp}`)).json()).toEqual(original.events[0]);
  });

  it.each(["2026-02-30", "2026-13-01", "2026-1-01", "not-a-day"])("rejects invalid day %s before querying Drive", async (date) => {
    await start();
    provider.requests.length = 0;
    expect((await request(`/api/archive/RecentClips/${date}`)).status).toBe(400);
    expect(provider.requests).toEqual([]);
  });

  it.each(["/api/archive/UnknownClips", "/api/archive/UnknownClips/2026-10-22"])("rejects an unsupported source %s", async (route) => {
    await start();
    provider.requests.length = 0;
    expect((await request(route)).status).toBe(400);
    expect(provider.requests).toEqual([]);
  });
});
