import { hlsManifestUrl } from "./api";
import { fastConnection } from "./connection";
import { HLS_CHUNK_NAME, type DashcamEvent } from "./types";

// Only one recording opens at a time. Retain its exact URL, never the
// response or media. The browser owns the transfer and the HTTP cache.
let openingURL: string | undefined;

/** Overlap the first immutable transfer with the playlist. Limit this
 * hint to a positive fast-network signal. Some browsers without one
 * fetch the resource twice even with matching request parameters. */
export function prepareOpeningChunk(event: DashcamEvent) {
  openingURL = undefined;
  const name = event.openingChunk;
  const first = event.clips[0];
  if (!event.revision || !first?.cameras.includes("front") || typeof name !== "string" ||
      !HLS_CHUNK_NAME.test(name) || !name.endsWith("_000.ts") ||
      document.hidden || !fastConnection() || typeof MediaSource === "undefined") return;

  const manifest = hlsManifestUrl(event.type, event.id, first.timestamp, "front");
  const url = new URL(name, new URL(manifest, location.href));
  if (url.origin !== location.origin) return;
  const link = document.createElement("link");
  link.rel = "preload";
  link.as = "fetch";
  link.href = url.href;
  link.onload = link.onerror = () => link.remove();
  document.head.append(link);
  openingURL = url.href;
}

// Match the browser's plain <link as="fetch"> request. Adding crossorigin
// would send Origin on the preload alone, missing the Vary: Origin cache
// entry on every camera change. Only the exact same-origin, whole fragment
// may use these options. Do not follow redirects with credentials.
export function openingRequest({ url, rangeEnd }: { url: string; rangeEnd?: number }, init: RequestInit) {
  if (url !== openingURL || rangeEnd) return new Request(url, init);
  openingURL = undefined;
  return new Request(url, { ...init, mode: "no-cors", credentials: "include", redirect: "error" });
}
