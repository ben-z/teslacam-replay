import { HTTPException } from "hono/http-exception";
import type { DashcamEvent, EventType } from "./scan.js";
import type { DayRead, DaySnapshot } from "./archive-revision.js";

class Recordings extends Map<string, DashcamEvent> {
  complete?: DaySnapshot;
  checkedAt = 0;
}
const dayKey = (type: string, date: string) => type + "/" + date.slice(0, 10);

/** Keep private Drive references near the current browsing window. Each
 * partition owns the aliases for one source and folder date. A miss falls
 * back to exact Drive resolution, including after a server restart. */
export class RecordingIndex {
  private days = new Map<string, Recordings>();
  private reads = new Map<string, symbol>();

  constructor(private readonly capacity = 32) {}

  private save(key: string, day: Recordings) {
    this.days.delete(key);
    this.days.set(key, day);
    if (this.days.size > this.capacity) this.days.delete(this.days.keys().next().value!);
  }

  /** Only event folders can be read independently of the full day. */
  remember(event: DashcamEvent): void {
    if (event.type === "RecentClips") throw new Error("Recent recordings require a complete archive day");
    const key = dayKey(event.type, event.id);
    const day = this.days.get(key) ?? new Recordings();
    day.complete = undefined;
    day.set(event.id, event);
    this.save(key, day);
  }

  get(type: string, id: string): DashcamEvent | undefined {
    const key = dayKey(type, id);
    const day = this.days.get(key);
    const event = day?.get(id);
    if (day && event) this.save(key, day);
    return event;
  }

  /** A startup preview must be recent, complete and revalidatable. */
  preview(type: EventType, date: string, since: number): DaySnapshot | undefined {
    const day = this.days.get(dayKey(type, date));
    if (day && day.checkedAt >= since && day.complete?.etag) return day.complete;
  }

  remove(type: string, id: string) {
    const day = this.days.get(dayKey(type, id));
    if (!day) return;
    day.complete = undefined;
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

  async readDay(type: EventType, date: string, read: () => Promise<DayRead>): Promise<DayRead> {
    const key = dayKey(type, date);
    const token = Symbol();
    this.reads.set(key, token);
    try {
      const result = await read();
      // Catalogs and day scans can finish out of order. An older response
      // must not restore a deleted date or replace a newer complete snapshot.
      if (this.reads.get(key) === token) {
        if (result.events === null) {
          // The browser can have a newer snapshot than this server.
          const indexed = this.days.get(key);
          if (indexed?.complete?.etag === result.etag) {
            indexed.checkedAt = Date.now();
            this.save(key, indexed);
          } else this.days.delete(key);
          return result;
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
      }
      return result;
    } catch (error) {
      if (this.reads.get(key) === token && error instanceof HTTPException && error.status === 404) {
        this.days.delete(key);
      }
      throw error;
    } finally {
      if (this.reads.get(key) === token) this.reads.delete(key);
    }
  }
}
