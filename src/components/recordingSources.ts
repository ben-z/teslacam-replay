import type { RecordingType } from "../archive";

function source(name: string, label: string) {
  return { name, label, color: `var(--${name}-color)` };
}

export const RECORDING_SOURCES = {
  SavedClips: source("saved", "Saved"),
  SentryClips: source("sentry", "Sentry"),
  RecentClips: source("recent", "Recent"),
} satisfies Record<RecordingType, ReturnType<typeof source>>;
