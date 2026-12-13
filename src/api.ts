import { assertArchiveCatalog, assertArchiveDay, isDayETag, type ArchiveCatalog, type ArchiveDay, type ArchiveDayKey, type RecordingType, type SavedArchive } from "./archive";
import type { DashcamEvent, TelemetryData } from "./types";
import { GRID_PREVIEW_PATH, HLS_CACHE_VERSION } from "./types";
import { archiveMessage } from "./archiveIssue";
import { WorkPool } from "./workPool";

const API_BASE = "/api";
const catalogTokens = new Map<RecordingType, string>();

export async function fetchArchivePreview(early?: Promise<Response | null>): Promise<SavedArchive> {
  const res = await (early ?? fetch(`${API_BASE}/archive`, { cache: "no-store" }));
  if (!res?.ok) throw new Error("Archive preview is unavailable.");
  const preview = await res.json();
  if (!Array.isArray(preview?.catalogs) || !Array.isArray(preview.days)
    || preview.catalogs.length !== preview.days.length) throw new Error("Invalid archive preview.");
  const seen = new Set<RecordingType>();
  for (const [i, day] of preview.days.entries()) {
    const catalog = preview.catalogs[i];
    assertArchiveCatalog(catalog);
    assertArchiveDay(day);
    if (!isDayETag(day.etag) || seen.has(day.type) || day.type !== catalog.type || day.date !== catalog.dates[0]) {
      throw new Error("Invalid latest archive day.");
    }
    seen.add(day.type);
  }
  return preview;
}

/** A single event folder is a complete recording, never a complete day.
 * Recent has no independent event folders and must use the day endpoint. */
export async function fetchNewestEvent(type: "SavedClips" | "SentryClips"): Promise<DashcamEvent | undefined> {
  const response = await fetch(`${API_BASE}/events/page?type=${type}&limit=1`, { cache: "no-store" });
  if (!response.ok) throw new Error("Newest recording is unavailable.");
  const page = await response.json();
  if (page?.type !== type || !Array.isArray(page.events) || page.events.length > 1) throw new Error("Invalid recording page.");
  if (!page.events.length) return;
  const day: unknown = { type, date: page.events[0]?.id?.slice(0, 10), events: page.events };
  assertArchiveDay(day);
  return day.events[0];
}

export async function fetchArchiveCatalog(type: RecordingType): Promise<ArchiveCatalog> {
  // A refresh also starts day checks in parallel. Don't send the previous
  // catalog's hint for those reads or persist a server-local token on disk.
  catalogTokens.delete(type);
  const res = await fetch(`${API_BASE}/archive/${type}`, { cache: "no-store" });
  if (!res.ok) throw new Error(`Recording dates could not be checked (HTTP ${res.status}).`);
  const catalog: unknown = await res.json();
  assertArchiveCatalog(catalog);
  if (catalog.type !== type) throw new Error(`Expected ${type} recording dates, received ${catalog.type}.`);
  const token = res.headers.get("X-Archive-Catalog");
  if (token) catalogTokens.set(type, token);
  return catalog;
}

interface DayRequest {
  previous?: ArchiveDay;
  showPreview?: (day: ArchiveDay) => void;
  priority?: RequestPriority;
  /** Only applies before response headers. A selected day can bypass the batch. */
  promote?: AbortSignal;
}

// Leave one of the usual six HTTP/1 connections free for an interactive
// request. On multiplexed connections the browser only needs a priority hint.
const backgroundDays = new WorkPool(5);
async function requestDay(url: string, init: RequestInit) {
  const navigation = init.priority === "low"
    ? performance.getEntriesByType?.("navigation")[0] as PerformanceNavigationTiming | undefined
    : undefined;
  if (!navigation?.nextHopProtocol?.startsWith("http/1.")) return fetch(url, init);

  const release = await backgroundDays.acquire({ signal: init.signal ?? undefined });
  try {
    return await fetch(url, init);
  } finally {
    // Response headers arrive when the scan finishes. Release before
    // validating a cached preview so a full batch can never deadlock.
    release?.();
  }
}

export async function fetchArchiveDay(
  key: ArchiveDayKey,
  { previous, showPreview, priority, promote }: DayRequest = {},
): Promise<ArchiveDay> {
  const { type, date } = key;
  const token = catalogTokens.get(type);
  const params = new URLSearchParams();
  if (token) params.set("catalog", token);
  if (showPreview && !previous) params.set("preview", "1");
  if (type === "RecentClips" && priority === "low") params.set("batch", "1");
  const query = params.toString();
  const validator = previous?.type === type && previous.date === date && isDayETag(previous.etag) ? previous.etag : undefined;
  // A background GET may be queued in either the browser or the server.
  // Stop listening for promotion at headers so it cannot abort a response
  // body, or a follow-up check of an already visible preview.
  const cancel = promote && new AbortController();
  const advance = () => cancel?.abort();
  if (promote?.aborted) return fetchArchiveDay(key, { previous, showPreview });
  promote?.addEventListener("abort", advance);
  let res: Response;
  try {
    res = await requestDay(`${API_BASE}/archive/${type}/${date}${query && "?" + query}`, {
      cache: "no-store",
      priority,
      ...(cancel && { signal: cancel.signal }),
      ...(validator && { headers: { "If-None-Match": validator } }),
    });
  } catch (error) {
    if (!cancel?.signal.aborted) throw error;
    // The server shares the existing scan and raises its priority.
    return fetchArchiveDay(key, { previous, showPreview });
  } finally {
    promote?.removeEventListener("abort", advance);
  }
  const etag = res.headers.get("ETag");
  if (res.status === 304 && previous && validator && validator === etag) return previous;
  if (!res.ok) {
    const message = archiveMessage(res.headers.get("X-Archive-Issue"));
    void res.body?.cancel().catch(() => {});
    throw new Error(message ?? `Recordings for ${date} could not be loaded (HTTP ${res.status}).`);
  }
  const day: unknown = await res.json();
  assertArchiveDay(day);
  if (day.type !== type || day.date !== date) throw new Error(`Expected ${type}/${date} recordings, received ${day.type}/${day.date}.`);
  const result = isDayETag(etag) ? { ...day, etag } : day;
  if (res.headers.get("X-Archive-Preview") === "1") {
    if (!showPreview || previous || !isDayETag(etag)) throw new Error("Invalid archive preview.");
    showPreview(result);
    // The caller only receives a final result after the live check. A
    // matching 304 preserves the rendered object, including its identity.
    return fetchArchiveDay(key, { previous: result, priority });
  }
  return result;
}

export async function fetchEvent(type: RecordingType, id: string, refresh: boolean): Promise<DashcamEvent> {
  const res = await fetch(`${API_BASE}/events/${type}/${id}${refresh ? "?refresh=1" : ""}`, { cache: "no-store" });
  if (res.status === 404) throw new Error("This recording is no longer available. Refresh the library to check for changes.");
  if (!res.ok) throw new Error(`Recording could not be loaded (HTTP ${res.status}).`);
  const day: unknown = { type, date: id.slice(0, 10), events: [await res.json()] };
  assertArchiveDay(day);
  const event = day.events[0];
  if (event.id !== id && (type !== "RecentClips" || !event.clips.some((clip) => clip.timestamp === id))) {
    throw new Error("The server returned a different recording.");
  }
  return event;
}

export function thumbnailUrl(type: string, id: string, version?: string, segment?: string): string {
  const query = new URLSearchParams();
  if (version) query.set("v", version);
  if (segment) query.set("segment", segment);
  return `${API_BASE}/events/${type}/${id}/thumbnail${query.size ? `?${query}` : ""}`;
}

export async function fetchTelemetry(
  type: string,
  eventId: string,
  segment: string,
  signal?: AbortSignal,
  camera?: string,
): Promise<TelemetryData | null> {
  const query = camera ? `?camera=${encodeURIComponent(camera)}` : "";
  const res = await fetch(`${API_BASE}/video/${type}/${eventId}/${segment}/telemetry${query}`, { signal });
  if (!res.ok) throw new Error(`Vehicle data could not be loaded (HTTP ${res.status}).`);
  const data = await res.json();
  return data.hasSei ? data : null;
}

export function hlsManifestUrl(
  type: string,
  eventId: string,
  segment: string,
  camera: string,
  startPosition = 0,
  preview = false,
): string {
  const start = startPosition > 0 ? `&start=${Math.ceil(startPosition)}` : "";
  const variant = preview ? `/${GRID_PREVIEW_PATH}` : "";
  return `${API_BASE}/hls/${type}/${eventId}/${segment}/${camera}${variant}/stream.m3u8?v=${HLS_CACHE_VERSION}${start}`;
}
