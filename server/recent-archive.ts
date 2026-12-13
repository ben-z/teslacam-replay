import { ArchiveIssue } from "../src/archiveIssue.js";
import { HTTPException } from "hono/http-exception";
import {
  CAPTURE_CONFIG,
  DriveNotFoundError,
  type DriveEntry,
  type DriveFileSource,
  type GDriveLiteClient,
} from "./gdrive-lite.js";
import { matchingCopy, resolveRecording } from "./recording-copies.js";
import { mapBatches } from "./map-limit.js";
import { InFlight } from "./in-flight.js";
import { RecordingIndex } from "./recording-index.js";
import { archiveRevision, type DayRead } from "./archive-revision.js";
import { countJoinedFiles } from "./server-timing.js";
import { sourceIdentity } from "./source-identity.js";
import { scanRecentClips, type DashcamEvent } from "./scan.js";
import { recordingWallTimeMs } from "../src/playback.js";
import { compareRecordingOrder } from "../src/events.js";
import { assertArchiveDate } from "../src/archive.js";
import { ALL_CAMERAS } from "../src/types.js";

const DATE_FOLDER_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const CLIP_FILE_PATTERN = /^(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})-(.+)\.mp4$/;

export class RecentArchive {
  private scanSequence = 1;
  private readonly orders = new Map<string, { priority: number; readers: number }>();
  private readonly pendingDays = new InFlight<DayRead>();

  constructor(
    private readonly drive: GDriveLiteClient,
    private readonly index = new RecordingIndex(),
    private readonly mediaProfile = "",
  ) {}

  async day(date: string, folder?: DriveEntry): Promise<DashcamEvent[]> {
    return (await this.snapshot(date, { folder })).events!;
  }

  prioritize(date: string) {
    const order = this.orders.get(date);
    if (order) order.priority = 1;
  }

  async snapshot(date: string, options: { folder?: DriveEntry; previous?: string; background?: boolean } = {}): Promise<DayRead> {
    assertArchiveDate(date);
    // Bookmarks, legacy pages and archive reads all scan a complete date.
    // Publish it atomically so a split or deletion also removes old aliases.
    return this.index.readDay("RecentClips", date, async () => {
      // Give each date in a range its own place in the camera queue.
      // Interactive event folders go first, followed by individual dates.
      const order = this.orders.get(date) ?? { priority: options.background ? ++this.scanSequence : 1, readers: 0 };
      if (!options.background) order.priority = 1;
      this.orders.set(date, order);
      order.readers++;
      try {
        const folder = options.folder ?? await this.dateFolder(date);
        // Conditional reads require a current listing. Even with different
        // validators, the same camera files can share a pending clock read.
        if (options.previous) return await this.scanDay(folder, order, options.previous);
        const ref = this.drive.folderRef(folder);
        const key = JSON.stringify([date, ref.id, ref.resourceKey]);
        return await this.pendingDays.run(key, () => this.scanDay(folder, order));
      } finally {
        if (!--order.readers) this.orders.delete(date);
      }
    });
  }

  async dateFolders(): Promise<DriveEntry[]> {
    const root = await this.drive.resolvePath("/RecentClips", "folder");
    const entries = (await this.drive.listFolder(this.drive.folderRef(root))).files;
    const dates: DriveEntry[] = [];
    const seen = new Set<string>();
    for (const entry of entries) {
      if (this.drive.isFolder(entry) && entry.name === "metadata") continue;
      if (!this.drive.isFolder(entry) || !DATE_FOLDER_PATTERN.test(entry.name)) {
        throw new Error(`Unsupported RecentClips entry: ${entry.name}; expected YYYY-MM-DD folders`);
      }
      recordingWallTimeMs(`${entry.name}_00-00-00`);
      if (seen.has(entry.name)) throw new Error(`Duplicate RecentClips date folder: ${entry.name}`);
      seen.add(entry.name);
      dates.push(entry);
    }
    return dates.sort((a, b) => b.name.localeCompare(a.name));
  }

  async page(pageToken: string | undefined): Promise<{
    events: DashcamEvent[];
    nextPageToken?: string;
    nextPageDate: string | null;
  }> {
    const requestedDate = pageToken ? parseDateCursor(pageToken) : undefined;
    const dates = await this.dateFolders();
    const index = requestedDate === undefined ? 0 : dates.findIndex((date) => date.name === requestedDate);
    if (index < 0) throw invalidCursor();
    if (!dates.length) return { events: [], nextPageDate: null };
    const date = dates[index];
    // A calendar day is the user-visible page; Drive pagination stays inside listFolder.
    const events = await this.day(date.name, date);
    const nextDate = dates[index + 1]?.name;
    return {
      events,
      nextPageToken: nextDate,
      // Keep the common Timeline range on the day just loaded until the next day arrives.
      nextPageDate: nextDate ? date.name : null,
    };
  }

  async findEvent(id: string): Promise<DashcamEvent | null> {
    try {
      const events = await this.day(id.slice(0, 10));
      return events.find((event) => event.clips.some((clip) => clip.timestamp === id)) ?? null;
    } catch (error) {
      if (error instanceof HTTPException && error.status === 404) return null;
      throw error;
    }
  }

  async findClipSource(segment: string, camera: string): Promise<DriveFileSource | null> {
    const file = await this.findFile(segment, camera);
    return file ? this.drive.fileSource(file) : null;
  }

  async findThumbnail(segment: string) {
    const file = await this.findFile(segment, "front");
    return file ? this.drive.thumbnailSource(file) : undefined;
  }

  private async findFile(segment: string, camera: string): Promise<DriveEntry | null> {
    const name = `${segment}-${camera}.mp4`;
    const file = this.index.listedFile("RecentClips", segment, name)
      ?? await resolveRecording(this.drive, `/RecentClips/${segment.slice(0, 10)}`, name);
    if (!file) return null;
    this.validateFile(file, segment.slice(0, 10));
    return file;
  }

  private async dateFolder(date: string) {
    try {
      return await this.drive.resolvePath(`/RecentClips/${date}`, "folder");
    } catch (error) {
      if (error instanceof DriveNotFoundError) throw new HTTPException(404, { message: "RecentClips archive day not found" });
      throw error;
    }
  }

  // The measurement workflow can check the complete listing without
  // starting movie reads, changing the index or exporting camera details.
  async listingRevision(date: string, order: "default" | "recent") {
    assertArchiveDate(date);
    const { entries, etag, joined } = await this.readListing(await this.dateFolder(date), order);
    return { files: entries.length, etag, joined };
  }

  private async readListing(
    date: DriveEntry, order: "default" | "recent", visit?: (files: DriveEntry[]) => void, previousSize = 0,
  ) {
    const byName = new Map<string, DriveEntry>();
    const joined = await this.drive.visitPages(this.drive.folderRef(date), ({ files }) => {
      const added: DriveEntry[] = [];
      for (const file of files) {
        this.validateFile(file, date.name);
        const prior = byName.get(file.name);
        if (!prior) added.push(file);
        byName.set(file.name, prior ? matchingCopy(prior, file) : file);
      }
      // A later page may supply a different canonical ID with identical
      // bytes. The first copy has already established this name’s clock.
      return added.length ? visit?.(added) : undefined;
    }, order, previousSize);
    if (joined) countJoinedFiles(joined);
    const entries = [...byName.values()];
    const listings = [{ folder: date, files: entries }];
    const etag = archiveRevision("RecentClips", date.name, listings, this.mediaProfile);
    return { entries, listings, etag, joined };
  }

  private async scanDay(date: DriveEntry, order: { priority: number }, previous?: string): Promise<DayRead> {
    const snapshot = this.index.completeDay("RecentClips", date.name);
    const clocks = new Map<string, { source: DriveFileSource; time: number }>();
    let previousSize = 0;
    for (const event of snapshot?.events ?? []) {
      for (const clip of event.clips) {
        previousSize += clip.cameras.length;
        // Only the preferred camera supplied this clock. A new Front for
        // a formerly rear-only minute must establish its own capture time.
        const source = clip.sourceByCamera?.[clip.cameras[0]];
        if (source) clocks.set(source.name, { source, time: clip.captureTimeMs });
      }
    }
    const captureTime = (file: DriveEntry) => {
      const known = clocks.get(file.name);
      if (known) {
        const { identity } = this.drive.streamSource(this.drive.fileSource(file));
        if (identity === sourceIdentity(known.source)) return known.time;
      }
      return this.drive.captureTime(file, order);
    };

    const list = (submit: (files: DriveEntry[]) => void) => this.readListing(date, "recent", (files) => {
      // With the same snapshot, a new file already proves the day changed.
      // Start its read while more pages arrive. After a server restart the
      // client's validator can still match, so check all pages first.
      if (previous && snapshot?.etag !== previous) return;
      // A timestamp can straddle pages. Only Front is guaranteed to be the
      // preferred source before we have all cameras for the entire day.
      // Another copy of a known name may sort before its canonical ID.
      // Defer only these ambiguous names. A changed revision of the same
      // file can start loading immediately alongside the remaining pages.
      const fronts = files.filter((file) => {
        if (!file.name.endsWith("-front.mp4")) return false;
        const known = clocks.get(file.name);
        return !known || known.source.id === file.id;
      });
      submit(fronts);
    }, previousSize);
    // Keep up to one pool of replacements ready as reads finish. A slow
    // header on one page must not block the next page. The shared Drive
    // pool still limits all outbound reads, including simultaneous dates.
    const { source, results } = await mapBatches(list, 2 * CAPTURE_CONFIG.concurrency,
      async (file: DriveEntry) => [file.name, await captureTime(file)] as const);
    const { entries, listings, etag } = source;
    if (previous && previous === etag) return { events: null, etag, listings };
    const times = new Map(results);
    const events = await scanRecentClips({
      captureTime: async (file) => times.get(file.name) ?? captureTime(file),
      fileSource: (file) => this.drive.fileSource(file),
      thumbnailSource: (file) => this.drive.thumbnailSource(file),
    }, entries);
    return {
      events: events.sort(compareRecordingOrder),
      etag,
    };
  }

  private validateFile(file: DriveEntry, date: string): void {
    const match = file.name.match(CLIP_FILE_PATTERN);
    if (this.drive.isFolder(file) || !match) {
      throw new ArchiveIssue("layout", `Unsupported RecentClips file: ${date}/${file.name}`);
    }
    recordingWallTimeMs(match[1]);
    if (match[1].slice(0, 10) !== date) {
      throw new ArchiveIssue("layout", `RecentClips file is in the wrong date folder: ${date}/${file.name}`);
    }
    if (!ALL_CAMERAS.some((camera) => camera === match[2])) {
      throw new ArchiveIssue("layout", `Unsupported RecentClips camera: ${date}/${file.name}`);
    }
    if (!file.size || !/^[1-9]\d*$/.test(file.size)) {
      throw new ArchiveIssue("empty", `RecentClips recording has no valid video size: ${date}/${file.name}`);
    }
  }
}

function parseDateCursor(token: string): string {
  if (!DATE_FOLDER_PATTERN.test(token)) throw invalidCursor();
  try {
    recordingWallTimeMs(`${token}_00-00-00`);
  } catch {
    throw invalidCursor();
  }
  return token;
}

function invalidCursor(): HTTPException {
  return new HTTPException(400, { message: "Invalid RecentClips page token; refresh the event list" });
}
