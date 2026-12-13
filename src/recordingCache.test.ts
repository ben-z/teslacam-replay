import { IDBDatabase, IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { assertArchiveCatalog, assertArchiveDate, assertArchiveDay, type ArchiveCatalog, type ArchiveDay, type RecordingType } from "./archive";
import { readRecordingCache, writeArchiveCatalog, writeArchiveDay } from "./recordingCache";

const databaseName = "teslacam-replay-recordings";

function day(type: RecordingType, date: string): ArchiveDay {
  return {
    type, date,
    events: [{
      type,
      id: `${date}_01-20-00`,
      timestamp: `${date}T01:20:00`,
      hasThumbnail: true,
      thumbnailVersion: "revision-1",
      totalDurationSec: 60,
      clips: [{
        timestamp: `${date}_01-20-00`,
        captureTimeMs: Date.parse(`${date}T09:20:00Z`),
        durationSec: 60,
        cameras: ["front", "back"],
      }],
    }],
  };
}
function catalog(type: RecordingType): ArchiveCatalog {
  return { type, dates: ["2026-11-02", "2026-11-01"] };
}
function open(version: number): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(databaseName, version);
    request.onsuccess = () => resolve(request.result as IDBDatabase);
    request.onerror = () => reject(request.error);
  });
}
async function overwrite(store: string, value: unknown): Promise<void> {
  const database = await open(2);
  try {
    await new Promise<void>((resolve, reject) => {
      const transaction = database.transaction(store, "readwrite");
      transaction.oncomplete = () => resolve();
      transaction.onerror = () => reject(transaction.error);
      transaction.objectStore(store).put(value);
    });
  } finally {
    database.close();
  }
}
async function storedDayCount(): Promise<number> {
  const database = await open(2);
  try {
    return await new Promise<number>((resolve, reject) => {
      const transaction = database.transaction("days", "readonly");
      const request = transaction.objectStore("days").count();
      transaction.oncomplete = () => resolve(request.result);
      transaction.onerror = () => reject(transaction.error);
    });
  } finally {
    database.close();
  }
}

beforeEach(() => {
  vi.stubGlobal("indexedDB", new IDBFactory());
  vi.stubGlobal("IDBKeyRange", IDBKeyRange);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("persistent archive day cache", () => {
  it("returns empty catalogs and days for a browser without a saved archive", async () => {
    expect(await readRecordingCache()).toEqual({ catalogs: [], days: [] });
  });

  it("only marks this device after a day is committed, once per page", async () => {
    const setItem = vi.fn();
    vi.stubGlobal("localStorage", { setItem });
    vi.resetModules();
    const cache = await import("./recordingCache");
    await cache.writeArchiveCatalog(catalog("SavedClips"));
    await cache.readRecordingCache();
    const valid = day("SavedClips", "2026-11-02");
    const failure = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementationOnce(() => {
      throw new DOMException("Full", "QuotaExceededError");
    });
    await expect(cache.writeArchiveDay(valid)).rejects.toThrow("Full");
    failure.mockRestore();
    expect(setItem).not.toHaveBeenCalled();
    await cache.writeArchiveDay(valid);
    expect(setItem).toHaveBeenCalledExactlyOnceWith("replay:cached-days", "1");
    await cache.writeArchiveDay(day("SavedClips", "2026-11-01"));
    await cache.readRecordingCache();
    expect(setItem).toHaveBeenCalledOnce();
  });

  it("keeps reading existing days when local storage is unavailable", async () => {
    const valid = day("SavedClips", "2026-11-02");
    await writeArchiveCatalog(catalog("SavedClips"));
    await writeArchiveDay(valid);
    const setItem = vi.fn(() => { throw new DOMException("Blocked", "SecurityError"); });
    vi.stubGlobal("localStorage", { setItem });
    vi.resetModules();
    const cache = await import("./recordingCache");
    expect((await cache.readRecordingCache()).days).toEqual([valid]);
    expect(setItem).toHaveBeenCalledExactlyOnceWith("replay:cached-days", "1");
  });

  it("round-trips independent sources and days with previews and absolute capture times", async () => {
    const saved = [day("RecentClips", "2026-11-01"), day("SavedClips", "2026-11-02")];
    await Promise.all([
      writeArchiveCatalog(catalog("SavedClips")),
      writeArchiveCatalog(catalog("RecentClips")),
      ...saved.map(writeArchiveDay),
    ]);
    expect(await readRecordingCache()).toEqual({
      catalogs: [catalog("RecentClips"), catalog("SavedClips")],
      days: saved,
    });
    expect((await readRecordingCache()).days[0]).not.toBe(saved[0]);
  });

  it("reads only the requested bookmark day, respecting catalog removals", async () => {
    const recent = catalog("RecentClips");
    const saved = day("RecentClips", recent.dates[1]);
    await writeArchiveCatalog(recent);
    await writeArchiveCatalog(catalog("SavedClips"));
    await writeArchiveDay(saved);
    await writeArchiveDay(day("RecentClips", recent.dates[0]));
    await writeArchiveDay(day("SavedClips", saved.date));
    const reads = vi.spyOn(IDBObjectStore.prototype, "get");
    const transactions = vi.spyOn(IDBDatabase.prototype, "transaction");
    expect(await readRecordingCache(undefined, saved)).toEqual({ catalogs: [recent], days: [saved] });
    expect(transactions).toHaveBeenCalledOnce();
    expect(reads).toHaveBeenCalledExactlyOnceWith([saved.type, saved.date]);
    await writeArchiveCatalog({ ...recent, dates: [recent.dates[0]] });
    await writeArchiveDay(saved); // orphan from a slow tab
    expect((await readRecordingCache(undefined, saved)).days).toEqual([]);
  });

  it("makes the newest saved day of each source usable before decoding a long history", async () => {
    const dates = Array.from({ length: 12 }, (_, index) => "2026-11-" + String(13 - index).padStart(2, "0"));
    const recent = dates.slice(1).map((date) => day("RecentClips", date));
    const sentry = day("SentryClips", dates[1]);
    const catalogs = [{ type: "RecentClips", dates }, { type: "SentryClips", dates }] as ArchiveCatalog[];
    await Promise.all(catalogs.map(writeArchiveCatalog));
    await Promise.all([...recent, sentry].map(writeArchiveDay));
    const reads = vi.spyOn(IDBObjectStore.prototype, "get");
    const first = vi.fn(() => { expect(reads).toHaveBeenCalledTimes(2); });
    const all = await readRecordingCache(first);
    expect(first).toHaveBeenCalledExactlyOnceWith({ catalogs, days: [recent[0], sentry] });
    expect(all.days).toHaveLength(12);
    expect(all.days).toEqual(expect.arrayContaining([...recent, sentry]));
    expect(reads).toHaveBeenCalledTimes(12);
  });

  it("replaces a complete day including deleted recordings, clips and cameras", async () => {
    await writeArchiveCatalog(catalog("RecentClips"));
    const saved = day("RecentClips", "2026-11-01");
    saved.events.push({ ...saved.events[0], id: "2026-11-01_02-20-00" });
    saved.events[0].clips.push({ ...saved.events[0].clips[0], timestamp: "2026-11-01_01-21-00", captureTimeMs: Date.parse("2026-11-01T09:21:00Z") });
    await writeArchiveDay(saved);
    const updated = day("RecentClips", "2026-11-01");
    updated.events[0].clips[0].cameras = ["front"];
    await writeArchiveDay(updated);
    expect((await readRecordingCache()).days).toEqual([updated]);
    await writeArchiveDay({ ...updated, events: [] });
    expect((await readRecordingCache()).days).toEqual([{ ...updated, events: [] }]);
  });

  it("prunes using only the target source's keys without decoding any day values", async () => {
    const keys = vi.spyOn(IDBObjectStore.prototype, "getAllKeys");
    const cursor = vi.spyOn(IDBObjectStore.prototype, "openCursor");
    const values = vi.spyOn(IDBObjectStore.prototype, "getAll");
    await writeArchiveCatalog(catalog("SavedClips"));
    expect(keys).toHaveBeenCalledOnce();
    const range = keys.mock.calls[0][0] as IDBKeyRange;
    expect(range.includes(["SavedClips", "2026-10-21"])).toBe(true);
    expect(range.includes(["SentryClips", "2026-10-21"])).toBe(false);
    expect(values).not.toHaveBeenCalled();
    expect(cursor).not.toHaveBeenCalled();
  });

  it("prunes removed days atomically without affecting another source", async () => {
    await writeArchiveCatalog(catalog("SavedClips"));
    await writeArchiveCatalog(catalog("RecentClips"));
    await writeArchiveDay(day("SavedClips", "2026-11-01"));
    await writeArchiveDay(day("SavedClips", "2026-11-02"));
    await writeArchiveDay(day("RecentClips", "2026-11-01"));
    await writeArchiveCatalog({ type: "SavedClips", dates: ["2026-11-02"] });
    expect((await readRecordingCache()).days).toEqual([
      day("RecentClips", "2026-11-01"), day("SavedClips", "2026-11-02"),
    ]);
    expect(await storedDayCount()).toBe(2);
  });

  it("never restores an orphan day written after its catalog removed it", async () => {
    await writeArchiveCatalog({ type: "RecentClips", dates: [] });
    await writeArchiveDay(day("RecentClips", "2026-11-01"));
    expect(await storedDayCount()).toBe(1);
    expect(await readRecordingCache()).toEqual({ catalogs: [{ type: "RecentClips", dates: [] }], days: [] });
    await writeArchiveCatalog({ type: "RecentClips", dates: [] });
    expect(await storedDayCount()).toBe(0);
  });

  it("discards derived version 1 source snapshots during the schema upgrade", async () => {
    const request = indexedDB.open(databaseName, 1);
    request.onupgradeneeded = () => request.result.createObjectStore("sources", { keyPath: "type" });
    const database = await new Promise<IDBDatabase>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result as IDBDatabase);
      request.onerror = () => reject(request.error);
    });
    const transaction = database.transaction("sources", "readwrite");
    transaction.objectStore("sources").put({ type: "RecentClips", events: [], pageCount: 8 });
    await new Promise<void>((resolve) => { transaction.oncomplete = () => resolve(); });
    database.close();
    expect(await readRecordingCache()).toEqual({ catalogs: [], days: [] });
    const upgraded = await open(2);
    expect(Array.from(upgraded.objectStoreNames)).toEqual(["catalogs", "days"]);
    upgraded.close();
  });

  it("closes every database connection after committed reads and writes", async () => {
    const close = vi.spyOn(IDBDatabase.prototype, "close");
    await writeArchiveCatalog(catalog("SavedClips"));
    await writeArchiveDay(day("SavedClips", "2026-11-01"));
    await readRecordingCache();
    expect(close).toHaveBeenCalledTimes(3);
  });

  it("rejects a write aborted after its request succeeds and retains the old day", async () => {
    const saved = day("RecentClips", "2026-11-01");
    await writeArchiveCatalog(catalog("RecentClips"));
    await writeArchiveDay(saved);
    const put = IDBObjectStore.prototype.put;
    const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args) {
      const request = put.apply(this, args);
      request.onsuccess = () => this.transaction.abort();
      return request;
    });
    await expect(writeArchiveDay({ ...saved, events: [] })).rejects.toThrow("transaction was aborted");
    spy.mockRestore();
    expect((await readRecordingCache()).days).toEqual([saved]);
  });

  it("does not prune days when the catalog transaction aborts", async () => {
    const saved = day("RecentClips", "2026-11-01");
    await writeArchiveCatalog(catalog("RecentClips"));
    await writeArchiveDay(saved);
    const put = IDBObjectStore.prototype.put;
    const spy = vi.spyOn(IDBObjectStore.prototype, "put").mockImplementation(function (this: IDBObjectStore, ...args) {
      const request = put.apply(this, args);
      request.onsuccess = () => this.transaction.abort();
      return request;
    });
    await expect(writeArchiveCatalog({ type: "RecentClips", dates: [] })).rejects.toThrow("transaction");
    spy.mockRestore();
    expect(await readRecordingCache()).toEqual({ catalogs: [catalog("RecentClips")], days: [saved] });
  });

  it("reports unavailable IndexedDB explicitly", async () => {
    vi.stubGlobal("indexedDB", undefined);
    await expect(readRecordingCache()).rejects.toThrow("requires IndexedDB");
  });

  it("reports database open errors", async () => {
    const database = await open(3);
    database.close();
    await expect(readRecordingCache()).rejects.toThrow("could not be opened");
  });

  it("reports blocked opens and closes a connection arriving after rejection", async () => {
    const request = {} as IDBOpenDBRequest;
    const close = vi.fn();
    vi.stubGlobal("indexedDB", { open: () => request });
    const reading = readRecordingCache();
    const failure = expect(reading).rejects.toThrow("blocked by another tab");
    request.onblocked!(new Event("blocked") as IDBVersionChangeEvent);
    await failure;
    Object.assign(request, { result: { close } });
    request.onsuccess!(new Event("success"));
    expect(close).toHaveBeenCalledOnce();
  });

  it("rejects malformed stored catalogs and days before restoring them", async () => {
    await readRecordingCache();
    await overwrite("catalogs", { type: "SavedClips", dates: ["2026-11-01", "2026-11-02"] });
    await expect(readRecordingCache()).rejects.toThrow("newest first");
    await overwrite("catalogs", catalog("SavedClips"));
    await overwrite("days", { ...day("SavedClips", "2026-11-01"), events: [{ ...day("SavedClips", "2026-11-01").events[0], clips: [{}] }] });
    await expect(readRecordingCache()).rejects.toThrow("missing capture time");
  });
});

describe("archive contracts", () => {
  it.each([undefined, null, "2026-02-30", "2026-11-1", "2026-13-01", 20261101])("rejects invalid archive date %j", (value) => {
    expect(() => assertArchiveDate(value)).toThrow("Invalid archive date");
  });

  it.each([
    { type: "UnknownClips", dates: [] },
    { type: "RecentClips", dates: ["2026-11-01", "2026-11-01"] },
    { type: "RecentClips", dates: ["2026-11-01", "2026-11-02"] },
    { type: "RecentClips", dates: ["2026-02-30"] },
    { type: "RecentClips" },
  ])("rejects invalid catalogs %j", (value) => {
    expect(() => assertArchiveCatalog(value)).toThrow();
  });

  it.each([
    { type: "UnknownClips" },
    { date: "2026-02-30" },
    { events: [{ ...day("SavedClips", "2026-11-01").events[0], type: "SentryClips" }] },
    { events: [{ ...day("SavedClips", "2026-11-01").events[0], id: "2026-11-02_01-20-00" }] },
    { events: [{ ...day("SavedClips", "2026-11-01").events[0], timestamp: "not a timestamp" }] },
    { events: [day("SavedClips", "2026-11-01").events[0], day("SavedClips", "2026-11-01").events[0]] },
    { events: [{ ...day("SavedClips", "2026-11-01").events[0], clips: [{ timestamp: "2026-11-01_01-20-00", durationSec: 60, cameras: ["front"] }] }] },
    { events: [{ ...day("SavedClips", "2026-11-01").events[0], clips: [{ timestamp: "2026-11-01_01-20-00", captureTimeMs: 0, durationSec: 60, cameras: ["unknown"] }] }] },
  ])("rejects invalid day fields %j", (invalid) => {
    expect(() => assertArchiveDay({ ...day("SavedClips", "2026-11-01"), ...invalid })).toThrow();
  });

  it("catches inconsistent clocks and out-of-order segments before rendering", () => {
    const saved = day("SavedClips", "2026-11-01");
    const [clip] = saved.events[0].clips;
    clip.captureTimeMs += 120_000;
    expect(() => assertArchiveDay(saved)).toThrow("disagree");
    clip.captureTimeMs -= 120_000;
    saved.events[0].clips.push({ ...clip });
    expect(() => assertArchiveDay(saved)).toThrow("increasing");
    saved.events[0].clips.pop();
    saved.events[0].timestamp = "2026-11-01T01:20:00+99:99";
    expect(() => assertArchiveDay(saved)).toThrow("offset");
  });

  it("identifies a saved archive day by its folder even when video crosses midnight", () => {
    const saved = day("SavedClips", "2026-11-01");
    saved.events[0].timestamp = "2026-11-02T00:00:01";
    saved.events[0].clips[0].timestamp = "2026-10-31_23-59-30";
    saved.events[0].clips[0].captureTimeMs = Date.parse("2026-11-01T06:59:30Z");
    expect(() => assertArchiveDay(saved)).not.toThrow();
  });
});
