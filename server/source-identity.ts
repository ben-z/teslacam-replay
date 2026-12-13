import type { DriveFileSource } from "./gdrive-lite.js";

// Preserve existing revision keys for providers without a checksum. Drive
// checksums distinguish replacements even when mtime and size are unchanged.
export function sourceIdentity(source: DriveFileSource): string {
  const fields = [source.id, source.modifiedTime, source.sizeBytes];
  if (source.md5Checksum) fields.push(source.md5Checksum);
  return JSON.stringify(fields);
}

export interface MovieTail {
  revision: string;
  bytes: Buffer;
}

// Range responses must agree on a strong validator for the same resource.
// Last-Modified, weak tags and the listing alone cannot prove byte equality.
export function mediaRevision(headers: Headers): string | undefined {
  const hash = headers.get("X-Goog-Hash")?.match(/(?:^|,)\s*md5=([A-Za-z0-9+/]{22}==)\s*(?:,|$)/);
  if (hash) return hash[1];
  const tag = headers.get("ETag");
  if (tag && /^"[!#-~]{1,256}"$/.test(tag)) return tag;
}
