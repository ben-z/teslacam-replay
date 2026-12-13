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
  const data = await response.blob();
  if (data.size === bytes) return data;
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

/** A grid seek can leave just a few frames in the first fragment. Start
 * its neighbor in parallel. Some browsers download the same chunk again
 * even with immutable caching, so give the next request the bytes directly.
 * On failure the normal HLS request runs with its original URL. */
export function prepareGridChunk(manifest: string, next: string) {
  if (!canPrefetch()) return;
  const name = next.split("/").at(-1);
  if (!name || !HLS_CHUNK_NAME.test(name)) return;
  const url = new URL(name, manifest);
  if (url.origin !== location.origin || url.href !== next) return;

  const controller = new AbortController();
  let local: string | undefined;
  function release() {
    if (local) URL.revokeObjectURL(local);
    local = undefined;
  }
  function cancel() {
    controller.abort();
    pending = undefined;
    release();
  }
  const timeout = setTimeout(cancel, 5_000);
  let pending: Promise<Blob | undefined> | undefined = readChunk(url, controller.signal)
    .catch(() => undefined).finally(() => clearTimeout(timeout));
  async function attach(xhr: XMLHttpRequest) {
    const data = pending;
    pending = undefined;
    const chunk = await data;
    if (!chunk || controller.signal.aborted) return;
    try {
      local = URL.createObjectURL(chunk);
      xhr.open("GET", local, true);
      xhr.addEventListener("loadend", release, { once: true });
    } catch {
      // Keep the original URL available if the local request cannot open.
      release();
    }
  }
  return { cancel, attach };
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
