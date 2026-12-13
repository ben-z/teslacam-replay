import { hlsManifestUrl } from "./api";
import { playbackParticipants } from "./playback";
import { ALL_CAMERAS, HLS_CHUNK_NAME, type CameraAngle, type DashcamEvent, type EventClip } from "./types";

const MAX_CHUNK_BYTES = 4 * 1024 * 1024;

/** Prepare a stream on the server and warm the browser's normal HTTP cache.
 * Only the immutable, source-specific first chunk is reusable. The playlist
 * itself can still be growing, so always let the player load it afresh. */
async function prefetchCamera(url: string, signal: AbortSignal) {
  const options: RequestInit = { signal, priority: "low", redirect: "error", mode: "same-origin" };
  const manifest = await fetch(url, { ...options, cache: "no-store" });
  if (!manifest.ok) return manifest.body?.cancel();
  const first = (await manifest.text()).split(/\r?\n/).find((line) => line && !line.startsWith("#"));
  if (signal.aborted || !first || !HLS_CHUNK_NAME.test(first)) return;
  const chunk = await fetch(new URL(first, new URL(url, location.href)), options);
  const bytes = Number(chunk.headers.get("Content-Length"));
  if (!chunk.ok || !(bytes > 0 && bytes <= MAX_CHUNK_BYTES)) return chunk.body?.cancel();
  await chunk.arrayBuffer();
}

export function prepareNextClip(event: DashcamEvent, clip: EventClip, focused: CameraAngle | null) {
  const connection = (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
  if (connection?.saveData || connection?.effectiveType?.endsWith("2g")) return;
  const controller = new AbortController();
  const available = ALL_CAMERAS.filter((camera) => clip.cameras.includes(camera));
  for (const camera of playbackParticipants(available, focused)) {
    const url = hlsManifestUrl(event.type, event.id, clip.timestamp, camera);
    // An aborted or failed prefetch must never interrupt the current video.
    void prefetchCamera(url, controller.signal).catch(() => {});
  }
  return () => controller.abort();
}
