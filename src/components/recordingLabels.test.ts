import { describe, expect, it } from "vitest";
import type { DashcamEvent } from "../types";
import { createRecordingLabels } from "./recordingLabels";

const event: DashcamEvent = {
  type: "SavedClips", id: "2026-10-22_00-01-00", timestamp: "2026-10-21T23:59:40-08:00",
  hasThumbnail: false, clips: [], totalDurationSec: 0, reason: "user_interaction_dashcam_honk", city: "Oakland",
};

describe("recording dates and search", () => {
  it("keeps the local calendar and minute through midnight and across recordings", () => {
    const labels = createRecordingLabels();
    expect(labels.timestamp(event.timestamp)).toBe("Wed, Oct 21, 2026, 11:59 PM");
    expect(labels.date(event.timestamp).long).toBe("Wednesday, October 21, 2026");
    expect(labels.timestamp("2026-10-22_00-00-00")).toBe("Thu, Oct 22, 2026, 12:00 AM");
    expect(labels.timestamp("2026-10-22T23:59:15Z")).toBe("Thu, Oct 22, 2026, 11:59 PM");
    expect(labels.time("2026-10-21_12-34-00")).toBe("12:34 PM");
  });

  it("matches the displayed time, both dates, city, recording ID and human-readable reason", () => {
    const labels = createRecordingLabels();
    for (const query of ["wed,", "october 21", "2026, 11:59 pm", "oakland", "2026-10-22_00", "by honk"]) {
      expect(labels.matches(event, query), query).toBe(true);
    }
    expect(labels.matches({ ...event, city: "Richmond" }, "oakland")).toBe(false);
    expect(labels.matches({ ...event, reason: "sentry_aware_object_detection" }, "object detected")).toBe(true);
    expect(labels.matches(event, "october 22")).toBe(false);
  });
});
