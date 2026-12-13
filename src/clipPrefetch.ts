import { hlsManifestUrl } from "./api";
import { canPrefetch } from "./connection";
import { playbackParticipants } from "./playback";
import { ALL_CAMERAS, HLS_CHUNK_NAME, type CameraAngle, type DashcamEvent, type EventClip } from "./types";

const MAX_CHUNK_BYTES = 4 * 1024 * 1024;
const lowPriority = { priority: "low", redirect: "error", mode: "same-origin" } as const;

async function readChunk(url: URL, signal: AbortSignal) {
  // Let the server prioritize visible fragments over speculative work.
  const response = await fetch(url, { ...lowPriority, signal, headers: { "X-Playback-Prefetch": "1" } });
  const bytes = Number(response.headers.get("Content-Length"));
  if (!response.ok || !(bytes > 0 && bytes <= MAX_CHUNK_BYTES)) {
    await response.body?.cancel();
    return;
  }
  await response.blob();
}

/** Prepare a stream on the server and warm the browser's normal HTTP cache.
 * Only the immutable, source-specific first chunk is reusable. The playlist
 * itself can still be growing, so always let the player load it afresh. */
async function prefetchCamera(url: string, signal: AbortSignal) {
  const manifest = await fetch(url, { ...lowPriority, signal, cache: "no-store" });
  if (!manifest.ok) return manifest.body?.cancel();
  const first = (await manifest.text()).split(/\r?\n/).find((line) => line && !line.startsWith("#"));
  if (signal.aborted || !first || !HLS_CHUNK_NAME.test(first)) return;
  await readChunk(new URL(first, new URL(url, location.href)), signal);
}

export function prepareNextClip(event: DashcamEvent, clip: EventClip, focused: CameraAngle | null, preview = false) {
  if (!canPrefetch()) return;
  const controller = new AbortController();
  const available = ALL_CAMERAS.filter((camera) => clip.cameras.includes(camera));
  for (const camera of playbackParticipants(available, focused)) {
    const url = hlsManifestUrl(event.type, event.id, clip.timestamp, camera, 0, preview);
    // An aborted or failed prefetch must never interrupt the current video.
    void prefetchCamera(url, controller.signal).catch(() => {});
  }
  return () => controller.abort();
}
