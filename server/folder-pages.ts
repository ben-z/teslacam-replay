import { isDeepStrictEqual } from "node:util";
import type { DriveEntry, DriveList, DriveListPageOptions } from "./gdrive-lite.js";

export class RejectedListOrder extends Error {}

type ReadPage = (options: DriveListPageOptions) => Promise<DriveList>;

export async function* folderPages(read: ReadPage, orderBy?: string) {
  let pageToken = "";
  const seen = new Set<string>();
  do {
    const page = await read({ pageToken, orderBy });
    pageToken = page.nextPageToken || "";
    if (pageToken && seen.has(pageToken)) throw new Error("Repeated Drive folder page token");
    if (pageToken) seen.add(pageToken);
    yield page;
  } while (pageToken);
}

// Recording folders and filenames use fixed-width, zero-padded times.
// Never assume the provider honored the ordering request.
function extend(list: DriveEntry[], files: DriveEntry[], ascending: boolean) {
  if (!files.length) return false;
  for (const file of files) {
    const previous = list.at(-1);
    if (!file.id || !file.name || (previous && (ascending ? previous.name >= file.name : previous.name <= file.name))) {
      return false;
    }
    list.push(file);
  }
  return true;
}

// Both cursors must have advanced past each other's last item. This
// exposes duplicates at the boundaries. Every overlapping name, Drive ID
// and revision must match in reverse order, including the two endpoints.
function matchingPrefix(newest: DriveEntry[], oldest: DriveEntry[]) {
  const start = oldest.findIndex((file) => file.name === newest.at(-1)!.name);
  if (start <= 0 || oldest.length - start > newest.length) return;
  for (let i = start; i < oldest.length; i++) {
    if (!isDeepStrictEqual(oldest[i], newest.at(start - i - 1))) return;
  }
  const prefix = oldest.slice(0, start);
  const ids = new Set(newest.map((file) => file.id));
  for (const file of prefix) ids.add(file.id);
  if (ids.size === newest.length + start) return prefix;
}

/** Read large timestamped folders from both ends. Always keep one ordinary cursor
 * advancing to completion until we can prove an exact overlap. The other
 * cursor can be discarded without restarting the scan or publishing a
 * partial day. Never synthesize, split or reuse a Drive page token. */
export async function* recentPages(
  read: ReadPage, pageSize: number, joined: (count: number) => void, previousSize = 0,
) {
  const down = folderPages(read, "name desc");
  const newest: DriveEntry[] = [];
  const oldest: DriveEntry[] = [];

  // A known two-page listing can finish in one round trip if the
  // opposite pages overlap by at least two names. An old size can only
  // start work early. It never cuts off the primary cursor.
  const canOverlap = previousSize > pageSize && previousSize <= 2 * pageSize - 2;
  const startTogether = canOverlap || previousSize >= 3 * pageSize;
  // Cover the expected remainder and a small burst of uploads. Keep
  // using the same page size on this cursor if the listing has grown.
  const limit = canOverlap ? Math.min(pageSize, previousSize - pageSize + 64) : pageSize;
  const up = folderPages(options => read({ ...options, pageSize: limit, limit }), "name");
  while (true) {
    const pair = startTogether || newest.length >= 2 * pageSize;
    const reading = down.next();
    const other = pair ? up.next().catch(() => undefined) : undefined;
    let primary;
    try {
      primary = await reading;
    } catch (error) {
      // Older gateways may reject orderBy. The default walk is safe
      // only before we have handed any files to the scanner.
      if (newest.length || !(error instanceof RejectedListOrder)) throw error;
      yield* folderPages(read);
      return;
    }
    if (primary.done) return;
    // Let camera reads start even if the optional request is slower.
    const page = primary.value;
    yield page;
    if (!page.nextPageToken) return;
    if (!extend(newest, page.files, false)) break;
    if (!other) continue;
    const secondary = await other;
    if (!secondary || secondary.done || secondary.value.folderId !== page.folderId ||
        !extend(oldest, secondary.value.files, true)) break;
    if (newest.at(-1)!.name >= oldest.at(-1)!.name) continue;

    const prefix = matchingPrefix(newest, oldest);
    if (!prefix) break;
    joined(prefix.length);
    // Limit the number of camera reads admitted at a time, just as for
    // ordinary pages. The scanner sorts by the actual MP4 creation times.
    for (let end = prefix.length; end > 0; end -= pageSize) {
      const files = prefix.slice(Math.max(0, end - pageSize), end).reverse();
      yield { folderId: page.folderId, resourceKey: page.resourceKey, files };
    }
    return;
  }
  yield* down;
}
