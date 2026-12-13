import { createHash } from "node:crypto";
import type { DriveEntry } from "./gdrive-lite.js";
import type { DashcamEvent, EventType } from "./scan.js";

export interface DaySnapshot {
  events: DashcamEvent[];
  etag?: string;
}

export interface FolderListing {
  folder: DriveEntry;
  files: DriveEntry[];
}

export type DayRead = DaySnapshot | { events: null; etag: string; listings: FolderListing[] };

/** Hash a complete listing, including camera names, folder membership,
 * content revisions and thumbnail availability. Never send file IDs to the
 * browser. Change the version when scan or public event semantics change. */
export function archiveRevision(type: EventType, date: string, groups: FolderListing[]) {
  const hash = createHash("sha256").update(JSON.stringify([type, date]));
  // Provider pagination and listing order can change independently of files.
  for (const { folder, files } of [...groups].sort((a, b) => a.folder.name.localeCompare(b.folder.name))) {
    hash.update(JSON.stringify([folder.name, folder.id, folder.shortcutDetails?.targetId]));
    for (const file of [...files].sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id))) {
      if (!file.id || (!file.md5Checksum && !Number.isFinite(Date.parse(file.modifiedTime ?? "")))) return;
      hash.update(JSON.stringify([
        file.id, file.name, file.mimeType, file.size, file.modifiedTime, file.md5Checksum,
        file.hasThumbnail, file.thumbnailVersion, file.thumbnailUrl, file.url, file.shortcutDetails,
      ]));
    }
  }
  return `W/"archive-1-${hash.digest("base64url")}"`;
}
