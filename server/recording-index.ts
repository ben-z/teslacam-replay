import { matchingCopy } from "./recording-copies.js";
import { HTTPException } from "hono/http-exception";
import type { DashcamEvent, EventType } from "./scan.js";
import type { DayRead, DaySnapshot, FolderListing } from "./archive-revision.js";

const dayKey = (type: string, date: string) => type + "/" + date.slice(0, 10);
const folderName = (type: string, id: string) => type === "RecentClips" ? id.slice(0, 10) : id;

class Recordings extends Map<string, DashcamEvent> {
  complete?: DaySnapshot;
  listings?: FolderListing[];
  checkedAt = 0;

  forgetFolder(name: string) {
    this.complete = undefined;
    this.listings = this.listings?.filter(({ folder }) => folder.name !== name);
  }
}

/** Keep private Drive references near the current browsing window. Each
 * partition owns the aliases for one source and folder date. A miss falls
 * back to exact Drive resolution, including after a server restart. */
export class RecordingIndex {
  private days = new Map<string, Recordings>();
  // A null scope covers the entire day. Event scopes can be read independently.
  private reads = new Map<string, Map<string | null, number>>();
  private sequence = 0;

  constructor(private readonly capacity = 32) {}

  private save(key: string, day: Recordings) {
    this.days.delete(key);
    this.days.set(key, day);
    if (this.days.size > this.capacity) this.days.delete(this.days.keys().next().value!);
  }

  readEvent(type: Exclude<EventType, "RecentClips">, id: string, load: () => Promise<DashcamEvent | null>) {
    const key = dayKey(type, id);
    return this.read(key, id, load, (event) => {
      if (!event) return this.remove(type, id);
      const day = this.days.get(key) ?? new Recordings();
      day.forgetFolder(id);
      day.set(id, event);
      this.save(key, day);
    });
  }

  get(type: string, id: string): DashcamEvent | undefined {
    const key = dayKey(type, id);
    const day = this.days.get(key);
    const event = day?.get(id);
    if (day && event) this.save(key, day);
    return event;
  }

  /** A 304 after a restart proves the listing but doesn't supply capture
   * times. Use it for exact files only, never as a public event snapshot. */
  listedFile(type: EventType, id: string, name: string) {
    const key = dayKey(type, id);
    const day = this.days.get(key);
    const parent = folderName(type, id);
    const files = day?.listings?.find(({ folder }) => folder.name === parent)?.files;
    const matches = files?.filter((entry) => entry.name === name);
    const file = matches?.length && name.endsWith(".mp4") ? matches.reduce(matchingCopy) : matches?.[0];
    if (day && file) this.save(key, day);
    return file;
  }

  /** Only a complete scan has trustworthy per-camera capture times.
   * Startup previews also require a recent check. */
  completeDay(type: EventType, date: string, since = 0): DaySnapshot | undefined {
    const day = this.days.get(dayKey(type, date));
    if (day && day.checkedAt >= since && day.complete?.etag) return day.complete;
  }

  remove(type: string, id: string) {
    const day = this.days.get(dayKey(type, id));
    if (!day) return;
    day.forgetFolder(folderName(type, id));
    const previous = day.get(id);
    for (const [alias, candidate] of day) {
      if (alias === id || previous?.id === candidate.id) day.delete(alias);
    }
  }

  retain(type: EventType, catalog: ReadonlyMap<string, unknown>) {
    const prefix = type + "/";
    for (const records of [this.days, this.reads]) {
      for (const key of records.keys()) {
        if (key.startsWith(prefix) && !catalog.has(key.slice(prefix.length))) records.delete(key);
      }
    }
  }

  /** A preview can supply camera references while a full scan is running.
   * Invalidate older, overlapping scopes only when the result is ready.
   * Two individual folders on the same date are independent. */
  private async read<T>(key: string, scope: string | null, load: () => Promise<T>, publish: (value: T) => void): Promise<T> {
    const active = this.reads.get(key) ?? new Map<string | null, number>();
    const token = ++this.sequence;
    active.set(scope, token);
    this.reads.set(key, active);
    const current = () => this.reads.get(key) === active && active.get(scope) === token;
    const accept = () => {
      if (!current()) return false;
      for (const [other, started] of active) {
        if (started < token && (scope === null || other === null)) active.delete(other);
      }
      return true;
    };
    try {
      const result = await load();
      if (accept()) publish(result);
      return result;
    } catch (error) {
      if (scope === null && error instanceof HTTPException && error.status === 404 && accept()) {
        this.days.delete(key);
      }
      throw error;
    } finally {
      if (current()) {
        active.delete(scope);
        if (!active.size) this.reads.delete(key);
      }
    }
  }

  readDay(type: EventType, date: string, load: () => Promise<DayRead>): Promise<DayRead> {
    const key = dayKey(type, date);
    return this.read(key, null, load, (result) => {
      if (result.events === null) {
        // The browser can have a newer snapshot than this server.
        const indexed = this.days.get(key);
        if (indexed?.complete?.etag === result.etag) {
          indexed.checkedAt = Date.now();
          this.save(key, indexed);
        } else {
          const day = new Recordings();
          day.listings = result.listings;
          this.save(key, day);
        }
        return;
      }
      const day = new Recordings();
      day.complete = result;
      day.checkedAt = Date.now();
      for (const event of result.events) {
        day.set(event.id, event);
        if (type === "RecentClips") {
          for (const clip of event.clips) day.set(clip.timestamp, event);
        }
      }
      if (day.size) this.save(key, day);
      else this.days.delete(key);
    });
  }
}
