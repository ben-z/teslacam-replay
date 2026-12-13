// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { App } from "../App";
import { fetchArchiveCatalog, fetchArchiveDay } from "../api";
import { readRecordingCache, writeArchiveCatalog, writeArchiveDay } from "../recordingCache";
import { RECORDING_TYPES, type ArchiveDay, type SavedArchive } from "../archive";

vi.mock("../api", () => ({ fetchArchiveCatalog: vi.fn(), fetchNewestEvent: vi.fn().mockResolvedValue(undefined), fetchArchivePreview: vi.fn().mockResolvedValue({ catalogs: [], days: [] }), fetchArchiveDay: vi.fn(), fetchEvent: vi.fn(), thumbnailUrl: () => "unused" }));
vi.mock("../recordingCache", () => ({ readRecordingCache: vi.fn(), writeArchiveCatalog: vi.fn(), writeArchiveDay: vi.fn() }));

function day(date: string, city: string): ArchiveDay {
  return { type: "RecentClips", date, events: [{
    id: `${date}_12-00-00`, type: "RecentClips", timestamp: `${date}T12:00:00`, city,
    hasThumbnail: false, totalDurationSec: 60,
    clips: [{ timestamp: `${date}_12-00-00`, captureTimeMs: Date.parse(`${date}T20:00:00Z`), cameras: ["front"], durationSec: 60 }],
  }] };
}
function requestedDays() {
  return vi.mocked(fetchArchiveDay).mock.calls.map(([key]) => key);
}
function saved(): SavedArchive {
  return {
    catalogs: RECORDING_TYPES.map((type) => ({ type, dates: type === "RecentClips" ? ["2026-11-05", "2026-11-04", "2026-10-29", "2026-10-28", "2026-10-22"] : [] })),
    days: [day("2026-11-05", "Old latest"), day("2026-11-04", "Cached"), day("2026-10-29", "Cached")],
  };
}
function deferred<T>() {
  let resolve!: (result: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
let root: Root;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  history.replaceState(null, "", "/");
  vi.mocked(readRecordingCache).mockReset().mockResolvedValue(saved());
  vi.mocked(writeArchiveCatalog).mockReset().mockResolvedValue();
  vi.mocked(writeArchiveDay).mockReset().mockResolvedValue();
  vi.mocked(fetchArchiveCatalog).mockReset().mockImplementation(async (type) => saved().catalogs.find((entry) => entry.type === type)!);
  vi.mocked(fetchArchiveDay).mockReset().mockImplementation(async ({ date }) => day(date, "Fresh"));
  Object.defineProperty(Element.prototype, "scrollTo", { configurable: true, value: vi.fn() });
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  Reflect.deleteProperty(Element.prototype, "scrollTo");
  vi.restoreAllMocks();
});
async function openTimeline() {
  await act(async () => root.render(<App />));
  await click("Timeline");
}
async function click(text: string) {
  const button = [...container.querySelectorAll("button")].find((button) => button.textContent === text);
  expect(button, `Missing ${text}`).toBeDefined();
  await act(async () => button!.click());
}
function earlier() {
  return [...container.querySelectorAll("button")].find((button) => button.textContent === "Earlier 7 days");
}

describe("timeline requests remain independent", () => {
  it("only signals scans that affect the selected source, day or week", async () => {
    const head = deferred<ArchiveDay>();
    vi.mocked(fetchArchiveDay).mockImplementation(({ date }) =>
      date === "2026-11-05" ? head.promise : Promise.resolve(day(date, "Older")));
    await act(async () => root.render(<App />));
    const indicator = () => container.querySelector(".browse-progress")?.textContent;
    expect(indicator()).toContain("Recent");
    await click("Saved");
    expect(indicator()).toBeUndefined();
    expect(container.querySelector(".browse-header")?.getAttribute("data-loading")).toBe("false");
    await click("Recent");
    expect(indicator()).toContain("Recent");
    await chooseDay("Wednesday, November 4, 2026");
    expect(indicator()).toBeUndefined();
    await click("Timeline");
    expect(indicator()).toBeUndefined();
    await act(async () => head.resolve(day("2026-11-05", "Newer")));
    expect(container.textContent).not.toContain("Newer");
  });

  it("counts calendar dates once across sources and separates overnight checks from updates", async () => {
    const head = deferred<ArchiveDay>();
    const within = deferred<ArchiveDay>();
    const savedDay = deferred<ArchiveDay>();
    const boundary = deferred<ArchiveDay>();
    const dates = ["2026-11-05", "2026-11-04", "2026-10-29"];
    vi.mocked(readRecordingCache).mockResolvedValue({ catalogs: [], days: [] });
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (type) => ({ type,
      dates: type === "RecentClips" ? dates : type === "SavedClips" ? [dates[1]] : [],
    }));
    vi.mocked(fetchArchiveDay).mockImplementation(({ type, date }) => {
      if (type === "SavedClips") return savedDay.promise;
      return date === dates[0] ? head.promise : date === dates[1] ? within.promise : boundary.promise;
    });
    await openTimeline();
    const progress = () => container.querySelector(".browse-progress")?.textContent;
    expect(progress()).toContain("Loading 2 dates…");
    expect(container.textContent).not.toContain("No loaded video");
    await act(async () => head.resolve(day(dates[0], "First")));
    expect(progress()).toContain("Loading 1 date…");
    expect(container.querySelector(".timeline-recordings")).not.toBeNull();
    await act(async () => savedDay.resolve({ type: "SavedClips", date: dates[1], events: [] }));
    expect(progress()).toContain("Loading 1 date…");
    await act(async () => within.resolve(day(dates[1], "Second")));
    expect(progress()).toContain("Checking overnight clips…");
    await act(async () => boundary.resolve(day(dates[2], "Outside")));
    expect(progress()).toBeUndefined();
    expect(container.textContent).toContain("Approximate recording coverage");

    const checking = deferred<ArchiveDay>();
    vi.mocked(fetchArchiveDay).mockImplementation(async ({ type, date }) =>
      type === "SavedClips" ? checking.promise : day(date, "Updated"));
    await click("Refresh");
    expect(progress()).toContain("Checking 1 date…");
    expect(container.querySelector(".timeline-loading")).toBeNull();
    await act(async () => checking.resolve({ type: "SavedClips", date: dates[1], events: [] }));
    expect(progress()).toBeUndefined();
  });

  it("leaves loaded days playable and retries an incomplete week without a permanent spinner", async () => {
    vi.mocked(readRecordingCache).mockResolvedValue({ catalogs: [], days: [] });
    vi.mocked(fetchArchiveDay).mockImplementation(async ({ date }) => {
      if (date === "2026-11-04") throw new Error("Network error");
      return day(date, "Loaded");
    });
    await openTimeline();
    expect(container.querySelector(".timeline-loading")?.textContent).toContain("Some dates need a retry.");
    expect(container.querySelector(".browse-busy")).toBeNull();
    expect(container.querySelector(".timeline-recordings")).not.toBeNull();
    vi.mocked(fetchArchiveDay).mockImplementation(async ({ date }) => day(date, "Retried"));
    await click("Retry Recent 2026-11-04");
    expect(container.querySelector(".timeline-loading")).toBeNull();
    expect(container.querySelectorAll(".timeline-day")).toHaveLength(2);
  });

  it("mounts a dense day's keyboard links on expansion and leaves them usable after paging", async () => {
    const latest = day("2026-11-05", "Dense");
    const first = latest.events[0];
    latest.events = Array.from({ length: 16 }, (_, i) => {
      const id = latest.date + "_12-" + String(i).padStart(2, "0") + "-00";
      return {
        ...first, id,
        clips: [{ ...first.clips[0], timestamp: id, captureTimeMs: first.clips[0].captureTimeMs + i * 60_000 }],
      };
    });
    vi.mocked(fetchArchiveDay).mockImplementation(async ({ date }) => date === latest.date ? latest : day(date, "Other"));
    await openTimeline();
    const details = container.querySelector<HTMLDetailsElement>(".timeline-recordings")!;
    expect(details.querySelector("summary")?.textContent).toContain("16 recordings");
    expect(details.querySelectorAll(".timeline-session-button")).toHaveLength(0);
    await act(async () => {
      details.open = true;
      details.dispatchEvent(new Event("toggle"));
    });
    expect(details.querySelectorAll(".timeline-session-button")).toHaveLength(16);
    await click("Earlier 7 days");
    expect(details.isConnected).toBe(true);
    expect(details.open).toBe(true);
    expect(details.querySelectorAll(".timeline-session-button")).toHaveLength(16);
  });

  it("opens the preceding week while the newest day and IndexedDB writes are held", async () => {
    const head = deferred<ArchiveDay>();
    const write = deferred<void>();
    vi.mocked(writeArchiveDay).mockReturnValue(write.promise);
    vi.mocked(fetchArchiveDay).mockImplementation(async ({ date }) => date === "2026-11-05" ? head.promise : day(date, "Older"));
    await openTimeline();
    expect(container.querySelector(".recent-scan-status")!.textContent).toContain("Archive days loaded for this range.");
    expect(earlier()!.hasAttribute("aria-disabled")).toBe(false);
    await click("Earlier 7 days");
    expect(requestedDays()).toContainEqual({ type: "RecentClips", date: "2026-10-28" });
    expect(requestedDays()).toContainEqual({ type: "RecentClips", date: "2026-10-22" });
    expect(container.querySelector(".recent-scan-status")!.textContent).toContain("2026-10-23–2026-11-05");
    expect(container.querySelector(".recent-scan-status")!.textContent).toContain("Archive days loaded for this range.");
    // The head remains unresolved and all writes remain uncommitted.
    expect(earlier()!.hasAttribute("aria-disabled")).toBe(false);
    await act(async () => head.resolve(day("2026-11-05", "Updated latest")));
    await click("Recordings (5)");
    expect(container.textContent).toContain("Updated latest");
    expect(container.textContent).toContain("Older");
    await act(async () => write.resolve());
  });

  it("keeps the cached week visible and older navigation available when a new head day is missing", async () => {
    const head = deferred<ArchiveDay>();
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (type) => ({ type, dates: type === "RecentClips"
      ? ["2026-11-06", ...saved().catalogs.find((entry) => entry.type === type)!.dates] : [] }));
    vi.mocked(fetchArchiveDay).mockImplementation(async ({ date }) => date === "2026-11-06" ? head.promise : day(date, "Older"));
    await openTimeline();
    expect(container.querySelector(".timeline-loading")!.textContent).toContain("Loading 1 date…");
    expect(container.querySelector(".timeline-day-label-date")!.textContent).toBe("Nov 5");
    expect(earlier()!.hasAttribute("aria-disabled")).toBe(false);
    await click("Earlier 7 days");
    expect(requestedDays()).toContainEqual({ type: "RecentClips", date: "2026-10-28" });
    expect(requestedDays()).toContainEqual({ type: "RecentClips", date: "2026-10-22" });
    expect(container.textContent).toContain("5 recordings loaded");
    await act(async () => head.resolve(day("2026-11-06", "New head")));
    expect(container.textContent).toContain("6 recordings loaded");
  });

  it("loads newest cards after a failed catalog is retried in the recording list", async () => {
    vi.mocked(readRecordingCache).mockResolvedValue({ catalogs: [], days: [] });
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (type) => {
      if (type === "RecentClips") throw new Error("Dates unavailable");
      return { type, dates: [] };
    });
    await act(async () => root.render(<App />));
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (type) => saved().catalogs.find((entry) => entry.type === type)!);
    await click("Retry Recent dates");
    expect(container.textContent).toContain("Recordings (1)");
    expect(requestedDays()).toContainEqual({ type: "RecentClips", date: "2026-11-05" });
  });

  it("loads a newly discovered latest day after Refresh in the recording list", async () => {
    await act(async () => root.render(<App />));
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (type) => ({ type, dates: type === "RecentClips"
      ? ["2026-11-06", ...saved().catalogs.find((entry) => entry.type === type)!.dates] : [] }));
    await click("Refresh");
    expect(requestedDays()).toContainEqual({ type: "RecentClips", date: "2026-11-06" });
    expect(container.textContent).toContain("Recordings (4)");
  });

  it("keeps older navigation working after a failed update to a cached day", async () => {
    vi.mocked(fetchArchiveDay).mockImplementation(async ({ date }) => {
      if (date === "2026-11-05") throw new Error("Newest day unavailable");
      return day(date, "Older");
    });
    await openTimeline();
    expect(container.querySelector('[role="alert"]')!.textContent).toContain("Previously loaded recordings are still shown.");
    expect(container.querySelector(".recent-scan-status")!.textContent).toContain("Archive days loaded for this range.");
    await click("Earlier 7 days");
    expect(requestedDays()).toContainEqual({ type: "RecentClips", date: "2026-10-28" });
    expect(container.textContent).toContain("5 recordings loaded");
  });

  it("loads an in-range backfill without replaying already loaded days", async () => {
    vi.mocked(fetchArchiveCatalog).mockImplementation(async (type) => ({ type, dates: type === "RecentClips"
      ? ["2026-11-05", "2026-11-04", "2026-10-31", "2026-10-29", "2026-10-28", "2026-10-22"] : [] }));
    await openTimeline();
    expect(requestedDays()).toContainEqual({ type: "RecentClips", date: "2026-10-31" });
    expect(requestedDays()).not.toContainEqual({ type: "RecentClips", date: "2026-11-04" });
    expect(requestedDays()).not.toContainEqual({ type: "RecentClips", date: "2026-10-29" });
    expect(container.textContent).toContain("4 recordings loaded");
  });

  it("refreshes the visible week and preserves loaded history outside it", async () => {
    const cache = saved();
    cache.days.push(day("2026-10-22", "Older saved history"));
    vi.mocked(readRecordingCache).mockResolvedValue(cache);
    await openTimeline();
    vi.mocked(fetchArchiveDay).mockClear();
    const button = container.querySelector<HTMLButtonElement>('[title="Refresh recordings"]')!;
    await act(async () => button.click());
    expect(requestedDays().map((key) => key.date).sort()).toEqual(["2026-10-29", "2026-11-04", "2026-11-05"]);
    await click("Recordings (4)");
    expect(container.textContent).toContain("Older saved history");
  });
});

async function chooseDay(label: string) {
  const controls = container.querySelector<HTMLButtonElement>(".archive-picker-trigger")!;
  await act(async () => controls.click());
  const day = container.querySelector<HTMLButtonElement>(`.archive-picker-month button[aria-label="${label}"]`);
  expect(day, label).not.toBeNull();
  await act(async () => day!.click());
}

describe("jump to an archive date", () => {
  it("opens only the selected older folder, independently of a pending latest day", async () => {
    const head = deferred<ArchiveDay>();
    vi.mocked(fetchArchiveDay).mockImplementation(async ({ date }) =>
      date === "2026-11-05" ? head.promise : day(date, "Selected recording"));
    await act(async () => root.render(<App />));
    await click("All dates");
    expect(container.querySelector(".archive-picker-month [aria-label='Tuesday, November 3, 2026']")!.hasAttribute("disabled")).toBe(true);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Previous available month"]')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Thursday, October 22, 2026"]')!.click());
    expect(document.activeElement).toBe(container.querySelector(".archive-picker-trigger"));
    expect(container.querySelectorAll(".browse-card")).toHaveLength(1);
    expect(container.textContent).toContain("Selected recording");
    expect(container.textContent).not.toContain("Load more recordings");
    expect(requestedDays().map((key) => key.date)).toEqual(["2026-11-05", "2026-10-22"]);
    await act(async () => head.resolve(day("2026-11-05", "Fresh head")));
    expect(container.textContent).not.toContain("Fresh head");
    await act(async () => container.querySelector<HTMLButtonElement>(".browse-reset-day")!.click());
    expect(container.textContent).toContain("Fresh head");
    expect(container.querySelectorAll(".browse-card")).toHaveLength(4);
  });

  it("navigates only available dates by keyboard, restores focus and refreshes a cached selection", async () => {
    await act(async () => root.render(<App />));
    await click("All dates");
    function key(key: string) {
      document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true }));
    }
    await act(async () => key("ArrowLeft"));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Wednesday, November 4, 2026");
    await act(async () => key("ArrowLeft"));
    expect(document.activeElement?.getAttribute("aria-label")).toBe("Thursday, October 29, 2026");
    await act(async () => key("Escape"));
    expect(document.activeElement).toBe(container.querySelector(".archive-picker-trigger"));
    vi.mocked(fetchArchiveDay).mockClear();
    await chooseDay("Wednesday, November 4, 2026");
    expect(fetchArchiveDay).not.toHaveBeenCalled();
    expect(container.querySelectorAll(".browse-card")).toHaveLength(1);
    await click("Refresh");
    expect(fetchArchiveDay).toHaveBeenCalledExactlyOnceWith({ type: "RecentClips", date: "2026-11-04" }, {});
  });

  it("opens the selected week without scanning newer history", async () => {
    await act(async () => root.render(<App />));
    await chooseDay("Wednesday, November 4, 2026");
    vi.mocked(fetchArchiveDay).mockClear();
    await click("Timeline");
    expect(container.querySelector(".recent-scan-status")!.textContent).toContain("2026-10-29–2026-11-04");
    expect(container.querySelector(".timeline-day-label-date")!.textContent).toBe("Nov 4");
    expect(requestedDays()).toEqual([{ type: "RecentClips", date: "2026-10-28" }]);
  });

  it("returns to the latest week after clearing the selected library date", async () => {
    await act(async () => root.render(<App />));
    await chooseDay("Wednesday, November 4, 2026");
    await click("Timeline");
    await act(async () => container.querySelector<HTMLButtonElement>(".browse-view-btn")!.click());
    await act(async () => container.querySelector<HTMLButtonElement>(".browse-reset-day")!.click());
    await click("Timeline");
    expect(container.querySelector(".recent-scan-status")!.textContent).toContain("2026-10-30–2026-11-05");
  });
});
