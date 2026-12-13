// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fetchTelemetry } from "./api";
import type { DashcamEvent } from "./types";
import { useTelemetry } from "./useTelemetry";

vi.mock("./api", () => ({ fetchTelemetry: vi.fn() }));

const event: DashcamEvent = {
  type: "SavedClips", id: "2026-11-01_01-00-00", timestamp: "2026-11-01T01:00:00",
  hasThumbnail: false, totalDurationSec: 120,
  clips: [0, 1].map((i) => ({
    timestamp: `2026-11-01_01-0${i}-00`, captureTimeMs: Date.UTC(2026, 10, 1, 8, i),
    durationSec: 60, cameras: ["front"],
  })),
};

describe("on-demand driving data", () => {
  let root: Root;
  let state: ReturnType<typeof useTelemetry>;
  function Panel({ index }: { index: number }) {
    state = useTelemetry(event, index, index * 60, [0, 60, 120]);
    return null;
  }
  const show = async (index: number) => act(async () => root.render(<Panel index={index} />));

  beforeEach(() => {
    vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
    vi.mocked(fetchTelemetry).mockReset();
    root = createRoot(document.createElement("div"));
  });

  afterEach(() => {
    act(() => root.unmount());
    vi.unstubAllGlobals();
  });

  it("cancels superseded requests and ignores responses that arrive after cancellation", async () => {
    let resolve!: (data: null) => void;
    vi.mocked(fetchTelemetry).mockReturnValueOnce(new Promise((done) => { resolve = done; }))
      .mockReturnValueOnce(new Promise(() => {}));
    await show(-1);
    expect(fetchTelemetry).not.toHaveBeenCalled();
    await show(0);
    const first = vi.mocked(fetchTelemetry).mock.calls[0][3]!;
    expect(first.aborted).toBe(false);
    await show(1);
    expect(first.aborted).toBe(true);
    await act(async () => resolve(null));
    expect(state.loading).toBe(true);
    await show(-1);
    expect(vi.mocked(fetchTelemetry).mock.calls[1][3]!.aborted).toBe(true);
    expect(state.loading).toBe(false);
  });

  it("retries errors on reopening and retains the successful result across toggles", async () => {
    vi.mocked(fetchTelemetry).mockRejectedValueOnce(new Error("Interrupted")).mockResolvedValue(null);
    await show(0);
    expect(state.error).toBe("Interrupted");
    await show(-1);
    await show(0);
    expect(state.available).toBe(false);
    await show(-1);
    await show(0);
    expect(state.error).toBeNull();
    expect(state.available).toBe(false);
    expect(fetchTelemetry).toHaveBeenCalledTimes(2);
  });
});
