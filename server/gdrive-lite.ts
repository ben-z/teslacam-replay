import { ArchiveIssue } from "../src/archiveIssue.js";
import path from "node:path";
import { LruCache } from "./lru-cache.js";
import { folderPages, recentPages, RejectedListOrder } from "./folder-pages.js";
import type { ClockHandoff } from "./clock-handoff.js";
import { countJoinedFiles, recordGateway, timeDrive } from "./server-timing.js";
import { CaptureTimeReader } from "./capture-time.js";
import { InFlight } from "./in-flight.js";
import { WorkPool } from "../src/workPool.js";
import { CACHE_DIR } from "./paths.js";
import { sourceIdentity } from "./source-identity.js";

const DEFAULT_BASE_URL = "http://127.0.0.1:8765";
const PAGE_SIZE = 1000;
export const GATEWAY_LIST_TTL_MS = 30_000;
const DEFAULT_LIST_TIMEOUT_MS = 120_000;
const OPTIONAL_PAGE_TIMEOUT_MS = 5_000;
const DEFAULT_METADATA_TIMEOUT_MS = 30_000;
const DEFAULT_READ_TIMEOUT_MS = 300_000;
const MAX_EVENT_BYTES = 1024 * 1024;

// An event file is normally a few hundred bytes. Do not let an invalid
// upload allocate movie-sized strings during parallel metadata reads.
async function readEventText(response: Response): Promise<string> {
  if (Number(response.headers.get("Content-Length")) > MAX_EVENT_BYTES) {
    await response.body?.cancel();
    throw new Error("event.json exceeds 1 MiB");
  }
  if (!response.body) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  for await (const chunk of response.body) {
    size += chunk.byteLength;
    if (size > MAX_EVENT_BYTES) throw new Error("event.json exceeds 1 MiB");
    chunks.push(chunk);
  }
  return new TextDecoder().decode(Buffer.concat(chunks, size));
}

// One pool bounds header requests across all recording folders being scanned.
export const CAPTURE_CONFIG = { concurrency: 128 } as const;

export interface DriveShortcutDetails {
  targetId?: string;
  targetMimeType?: string;
  targetResourceKey?: string;
}

export interface DriveEntry {
  id: string;
  name: string;
  mimeType: string;
  size?: string;
  modifiedTime?: string;
  md5Checksum?: string;
  resourceKey?: string;
  shortcutDetails?: DriveShortcutDetails;
  url?: string;
  hasThumbnail?: boolean;
  thumbnailVersion?: string;
  thumbnailUrl?: string;
}

export interface DriveFolderRef {
  id: string;
  resourceKey?: string;
}

export interface DriveList {
  folderId: string;
  resourceKey?: string;
  files: DriveEntry[];
  nextPageToken?: string;
}

export interface DriveFileSource {
  id: string;
  name: string;
  url: string;
  mimeType?: string;
  sizeBytes?: number;
  modifiedTime?: string;
  md5Checksum?: string;
  resourceKey?: string;
}

export interface DriveThumbnailSource extends DriveFileSource {
  version?: string;
}

interface ListResponse {
  folderId: string;
  resourceKey?: string;
  files?: DriveEntry[];
  nextPageToken?: string;
  incompleteSearch?: boolean;
}

interface ResolveResponse {
  file: DriveEntry;
}

export interface DriveListPageOptions {
  pageToken?: string;
  pageSize?: number;
  limit?: number;
  type?: "all" | "files" | "folders" | "dirs";
  orderBy?: string;
}

export class DriveNotFoundError extends Error {}

export function createGDriveLiteFromEnv(clocks?: ClockHandoff): GDriveLiteClient {
  return new GDriveLiteClient({
    clocks,
    baseUrl: process.env.GDRIVE_BASE_URL || DEFAULT_BASE_URL,
    username: process.env.GDRIVE_USER,
    password: process.env.GDRIVE_PASS,
  });
}

export class GDriveLiteClient {
  readonly baseUrl: string;
  private readonly origin: string;
  private readonly authHeader: string | null;
  private readonly listTimeoutMs: number;
  private readonly metadataTimeoutMs: number;
  private readonly readTimeoutMs: number;
  private readonly pageHints = new LruCache<{ started: number; hint: number; size: number }>(64);
  private readonly pendingPages = new InFlight<DriveList>();
  private readonly pendingPaths = new InFlight<DriveEntry>();
  private readonly pendingTexts = new InFlight<string>();
  private readonly eventTexts = new LruCache<string>(2048);
  private readonly captureTimes: CaptureTimeReader;
  private readonly captureReads = new WorkPool(CAPTURE_CONFIG.concurrency);

  constructor(opts: { baseUrl: string; username?: string; password?: string; clocks?: ClockHandoff }) {
    const base = URL.canParse(opts.baseUrl) ? new URL(opts.baseUrl) : undefined;
    if (!base || !["http:", "https:"].includes(base.protocol) || base.username || base.password
      || opts.baseUrl.includes("?") || opts.baseUrl.includes("#")) {
      throw new Error("GDRIVE_BASE_URL must be an HTTP(S) URL without credentials, query, or fragment.");
    }
    this.origin = base.origin;
    this.baseUrl = base.href.replace(/\/+$/, "");
    this.listTimeoutMs = positiveInt(process.env.GDRIVE_LIST_TIMEOUT_MS, DEFAULT_LIST_TIMEOUT_MS);
    this.metadataTimeoutMs = positiveInt(process.env.GDRIVE_METADATA_TIMEOUT_MS, DEFAULT_METADATA_TIMEOUT_MS);
    this.readTimeoutMs = positiveInt(process.env.GDRIVE_READ_TIMEOUT_MS, DEFAULT_READ_TIMEOUT_MS);
    if ((opts.username && !opts.password) || (!opts.username && opts.password)) {
      throw new Error("GDRIVE_USER and GDRIVE_PASS must be set together");
    }
    this.authHeader = opts.username
      ? `Basic ${Buffer.from(`${opts.username}:${opts.password}`).toString("base64")}`
      : null;
    this.captureTimes = new CaptureTimeReader(
      (source, start, end) => this.readRange(source, start, end),
      opts.clocks ?? path.join(CACHE_DIR, "capture-time"),
    );
  }

  streamSource(source: DriveFileSource): { url: string; headers: Record<string, string>; identity: string } {
    const url = new URL(source.url);
    if (url.origin !== this.origin || !["http:", "https:"].includes(url.protocol) || url.username || url.password) {
      throw new Error("Drive file sources must use the configured proxy origin");
    }
    return {
      url: url.href,
      headers: this.authHeaders(),
      identity: sourceIdentity(source),
    };
  }

  authHeaders(): Record<string, string> {
    return this.authHeader ? { Authorization: this.authHeader } : {};
  }

  async healthCheck(): Promise<void> {
    const res = await fetch(this.url("/healthz"), {
      headers: this.authHeaders(),
      redirect: "error",
      signal: AbortSignal.timeout(10_000),
    });
    await res.body?.cancel();
    if (!res.ok) {
      throw new Error(`gdrive-serve-lite health check failed: ${res.status}`);
    }
  }

  async listRoot(): Promise<DriveList> {
    return this.listAll({});
  }

  async listFolder(folder: DriveFolderRef, order: "default" | "recent" = "default"): Promise<DriveList> {
    return this.listAll(folder, order);
  }

  async listFolderPage(folder: DriveFolderRef, opts: DriveListPageOptions = {}): Promise<DriveList> {
    return this.listPage(folder, opts);
  }

  async resolvePath(path: string, type: "folder" | "file" | "any" = "folder"): Promise<DriveEntry> {
    const params = new URLSearchParams({ path, type, links: "1" });
    const url = this.url(`/api/resolve?${params}`);
    return this.pendingPaths.run(url, () => this.metadataRequest("resolve", url, this.metadataTimeoutMs, async (res) => {
      if (!res.ok) {
        if (res.status === 404) throw new DriveNotFoundError(`Drive path not found: ${path}`);
        throw new ArchiveIssue("drive", `Failed to resolve Drive path ${path}: ${res.status}`, res.status);
      }
      const data = await res.json() as ResolveResponse;
      return withAbsoluteUrl(data.file, this.baseUrl);
    }));
  }

  async readText(file: DriveEntry): Promise<string> {
    const { url, identity } = this.streamSource(this.fileSource(file));
    if (file.name === "event.json" && Number(file.size) > MAX_EVENT_BYTES) throw new Error("event.json exceeds 1 MiB");
    const cached = this.eventTexts.get(identity);
    if (cached !== undefined) return cached;
    return this.pendingTexts.run(identity, () => this.metadataRequest("read-text", url, this.metadataTimeoutMs, async (res) => {
      if (!res.ok) {
        throw new Error(`Failed to read ${file.name}: ${res.status}`);
      }
      const text = file.name === "event.json" ? await readEventText(res) : await res.text();
      // Only reuse small metadata with a provider-confirmed content revision.
      if (file.name === "event.json" && file.md5Checksum && text.length <= 16_384) {
        this.eventTexts.set(identity, text);
      }
      return text;
    }));
  }

  async fetchSource(source: DriveFileSource, signal?: AbortSignal): Promise<Response> {
    const stream = this.streamSource(source);
    const timeout = AbortSignal.timeout(this.readTimeoutMs);
    const response = await fetch(stream.url, {
      headers: stream.headers,
      redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    });
    recordGateway("media", response);
    return response;
  }

  async captureTime(file: DriveEntry, mode?: { priority: number } | "cached"): Promise<number> {
    const source = this.fileSource(file);
    this.streamSource(source);
    return this.captureTimes.read(source, typeof mode === "object"
      ? { bulk: true, readRange: (file, start, end) => this.readRange(file, start, end, mode) }
      : { preferTail: true, cachedOnly: mode === "cached" });
  }

  private async readRange(source: DriveFileSource, start: number, end: number, priority?: { priority: number }): Promise<Buffer> {
    const stream = this.streamSource(source);
    // Short event folders take priority over a week of Recent footage.
    const release = await this.captureReads.acquire({ priority });
    if (!release) throw new ArchiveIssue("busy", "Too many pending camera reads");
    const endRead = timeDrive("header");
    try {
      const endWait = timeDrive("header-wait");
      const response = await fetch(stream.url, {
        headers: { ...stream.headers, Range: `bytes=${start}-${end}` },
        redirect: "error",
        signal: AbortSignal.timeout(this.metadataTimeoutMs),
      }).finally(endWait);
      recordGateway("header", response);
      if (response.status !== 206) {
        await response.body?.cancel();
        throw new ArchiveIssue("header", `Cannot read recording header for ${source.name}: expected HTTP 206, received ${response.status}`, response.status);
      }
      if (response.headers.get("Content-Range") !== `bytes ${start}-${end}/${source.sizeBytes}`) {
        await response.body?.cancel();
        throw new Error(`Invalid recording header Content-Range for ${source.name}`);
      }
      const expectedLength = end - start + 1;
      const declaredLength = response.headers.get("Content-Length");
      if (declaredLength !== null && declaredLength !== String(expectedLength)) {
        await response.body?.cancel();
        throw new Error(`Invalid recording header Content-Length for ${source.name}`);
      }
      if (!response.body) throw new Error(`Missing recording header body for ${source.name}`);
      const reader = response.body.getReader();
      const chunks: Uint8Array[] = [];
      let received = 0;
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        received += value.length;
        if (received > expectedLength) {
          await reader.cancel();
          throw new Error(`Oversized recording header range for ${source.name}`);
        }
        chunks.push(value);
      }
      if (received !== expectedLength) {
        throw new Error(`Truncated recording header range for ${source.name}`);
      }
      return Buffer.concat(chunks);
    } catch (cause) {
      if (cause instanceof ArchiveIssue || !(cause instanceof Error)) throw cause;
      throw new ArchiveIssue(cause.name === "TimeoutError" ? "timeout" : "header", cause.message, undefined, { cause });
    } finally {
      endRead?.();
      release();
    }
  }

  fileSource(file: DriveEntry): DriveFileSource {
    const { id, resourceKey } = targetIDAndKey(file);
    const sizeBytes = file.size ? Number(file.size) : undefined;
    return {
      id,
      name: file.name,
      url: this.absoluteUrl(file.url || this.filePath(file, id, resourceKey)),
      mimeType: effectiveMimeType(file),
      sizeBytes: Number.isFinite(sizeBytes) ? sizeBytes : undefined,
      modifiedTime: file.modifiedTime,
      md5Checksum: file.md5Checksum,
      resourceKey,
    };
  }

  thumbnailSource(file: DriveEntry): DriveThumbnailSource | undefined {
    if (typeof file.hasThumbnail !== "boolean") {
      throw new Error("Drive thumbnail availability is missing; update gdrive-serve-lite");
    }
    if (!file.hasThumbnail) return undefined;
    if (!file.thumbnailUrl) throw new Error("Drive thumbnail URL is missing");
    const { id, resourceKey } = targetIDAndKey(file);
    const source: DriveThumbnailSource = {
      id,
      name: file.name,
      url: this.absoluteUrl(file.thumbnailUrl),
      modifiedTime: file.modifiedTime,
      resourceKey,
      version: file.thumbnailVersion,
    };
    this.streamSource(source);
    return source;
  }

  folderRef(file: DriveEntry): DriveFolderRef {
    return targetIDAndKey(file);
  }

  isFolder(file: DriveEntry): boolean {
    return effectiveMimeType(file) === "application/vnd.google-apps.folder";
  }

  private async metadataRequest<T>(
    operation: "resolve" | "list-page" | "read-text",
    url: string,
    timeoutMs: number,
    read: (response: Response) => Promise<T>,
  ): Promise<T> {
    const endRead = timeDrive(operation);
    const startedAt = new Date().toISOString();
    const started = performance.now();
    let status: number | undefined;
    let outcome: "success" | "error" = "error";
    try {
      const endWait = operation === "list-page" ? timeDrive("list-wait") : undefined;
      const response = await fetch(url, {
        headers: this.authHeaders(),
        signal: AbortSignal.timeout(timeoutMs),
        redirect: "error",
      }).finally(endWait);
      recordGateway(operation === "list-page" ? "list" : "metadata", response);
      status = response.status;
      if (!response.ok) await response.body?.cancel();
      const result = await read(response);
      outcome = "success";
      return result;
    } finally {
      endRead?.();
      console.info(JSON.stringify({
        event: "drive_metadata",
        operation,
        startedAt,
        elapsedMs: performance.now() - started,
        outcome,
        status,
      }));
    }
  }

  private async listAll(folder: Partial<DriveFolderRef>, order: "default" | "recent" = "default"): Promise<DriveList> {
    const files: DriveEntry[] = [];
    let folderId = folder.id || "";
    let resourceKey = folder.resourceKey || "";
    await this.visitPages(folder, (page) => {
      folderId = page.folderId;
      resourceKey = page.resourceKey || resourceKey;
      files.push(...page.files);
    }, order);
    return { folderId, resourceKey, files };
  }

  /** Deliver validated pages in cursor order. The scanner owns camera concurrency. */
  async visitPages(
    folder: Partial<DriveFolderRef>,
    visit: (page: DriveList) => Promise<void> | void,
    order: "default" | "recent" = "default",
    { reuseSize = true } = {},
  ): Promise<number> {
    // The gateway caches exact queries. Reuse the same directions and
    // limits within its default TTL, even if another upload has arrived.
    // Only sizes live here. Always request and validate the actual pages.
    const key = order === "recent" && reuseSize ? folder.id : undefined;
    const started = Date.now();
    const prior = key ? this.pageHints.get(key) : undefined;
    const warm = prior && started < prior.started + GATEWAY_LIST_TTL_MS;
    const hint = warm ? prior.hint : prior?.size ?? 0;
    const read = (options: DriveListPageOptions) => this.listPage(
      folder, { pageSize: PAGE_SIZE, limit: PAGE_SIZE, ...options },
      options.orderBy === "name" ? Math.min(this.listTimeoutMs, OPTIONAL_PAGE_TIMEOUT_MS) : this.listTimeoutMs,
    );
    let joined = 0;
    const pages = order === "recent"
      ? recentPages(read, PAGE_SIZE, (count) => { joined = count; }, hint)
      : folderPages(read);
    let size = 0;
    for await (const page of pages) {
      size += page.files.length;
      await visit(page);
    }
    if (key && !warm) this.pageHints.set(key, { started, hint, size });
    if (joined) countJoinedFiles(joined);
    return joined;
  }

  private async listPage(
    folder: Partial<DriveFolderRef>,
    opts: DriveListPageOptions,
    timeoutMs = this.listTimeoutMs,
  ): Promise<DriveList> {
    const pageSize = positiveInt(String(opts.pageSize ?? ""), PAGE_SIZE);
    const limit = positiveInt(String(opts.limit ?? ""), pageSize);
    const params = new URLSearchParams({
      pageSize: String(pageSize),
      limit: String(limit),
      links: "1",
    });
    if (folder.id) params.set("folderId", folder.id);
    if (folder.resourceKey) params.set("resourceKey", folder.resourceKey);
    if (opts.pageToken) params.set("pageToken", opts.pageToken);
    if (opts.type) params.set("type", opts.type);
    if (opts.orderBy) params.set("orderBy", opts.orderBy);

    // A paged scan, a conditional refresh and a folder lookup may all
    // need this exact page. Never hold it through the caller's movie reads.
    const url = this.url(`/api/list?${params.toString()}`);
    return this.pendingPages.run(url, () => this.metadataRequest("list-page", url, timeoutMs, async (res) => {
      if (!res.ok) {
        const message = `Failed to list Drive folder ${folder.id || "root"}: ${res.status}`;
        if (opts.orderBy && (res.status === 400 || res.status === 422)) throw new RejectedListOrder(message);
        throw new ArchiveIssue("drive", message, res.status);
      }
      const data = await res.json() as ListResponse;
      if (data.incompleteSearch === true) throw new Error("Drive returned an incomplete folder listing");
      return {
        folderId: data.folderId,
        resourceKey: data.resourceKey || folder.resourceKey,
        nextPageToken: data.nextPageToken,
        files: (data.files || []).map((entry) => withAbsoluteUrl(entry, this.baseUrl)),
      };
    }));
  }

  private filePath(file: DriveEntry, id: string, resourceKey?: string): string {
    const params = new URLSearchParams();
    if (resourceKey) params.set("resourceKey", resourceKey);
    const query = params.toString();
    return `/file/${encodeURIComponent(id)}/${encodeURIComponent(file.name)}${query ? `?${query}` : ""}`;
  }

  private url(path: string): string {
    return `${this.baseUrl}${path}`;
  }

  private absoluteUrl(value: string): string {
    return absoluteUrl(this.baseUrl, value);
  }
}

function effectiveMimeType(file: DriveEntry): string {
  return file.shortcutDetails?.targetMimeType || file.mimeType;
}

function targetIDAndKey(file: DriveEntry): DriveFolderRef {
  if (file.shortcutDetails?.targetId) {
    return {
      id: file.shortcutDetails.targetId,
      resourceKey: file.shortcutDetails.targetResourceKey,
    };
  }
  return { id: file.id, resourceKey: file.resourceKey };
}

function withAbsoluteUrl(file: DriveEntry, baseUrl: string): DriveEntry {
  if (!file.url || /^https?:\/\//i.test(file.url)) return file;
  return { ...file, url: absoluteUrl(baseUrl, file.url) };
}

function positiveInt(raw: string | undefined, fallback: number): number {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function absoluteUrl(baseUrl: string, value: string): string {
  if (/^https?:\/\//i.test(value)) return value;

  const base = new URL(`${baseUrl}/`);
  if (!value.startsWith("/")) {
    return new URL(value, base).toString();
  }

  const basePath = base.pathname.replace(/\/+$/, "");
  const basePrefix = basePath.replace(/^\/+/, "");
  const valuePath = value.replace(/^\/+/, "");
  if (!basePrefix || valuePath === basePrefix || valuePath.startsWith(`${basePrefix}/`)) {
    return `${base.origin}/${valuePath}`;
  }
  return `${base.origin}${basePath}/${valuePath}`;
}
