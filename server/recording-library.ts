import { randomUUID } from "node:crypto";
import { resolveRecording } from "./recording-copies.js";
import { HTTPException } from "hono/http-exception";
import { GATEWAY_LIST_TTL_MS, DriveNotFoundError, type DriveEntry, type DriveFileSource, type GDriveLiteClient } from "./gdrive-lite.js";
import { RecentArchive } from "./recent-archive.js";
import { RecordingIndex } from "./recording-index.js";
import { archiveRevision, type DayRead } from "./archive-revision.js";
import { compareRecordingOrder } from "../src/events.js";
import { recordingWallTimeMs } from "../src/playback.js";
import { isDayETag, RECORDING_TYPES } from "../src/archive.js";
import { oldestArchiveDate } from "./archive-date-bounds.js";
import { mapLimit } from "./map-limit.js";
import { InFlight } from "./in-flight.js";
import { scanEventFolder, getClipSource, getEventThumbnail, type DashcamEvent, type EventType } from "./scan.js";

export const EVENT_FOLDER_PATTERN = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/;

interface FolderCatalog {
  token: string;
  started: number;
  dates: string[];
  byDay: Map<string, DriveEntry[]>;
}

const PREVIEW_MAX_AGE_MS = 5 * 60_000;
const PREVIEW_MAX_FOLDERS = 3;
const PREVIEW_PAGE_SIZE = 128;

type EventFolderType = Exclude<EventType, "RecentClips">;

/** All archive readers for one Drive share one private source index. */
export function createRecordingLibrary(drive: GDriveLiteClient, scanConcurrency: number, mediaProfile = "") {
  const eventIndex = new RecordingIndex();
  const pendingEventScans = new InFlight<DashcamEvent | null>();
  const pendingCatalogs = new InFlight<FolderCatalog>();
  const pendingDays = new InFlight<DayRead>();

  const recentArchive = new RecentArchive(drive, eventIndex, mediaProfile);

  // Retain only the latest listing per source. A browser can explicitly reuse
  // it for the following day reads within Drive-lite's default listing TTL.
  const folderCatalogs = new Map<EventType, FolderCatalog>();

  // A new browser can display the most recently checked days while its
  // normal catalog and day requests check Drive. Never trigger a scan here.
  function previewDay(type: EventType, date: string) {
    const catalog = folderCatalogs.get(type);
    const since = Date.now() - PREVIEW_MAX_AGE_MS;
    if (!catalog || catalog.started < since || !catalog.byDay.has(date)) return;
    return eventIndex.completeDay(type, date, since);
  }

  function preview() {
    return RECORDING_TYPES.flatMap((type) => {
      const catalog = folderCatalogs.get(type);
      if (!catalog?.dates.length) return [];
      const date = catalog.dates[0];
      const day = previewDay(type, date);
      return day ? [{ type, dates: catalog.dates, date, ...day }] : [];
    });
  }

  async function eventFolders(type: EventFolderType): Promise<DriveEntry[]> {
    const root = await drive.resolvePath(`/${type}`, "folder");
    // Saved and Sentry folders use the same timestamp order as Recent files.
    const entries = (await drive.listFolder(drive.folderRef(root), "recent")).files;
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
      const started = Date.now();
      const folders = type === "RecentClips" ? await recentArchive.dateFolders() : await eventFolders(type);
      const byDay = new Map<string, DriveEntry[]>();
      for (const folder of folders) {
        const date = folder.name.slice(0, 10);
        if (!byDay.has(date)) byDay.set(date, []);
        byDay.get(date)!.push(folder);
      }
      eventIndex.retain(type, byDay);
      const catalog = { token: randomUUID(), started, dates: [...byDay.keys()].sort().reverse(), byDay };
      folderCatalogs.set(type, catalog);
      return catalog;
    });
  }

  async function scanFolder(type: EventFolderType, folder: DriveEntry, listed?: DriveEntry[]) {
    const ref = drive.folderRef(folder);
    const files = listed ?? (await drive.listFolder(ref)).files;
    // A refresh may observe a replacement during an older scan. Only share
    // scans of the same listing so an ETag never describes different clips.
    return pendingEventScans.run(JSON.stringify([type, folder.name, ref, files]),
      () => scanEventFolder(drive, type, folder, files));
  }

  function archiveDay(type: EventType, date: string, {
    token, previous, background,
  }: { token?: string; previous?: string; background?: boolean }): Promise<DayRead> {
    const catalog = folderCatalogs.get(type);
    const reuse = catalog && catalog.token === token && Date.now() < catalog.started + GATEWAY_LIST_TTL_MS && catalog.byDay.has(date);
    const known = reuse ? catalog : undefined;
    const validator = isDayETag(previous) ? previous : undefined;
    // Upgrade even when this exact request joins an existing scan.
    if (type === "RecentClips" && !background) recentArchive.prioritize(date);
    return pendingDays.run(`${type}/${date}/${known?.token ?? ""}/${validator ?? ""}`,
      () => type === "RecentClips"
        ? recentArchive.snapshot(date, { folder: known?.byDay.get(date)?.[0], previous: validator, background })
        : eventIndex.readDay(type, date, () => readDay(type, date, known, { previous: validator })));
  }

  // Reuse the deployment check's catalog and the previous pod's clocks.
  // The index prevents a late warmup superseding a newer interactive scan.
  async function preparePreview(type: EventFolderType, catalog: FolderCatalog) {
    const date = catalog.dates[0];
    const folders = catalog.byDay.get(date);
    if (!folders || folders.length > PREVIEW_MAX_FOLDERS || folderCatalogs.get(type) !== catalog) return;
    try {
      await eventIndex.readDay(type, date, () => readDay(type, date, catalog, { preview: true }));
    } catch {
      // A missing clock, incomplete listing or upstream error is a miss.
      // The viewer will do its normal live check, including error handling.
    }
  }

  async function readDay(type: EventFolderType, date: string, catalog: FolderCatalog | undefined,
    { previous, preview }: { previous?: string; preview?: boolean }): Promise<DayRead> {
    const folders = (catalog ?? await archiveCatalog(type)).byDay.get(date) ?? [];
    if (folders.length === 0) throw new HTTPException(404, { message: `${type} archive day not found` });
    // On cold loads, continue scanning each folder as soon as its list arrives.
    // A return visit can validate the entire day without reading a single MP4.
    const groups = await mapLimit(folders, scanConcurrency, async (folder) => {
      const ref = drive.folderRef(folder);
      if (preview) {
        const { files, nextPageToken } = await drive.listFolderPage(ref, { pageSize: PREVIEW_PAGE_SIZE });
        if (nextPageToken || files.length >= PREVIEW_PAGE_SIZE) throw new Error("Folder exceeds preview budget");
        // A live scan must never share this cache-only operation.
        const event = await scanEventFolder(drive, type, folder, files, "cached");
        return { folder, files, event };
      }
      const { files } = await drive.listFolder(ref);
      const event = previous ? null : await scanFolder(type, folder, files);
      return { folder, files, event };
    });
    const etag = archiveRevision(type, date, groups, mediaProfile);
    if (etag && previous === etag) return { events: null, etag, listings: groups };
    const scanned = previous
      ? await mapLimit(groups, scanConcurrency, ({ folder, files }) => scanFolder(type, folder, files))
      : groups.map(({ event }) => event);
    return { events: scanned.filter((event): event is DashcamEvent => event !== null).sort(compareRecordingOrder), etag };
  }

  async function getEventPage(
    type: EventType,
    pageToken: string | undefined,
    limit: number
  ): Promise<{ events: DashcamEvent[]; nextPageToken?: string; nextPageDate: string | null }> {
    if (type === "RecentClips") return recentArchive.page(pageToken);

    const folder = await drive.resolvePath(`/${type}`, "folder");
    const page = await drive.listFolderPage(drive.folderRef(folder), {
      type: "folders",
      pageToken,
      pageSize: Math.min(1000, limit),
      limit: Math.min(1000, limit),
      orderBy: "name desc",
    });
    const folders = page.files.filter((entry) =>
      drive.isFolder(entry) && EVENT_FOLDER_PATTERN.test(entry.name)
    );
    const scanned = await mapLimit(
      folders,
      scanConcurrency,
      (entry) => eventIndex.readEvent(type, entry.name, () => scanFolder(type, entry))
    );
    const events = scanned
      .filter((event): event is DashcamEvent => Boolean(event))
      .sort(compareRecordingOrder);
    return {
      events,
      nextPageToken: page.nextPageToken,
      nextPageDate: page.nextPageToken ? oldestArchiveDate(folders.map((entry) => entry.name)) : null,
    };
  }

  async function findEvent(type: EventType, id: string, refresh = false): Promise<DashcamEvent | null> {
    const indexed = !refresh && eventIndex.get(type, id);
    if (indexed) return indexed;
    if (type === "RecentClips") return recentArchive.findEvent(id);

    return eventIndex.readEvent(type, id, async () => {
      let folder: DriveEntry;
      try {
        folder = await drive.resolvePath(`/${type}/${id}`, "folder");
      } catch (error) {
        if (error instanceof DriveNotFoundError) return null;
        throw error;
      }
      return scanFolder(type, folder);
    });
  }

  async function findClipSource(
    type: EventType,
    eventId: string,
    segment: string,
    camera: string
  ): Promise<DriveFileSource | null> {
    const indexed = eventIndex.get(type, eventId);
    const indexedSource = indexed ? getClipSource(indexed, segment, camera) : null;
    if (indexedSource) return indexedSource;
    if (type === "RecentClips") return recentArchive.findClipSource(segment, camera);

    if (indexed) return null;
    return resolveFile(type, eventId, `${segment}-${camera}.mp4`);
  }

  async function resolveFile(type: EventFolderType, id: string, name: string) {
    const file = eventIndex.listedFile(type, id, name) ?? await resolveRecording(drive, `/${type}/${id}`, name);
    return file ? drive.fileSource(file) : null;
  }

  async function findThumbnail(type: EventType, id: string, segment?: string) {
    const event = eventIndex.get(type, id);
    if (event) return getEventThumbnail(event);
    // The browser can retain a day across server restarts. Fetch only its
    // exact preview instead of reading every video header to redraw one card.
    if (type !== "RecentClips") return resolveFile(type, id, "thumb.png");
    if (segment) return recentArchive.findThumbnail(segment);
    // Older clients don't identify the first clip with a native preview.
    const legacy = await findEvent(type, id);
    return legacy ? getEventThumbnail(legacy) : undefined;
  }

  // Older players omitted the telemetry camera. Avoid a full Recent
  // scan for a missing index when Front can be resolved by exact path.
  async function telemetryCamera(type: EventType, id: string, segment: string) {
    const event = type === "RecentClips" ? eventIndex.get(type, id) : await findEvent(type, id);
    if (!event && type !== "RecentClips") return { error: "Event not found" };
    const clip = event?.clips.find((cl) => cl.timestamp === segment);
    if (!clip && type !== "RecentClips") return { error: "Segment not found" };
    return { camera: clip?.cameras.includes("front") ? "front" : clip?.cameras[0] ?? "front" };
  }

  return {
    preview, previewDay, preparePreview, archiveCatalog, archiveDay, getEventPage, findEvent, findClipSource, findThumbnail, telemetryCamera,
    recentListing: (date: string, order: "default" | "recent") => recentArchive.listingRevision(date, order),
  };
}
