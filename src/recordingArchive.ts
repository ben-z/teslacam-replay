import { fetchArchiveCatalog, fetchArchiveDay, fetchArchivePreview, fetchEvent, fetchNewestEvent } from "./api";
import { archiveDayKey, isDayETag, RECORDING_TYPES, type ArchiveCatalogs, type ArchiveDay, type ArchiveDays, type ArchiveDayKey, type RecordingType, type SavedArchive } from "./archive";
import { readRecordingCache, writeArchiveCatalog, writeArchiveDay } from "./recordingCache";
import { replaceEventSnapshot } from "./events";
import type { DashcamEvent } from "./types";
import type { RecordingRoute } from "./recordingRoute";

type Recording = { event: DashcamEvent; sourceDay?: ArchiveDay; fetched: boolean };

export interface ArchiveState {
  catalogs: ArchiveCatalogs;
  days: ArchiveDays;
  details: DashcamEvent[];
  pending: ReadonlySet<string>;
  errors: Readonly<Record<string, string>>;
  cacheError: string | null;
  restored: boolean;
}

export function catalogKey(type: RecordingType): string {
  return `catalog/${type}`;
}
export function archiveEvents(state: ArchiveState): DashcamEvent[] {
  return state.details.reduce(replaceEventSnapshot, Object.values(state.days).flatMap((day) => day.events));
}

/** Catalogs and complete archive days are independent resources, including their IO. */
export class RecordingArchive {
  private state: ArchiveState = {
    catalogs: {}, days: {}, details: [], pending: new Set(), errors: {}, cacheError: null, restored: false,
  };
  private readonly listeners = new Set<() => void>();
  private readonly requests = new Map<string, Promise<void>>();
  private readonly background = new Map<string, AbortController>();
  private readonly previews = new WeakSet<ArchiveDay | DashcamEvent>();
  private started: Promise<void> | undefined;
  private bookmark?: { route: RecordingRoute; result: Promise<Recording | undefined> };

  getSnapshot = (): ArchiveState => this.state;
  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  };

  private update(change: Partial<ArchiveState>): void {
    this.state = { ...this.state, ...change };
    for (const listener of this.listeners) listener();
  }

  /** Restore saved data, check catalogs, and start (but do not await) newest-day reads. */
  start(preview?: Promise<SavedArchive>): Promise<void> {
    this.bookmark = undefined;
    this.started ??= this.restore(preview);
    return this.started;
  }

  private mergeSaved = (saved: SavedArchive): void => {
    // The network may have finished before IndexedDB. A live day or catalog
    // always wins, including an empty list after a deletion.
    const catalogs = { ...this.state.catalogs };
    const days = { ...this.state.days };
    for (const catalog of saved.catalogs) catalogs[catalog.type] ??= catalog;
    const allowed = new Set(Object.values(catalogs).flatMap(({ type, dates }) => dates.map((date) => type + "/" + date)));
    for (const day of saved.days) {
      const id = archiveDayKey(day);
      if (allowed.has(id)) days[id] ??= day;
    }
    const details = this.state.details.filter((event) => !this.previews.has(event) ||
      !days[event.type + "/" + event.id.slice(0, 10)]);
    this.update({ catalogs, days, details });
  };

  private async restoreSaved(preview?: Promise<SavedArchive>): Promise<void> {
    // Give local history a head start. Opening IndexedDB in a new profile
    // can take hundreds of milliseconds or block behind another tab.
    let checked = !!preview;
    if (preview) void this.restorePreview(preview);
    const previewIfEmpty = () => {
      if (checked || Object.keys(this.state.days).length || !this.state.pending.size) return;
      checked = true;
      void this.restorePreview();
    };
    const fallback = setTimeout(previewIfEmpty, 100);
    try {
      this.mergeSaved(await readRecordingCache(this.mergeSaved));
    } catch (error) {
      this.update({ cacheError: `Could not restore saved recordings: ${error instanceof Error ? error.message : String(error)}` });
    } finally {
      clearTimeout(fallback);
    }
    this.update({ restored: true });
    previewIfEmpty();
  }

  // A fresh profile has no IndexedDB snapshot. A warm server may already
  // know these days. Never delay the live requests or overwrite their results.
  private async restorePreview(read = fetchArchivePreview()): Promise<void> {
    try {
      const saved = await read;
      if (!this.state.pending.size) return;
      if (!saved.days.length) {
        // A cold server has no days either. One folder can be opened
        // while Drive is still paging through the complete date lists.
        if (!Object.keys(this.state.days).length && !this.state.details.length) {
          for (const type of ["SavedClips", "SentryClips"] as const) {
            if (this.state.pending.has(catalogKey(type))) void this.restoreNewestEvent(type);
          }
        }
        return;
      }
      for (const day of saved.days) this.previews.add(day);
      this.mergeSaved(saved);
    } catch {
      // Older servers may not offer a preview. The live reads own errors.
    }
  }

  private async restoreNewestEvent(type: "SavedClips" | "SentryClips") {
    const event = await fetchNewestEvent(type).catch(() => undefined);
    if (!event?.clips.length) return;
    const date = event.id.slice(0, 10);
    const catalog = this.state.catalogs[type];
    if (catalog && catalog.dates[0] !== date) return;
    if (this.state.days[type + "/" + date] || this.state.details.some((entry) => entry.type === type)) return;
    this.previews.add(event);
    this.rememberRecording(event);
  }

  /** A direct link can start before React is downloaded. Hold that one
   * result until the route takes it, including a fast failure for Retry. */
  prepareBookmark(route: RecordingRoute) {
    const result = this.lookup(route, false, () => this.bookmark?.route === route);
    void result.catch(() => { /* The opening route reports the error. */ });
    this.bookmark = { route, result };
  }

  async openRecording(route: RecordingRoute, refresh: boolean, current: () => boolean): Promise<Recording | undefined> {
    const bookmark = this.bookmark;
    if (!refresh && bookmark && bookmark.route.type === route.type && bookmark.route.id === route.id) {
      // Both StrictMode effects can join the initial request.
      try { return await bookmark.result; }
      finally { if (this.bookmark === bookmark) this.bookmark = undefined; }
    }
    this.bookmark = undefined;
    return this.lookup(route, refresh, current);
  }

  private async lookup({ type, id }: RecordingRoute, refresh: boolean, current: () => boolean) {
    if (!refresh && type === "RecentClips") {
      await this.restoreRecentBookmark(id, current);
      if (!current()) return;
    }
    const known = !refresh && this.readyRecording(type, id);
    if (known) return { ...known, fetched: false };
    return { event: await fetchEvent(type, id, refresh), fetched: true };
  }

  /** Playback can use any complete recording already shown on a card.
   * Limit the lookup to that folder date, even on a multi-year archive. */
  readyRecording(type: RecordingType, id: string) {
    const date = id.slice(0, 10);
    const day = this.state.days[type + "/" + date];
    const details = this.state.details.filter((event) => event.type === type && event.id.slice(0, 10) === date);
    const events = day ? details.reduce(replaceEventSnapshot, day.events) : details.filter((event) => this.previews.has(event));
    const event = events.find((event) => event.id === id);
    // Retain the exact day used for playback while the final check runs.
    // A directly refreshed recording can be newer than the day it overlays.
    if (event) return { event, sourceDay: day?.events.includes(event) ? day : undefined };
  }

  /** A cold Recent bookmark can otherwise wait for every clock on the
   * day. Check just its saved date, then reuse the normal revalidation
   * path. A slow or blocked database must not strand the direct link. */
  async restoreRecentBookmark(id: string, current: () => boolean = () => true): Promise<void> {
    const key = { type: "RecentClips", date: id.slice(0, 10) } as const;
    if (this.started || this.state.days[archiveDayKey(key)]) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Opening a busy IndexedDB connection and cloning one day can take
    // more than 100 ms in WebKit. This runs alongside the player import.
    const fallback = new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), 250); });
    try {
      const saved = await Promise.race([readRecordingCache(undefined, key).catch(() => undefined), fallback]);
      const day = saved?.days[0];
      if (!current() || this.started || !saved || !day || day.type !== key.type || day.date !== key.date
        || !isDayETag(day.etag) || !day.events.some((event) => event.id === id)) return;
      this.mergeSaved(saved);
      if (this.state.days[archiveDayKey(key)] === day) void this.loadDay(key, true);
    } finally {
      clearTimeout(timer);
    }
  }

  private async restore(preview?: Promise<SavedArchive>): Promise<void> {
    const saved = this.restoreSaved(preview);
    const checks = RECORDING_TYPES.map(async (type) => {
      await this.loadCatalog(type);
      // A failed check may still have usable dates on disk.
      if (!this.state.catalogs[type]) await saved;
      const date = this.state.catalogs[type]?.dates[0];
      // Startup checks the newest day; loading a catalog itself never starts
      // another resource request. Refresh owns its explicitly requested days.
      if (date) void this.loadDay({ type, date }, true);
    });
    await Promise.all([saved, ...checks]);
  }

  private persist(write: Promise<void>): void {
    void write.catch((error: unknown) => {
      this.update({ cacheError: `Could not save recordings on this device: ${error instanceof Error ? error.message : String(error)}` });
    });
  }

  private request(key: string, run: () => Promise<void>): Promise<void> {
    const current = this.requests.get(key);
    if (current) return current;
    const errors = { ...this.state.errors };
    delete errors[key];
    this.update({ pending: new Set([...this.state.pending, key]), errors });
    const promise = (async () => {
      try {
        await run();
      } catch (error) {
        const [type, date] = key.split("/");
        // Ignore a failed read whose day was removed while it was running.
        if (type === "catalog" || this.state.catalogs[type as RecordingType]?.dates.includes(date)) {
          this.update({ errors: { ...this.state.errors, [key]: error instanceof Error ? error.message : String(error) } });
        }
      } finally {
        this.requests.delete(key);
        const pending = new Set(this.state.pending);
        pending.delete(key);
        this.update({ pending });
      }
    })();
    this.requests.set(key, promise);
    return promise;
  }

  loadCatalog = (type: RecordingType): Promise<void> => this.request(catalogKey(type), async () => {
    const detailsAtStart = this.state.details;
    const catalog = await fetchArchiveCatalog(type);
    const dates = new Set(catalog.dates);
    const removedDays = Object.values(this.state.days).filter((day) => day.type === type && !dates.has(day.date));
    const removedDetails = this.state.details.filter((event) => event.type === type &&
      (this.previews.has(event) ? event.id.slice(0, 10) !== catalog.dates[0]
        : !dates.has(event.id.slice(0, 10)) && detailsAtStart.includes(event)));
    const days = removedDays.length ? { ...this.state.days } : this.state.days;
    for (const day of removedDays) delete days[archiveDayKey(day)];
    this.update({
      catalogs: { ...this.state.catalogs, [type]: catalog },
      days,
      errors: Object.fromEntries(Object.entries(this.state.errors).filter(([key]) => !key.startsWith(`${type}/`) || dates.has(key.slice(type.length + 1)))),
      details: removedDetails.length ? this.state.details.filter((event) => !removedDetails.includes(event)) : this.state.details,
    });
    this.persist(writeArchiveCatalog(catalog));
  });

  loadDays = (days: ArchiveDayKey[], refresh: boolean) => {
    // A single date can have one request per source. Larger ranges can
    // fill the browser's entire connection pool ahead of a playlist.
    const priority = days.length > RECORDING_TYPES.length ? "low" : undefined;
    return Promise.all(days.map((day) => this.loadDay(day, refresh, priority)));
  };

  loadDay = (key: ArchiveDayKey, refresh: boolean, priority?: RequestPriority): Promise<void> => {
    const id = archiveDayKey(key);
    if (!this.state.catalogs[key.type]?.dates.includes(key.date)) return Promise.resolve();
    if (!refresh && this.state.days[id]) return Promise.resolve();
    if (!priority && !this.state.days[id]) this.background.get(id)?.abort();
    return this.request(id, async () => {
      const detailsAtStart = this.state.details;
      const existing = this.state.days[id];
      const showPreview = (day: ArchiveDay) => {
        if (this.state.days[id] || !this.state.catalogs[key.type]?.dates.includes(key.date)) return;
        this.previews.add(day);
        this.mergeSaved({ catalogs: [], days: [day] });
      };
      const batch = !existing && key.type === "RecentClips" && priority === "low" ? new AbortController() : undefined;
      if (batch) this.background.set(id, batch);
      let day: ArchiveDay;
      try {
        day = await fetchArchiveDay(key, {
          previous: existing?.etag ? existing : undefined,
          showPreview: !existing && !refresh ? showPreview : undefined,
          priority, promote: batch?.signal,
        });
      } finally {
        if (batch) this.background.delete(id);
      }
      // A catalog refresh can remove this day while its scan is running.
      if (!this.state.catalogs[key.type]?.dates.includes(key.date)) return;
      const details = this.state.details.filter((event) => event.type !== key.type || event.id.slice(0, 10) !== key.date
        || (!this.previews.has(event) && !detailsAtStart.includes(event)));
      if (this.state.days[id] === day) {
        // A validated server preview has never been saved on this device.
        if (this.previews.delete(day)) this.persist(writeArchiveDay(day));
        if (details.length !== this.state.details.length) this.update({ details });
        return;
      }
      this.update({ days: { ...this.state.days, [id]: day }, details });
      this.persist(writeArchiveDay(day));
    });
  };

  rememberRecording(event: DashcamEvent): void {
    this.update({ details: replaceEventSnapshot(this.state.details, event) });
  }

  refresh = async (days: ArchiveDayKey[]): Promise<void> => {
    await Promise.all([
      ...RECORDING_TYPES.map((type) => this.loadCatalog(type)),
      this.loadDays(days, true),
    ]);
  };
}
