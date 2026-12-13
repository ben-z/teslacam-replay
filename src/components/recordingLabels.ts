import { recordingWallTimeMs } from "../playback";
import { formatReason, type DashcamEvent } from "../types";

const shortDate = new Intl.DateTimeFormat("en-US", {
  weekday: "short", month: "short", day: "numeric", year: "numeric", timeZone: "UTC",
});
const longDate = new Intl.DateTimeFormat("en-US", {
  weekday: "long", month: "long", day: "numeric", year: "numeric", timeZone: "UTC",
});
const clock = new Intl.DateTimeFormat("en-US", {
  hour: "numeric", minute: "2-digit", timeZone: "UTC",
});

// Search the same local day and time shown on the cards. Across a large
// library only the date and minute vary. Reuse each label across recordings
// and queries without keeping a second copy of the events or their clips.
export function createRecordingLabels() {
  const dates = new Map<string, { short: string; long: string }>();
  const times = new Map<string, string>();

  function date(timestamp: string) {
    const key = timestamp.slice(0, 10);
    let label = dates.get(key);
    if (!label) {
      const ms = recordingWallTimeMs(timestamp);
      label = { short: shortDate.format(ms), long: longDate.format(ms) };
      dates.set(key, label);
    }
    return label;
  }

  function time(timestamp: string) {
    const key = timestamp.slice(11, 16);
    let label = times.get(key);
    if (!label) {
      label = clock.format(recordingWallTimeMs(timestamp));
      times.set(key, label);
    }
    return label;
  }

  function timestamp(value: string) {
    return `${date(value).short}, ${time(value)}`;
  }

  function matches(event: DashcamEvent, query: string) {
    return event.city?.toLowerCase().includes(query) ||
      event.id.includes(query) ||
      formatReason(event.reason).toLowerCase().includes(query) ||
      timestamp(event.timestamp).toLowerCase().includes(query) ||
      date(event.timestamp).long.toLowerCase().includes(query);
  }

  return { date, time, timestamp, matches };
}
