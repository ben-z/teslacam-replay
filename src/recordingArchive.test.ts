import { beforeEach, describe, expect, it, vi } from "vitest";
import type { DashcamEvent } from "./types";
import { fetchArchiveCatalog, fetchArchiveDay, fetchEvent, fetchNewestEvent, fetchArchivePreview } from "./api";
import { archiveDayKey, RECORDING_TYPES, type ArchiveCatalog, type ArchiveDay, type RecordingType, type SavedArchive } from "./archive";
import { archiveEvents, catalogKey, RecordingArchive } from "./recordingArchive";
import { readRecordingCache, writeArchiveCatalog, writeArchiveDay } from "./recordingCache";

vi.mock("./api", () => ({ fetchEvent: vi.fn(), fetchArchiveCatalog: vi.fn(), fetchNewestEvent: vi.fn().mockResolvedValue(undefined), fetchArchivePreview: vi.fn().mockResolvedValue({ catalogs: [], days: [] }), fetchArchiveDay: vi.fn() }));
vi.mock("./recordingCache", () => ({ readRecordingCache: vi.fn(), writeArchiveCatalog: vi.fn(), writeArchiveDay: vi.fn() }));

const type = "RecentClips";
const head = { type, date: "2026-11-05" } as const;
const older = { type, date: "2026-11-03" } as const;
const dates = ["2026-11-05", "2026-11-04", "2026-11-03"];

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function day(source: RecordingType, date: string, city: string): ArchiveDay {
  return {
    type: source, date,
    events: [{
      type: source, id: `${date}_12-00-00`, timestamp: `${date}T12:00:00`, city,
      hasThumbnail: false, totalDurationSec: 60,
      clips: [{ timestamp: `${date}_12-00-00`, captureTimeMs: Date.parse(`${date}T20:00:00Z`), cameras: ["front", "back"], durationSec: 60 }],
    }],
  };
}
function savedArchive(): SavedArchive {
  return {
    catalogs: [{ type, dates }],
    days: [day(type, head.date, "Saved head"), day(type, "2026-11-04", "Saved history")],
  };
}
function useSavedArchive() {
  vi.mocked(readRecordingCache).mockResolvedValue(savedArchive());
  vi.mocked(fetchArchiveCatalog).mockImplementation(async (source) => ({ type: source, dates: source === type ? dates : [] }));
}

beforeEach(() => {
  vi.mocked(fetchEvent).mockReset();
  vi.mocked(fetchNewestEvent).mockReset().mockResolvedValue(undefined);
  vi.mocked(fetchArchivePreview).mockReset().mockResolvedValue({ catalogs: [], days: [] });
  vi.mocked(readRecordingCache).mockReset().mockResolvedValue({ catalogs: [], days: [] });
  vi.mocked(writeArchiveCatalog).mockReset().mockResolvedValue();
  vi.mocked(writeArchiveDay).mockReset().mockResolvedValue();
  vi.mocked(fetchArchiveCatalog).mockReset().mockImplementation(async (source) => ({ type: source, dates: [] }));
  vi.mocked(fetchArchiveDay).mockReset().mockImplementation(async (key) => day(key.type, key.date, "Live recording"));
});

describe("direct link startup", () => {
  const saved = day("SavedClips", head.date, "Selected").events[0];
  const route = { type: saved.type, id: saved.id };
  const current = () => true;

  it("shares early results across both mounts without starting discovery", async () => {
    const archive = new RecordingArchive();
    vi.mocked(fetchEvent).mockResolvedValue(saved);
    archive.prepareBookmark(route);
    expect(fetchEvent).toHaveBeenCalledExactlyOnceWith(route.type, route.id, false);
    await Promise.resolve();
    const results = await Promise.all([archive.openRecording(route, false, current), archive.openRecording({ ...route }, false, current)]);
    for (const result of results) expect(result).toEqual({ event: saved, fetched: true });
    expect(fetchEvent).toHaveBeenCalledOnce();
    expect(fetchArchiveCatalog).not.toHaveBeenCalled();
    expect(readRecordingCache).not.toHaveBeenCalled();
    await archive.openRecording(route, false, current);
    expect(fetchEvent).toHaveBeenCalledTimes(2);
  });

  it("delivers a fast failure once and lets Retry request a new revision", async () => {
    const archive = new RecordingArchive();
    vi.mocked(fetchEvent).mockRejectedValueOnce(new Error("Drive unavailable")).mockResolvedValueOnce(saved);
    archive.prepareBookmark(route);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await expect(archive.openRecording(route, false, current)).rejects.toThrow("Drive unavailable");
    await expect(archive.openRecording(route, true, current)).resolves.toEqual({ event: saved, fetched: true });
    expect(fetchEvent).toHaveBeenLastCalledWith(route.type, route.id, true);
  });

  it("uses the saved Recent day during revalidation without a separate event read", async () => {
    const archive = new RecordingArchive();
    const data = savedArchive();
    const currentDay = data.days[0];
    currentDay.etag = 'W/"archive-1-' + "a".repeat(43) + '"';
    const recording = currentDay.events[0];
    vi.mocked(readRecordingCache).mockResolvedValue(data);
    vi.mocked(fetchArchiveDay).mockResolvedValue(currentDay);
    archive.prepareBookmark(recording);
    const result = await archive.openRecording(recording, false, current);
    expect(result).toEqual({ event: recording, fetched: false, sourceDay: currentDay });
    expect(fetchEvent).not.toHaveBeenCalled();
    expect(fetchArchiveDay).toHaveBeenCalledOnce();
    expect(readRecordingCache).toHaveBeenCalledExactlyOnceWith(undefined, head);
  });

  it("discards a superseded bookmark before a slow local read can start a recording or day request", async () => {
    const archive = new RecordingArchive();
    const local = deferred<SavedArchive>();
    const data = savedArchive();
    data.days[0].etag = 'W/"archive-1-' + "a".repeat(43) + '"';
    vi.mocked(readRecordingCache).mockReturnValue(local.promise);
    vi.mocked(fetchEvent).mockResolvedValue(saved);
    archive.prepareBookmark(data.days[0].events[0]);
    await expect(archive.openRecording(route, false, current)).resolves.toEqual({ event: saved, fetched: true });
    local.resolve(data);
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(fetchArchiveDay).not.toHaveBeenCalled();
    expect(fetchEvent).toHaveBeenCalledExactlyOnceWith(route.type, route.id, false);
  });
});

describe("independent archive resources", () => {
  it("uses a busy local database while the player is still loading", async () => {
    vi.useFakeTimers();
    try {
      const archive = new RecordingArchive();
      const saved = savedArchive();
      const day = saved.days[0];
      day.etag = 'W/"archive-1-' + "a".repeat(43) + '"';
      const slow = deferred<SavedArchive>();
      vi.mocked(readRecordingCache).mockReturnValue(slow.promise);
      vi.mocked(fetchArchiveDay).mockResolvedValue(day);
      const route = day.events[0];
      archive.prepareBookmark(route);
      const result = archive.openRecording(route, false, () => true);
      await vi.advanceTimersByTimeAsync(150);
      slow.resolve(saved);
      expect((await result)?.event).toBe(route);
      expect(fetchArchiveDay).toHaveBeenCalledOnce();
      expect(fetchEvent).not.toHaveBeenCalled();
    } finally { vi.useRealTimers(); }
  });

  it("does not wait indefinitely for a blocked local bookmark or apply it late", async () => {
    const archive = new RecordingArchive();
    const saved = savedArchive();
    saved.days[0].etag = 'W/"archive-1-' + "a".repeat(43) + '"';
    const slow = deferred<SavedArchive>();
    vi.mocked(readRecordingCache).mockReturnValue(slow.promise);
    vi.useFakeTimers();
    try {
      const lookup = archive.restoreRecentBookmark(saved.days[0].events[0].id);
      await vi.advanceTimersByTimeAsync(250);
      expect(await lookup).toBeUndefined();
      slow.resolve(saved);
      await vi.advanceTimersByTimeAsync(1);
      expect(fetchArchiveDay).not.toHaveBeenCalled();
      expect(archive.getSnapshot().days).toEqual({});
    } finally { vi.useRealTimers(); }
  });

  it("opens an early folder before discovery ends and always gives the complete day priority", async () => {
    const key = { ...head, type: "SavedClips" } as const;
    const first = day(key.type, key.date, "Early").events[0];
    const pending = deferred<ArchiveCatalog>();
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (type) => type === key.type ? pending.promise : { type, dates: [] });
    vi.mocked(fetchNewestEvent).mockResolvedValue(first);
    const archive = new RecordingArchive();
    const starting = archive.start();
    await vi.waitFor(() => expect(archive.readyRecording(key.type, first.id)).toEqual({ event: first, sourceDay: undefined }));
    expect(archiveEvents(archive.getSnapshot())).toEqual([first]);
    expect(archive.getSnapshot().days).toEqual({});
    expect(fetchNewestEvent).toHaveBeenCalledWith(key.type);
    expect(fetchNewestEvent).not.toHaveBeenCalledWith("RecentClips");
    expect(writeArchiveDay).not.toHaveBeenCalled();
    pending.resolve({ type: key.type, dates });
    await starting;
    expect(archive.readyRecording(key.type, first.id)?.event.city).toBe("Live recording");
    expect(archiveEvents(archive.getSnapshot())).toHaveLength(1);
    expect(writeArchiveDay).toHaveBeenCalledExactlyOnceWith(day(key.type, key.date, "Live recording"));
  });

  it.each([true, false])("ignores late startup reads when the day was loaded or deleted (removed=%s)", async (removed) => {
    const type = "SentryClips";
    const folder = deferred<DashcamEvent>();
    const pending = deferred<ArchiveCatalog>();
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (source) => source === type ? pending.promise : { type: source, dates: [] });
    vi.mocked(fetchNewestEvent).mockImplementation(async (source) => source === type ? folder.promise : undefined);
    const archive = new RecordingArchive();
    const starting = archive.start();
    await vi.waitFor(() => expect(fetchNewestEvent).toHaveBeenCalledWith(type));
    pending.resolve({ type, dates: removed ? [] : dates });
    await starting;
    folder.resolve(day(type, head.date, "Stale").events[0]);
    await folder.promise;
    await Promise.resolve();
    expect(archiveEvents(archive.getSnapshot()).map((event) => event.city)).toEqual(removed ? [] : ["Live recording"]);
  });

  it("can show a server preview before a slow database opens without saving or requesting it twice", async () => {
    vi.useFakeTimers();
    try {
      const disk = deferred<SavedArchive>();
      vi.mocked(readRecordingCache).mockReturnValue(disk.promise);
      const catalog = deferred<ArchiveCatalog>();
      vi.mocked(fetchArchiveCatalog).mockImplementation(async (source) => source === type ? catalog.promise : { type: source, dates: [] });
      const preview = day(type, head.date, "Server preview");
      vi.mocked(fetchArchivePreview).mockResolvedValue({ catalogs: [{ type, dates }], days: [preview] });
      const archive = new RecordingArchive();
      const start = archive.start();
      expect(fetchArchivePreview).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(100);
      expect(archive.getSnapshot().restored).toBe(false);
      expect(archiveEvents(archive.getSnapshot())[0].city).toBe("Server preview");
      expect(writeArchiveDay).not.toHaveBeenCalled();
      disk.resolve(savedArchive());
      catalog.resolve({ type, dates });
      await start;
      expect(fetchArchivePreview).toHaveBeenCalledTimes(1);
      expect(archiveEvents(archive.getSnapshot()).map((event) => event.city)).toEqual(["Live recording", "Saved history"]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("uses the in-flight preview immediately and skips the database timeout and empty-cache fallback", async () => {
    vi.useFakeTimers();
    try {
      const disk = deferred<SavedArchive>();
      vi.mocked(readRecordingCache).mockReturnValue(disk.promise);
      const catalog = deferred<ArchiveCatalog>();
      vi.mocked(fetchArchiveCatalog).mockImplementation(async (source) => source === type ? catalog.promise : { type: source, dates: [] });
      const preview = day(type, head.date, "First visit");
      const archive = new RecordingArchive();
      const start = archive.start(Promise.resolve({ catalogs: [{ type, dates }], days: [preview] }));
      expect(archive.start()).toBe(start);
      await vi.advanceTimersByTimeAsync(0);
      expect(archiveEvents(archive.getSnapshot())).toEqual(preview.events);
      expect(archive.getSnapshot().restored).toBe(false);
      expect(writeArchiveDay).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(120);
      disk.resolve({ catalogs: [], days: [] });
      catalog.resolve({ type, dates });
      await start;
      expect(fetchArchivePreview).not.toHaveBeenCalled();
      expect(archiveEvents(archive.getSnapshot())[0].city).toBe("Live recording");
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps live checks running if the first visit preview fails", async () => {
    useSavedArchive();
    const archive = new RecordingArchive();
    await archive.start(Promise.reject(new Error("Preview unavailable")));
    expect(fetchArchivePreview).not.toHaveBeenCalled();
    expect(archive.getSnapshot().errors).toEqual({});
    expect(fetchArchiveCatalog).toHaveBeenCalledTimes(3);
    expect(archiveEvents(archive.getSnapshot())[0].city).toBe("Live recording");
  });

  it("shows a server preview while catalogs load and only saves it after verification", async () => {
    const preview = day(type, head.date, "Preview");
    preview.etag = 'W/"archive-1-' + "a".repeat(43) + '"';
    vi.mocked(fetchArchivePreview).mockResolvedValue({ catalogs: [{ type, dates }], days: [preview] });
    const catalog = deferred<ArchiveCatalog>();
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (source) => source === type ? catalog.promise : { type: source, dates: [] });
    vi.mocked(fetchArchiveDay).mockResolvedValue(preview);
    const archive = new RecordingArchive();
    const start = archive.start();
    await vi.waitFor(() => expect(archiveEvents(archive.getSnapshot())[0]?.city).toBe("Preview"));
    expect(writeArchiveDay).not.toHaveBeenCalled();
    expect(fetchArchiveDay).not.toHaveBeenCalled();
    catalog.resolve({ type, dates });
    await start;
    expect(fetchArchiveDay).toHaveBeenCalledWith(head, { previous: preview });
    expect(writeArchiveDay).toHaveBeenCalledExactlyOnceWith(preview);
    await archive.loadDay(head, true);
    expect(writeArchiveDay).toHaveBeenCalledTimes(1);
  });

  it("never lets a late preview replace current data or restore a deleted day", async () => {
    const preview = deferred<SavedArchive>();
    const catalog = deferred<ArchiveCatalog>();
    vi.mocked(fetchArchivePreview).mockReturnValue(preview.promise);
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (source) => source === type ? { type, dates: [head.date] } : catalog.promise);
    const archive = new RecordingArchive();
    const start = archive.start();
    await vi.waitFor(() => expect(archiveEvents(archive.getSnapshot())[0]?.city).toBe("Live recording"));
    expect(fetchArchivePreview).toHaveBeenCalledTimes(1);
    preview.resolve(savedArchive());
    await preview.promise;
    expect(archiveEvents(archive.getSnapshot()).map((event) => event.city)).toEqual(["Live recording"]);
    catalog.reject(new Error("Offline"));
    await start;
  });

  it("starts live reads during a slow restore without resurrecting removed days or overwriting fresh data", async () => {
    const cache = deferred<SavedArchive>();
    vi.mocked(readRecordingCache).mockReturnValue(cache.promise);
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (source) => ({ type: source, dates: source === type ? [head.date] : [] }));
    const archive = new RecordingArchive();
    const start = archive.start();
    await vi.waitFor(() => expect(archiveEvents(archive.getSnapshot())[0]?.city).toBe("Live recording"));
    expect(archive.getSnapshot().restored).toBe(false);
    cache.resolve(savedArchive());
    await start;
    expect(archiveEvents(archive.getSnapshot()).map((event) => event.city)).toEqual(["Live recording"]);
    expect(archive.getSnapshot().catalogs[type]?.dates).toEqual([head.date]);
    expect(fetchArchiveDay).toHaveBeenCalledExactlyOnceWith(head, {});
  });

  it("restores complete saved days while catalog requests are held, without rescanning historical days", async () => {
    useSavedArchive();
    const catalog = deferred<ArchiveCatalog>();
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (source) => source === type ? catalog.promise : { type: source, dates: [] });
    const archive = new RecordingArchive();
    const start = archive.start();
    await vi.waitFor(() => expect(archive.getSnapshot().restored).toBe(true));
    expect(archiveEvents(archive.getSnapshot()).map((event) => event.city)).toEqual(["Saved head", "Saved history"]);
    expect(fetchNewestEvent).not.toHaveBeenCalled();
    expect(fetchArchivePreview).not.toHaveBeenCalled();
    expect(archive.getSnapshot().pending.has(catalogKey(type))).toBe(true);
    expect(fetchArchiveDay).not.toHaveBeenCalled();
    catalog.resolve({ type, dates });
    await start;
    expect(fetchArchiveDay).toHaveBeenCalledExactlyOnceWith(head, {});
  });

  it("keeps live changes when history arrives after the first restored cards", async () => {
    const saved = savedArchive();
    const history = deferred<SavedArchive>();
    const catalog = deferred<ArchiveCatalog>();
    vi.mocked(readRecordingCache).mockImplementation((showLatest) => {
      showLatest!({ ...saved, days: [saved.days[0]] });
      return history.promise;
    });
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (source) => source === type ? catalog.promise : { type: source, dates: [] });
    const archive = new RecordingArchive();
    const startup = archive.start();
    expect(archive.getSnapshot().restored).toBe(false);
    expect(archiveEvents(archive.getSnapshot())[0].city).toBe("Saved head");
    catalog.resolve({ type, dates: [head.date] });
    await vi.waitFor(() => expect(archiveEvents(archive.getSnapshot())[0].city).toBe("Live recording"));
    history.resolve(saved);
    await startup;
    expect(archiveEvents(archive.getSnapshot()).map((event) => event.city)).toEqual(["Live recording"]);
    expect(archive.getSnapshot().restored).toBe(true);
  });

  it("validates a saved revision without rewriting the day or its clips to IndexedDB", async () => {
    useSavedArchive();
    const saved = savedArchive();
    const latest = saved.days[0];
    latest.etag = 'W/"archive-1-' + "a".repeat(43) + '"';
    vi.mocked(readRecordingCache).mockResolvedValue(saved);
    vi.mocked(fetchArchiveDay).mockResolvedValue(latest);
    const archive = new RecordingArchive();
    await archive.start();
    await vi.waitFor(() => expect(fetchArchiveDay).toHaveBeenCalledExactlyOnceWith(head, { previous: latest }));
    expect(archive.getSnapshot().days[archiveDayKey(head)]).toBe(latest);
    expect(writeArchiveDay).not.toHaveBeenCalled();
  });

  it.each(["same", "replacement", "failed check", "removed"])("treats a selected day as temporary during validation (%s)", async (result) => {
    useSavedArchive();
    const archive = new RecordingArchive();
    await archive.loadCatalog(type);
    const pending = deferred<ArchiveDay>();
    const preview = { ...day(type, older.date, "Preview"), etag: 'W/"archive-1-' + "a".repeat(43) + '"' };
    const id = archiveDayKey(older);
    vi.mocked(fetchArchiveDay).mockImplementationOnce(async (_, { showPreview } = {}) => {
      showPreview!(preview);
      return pending.promise;
    });
    const load = archive.loadDay(older, false);
    expect(archive.getSnapshot().days[id]).toBe(preview);
    expect(archive.getSnapshot().pending.has(id)).toBe(true);
    expect(archive.loadDay(older, true)).toBe(load);
    expect(fetchArchiveDay).toHaveBeenCalledOnce();
    expect(writeArchiveDay).not.toHaveBeenCalled();
    const confirmed = result === "replacement" ? day(type, older.date, "Updated") : preview;
    if (result === "removed") {
      vi.mocked(fetchArchiveCatalog).mockResolvedValueOnce({ type, dates: [] });
      await archive.loadCatalog(type);
    }
    if (result === "failed check") pending.reject(new Error("Could not confirm date"));
    else pending.resolve(confirmed);
    await load;
    expect(archive.getSnapshot().pending.has(id)).toBe(false);
    if (result === "removed") {
      expect(archive.getSnapshot().days[id]).toBeUndefined();
      expect(writeArchiveDay).not.toHaveBeenCalled();
      return;
    }
    expect(archive.getSnapshot().days[id]).toBe(confirmed);
    if (result === "failed check") {
      expect(archive.getSnapshot().errors[id]).toContain("Could not confirm date");
      expect(writeArchiveDay).not.toHaveBeenCalled();
      vi.mocked(fetchArchiveDay).mockResolvedValueOnce(preview);
      await archive.loadDay(older, true);
      expect(fetchArchiveDay).toHaveBeenLastCalledWith(older, { previous: preview });
    }
    expect(archive.getSnapshot().errors[id]).toBeUndefined();
    expect(writeArchiveDay).toHaveBeenCalledExactlyOnceWith(confirmed);
  });

  it("promotes one selected date without starting another library request or writing twice", async () => {
    const days = [...dates, "2026-11-02"].map((date) => ({ type, date } as const));
    vi.mocked(fetchArchiveCatalog).mockResolvedValue({ type, dates: days.map((day) => day.date) });
    const archive = new RecordingArchive();
    await archive.loadCatalog(type);
    const gate = deferred<void>();
    vi.mocked(fetchArchiveDay).mockImplementation(async (key) => {
      await gate.promise;
      return day(key.type, key.date, "Checked");
    });
    const week = archive.loadDays(days, false);
    const target = days.at(-1)!;
    const selected = archive.loadDays([target], false);
    expect(vi.mocked(fetchArchiveDay).mock.calls.map(([, request]) => request?.promote?.aborted))
      .toEqual([false, false, false, true]);
    expect(archive.getSnapshot().pending.size).toBe(4);
    gate.resolve();
    await Promise.all([selected, week]);
    expect(writeArchiveDay).toHaveBeenCalledTimes(4);
    expect(archive.getSnapshot().pending.size).toBe(0);
    expect(archive.getSnapshot().errors).toEqual({});
  });

  it("puts large day batches behind player requests, including on refresh", async () => {
    const dates = ["2026-11-05", "2026-11-04", "2026-11-03", "2026-11-02"];
    const days = dates.map((date) => ({ type, date } as const));
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (source) => ({ type: source, dates: source === type ? dates : [] }));
    const archive = new RecordingArchive();
    await archive.loadCatalog(type);
    for (const load of [() => archive.loadDays(days, false), () => archive.refresh(days)]) {
      vi.mocked(fetchArchiveDay).mockClear();
      await load();
      expect(vi.mocked(fetchArchiveDay).mock.calls.map(([key, request]) => [key, request?.priority]))
        .toEqual(days.map((day) => [day, "low"]));
    }
    vi.mocked(fetchArchiveDay).mockClear();
    await archive.loadDays([days[0]], true);
    expect(fetchArchiveDay).toHaveBeenCalledExactlyOnceWith(days[0], {});
    expect(vi.mocked(fetchArchiveDay).mock.calls[0][1]?.priority).toBeUndefined();
  });

  it("skips the preview on explicit refresh even without a saved day", async () => {
    useSavedArchive();
    const archive = new RecordingArchive();
    await archive.loadCatalog(type);
    await archive.loadDay(older, true);
    expect(fetchArchiveDay).toHaveBeenCalledExactlyOnceWith(older, {});
  });

  it("loads an older day while the catalog and then the latest day remain pending", async () => {
    useSavedArchive();
    const catalog = deferred<ArchiveCatalog>();
    const latest = deferred<ArchiveDay>();
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (source) => source === type ? catalog.promise : { type: source, dates: [] });
    vi.mocked(fetchArchiveDay).mockImplementation(async (key) => key.date === head.date ? latest.promise : day(key.type, key.date, "New history"));
    const archive = new RecordingArchive();
    const start = archive.start();
    await vi.waitFor(() => expect(archive.getSnapshot().restored).toBe(true));
    await archive.loadDay(older, false);
    expect(fetchArchiveDay).toHaveBeenCalledWith(older, { showPreview: expect.any(Function) });
    expect(archive.getSnapshot().days[archiveDayKey(older)].events[0].city).toBe("New history");
    catalog.resolve({ type, dates });
    await start;
    expect(archive.getSnapshot().pending.has(archiveDayKey(head))).toBe(true);
    expect(archive.getSnapshot().days[archiveDayKey(older)].events[0].city).toBe("New history");
    latest.resolve(day(type, head.date, "Fresh head"));
    await archive.loadDay(head, true);
    expect(archiveEvents(archive.getSnapshot()).map((event) => event.city)).toEqual(["Fresh head", "Saved history", "New history"]);
    expect(fetchArchiveDay).toHaveBeenCalledTimes(2);
  });

  it("does not hold network requests or their completion behind IndexedDB writes", async () => {
    useSavedArchive();
    const catalogWrite = deferred<void>();
    const dayWrite = deferred<void>();
    vi.mocked(writeArchiveCatalog).mockReturnValue(catalogWrite.promise);
    vi.mocked(writeArchiveDay).mockReturnValue(dayWrite.promise);
    const archive = new RecordingArchive();
    await archive.start();
    await archive.loadDay(older, false);
    expect(fetchArchiveDay).toHaveBeenCalledWith(head, {});
    expect(fetchArchiveDay).toHaveBeenCalledWith(older, { showPreview: expect.any(Function) });
    expect(archive.getSnapshot().days[archiveDayKey(older)]).toEqual(day(type, older.date, "Live recording"));
    expect(archive.getSnapshot().pending.size).toBe(0);
    catalogWrite.resolve();
    dayWrite.resolve();
  });

  it("continues browsing a saved source when its catalog check fails", async () => {
    useSavedArchive();
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (source) => {
      if (source === type) throw new Error("Catalog unavailable");
      return { type: source, dates: [] };
    });
    const archive = new RecordingArchive();
    await archive.start();
    expect(archive.getSnapshot().errors[catalogKey(type)]).toBe("Catalog unavailable");
    await archive.loadDay(older, false);
    expect(archive.getSnapshot().days[archiveDayKey(older)]).toEqual(day(type, older.date, "Live recording"));
    expect(archiveEvents(archive.getSnapshot())).toHaveLength(3);
    expect(archive.getSnapshot().errors[archiveDayKey(older)]).toBeUndefined();
  });

  it("keeps a failed latest-day refresh isolated from older-day requests and retries", async () => {
    useSavedArchive();
    const latest = deferred<ArchiveDay>();
    vi.mocked(fetchArchiveDay).mockImplementation(async (key) => key.date === head.date ? latest.promise : day(key.type, key.date, "New history"));
    const archive = new RecordingArchive();
    await archive.start();
    const refreshing = archive.loadDay(head, true);
    latest.reject(new Error("Latest day unavailable"));
    await refreshing;
    expect(archive.getSnapshot().errors[archiveDayKey(head)]).toBe("Latest day unavailable");
    expect(archive.getSnapshot().days[archiveDayKey(head)].events[0].city).toBe("Saved head");
    await archive.loadDay(older, false);
    expect(archive.getSnapshot().days[archiveDayKey(older)].events[0].city).toBe("New history");
    vi.mocked(fetchArchiveDay).mockResolvedValue(day(type, head.date, "Recovered head"));
    await archive.loadDay(head, true);
    expect(archive.getSnapshot().errors[archiveDayKey(head)]).toBeUndefined();
    expect(archive.getSnapshot().days[archiveDayKey(head)].events[0].city).toBe("Recovered head");
  });

  it("replaces the exact day snapshot, including deleted recordings, clips and cameras", async () => {
    const saved = savedArchive();
    saved.days[0].events.push({ ...saved.days[0].events[0], id: `${head.date}_13-00-00` });
    saved.days[0].events[0].clips.push({ ...saved.days[0].events[0].clips[0], timestamp: `${head.date}_12-01-00` });
    vi.mocked(readRecordingCache).mockResolvedValue(saved);
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (source) => ({ type: source, dates: source === type ? dates : [] }));
    const latest = deferred<ArchiveDay>();
    vi.mocked(fetchArchiveDay).mockReturnValue(latest.promise);
    const archive = new RecordingArchive();
    await archive.start();
    const refreshing = archive.loadDay(head, true);
    const fresh = day(type, head.date, "Changed day");
    fresh.events[0].clips[0].cameras = ["front"];
    latest.resolve(fresh);
    await refreshing;
    expect(archive.getSnapshot().days[archiveDayKey(head)]).toEqual(fresh);
    expect(archiveEvents(archive.getSnapshot())).toHaveLength(2);
    expect(writeArchiveDay).toHaveBeenCalledExactlyOnceWith(fresh);
  });

  it("removes catalog-deleted days and ignores a scan that finishes after deletion", async () => {
    useSavedArchive();
    const archive = new RecordingArchive();
    await archive.start();
    const removed = { type, date: "2026-11-04" } as const;
    const scanning = deferred<ArchiveDay>();
    vi.mocked(fetchArchiveDay).mockImplementation(async (key) => key.date === removed.date ? scanning.promise : day(key.type, key.date, "Fresh head"));
    const request = archive.loadDay(removed, true);
    archive.rememberRecording({ ...day(type, removed.date, "Removed detail").events[0] });
    vi.mocked(fetchArchiveCatalog).mockResolvedValue({ type, dates: [head.date] });
    await archive.loadCatalog(type);
    expect(archive.getSnapshot().days[archiveDayKey(removed)]).toBeUndefined();
    expect(archiveEvents(archive.getSnapshot()).every((event) => event.id.startsWith(head.date))).toBe(true);
    vi.mocked(writeArchiveDay).mockClear();
    scanning.resolve(day(type, removed.date, "Late removed day"));
    await request;
    expect(archive.getSnapshot().days[archiveDayKey(removed)]).toBeUndefined();
    expect(archive.getSnapshot().pending.has(archiveDayKey(removed))).toBe(false);
    expect(writeArchiveDay).not.toHaveBeenCalledWith(expect.objectContaining(removed));
  });

  it("does not mark a direct recording route's day as loaded or write an incomplete day", () => {
    const archive = new RecordingArchive();
    const detail = day(type, head.date, "Route details").events[0];
    archive.rememberRecording(detail);
    expect(archiveEvents(archive.getSnapshot())).toEqual([detail]);
    expect(archive.getSnapshot().days).toEqual({});
    expect(archive.getSnapshot().catalogs).toEqual({});
    expect(writeArchiveDay).not.toHaveBeenCalled();
  });

  it("preserves route details during restoration, then lets a later-started day scan replace them", async () => {
    const cache = deferred<SavedArchive>();
    vi.mocked(readRecordingCache).mockReturnValue(cache.promise);
    const catalog = deferred<ArchiveCatalog>();
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (source) => source === type ? catalog.promise : { type: source, dates: [] });
    const archive = new RecordingArchive();
    const start = archive.start();
    archive.rememberRecording(day(type, head.date, "Fresh route").events[0]);
    cache.resolve(savedArchive());
    await vi.waitFor(() => expect(archive.getSnapshot().restored).toBe(true));
    expect(archiveEvents(archive.getSnapshot())[0].city).toBe("Fresh route");
    catalog.resolve({ type, dates });
    await start;
    await archive.loadDay(head, true);
    expect(archiveEvents(archive.getSnapshot())[0].city).toBe("Live recording");
  });

  it("keeps details completed after a day scan started authoritative without saving them as a day", async () => {
    useSavedArchive();
    const latest = deferred<ArchiveDay>();
    vi.mocked(fetchArchiveDay).mockReturnValue(latest.promise);
    const archive = new RecordingArchive();
    await archive.start();
    const refreshing = archive.loadDay(head, true);
    const detail = day(type, head.date, "New route detail").events[0];
    archive.rememberRecording(detail);
    const fresh = day(type, head.date, "Earlier day scan");
    latest.resolve(fresh);
    await refreshing;
    expect(archiveEvents(archive.getSnapshot())[0]).toEqual(detail);
    expect(archive.getSnapshot().days[archiveDayKey(head)]).toEqual(fresh);
    expect(writeArchiveDay).toHaveBeenCalledExactlyOnceWith(fresh);
    vi.mocked(fetchArchiveDay).mockResolvedValue(day(type, head.date, "Later day scan"));
    await archive.loadDay(head, true);
    expect(archiveEvents(archive.getSnapshot())[0].city).toBe("Later day scan");
  });

  it("starts once across repeated subscribers and StrictMode start calls", async () => {
    useSavedArchive();
    const cache = deferred<SavedArchive>();
    vi.mocked(readRecordingCache).mockReturnValue(cache.promise);
    const archive = new RecordingArchive();
    const listener = vi.fn();
    const unsubscribe = archive.subscribe(listener);
    const first = archive.start();
    unsubscribe();
    archive.subscribe(listener);
    const second = archive.start();
    expect(second).toBe(first);
    cache.resolve(savedArchive());
    await first;
    expect(readRecordingCache).toHaveBeenCalledTimes(1);
    expect(fetchArchiveCatalog).toHaveBeenCalledTimes(RECORDING_TYPES.length);
    expect(fetchArchiveDay).toHaveBeenCalledExactlyOnceWith(head, {});
    expect(listener).toHaveBeenCalled();
  });

  it("deduplicates simultaneous requests for the same day while allowing a different day", async () => {
    useSavedArchive();
    const latest = deferred<ArchiveDay>();
    vi.mocked(fetchArchiveDay).mockImplementation(async (key) => key.date === head.date ? latest.promise : day(key.type, key.date, "Older result"));
    const archive = new RecordingArchive();
    await archive.start();
    const first = archive.loadDay(head, true);
    const second = archive.loadDay(head, true);
    expect(first).toBe(second);
    await archive.loadDay(older, false);
    expect(fetchArchiveDay).toHaveBeenCalledTimes(2);
    latest.resolve(day(type, head.date, "Latest result"));
    await Promise.all([first, second]);
    expect(archive.getSnapshot().pending.size).toBe(0);
  });

  it("deduplicates simultaneous catalog checks and reuses saved days without a network request", async () => {
    useSavedArchive();
    const catalog = deferred<ArchiveCatalog>();
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (source) => source === type ? catalog.promise : { type: source, dates: [] });
    const archive = new RecordingArchive();
    const start = archive.start();
    await vi.waitFor(() => expect(archive.getSnapshot().restored).toBe(true));
    const first = archive.loadCatalog(type);
    expect(archive.loadCatalog(type)).toBe(first);
    await archive.loadDay({ type, date: "2026-11-04" }, false);
    expect(fetchArchiveDay).not.toHaveBeenCalled();
    expect(vi.mocked(fetchArchiveCatalog).mock.calls.filter(([source]) => source === type)).toHaveLength(1);
    catalog.resolve({ type, dates });
    await Promise.all([start, first]);
  });

  it("refreshes a requested head once when its scan finishes before a held catalog check", async () => {
    useSavedArchive();
    const archive = new RecordingArchive();
    await archive.start();
    await vi.waitFor(() => expect(archive.getSnapshot().pending.size).toBe(0));
    vi.mocked(fetchArchiveDay).mockClear();
    const catalog = deferred<ArchiveCatalog>();
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (source) => source === type ? catalog.promise : { type: source, dates: [] });
    const refreshing = archive.refresh([head]);
    await vi.waitFor(() => {
      expect(fetchArchiveDay).toHaveBeenCalledExactlyOnceWith(head, {});
      expect(archive.getSnapshot().pending.has(archiveDayKey(head))).toBe(false);
    });
    expect(archive.getSnapshot().pending.has(catalogKey(type))).toBe(true);
    catalog.resolve({ type, dates });
    await refreshing;
    expect(fetchArchiveDay).toHaveBeenCalledExactlyOnceWith(head, {});
    expect(archive.getSnapshot().pending.size).toBe(0);
  });

  it("clears an obsolete day error so a removed and later re-added day can load normally", async () => {
    useSavedArchive();
    const archive = new RecordingArchive();
    await archive.start();
    vi.mocked(fetchArchiveDay).mockRejectedValue(new Error("Day unavailable"));
    await archive.loadDay(older, false);
    expect(archive.getSnapshot().errors[archiveDayKey(older)]).toBe("Day unavailable");
    vi.mocked(fetchArchiveCatalog).mockResolvedValue({ type, dates: dates.slice(0, 2) });
    await archive.loadCatalog(type);
    expect(archive.getSnapshot().errors[archiveDayKey(older)]).toBeUndefined();
    vi.mocked(fetchArchiveCatalog).mockResolvedValue({ type, dates });
    await archive.loadCatalog(type);
    const recovered = day(type, older.date, "Re-added archive day");
    vi.mocked(fetchArchiveDay).mockResolvedValue(recovered);
    await archive.loadDay(older, false);
    expect(archive.getSnapshot().days[archiveDayKey(older)]).toEqual(recovered);
    expect(archive.getSnapshot().errors[archiveDayKey(older)]).toBeUndefined();
  });

  it("ignores a failed scan after its day has disappeared from the catalog", async () => {
    useSavedArchive();
    const archive = new RecordingArchive();
    await archive.start();
    const scan = deferred<ArchiveDay>();
    vi.mocked(fetchArchiveDay).mockReturnValue(scan.promise);
    const loading = archive.loadDay(older, false);
    vi.mocked(fetchArchiveCatalog).mockResolvedValue({ type, dates: dates.slice(0, 2) });
    await archive.loadCatalog(type);
    scan.reject(new Error("Removed day unavailable"));
    await loading;
    expect(archive.getSnapshot().errors[archiveDayKey(older)]).toBeUndefined();
    expect(archive.getSnapshot().days[archiveDayKey(older)]).toBeUndefined();
    expect(archive.getSnapshot().pending.has(archiveDayKey(older))).toBe(false);
  });

  it("removes a route detail absent from a catalog check that started after the detail was read", async () => {
    const archive = new RecordingArchive();
    archive.rememberRecording(day(type, older.date, "Stale route detail").events[0]);
    vi.mocked(fetchArchiveCatalog).mockResolvedValue({ type, dates: [head.date] });
    await archive.loadCatalog(type);
    expect(archiveEvents(archive.getSnapshot())).toEqual([]);
    expect(archive.getSnapshot().details).toEqual([]);
  });

  it("preserves route details completed after a catalog check started until a later check", async () => {
    const archive = new RecordingArchive();
    const catalog = deferred<ArchiveCatalog>();
    vi.mocked(fetchArchiveCatalog).mockReturnValue(catalog.promise);
    const checking = archive.loadCatalog(type);
    const detail = day(type, older.date, "New route detail").events[0];
    archive.rememberRecording(detail);
    catalog.resolve({ type, dates: [head.date] });
    await checking;
    expect(archiveEvents(archive.getSnapshot())).toEqual([detail]);
    await archive.loadCatalog(type);
    expect(archiveEvents(archive.getSnapshot())).toEqual([]);
  });

  it("reports storage failures separately while preserving successful network data", async () => {
    vi.mocked(readRecordingCache).mockRejectedValue(new Error("Storage access denied"));
    vi.mocked(writeArchiveDay).mockRejectedValue(new Error("Quota exceeded"));
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (source) => ({ type: source, dates: source === type ? [head.date] : [] }));
    const archive = new RecordingArchive();
    await archive.start();
    await vi.waitFor(() => expect(archive.getSnapshot().cacheError).toContain("Quota exceeded"));
    expect(archiveEvents(archive.getSnapshot())[0].city).toBe("Live recording");
    expect(archive.getSnapshot().errors).toEqual({});
    expect(archive.getSnapshot().pending.size).toBe(0);
  });
});
