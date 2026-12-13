import type { DriveFileSource } from "./gdrive-lite.js";

export function hasSourceRevision(source: Pick<DriveFileSource, "id" | "md5Checksum" | "modifiedTime">) {
  return Boolean(source.id && (source.md5Checksum || Number.isFinite(Date.parse(source.modifiedTime ?? ""))));
}

// Preserve existing revision keys for providers without a checksum. Drive
// checksums distinguish replacements even when mtime and size are unchanged.
export function sourceIdentity(source: DriveFileSource): string {
  const fields = [source.id, source.modifiedTime, source.sizeBytes];
  if (source.md5Checksum) fields.push(source.md5Checksum);
  return JSON.stringify(fields);
}
