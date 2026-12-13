import { recordingWallTimeMs } from "./playback";
// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DashcamEvent } from "./types";
import { fetchEvent, fetchArchiveCatalog, fetchArchiveDay } from "./api";
import { readRecordingCache, writeArchiveCatalog, writeArchiveDay } from "./recordingCache";
import type { ArchiveState } from "./recordingArchive";
import { createPositionSaver, writeEntry } from "./recordingRoute";
import type { ArchiveDayKey, RecordingType } from "./archive";
import { App } from "./App";
import { prepareOpeningChunk } from "./openingChunk";

interface BrowserProps {
  active: boolean;
  events: DashcamEvent[];
  archive: ArchiveState;
  onRefresh: (days: ArchiveDayKey[]) => Promise<void>;
  onLoadDays: (days: ArchiveDayKey[], refresh: boolean) => void;
  onLoadCatalog: (type: RecordingType) => void;
  onSelectEvent: (event: DashcamEvent, list: DashcamEvent[], startTime?: number) => void;
}
interface PlayerProps {
  event: DashcamEvent;
  archiveNotice?: string;
  initialTime: number;
  onBack: () => void;
  onPosition: (event: DashcamEvent, seconds: number) => void;
  onRefresh: (position: () => number, reload: boolean) => void;
  refreshing?: boolean;
  refreshError?: string;
  onNavigate: (direction: -1 | 1) => void;
}
const state = vi.hoisted(() => ({ browser: null as BrowserProps | null, position: 0 }));

vi.mock("./openingChunk", () => ({ prepareOpeningChunk: vi.fn() }));
vi.mock("./recordingCache", () => ({
  readRecordingCache: vi.fn(),
  writeArchiveCatalog: vi.fn(),
  writeArchiveDay: vi.fn(),
}));

vi.mock("./api", () => ({
  fetchEvent: vi.fn(),
  fetchArchiveCatalog: vi.fn(), fetchNewestEvent: vi.fn().mockResolvedValue(undefined), fetchArchivePreview: vi.fn().mockResolvedValue({ catalogs: [], days: [] }),
  fetchArchiveDay: vi.fn(),
}));
vi.mock("./components/EventBrowser", () => ({
  EventBrowser: (props: BrowserProps) => {
    state.browser = props;
    return <div data-testid="browser" data-active={props.active} />;
  },
}));
vi.mock("./components/Player", () => ({
  Player: ({ event, initialTime, archiveNotice, refreshing, refreshError, onBack, onPosition, onRefresh, onNavigate }: PlayerProps) => <div>
    {archiveNotice}
    {refreshing && "Checking Drive"}
    {refreshError && <>{refreshError}<button onClick={() => onRefresh(() => state.position, false)}>Retry recording</button></>}
    <output data-testid="player" data-recording={event.id} data-start={initialTime} />
    <button onClick={onBack}>Player back</button>
    <button onClick={() => onPosition(event, state.position)}>Checkpoint</button>
    <button onClick={() => onRefresh(() => state.position, false)}>Refresh recording</button>
    <button onClick={() => onRefresh(() => state.position, true)}>Reload broken stream</button>
    <button onClick={() => onNavigate(1)}>Next recording</button>
  </div>,
}));

function recording(timestamp: string): DashcamEvent {
  return {
    id: timestamp,
    type: "RecentClips",
    timestamp,
    hasThumbnail: false,
    clips: [{ timestamp, captureTimeMs: recordingWallTimeMs(timestamp), cameras: ["front"], durationSec: 21 * 3600 }],
    totalDurationSec: 21 * 3600,
  };
}
const selected = recording("2026-10-21_00-00-00");

let container: HTMLDivElement;
let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  history.replaceState(null, "", "/");
  state.browser = null;
  state.position = 0;
  vi.mocked(readRecordingCache).mockReset().mockResolvedValue({ catalogs: [], days: [] });
  vi.mocked(writeArchiveCatalog).mockReset().mockResolvedValue();
  vi.mocked(writeArchiveDay).mockReset().mockResolvedValue();
  vi.mocked(fetchEvent).mockReset();
  vi.mocked(prepareOpeningChunk).mockReset();
  vi.mocked(fetchArchiveCatalog).mockReset().mockImplementation(async (type) => ({ type, dates: [] }));
  vi.mocked(fetchArchiveDay).mockReset().mockImplementation(async (day) => ({ ...day, events: [] }));
  // Browser history traversal itself is outside this component's responsibility.
  vi.spyOn(history, "back").mockImplementation(() => {
    history.replaceState(null, "", "/");
    window.dispatchEvent(new HashChangeEvent("hashchange"));
  });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

async function open() {
  await act(async () => root.render(<App />));
}
async function select(event: DashcamEvent, startTime: number | undefined) {
  await act(async () => {
    state.browser!.onSelectEvent(event, [event], startTime);
  });
}
async function click(label: string) {
  const button = [...container.querySelectorAll("button")].find((entry) => entry.textContent === label);
  expect(button, `Expected ${label} button`).toBeDefined();
  await act(async () => button!.click());
}
function playerStart() {
  const player = container.querySelector('[data-testid="player"]');
  expect(player).not.toBeNull();
  return Number(player!.getAttribute("data-start"));
}

describe("calendar playback selection", () => {
  it("bounds history pressure, saves the last rapid seek and discards a late write after navigation", () => {
    vi.useFakeTimers();
    try {
      writeEntry(selected, { fromLibrary: true });
      const replace = vi.spyOn(history, "replaceState");
      const save = createPositionSaver();
      const start = selected.clips[0].captureTimeMs;
      save(selected, 5);
      expect(history.state.captureTimeMs).toBe(start + 5000);
      for (let i = 6; i <= 245; i++) save(selected, i);
      expect(replace.mock.calls.length).toBeLessThan(5);
      vi.advanceTimersByTime(1600);
      expect(history.state.captureTimeMs).toBe(start + 245000);
      for (let i = 246; i <= 254; i++) save(selected, i);
      writeEntry(selected, { fromLibrary: true }, true);
      vi.advanceTimersByTime(2000);
      expect(history.state.captureTimeMs).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it("resumes the capture moment after a reload that regroups Recent, keeping a fresh visit independent", async () => {
    const fragment = recording("2026-10-21_04-00-00");
    const joined = { ...selected, clips: [...selected.clips, ...fragment.clips] };
    vi.mocked(fetchEvent).mockResolvedValueOnce(fragment).mockResolvedValue(joined);
    await open();
    await select(fragment, 31);
    state.position = 98.123;
    await click("Checkpoint");
    const hash = `#/event/${fragment.type}/${fragment.id}`;
    expect(location.hash).toBe(hash);
    await act(async () => root.unmount());
    root = createRoot(container);
    await open();
    expect(playerStart()).toBe(4 * 3600 + 98.123);
    expect(location.hash).toBe(`#/event/${joined.type}/${joined.id}`);
    await click("Player back");
    expect(history.back).toHaveBeenCalledOnce();
    expect(prepareOpeningChunk).not.toHaveBeenCalled();
    await select(joined, undefined);
    expect(prepareOpeningChunk).toHaveBeenCalledExactlyOnceWith(joined);
    expect(playerStart()).toBe(0);
  });

  it("keeps another recording safe from a stale checkpoint and an unrelated history entry", async () => {
    vi.mocked(fetchEvent).mockResolvedValue(selected);
    history.replaceState({ recording: "#/event/SavedClips/" + selected.id, fromLibrary: true,
      captureTimeMs: selected.clips[0].captureTimeMs + 6000 }, "", "#/event/RecentClips/" + selected.id);
    await open();
    expect(playerStart()).toBe(0);
    history.replaceState(null, "", "/");
    state.position = 42;
    await click("Checkpoint");
    expect(history.state).toBeNull();
    expect(location.hash).toBe("");
  });

  it.each(["unchanged", "updated", "unavailable"])("keeps the selected preview playing through a day check (%s)", async (outcome) => {
    const type = selected.type;
    const date = selected.id.slice(0, 10);
    const preview = { type, date, etag: 'W/"archive-1-' + "a".repeat(43) + '"', events: [selected] };
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (source) => ({
      type: source, dates: source === type ? ["2026-10-22", date] : [],
    }));
    await open();
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(fetchArchiveDay).mockImplementationOnce(async (_, { showPreview } = {}) => {
      showPreview!(preview);
      await waiting;
      if (outcome === "unavailable") throw new Error("Offline");
      return outcome === "unchanged" ? preview : { type, date, events: [] };
    });
    await act(async () => { state.browser!.onLoadDays([{ type, date }], false); });
    await select(selected, 18);
    expect(fetchEvent).not.toHaveBeenCalled();
    expect(playerStart()).toBe(18);
    await act(async () => { release(); });
    expect(container.textContent?.includes("Recordings changed for this day")).toBe(outcome === "updated");
    expect(container.textContent?.includes("Couldn’t check for changes")).toBe(outcome === "unavailable");
    expect(playerStart()).toBe(18);
  });

  it.each(["unchanged", "updated", "unavailable"])("opens a direct Recent bookmark during a targeted day check (%s)", async (outcome) => {
    const type = selected.type;
    const date = selected.id.slice(0, 10);
    const saved = { type, date, etag: 'W/"archive-1-' + "a".repeat(43) + '"', events: [selected] };
    history.replaceState(null, "", "/#/event/" + type + "/" + selected.id);
    vi.mocked(readRecordingCache).mockResolvedValue({ catalogs: [{ type, dates: [date] }], days: [saved] });
    let release!: () => void;
    const waiting = new Promise<void>((resolve) => { release = resolve; });
    vi.mocked(fetchArchiveDay).mockImplementation(async () => {
      await waiting;
      if (outcome === "unavailable") throw new Error("Offline");
      return outcome === "unchanged" ? saved : { type, date, events: [{ ...selected, city: "New" }] };
    });
    await open();
    expect(state.browser).toBeNull();
    expect(readRecordingCache).toHaveBeenCalledExactlyOnceWith(undefined, { type, date });
    expect(fetchArchiveCatalog).not.toHaveBeenCalled();
    expect(fetchArchiveDay).toHaveBeenCalledExactlyOnceWith({ type, date }, { previous: saved });
    expect(fetchEvent).not.toHaveBeenCalled();
    expect(playerStart()).toBe(0);
    await act(async () => { release(); });
    expect(container.textContent?.includes("Recordings changed for this day")).toBe(outcome === "updated");
    expect(container.textContent?.includes("Couldn’t check for changes")).toBe(outcome === "unavailable");
    state.position = 27;
    vi.mocked(fetchEvent).mockResolvedValue(selected);
    await click("Refresh recording");
    expect(fetchEvent).toHaveBeenCalledExactlyOnceWith(type, selected.id, true);
    expect(playerStart()).toBe(27);
  });

  it("falls back to a live bookmark when local storage fails", async () => {
    history.replaceState(null, "", "/#/event/RecentClips/" + selected.id);
    vi.mocked(readRecordingCache).mockRejectedValue(new Error("Blocked"));
    vi.mocked(fetchEvent).mockResolvedValue(selected);
    await open();
    expect(fetchEvent).toHaveBeenCalledExactlyOnceWith(selected.type, selected.id, false);
    expect(fetchArchiveDay).not.toHaveBeenCalled();
    expect(playerStart()).toBe(0);
  });

  it("opens a cached day immediately at the selected time, and rechecks it on refresh", async () => {
    const date = selected.id.slice(0, 10);
    vi.mocked(readRecordingCache).mockResolvedValue({
      catalogs: [{ type: selected.type, dates: [date] }],
      days: [{ type: selected.type, date, events: [selected] }],
    });
    vi.mocked(fetchArchiveCatalog).mockRejectedValue(new Error("Offline"));
    vi.mocked(fetchArchiveDay).mockRejectedValue(new Error("Offline"));
    vi.mocked(fetchEvent).mockResolvedValue(selected);
    await open();
    await select(selected, 7350);
    expect(playerStart()).toBe(7350);
    expect(fetchEvent).not.toHaveBeenCalled();
    await click("Refresh recording");
    expect(fetchEvent).toHaveBeenCalledExactlyOnceWith(selected.type, selected.id, true);
  });

  it("ignores malformed recording routes", async () => {
    history.replaceState(null, "", "/#/event/RecentClips/bad/path");
    await open();
    expect(fetchEvent).not.toHaveBeenCalled();
    expect(state.browser!.active).toBe(true);
  });

  it("offers a full reload after a recording-load failure", async () => {
    vi.mocked(fetchEvent).mockRejectedValue(new Error("Recording could not be loaded"));
    await open();
    await select(selected, 20 * 3600);
    const reload = vi.fn();
    vi.stubGlobal("location", { hash: location.hash, reload });
    await click("Reload app");
    expect(reload).toHaveBeenCalledExactlyOnceWith();
  });

  it("retains a late selected time when a recording load fails and the user retries", async () => {
    vi.mocked(fetchEvent).mockRejectedValueOnce(new Error("Drive listing failed")).mockResolvedValueOnce(selected);
    await open();
    await select(selected, 20 * 3600 + 15);
    expect(container.textContent).toContain("Drive listing failed");
    await click("Retry recording");
    expect(fetchEvent).toHaveBeenNthCalledWith(1, selected.type, selected.id, false);
    expect(fetchEvent).toHaveBeenNthCalledWith(2, selected.type, selected.id, true);
    expect(playerStart()).toBe(20 * 3600 + 15);
  });

  it("keeps the chosen wall time when the canonical recording begins earlier", async () => {
    const fragment = recording("2026-10-21_04-00-00");
    const canonical = { ...selected, clips: [...selected.clips, ...fragment.clips] };
    vi.mocked(fetchEvent).mockResolvedValue(canonical);
    await open();
    await select(fragment, 15 * 3600 + 30);
    expect(playerStart()).toBe(19 * 3600 + 30);
    expect(container.querySelector('[data-testid="player"]')!.getAttribute("data-recording")).toBe(canonical.id);
    expect(location.hash).toBe(`#/event/${canonical.type}/${canonical.id}`);
  });

  it("clears a failed calendar selection when the user goes back and directly reopens its route", async () => {
    vi.mocked(fetchEvent).mockRejectedValueOnce(new Error("Drive listing failed")).mockResolvedValueOnce(selected);
    await open();
    await select(selected, 20 * 3600);
    await click("Back to recordings");
    expect(state.browser!.active).toBe(true);
    await act(async () => {
      history.replaceState(null, "", `#/event/${selected.type}/${selected.id}`);
      window.dispatchEvent(new HashChangeEvent("hashchange"));
    });
    expect(playerStart()).toBe(0);
  });

  it("opens a fresh card selection at the beginning after abandoning a failed calendar selection", async () => {
    vi.mocked(fetchEvent).mockRejectedValueOnce(new Error("Drive listing failed")).mockResolvedValueOnce(selected);
    await open();
    await select(selected, 20 * 3600);
    await click("Back to recordings");
    await select(selected, undefined);
    expect(playerStart()).toBe(0);
  });

  it("consumes the selected time after success so refresh starts without an old calendar request", async () => {
    vi.mocked(fetchEvent).mockResolvedValue(selected);
    await open();
    await select(selected, 20 * 3600);
    expect(playerStart()).toBe(20 * 3600);
    await click("Refresh recording");
    expect(playerStart()).toBe(0);
  });

  it("keeps unchanged video mounted and reloads failed or replaced streams", async () => {
    const original = { ...selected, revision: "a".repeat(43) };
    vi.mocked(fetchEvent).mockResolvedValueOnce(original)
      .mockResolvedValueOnce({ ...original })
      .mockResolvedValueOnce({ ...original })
      .mockResolvedValueOnce({ ...original, revision: "b".repeat(43) });
    await open();
    await select(original, 24);
    state.position = 42;
    await click("Refresh recording");
    expect(playerStart()).toBe(24);
    await click("Reload broken stream");
    expect(playerStart()).toBe(42);
    state.position = 75;
    await click("Refresh recording");
    expect(playerStart()).toBe(75);
  });

  it("uses the latest position when a slow refresh completes and ignores it after Back", async () => {
    let finish!: (event: DashcamEvent) => void;
    vi.mocked(fetchEvent).mockResolvedValueOnce(selected)
      .mockImplementation(() => new Promise((resolve) => { finish = resolve; }));
    await open();
    await select(selected, 13);
    await click("Refresh recording");
    expect(playerStart()).toBe(13);
    expect(container.textContent).toContain("Checking Drive");
    state.position = 36;
    await act(async () => finish({ ...selected, city: "Seattle" }));
    expect(playerStart()).toBe(36);
    expect(container.textContent).not.toContain("Checking Drive");
    await click("Refresh recording");
    await click("Player back");
    await act(async () => finish(selected));
    expect(container.querySelector('[data-testid="player"]')).toBeNull();
    expect(location.hash).toBe("");
  });

  it("can refresh a Saved folder while its only camera disappears and returns", async () => {
    const saved: DashcamEvent = { ...selected, type: "SavedClips" };
    const empty = { ...saved, clips: [], totalDurationSec: 0 };
    vi.mocked(fetchEvent).mockResolvedValueOnce(saved).mockResolvedValueOnce(empty).mockResolvedValueOnce(saved);
    await open();
    await select(saved, undefined);
    state.position = 15;
    await click("Refresh recording");
    expect(playerStart()).toBe(0);
    await click("Refresh recording");
    expect(fetchEvent).toHaveBeenCalledTimes(3);
    expect(playerStart()).toBe(0);
  });

  it("keeps the latest playback moment through refresh, retry and regrouping of Recent clips", async () => {
    const fragment = recording("2026-10-21_04-00-00");
    const full = { ...selected, clips: [...selected.clips, ...fragment.clips] };
    vi.mocked(fetchEvent).mockResolvedValueOnce(fragment)
      .mockRejectedValueOnce(new Error("Drive listing failed"))
      .mockResolvedValueOnce(full);
    await open();
    await select(fragment, 15);
    expect(playerStart()).toBe(15);
    state.position = 52.75;
    await click("Refresh recording");
    expect(container.textContent).toContain("Drive listing failed");
    expect(playerStart()).toBe(15);
    await click("Retry recording");
    expect(playerStart()).toBe(4 * 3600 + 52.75);
    expect(location.hash).toBe(`#/event/${full.type}/${full.id}`);
  });
});


it("navigates between repeated-hour recordings in the same order as the browser and timeline", async () => {
  const first = recording("2026-11-01_01-50-00");
  first.clips[0].captureTimeMs = Date.parse("2026-11-01T08:50:00Z");
  const second = recording("2026-11-01_01-20-00");
  second.clips[0].captureTimeMs = Date.parse("2026-11-01T09:20:00Z");
  vi.mocked(fetchArchiveCatalog).mockImplementation(async (type) => ({ type, dates: type === "RecentClips" ? ["2026-11-01"] : [] }));
  vi.mocked(fetchArchiveDay).mockResolvedValue({ type: "RecentClips", date: "2026-11-01", events: [first, second] });
  vi.mocked(fetchEvent).mockImplementation(async (_type, id) => {
    const event = [first, second].find((event) => event.id === id);
    if (!event) throw new Error(`Unknown recording: ${id}`);
    return event;
  });
  await open();
  await act(async () => {
    state.browser!.onSelectEvent(second, [first, second], 0);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(container.querySelector('[data-testid="player"]')!.getAttribute("data-recording")).toBe(second.id);
  await click("Next recording");
  expect(fetchEvent).not.toHaveBeenCalled();
  expect(container.querySelector('[data-testid="player"]')!.getAttribute("data-recording")).toBe(first.id);
});
