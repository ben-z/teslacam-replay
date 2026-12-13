import { isDeepStrictEqual } from "node:util";
import type { DriveEntry, DriveList, DriveListPageOptions } from "./gdrive-lite.js";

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

// Recent filenames use fixed-width, zero-padded numbers and ASCII camera
// names. Never assume the provider honored the ordering request.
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

/** Read big Recent dates from both ends. Always keep one ordinary cursor
 * advancing to completion until we can prove an exact overlap. The other
 * cursor can be discarded without restarting the scan or publishing a
 * partial day. Never synthesize, split or reuse a Drive page token. */
export async function* recentPages(read: ReadPage, pageSize: number, joined: (count: number) => void) {
  const down = folderPages(read, "name desc");
  const up = folderPages(read, "name");
  const newest: DriveEntry[] = [];
  const oldest: DriveEntry[] = [];

  while (true) {
    // A short day costs exactly as many calls as a single walk.
    const pair = newest.length >= 2 * pageSize;
    const [primary, secondary] = await Promise.all([
      down.next(), pair ? up.next().catch(() => undefined) : undefined,
    ]);
    if (primary.done) return;
    const page = primary.value;
    yield page;
    if (!page.nextPageToken) return;
    if (!extend(newest, page.files, false)) break;
    if (!pair) continue;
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
