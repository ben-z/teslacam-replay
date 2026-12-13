import { isDeepStrictEqual } from "node:util";
import { ArchiveIssue } from "../src/archiveIssue.js";
import { DriveNotFoundError, type DriveEntry, type GDriveLiteClient } from "./gdrive-lite.js";
import { hasSourceRevision } from "./source-identity.js";
import { countCopy } from "./server-timing.js";

// Drive allows different objects with identical names in the same folder.
// Choose a stable source only when the provider can establish equivalence.
// Never treat a timestamp, size or modification time alone as proof.
export function matchingCopy(a: DriveEntry, b: DriveEntry): DriveEntry {
  const detail = `Duplicate recording file: ${a.name}`;
  if (!a.id || !b.id || a.name !== b.name) throw new ArchiveIssue("duplicate", detail);
  if (a.id === b.id) {
    if (!hasSourceRevision(a) || !isDeepStrictEqual(a, b)) throw new ArchiveIssue("duplicate", detail);
    countCopy(true);
    return a;
  }
  if (a.size !== b.size) throw new ArchiveIssue("different", detail);
  if (a.shortcutDetails || b.shortcutDetails || !/^[1-9]\d*$/.test(a.size ?? "") ||
      !validChecksum(a.md5Checksum) || !validChecksum(b.md5Checksum)) {
    throw new ArchiveIssue("duplicate", detail);
  }
  if (a.md5Checksum.toLowerCase() !== b.md5Checksum.toLowerCase()) throw new ArchiveIssue("different", detail);
  countCopy(false);
  return a.id < b.id ? a : b;
}

function validChecksum(value?: string): value is string {
  return typeof value === "string" && /^[a-f0-9]{32}$/i.test(value);
}

// Before validation completes on a new server, a browser may already
// have a saved recording. Verify an ambiguous exact path against the
// entire parent listing. Never fall back to an unrelated folder or clip.
export async function resolveRecording(drive: GDriveLiteClient, folder: string, name: string): Promise<DriveEntry | null> {
  try {
    return await drive.resolvePath(`${folder}/${name}`, "file");
  } catch (error) {
    if (error instanceof DriveNotFoundError) return null;
    if (!(error instanceof ArchiveIssue) || error.upstream !== 409 || !name.endsWith(".mp4")) throw error;
    const parent = await drive.resolvePath(folder, "folder").catch((cause) => {
      if (cause instanceof DriveNotFoundError) throw error;
      throw cause;
    });
    const { files } = await drive.listFolder(drive.folderRef(parent));
    const matches = files.filter((file) => file.name === name);
    if (matches.length < 2 || matches.some((file) => drive.isFolder(file))) throw error;
    return matches.reduce(matchingCopy);
  }
}
