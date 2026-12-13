// The server can include paths and recording identities in its internal
// exception. Only send these fixed codes across the archive day boundary.
const messages = {
  drive: "Drive couldn’t return the folder. Try again.",
  header: "Drive couldn’t return the requested video data. Try again.",
  timeout: "Drive took too long to respond. Try again.",
  busy: "Too many recordings are loading. Try again in a moment.",
  movie: "A video is missing a readable capture time. Check the recording files.",
  conflict: "Two recordings have the same capture time. Check for duplicate footage.",
  offset: "A recording’s filename and camera clock disagree. Check the recording files.",
  duplicate: "Drive couldn’t confirm whether duplicate camera files match. Check the originals.",
  different: "Different videos have the same camera filename. Check the original recordings.",
  layout: "A file doesn’t match the expected recording folder or camera layout.",
  empty: "A video has no readable file size. Check that the upload finished.",
} as const;

export class ArchiveIssue extends Error {
  constructor(readonly kind: keyof typeof messages, detail: string, readonly upstream?: number, options?: ErrorOptions) {
    super(detail, options);
  }
}

export function archiveMessage(kind: string | null): string | undefined {
  return kind && Object.hasOwn(messages, kind) ? messages[kind as keyof typeof messages] : undefined;
}
