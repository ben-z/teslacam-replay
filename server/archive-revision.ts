import { createHash } from "node:crypto";
import type { DriveEntry } from "./gdrive-lite.js";
import type { DashcamEvent, EventType } from "./scan.js";
import type { DashcamEvent as PublicEvent } from "../src/types.js";
import { sourceIdentity } from "./source-identity.js";

export interface DaySnapshot {
  events: DashcamEvent[];
  etag?: string;
}

export interface FolderListing {
  folder: DriveEntry;
  files: DriveEntry[];
}

export type DayRead = DaySnapshot | { events: null; etag: string; listings: FolderListing[] };

/** Refresh may keep a decoded frame only if both the public recording and
 * every camera source still match. A replacement can have the same duration,
 * size and clock. The browser receives no Drive IDs or source URLs. */
export function recordingRevision(event: DashcamEvent, view: PublicEvent): string | undefined {
  const hash = createHash("sha256").update(JSON.stringify(view));
  for (const clip of event.clips) {
    for (const camera of clip.cameras) {
      const file = clip.sourceByCamera?.[camera];
      if (!file?.id || (!file.md5Checksum && !Number.isFinite(Date.parse(file.modifiedTime ?? "")))) return;
      hash.update(sourceIdentity(file));
    }
  }
  return hash.digest("base64url");
}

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
