import {
  assertArchiveCatalog,
  assertArchiveDay,
  type ArchiveCatalog,
  type ArchiveDay,
  type ArchiveDayKey,
  type SavedArchive,
} from "./archive";

// Day snapshots replace version 1's source-wide snapshots and opaque cursors.
const DATABASE_NAME = "teslacam-replay-recordings";
const DATABASE_VERSION = 2;
const CATALOG_STORE = "catalogs";
const DAY_STORE = "days";

// An asynchronous database check can finish after the scripts and first
// render. The HTML can skip its early fetch once a real day has been saved.
// Missing or stale hints never control restoration or validation.
let noted = false;
function noteSavedDay() {
  if (noted) return;
  noted = true;
  try { localStorage.setItem("replay:cached-days", "1"); }
  catch { /* IndexedDB can still work without local storage. */ }
}

function cacheError(message: string, cause: unknown): Error {
  return new Error(`Recording cache ${message}`, { cause });
}

function openDatabase(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === "undefined") {
      reject(new Error("Recording cache requires IndexedDB in this browser."));
      return;
    }
    const request = indexedDB.open(DATABASE_NAME, DATABASE_VERSION);
    let blocked = false;
    request.onupgradeneeded = () => {
      const database = request.result;
      for (const name of Array.from(database.objectStoreNames)) database.deleteObjectStore(name);
      database.createObjectStore(CATALOG_STORE, { keyPath: "type" });
      database.createObjectStore(DAY_STORE, { keyPath: ["type", "date"] });
    };
    request.onblocked = () => {
      blocked = true;
      reject(new Error("Recording cache is blocked by another tab. Close other TeslaCam Replay tabs and reload."));
    };
    request.onerror = () => reject(cacheError("could not be opened.", request.error));
    request.onsuccess = () => {
      const database = request.result;
      database.onversionchange = () => database.close();
      if (blocked) database.close();
      else resolve(database);
    };
  });
}

async function transaction<T>(
  stores: string[],
  mode: IDBTransactionMode,
  operation: (transaction: IDBTransaction, setResult: (result: T) => void) => void,
  connection?: IDBDatabase,
): Promise<T> {
  const database = connection ?? await openDatabase();
  try {
    return await new Promise<T>((resolve, reject) => {
      const transaction = database.transaction(stores, mode);
      let result: T;
      transaction.oncomplete = () => resolve(result);
      transaction.onabort = () => reject(cacheError("transaction was aborted.", transaction.error));
      transaction.onerror = () => reject(cacheError("transaction failed.", transaction.error));
      operation(transaction, (value) => { result = value; });
    });
  } finally {
    if (!connection) database.close();
  }
}

// One Recent day can contain thousands of clips. Reading the entire store
// at once blocks input for both structured cloning and clock validation.
// Prioritize the newest saved day per source, then use short transactions
// that also let any concurrent catalog updates commit between batches.
const RESTORE_BATCH = 4;

export async function readRecordingCache(showLatest?: (saved: SavedArchive) => void, only?: ArchiveDayKey): Promise<SavedArchive> {
  const db = await openDatabase();
  try {
    if (only) {
      // A bookmark needs one catalog and one day from the same snapshot.
      // Request them together without enumerating other dates or waiting
      // for a second transaction to start.
      const { source, day } = await transaction<{
        source: IDBRequest<ArchiveCatalog[]>;
        day: IDBRequest<ArchiveDay | undefined>;
      }>([CATALOG_STORE, DAY_STORE], "readonly", (tx, setResult) => {
        setResult({
          source: tx.objectStore(CATALOG_STORE).getAll(only.type),
          day: tx.objectStore(DAY_STORE).get([only.type, only.date]),
        });
      }, db);
      const catalogs = source.result;
      if (!catalogs.length) return { catalogs, days: [] };
      assertArchiveCatalog(catalogs[0]);
      if (!catalogs[0].dates.includes(only.date) || !day.result) return { catalogs, days: [] };
      assertArchiveDay(day.result);
      return { catalogs, days: [day.result] };
    }
    const { catalogs, keys } = await transaction<{ catalogs: ArchiveCatalog[]; keys: IDBValidKey[] }>(
      [CATALOG_STORE, DAY_STORE], "readonly", (tx, setResult) => {
        const result = { catalogs: [] as ArchiveCatalog[], keys: [] as IDBValidKey[] };
        const catalogs = tx.objectStore(CATALOG_STORE).getAll();
        const keys = tx.objectStore(DAY_STORE).getAllKeys();
        catalogs.onsuccess = () => { result.catalogs = catalogs.result; };
        keys.onsuccess = () => { result.keys = keys.result; };
        setResult(result);
      }, db,
    );
    const stored = new Set(keys.filter(Array.isArray).map(([type, date]) => type + "/" + date));
    const newest: string[][] = [];
    const history: string[][] = [];
    for (const catalog of catalogs) {
      assertArchiveCatalog(catalog);
      // Never restore a day orphaned by a catalog update.
      const days = catalog.dates.filter((date) => stored.has(catalog.type + "/" + date));
      days.forEach((date, index) => (index ? history : newest).push([catalog.type, date]));
    }
    const days: ArchiveDay[] = [];
    const load = async (batch: string[][]) => {
      const values = await transaction<unknown[]>([DAY_STORE], "readonly", (tx, setResult) => {
        const results: unknown[] = [];
        for (const key of batch) {
          const request = tx.objectStore(DAY_STORE).get(key);
          request.onsuccess = () => {
            // Another tab may already have removed this key.
            if (request.result !== undefined) results.push(request.result);
          };
        }
        setResult(results);
      }, db);
      for (const day of values) {
        assertArchiveDay(day);
        days.push(day);
      }
    };
    if (newest.length) await load(newest);
    if (days.length) noteSavedDay();
    if (history.length && days.length) showLatest?.({ catalogs, days: [...days] });
    for (let i = 0; i < history.length; i += RESTORE_BATCH) {
      await load(history.slice(i, i + RESTORE_BATCH));
    }
    return { catalogs, days };
  } finally {
    db.close();
  }
}

export async function writeArchiveCatalog(catalog: ArchiveCatalog): Promise<void> {
  assertArchiveCatalog(catalog);
  await transaction<void>([CATALOG_STORE, DAY_STORE], "readwrite", (transaction) => {
    transaction.objectStore(CATALOG_STORE).put(catalog);
    const dates = new Set(catalog.dates);
    // A day's value can hold thousands of clips. Pruning only needs its
    // compound key. Arrays sort after every string in the date slot.
    const days = transaction.objectStore(DAY_STORE);
    const keys = days.getAllKeys(IDBKeyRange.bound([catalog.type], [catalog.type, []]));
    keys.onsuccess = () => {
      for (const key of keys.result as [string, string][]) {
        if (!dates.has(key[1])) days.delete(key);
      }
    };
  });
}

export async function writeArchiveDay(day: ArchiveDay): Promise<void> {
  assertArchiveDay(day);
  await transaction<void>([DAY_STORE], "readwrite", (transaction) => {
    transaction.objectStore(DAY_STORE).put(day);
  });
  noteSavedDay();
}
