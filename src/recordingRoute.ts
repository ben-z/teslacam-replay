import type { DashcamEvent } from "./types";

export type RecordingRoute = Pick<DashcamEvent, "type" | "id">;
interface Entry {
  fromLibrary: boolean;
  captureTimeMs?: number;
}

export class PlayerUnavailable extends Error {
  constructor(cause: unknown) {
    super("The player couldn’t load. Check your connection and reload the app.", { cause });
  }
}

export async function loadPlayer() {
  // Request the controls and engine together. Browsers with only native
  // HLS cannot use the engine. Include the prefixed and managed variants
  // recognized by HLS.js and let it check actual codec support.
  const mediaSource = "MediaSource" in globalThis || "WebKitMediaSource" in globalThis || "ManagedMediaSource" in globalThis;
  const [{ Player }, engine] = await Promise.all([
    import("./components/Player"),
    mediaSource ? import("hls.js/light") : undefined,
  ]).catch((cause) => { throw new PlayerUnavailable(cause); });
  return { Player, engine: engine?.default };
}

const hashFor = (route: RecordingRoute) => `#/event/${route.type}/${route.id}`;

export function parseHash(): RecordingRoute | null {
  const match = location.hash.match(/^#\/event\/(SavedClips|SentryClips|RecentClips)\/(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})$/);
  return match ? { type: match[1] as RecordingRoute["type"], id: match[2] } : null;
}

// A new Drive listing can join Recent fragments into an earlier recording.
// Anchor the selection to the capture clock, even across a browser reload.
export function captureAt(event: DashcamEvent, seconds?: number) {
  if (!event.clips.length || seconds === undefined) return;
  return event.clips[0].captureTimeMs + Math.round(seconds * 1000);
}

export function currentEntry(): Entry {
  const state = history.state;
  if (!location.hash || state?.recording !== location.hash) return { fromLibrary: false };
  return {
    fromLibrary: state.fromLibrary === true,
    captureTimeMs: Number.isSafeInteger(state.captureTimeMs) ? state.captureTimeMs : undefined,
  };
}

// Only retain a position for this particular history entry. Opening the
// same link in a new tab or selecting the card again starts fresh.
export function writeEntry(route: RecordingRoute, entry: Entry, push = false) {
  const hash = hashFor(route);
  const state = { recording: hash, ...entry };
  if (push) history.pushState(state, "", hash);
  else if (location.hash !== hash || history.state?.recording !== hash ||
      history.state.fromLibrary !== entry.fromLibrary || history.state.captureTimeMs !== entry.captureTimeMs) {
    history.replaceState(state, "", hash);
  }
}

// WebKit can reject navigation after 100 rapid history writes. Allow
// three immediate saves per 1.5 seconds and coalesce a held arrow key.
export function createPositionSaver() {
  const writes: number[] = [];
  let pending: ReturnType<typeof setTimeout> | undefined;
  return (event: DashcamEvent, seconds: number) => {
    if (location.hash !== hashFor(event)) return;
    clearTimeout(pending);
    const entry = currentEntry();
    const captureTimeMs = captureAt(event, seconds);
    if (entry.captureTimeMs === captureTimeMs || captureTimeMs === undefined) return;
    const state = history.state;
    const save = () => {
      // A delayed save must never follow the user to a new entry.
      if (history.state !== state) return;
      if (writes.length === 3) writes.shift();
      writes.push(performance.now());
      try {
        writeEntry(event, { ...entry, captureTimeMs });
      } catch {
        // The browser may block history writes while a document is leaving.
      }
    };
    const delay = writes.length === 3 ? writes[0] + 1500 - performance.now() : 0;
    if (delay > 0) pending = setTimeout(save, delay);
    else save();
  };
}
