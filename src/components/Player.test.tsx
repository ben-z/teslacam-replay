// @vitest-environment jsdom
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GRID_PREVIEW_PATH, type DashcamEvent } from "../types";
import Hls from "hls.js/light";
import { Player } from "./Player";
import { recordingWallTimeMs } from "../playback";

interface HlsDouble {
  url: string;
  config: { progressive?: boolean; maxBufferLength: number; maxBufferSize?: number; xhrSetup?: (xhr: XMLHttpRequest, url: string) => void };
  fragmentLoaded: (ms?: number) => void;
  destroyed: boolean;
  video: HTMLVideoElement | null;
  queuedFailure: () => () => void;
  buffered: () => void;
  complete: (duration: number) => void;
}

const { instances, runtime } = vi.hoisted(() => ({ instances: [] as HlsDouble[], runtime: { native: false } }));

vi.mock("hls.js/light", () => ({
  default: class {
    static isSupported = () => !runtime.native;
    static DefaultConfig = { maxBufferSize: 60_000_000 };
    static Events = {
      ERROR: "error", LEVEL_LOADED: "levelLoaded",
      FRAG_LOADED: "fragLoaded", FRAG_BUFFERED: "fragBuffered",
    };
    url = "";
    destroyed = false;
    video: HTMLVideoElement | null = null;
    latestLevelDetails: { url: string; live: boolean; totalduration: number } | null = null;
    handlers = new Map<string, Set<(event: string, data: unknown) => void>>();
    constructor(public config: HlsDouble["config"]) { instances.push(this); }
    loadSource(url: string) { this.url = new URL(url, location.href).href; }
    attachMedia(video: HTMLVideoElement) {
      this.video = video;
      Object.defineProperty(video, "currentSrc", { configurable: true, get: () => this.url });
    }
    on(event: string, callback: (event: string, data: unknown) => void) {
      if (!this.handlers.has(event)) this.handlers.set(event, new Set());
      this.handlers.get(event)!.add(callback);
    }
    off(event: string, callback: (event: string, data: unknown) => void) { this.handlers.get(event)?.delete(callback); }
    fragmentLoaded(ms = 1) {
      const frag = { duration: 1, stats: { loading: { first: 2000, end: 2000 + ms } } };
      for (const callback of this.handlers.get("fragLoaded") ?? []) callback("fragLoaded", { frag });
    }
    destroy() {
      this.destroyed = true;
      this.handlers.clear();
    }
    queuedFailure() {
      const callbacks = Array.from(this.handlers.get("error") ?? []);
      return () => callbacks.forEach((callback) => callback("error", { fatal: true }));
    }
    buffered() {
      for (const callback of this.handlers.get("fragBuffered") ?? []) callback("fragBuffered", { frag: { baseurl: this.url } });
    }
    complete(duration: number) {
      this.latestLevelDetails = { url: this.url, live: false, totalduration: duration };
      for (const callback of this.handlers.get("levelLoaded") ?? []) callback("levelLoaded", { details: this.latestLevelDetails });
    }
  },
}));

function recording(timestamps: string[], cameras: string[]): DashcamEvent {
  return {
    id: timestamps[0], type: "RecentClips", timestamp: timestamps[0], hasThumbnail: false,
    clips: timestamps.map((timestamp) => ({ timestamp, captureTimeMs: recordingWallTimeMs(timestamp), cameras, durationSec: 60 })),
    totalDurationSec: timestamps.length * 60,
  };
}

let container: HTMLDivElement;
let root: Root;

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  instances.length = 0;
  runtime.native = false;
  vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
  vi.spyOn(HTMLMediaElement.prototype, "play").mockResolvedValue(undefined);
  container = document.createElement("div");
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  vi.useRealTimers();
  container.remove();
  sessionStorage.removeItem("teslacam-grid-quality");
  vi.restoreAllMocks();
});

async function open(event: DashcamEvent, initialTime: number) {
  await act(async () => root.render(<Player engine={Hls} event={event} initialTime={initialTime} onBack={() => {}} onRefresh={() => {}} />));
}

function position() {
  return Number(container.querySelector('[aria-label="Recording position"]')!.getAttribute("aria-valuenow"));
}

describe("opening at a selected recording time", () => {
  it.each(["loaded", "pending", "unavailable", "seek", "camera error", "first frame"])(
    "only shows the opening thumbnail while waiting for the selected recording (%s)", async (scenario) => {
      const event = recording(["2026-10-21_20-00-00"], ["front"]);
      const image = new Image();
      Object.defineProperties(image, {
        complete: { value: scenario !== "pending" && scenario !== "seek" },
        naturalWidth: { value: 1920 }, naturalHeight: { value: 1080 },
      });
      const drawImage = vi.fn();
      if (scenario === "unavailable") drawImage.mockImplementation(() => { throw new Error("discarded"); });
      vi.spyOn(HTMLCanvasElement.prototype, "getContext").mockReturnValue({ drawImage } as unknown as CanvasRenderingContext2D);
      await act(async () => root.render(<Player engine={Hls} event={event} cardImage={new WeakRef(image)}
        initialTime={0} onBack={() => {}} onRefresh={() => {}} />));
      const canvas = () => container.querySelector<HTMLCanvasElement>(".player-opening-image canvas");
      if (scenario === "seek") {
        await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" })); });
        image.dispatchEvent(new Event("load"));
        expect(drawImage).not.toHaveBeenCalled();
        expect(canvas()).toBeNull();
        return;
      }
      if (scenario === "pending") {
        expect(canvas()?.hidden).toBe(true);
        image.dispatchEvent(new Event("load"));
      }
      expect(drawImage).toHaveBeenCalledExactlyOnceWith(image, 0, 0, 640, 360);
      expect(canvas()?.hidden).toBe(scenario === "unavailable");
      if (scenario === "camera error") {
        await act(async () => instances[0].queuedFailure()());
        expect(canvas()).toBeNull();
      } else if (scenario === "first frame") {
        const stream = instances[0];
        Object.defineProperty(stream.video!, "readyState", { configurable: true, value: 2 });
        await act(async () => {
          stream.complete(60);
          stream.video!.dispatchEvent(new Event("loadeddata"));
        });
        expect(canvas()).toBeNull();
        await act(async () => { stream.video!.dispatchEvent(new Event("waiting")); });
        expect(canvas()).toBeNull();
      }
    },
  );

  it.each(["early", "buffered first", "pause", "audible"])("handles Play during initial decoding (%s)", async (scenario) => {
    await open(recording(["2026-10-21_20-00-00"], ["front"]), 0);
    const hls = instances[0];
    const video = hls.video!;
    Object.defineProperty(video, "readyState", { configurable: true, value: 1 });
    await act(async () => hls.complete(60));
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    play.mockImplementation(async () => {
      Object.defineProperty(video, "paused", { configurable: true, value: false });
    });
    if (scenario === "buffered first") await act(async () => hls.buffered());
    if (scenario === "audible") video.muted = false;
    const button = container.querySelector<HTMLButtonElement>('[aria-label="Play"]')!;
    await act(async () => button.click());
    expect(play).toHaveBeenCalledTimes(scenario === "audible" ? 1 : 0);
    expect(button.getAttribute("aria-label")).toBe("Pause");
    if (scenario === "pause") await act(async () => button.click());
    await act(async () => hls.buffered());
    expect(play).toHaveBeenCalledTimes(scenario === "audible" ? 1 : 0);
    Object.defineProperty(video, "readyState", { configurable: true, value: 4 });
    await act(async () => {
      video.dispatchEvent(new Event("loadeddata"));
      video.dispatchEvent(new Event("canplay"));
    });
    expect(play).toHaveBeenCalledTimes(scenario === "pause" ? 0 : 1);
  });

  it("ignores a cancelled play request after pausing and resuming the same source", async () => {
    await open(recording(["2026-10-21_20-00-00"], ["front"]), 1);
    Object.defineProperty(instances[0].video!, "readyState", { configurable: true, value: 4 });
    await act(async () => instances[0].buffered());
    let cancel!: () => void;
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    play.mockImplementationOnce(() => new Promise<void>((_, reject) => {
      cancel = () => reject(new DOMException("Interrupted", "AbortError"));
    }));
    const button = container.querySelector<HTMLButtonElement>('[aria-label="Play"]')!;
    for (let i = 0; i < 3; i++) await act(async () => button.click());
    expect(play).toHaveBeenCalledTimes(2);
    await act(async () => cancel());
    expect(button.getAttribute("aria-label")).toBe("Pause");
    expect(container.textContent).not.toContain("Playback could not start");

    await act(async () => button.click());
    play.mockRejectedValueOnce(new Error("Decoder unavailable"));
    await act(async () => button.click());
    expect(button.getAttribute("aria-label")).toBe("Play");
    expect(container.textContent).toContain("Decoder unavailable");
  });

  it("switches the grid without changing the moment and restores standard video in Focus", async () => {
    await open(recording(["2026-10-21_20-00-00"], ["front", "back"]), 12.5);
    const toggle = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "f" })); });
    await toggle();
    const quality = () => container.querySelector<HTMLSelectElement>('[aria-label="Grid quality"]')!;
    const change = async (value: string) => act(async () => {
      quality().value = value;
      quality().dispatchEvent(new Event("change", { bubbles: true }));
    });
    const active = () => instances.filter((entry) => !entry.destroyed);
    expect(quality().value).toBe("auto");
    expect(active().every((entry) => !entry.url.includes(`/${GRID_PREVIEW_PATH}/`))).toBe(true);
    const original = active();
    await change("preview");
    expect(original.every((entry) => entry.destroyed)).toBe(true);
    expect(active()).toHaveLength(2);
    for (const hls of active()) {
      expect(hls.url).toContain("/grid-v2/stream.m3u8");
      expect(hls.video!.currentTime).toBe(12.5);
    }
    await toggle();
    expect(quality()).toBeNull();
    expect(active()).toHaveLength(1);
    expect(active()[0].url).toContain("/front/stream.m3u8");
    await toggle();
    expect(quality().value).toBe("preview");
    await act(async () => active()[0].queuedFailure()());
    expect(container.querySelector(".player-video-error")).not.toBeNull();
    await change("standard");
    expect(container.querySelector(".player-video-error")).toBeNull();
    expect(active()).toHaveLength(2);
    expect(active().every((hls) => !hls.url.includes(`/${GRID_PREVIEW_PATH}/`))).toBe(true);
    expect(position()).toBeCloseTo(12.5);
  });

  it.each([
    { samples: [530, 510], count: 6, rate: 1, saver: true },
    { samples: [700, 20], count: 6, rate: 1, saver: false },
    { samples: [650], count: 4, rate: 2, saver: false },
    { samples: [540, 190, 390], count: 6, rate: 1, saver: true },
    { samples: [540, 190, 390], count: 4, rate: 1, saver: false },
    { samples: [800, 700, 100, 100], count: 6, rate: 1, saver: false },
    { samples: [700, 700], count: 2, rate: 1, saver: false },
    { samples: [300, 300], count: 4, rate: 2, saver: true },
    { samples: [700, 700], count: 6, rate: 2, saver: false, manual: true },
  ])("uses two recent Focus transfers to pick the initial Grid quality ($samples, $count cameras, $rate×, manual=$manual)",
    async ({ samples, count, rate, saver, manual }) => {
      const cameras = ["front", "back", "left_repeater", "right_repeater", "left_pillar", "right_pillar"];
      if (manual) sessionStorage.setItem("teslacam-grid-quality", "standard");
      await open(recording(["2026-10-21_20-00-00"], cameras.slice(0, count)), 7);
      const speed = container.querySelector<HTMLSelectElement>('[aria-label="Playback speed"]')!;
      await act(async () => { speed.value = String(rate); speed.dispatchEvent(new Event("change", { bubbles: true })); });
      for (const ms of samples) instances[0].fragmentLoaded(ms);
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "f" })); });
      const active = instances.filter((entry) => !entry.destroyed);
      expect(active).toHaveLength(count);
      expect(active.every((entry) => entry.url.includes(`/${GRID_PREVIEW_PATH}/`) === saver)).toBe(true);
      expect(position()).toBe(7);
      expect(sessionStorage.getItem("teslacam-grid-quality")).toBe(manual ? "standard" : null);
    });

  it.each([
    { transfer: 280, rate: 2, small: true },
    { transfer: 280, rate: 2, small: true, playing: true },
    { transfer: 280, rate: 2, small: true, failure: true },
    { transfer: 280, rate: 2, small: false, standard: true },
    { transfer: 210, rate: 2, small: false },
    { transfer: 280, rate: 1.5, small: false },
    { transfer: 280, rate: 1, small: false },
    { transfer: 520, initial: 0.5, rate: 1, small: true },
    { transfer: 520, initial: 0.5, rate: 0.5, small: false },
  ])("checks the new speed in Grid %j",
    async ({ transfer, rate, initial, small, playing, standard, failure }) => {
      if (standard) sessionStorage.setItem("teslacam-grid-quality", "standard");
      await open(recording(["2026-10-21_20-00-00"], ["front", "back", "left_repeater", "right_repeater"]), 7);
      const active = () => instances.filter((entry) => !entry.destroyed);
      const speed = container.querySelector<HTMLSelectElement>('[aria-label="Playback speed"]')!;
      const chooseRate = (value: number) => act(async () => {
        speed.value = String(value);
        speed.dispatchEvent(new Event("change", { bubbles: true }));
      });
      if (initial) await chooseRate(initial);
      const toggleView = () => act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "f" })); });
      const expectQuality = (preview: boolean) => {
        expect(active()).toHaveLength(4);
        for (const { url } of active()) expect(url.includes(`/${GRID_PREVIEW_PATH}/`)).toBe(preview);
      };
      for (let i = 0; i < 2; i++) active()[0].fragmentLoaded(transfer);
      await toggleView();
      const play = container.querySelector<HTMLButtonElement>('[aria-label="Play"]')!;
      const ready = (hls: HlsDouble) => {
        Object.defineProperties(hls.video!, {
          readyState: { configurable: true, value: 4 },
          buffered: { configurable: true, value: { length: 1, start: () => 0, end: () => 60 } },
        });
        hls.complete(60);
        hls.buffered();
      };
      await act(async () => active().forEach(ready));
      expectQuality(false);
      if (playing) {
        await act(async () => play.click());
        for (const { video } of active()) {
          Object.defineProperty(video!, "paused", { configurable: true, value: false });
          video!.currentTime = 7.5;
          await act(async () => { video!.dispatchEvent(new Event("canplay")); });
        }
      }
      await chooseRate(rate);
      if (!playing) {
        expectQuality(false);
        await act(async () => play.click());
      }
      expectQuality(small);
      expect(position()).toBe(playing ? 7.5 : 7);
      expect(play.ariaLabel).toBe("Pause");
      if (failure) {
        await act(async () => active()[0].queuedFailure()());
        expectQuality(false);
        await act(async () => play.click());
        await toggleView();
        for (let i = 0; i < 2; i++) active()[0].fragmentLoaded(transfer);
        await toggleView();
        await act(async () => play.click());
        expectQuality(false);
      } else if (small && !playing) {
        const calls = vi.mocked(HTMLMediaElement.prototype.play);
        expect(calls).not.toHaveBeenCalled();
        await act(async () => active().slice(0, 3).forEach(ready));
        expect(calls).not.toHaveBeenCalled();
        await act(async () => ready(active()[3]));
        expect(calls).toHaveBeenCalledTimes(4);
      }
      expect(sessionStorage.getItem("teslacam-grid-quality")).toBe(standard ? "standard" : null);
    });

  it("identifies the repeated hour even when a recording stays within one offset", async () => {
    const event = recording(["2026-11-01_01-01-34"], ["front"]);
    event.clips[0].captureTimeMs = Date.parse("2026-11-01T09:01:34Z");
    await open(event, 0);
    expect(container.querySelector(".player-wall-clock")!.textContent).toContain("UTC−08:00");
  });

  it("loads only the selected source file when opening late in a long recording", async () => {
    const event = recording([
      "2026-10-21_00-00-00", "2026-10-21_20-00-00", "2026-10-21_20-01-00",
    ], ["front", "back"]);
    await open(event, 20 * 3600 + 20);
    expect(position()).toBe(20 * 3600 + 20);
    expect(instances).toHaveLength(1);
    expect(instances[0].url).toContain("/2026-10-21_20-00-00/front/stream.m3u8");
    expect(new URL(instances[0].url).searchParams.get("start")).toBe("20");
    expect(instances[0].video!.currentTime).toBe(20);
    expect(instances.some((source) => source.url.includes("/2026-10-21_00-00-00/front/"))).toBe(false);
  });

  it.each([{ cameras: ["front"] }, { cameras: ["front", "back"] }])("corrects an initial seek beyond the final focused camera with $cameras", async ({ cameras }) => {
    await open(recording(["2026-10-21_20-00-00"], cameras), 55);
    expect(position()).toBe(55);
    expect(instances).toHaveLength(1);
    await act(async () => instances[0].complete(43));
    expect(position()).toBe(43);
    expect(instances[0].video!.currentTime).toBe(43);
    expect(container.querySelector('.player-time')!.textContent).toContain(cameras.length === 1 ? "0:43 / 0:43" : "0:43 / ~1:00");
    expect(instances).toHaveLength(1);
  });

  it("loads the newly selected segment when initialTime changes without a recording change", async () => {
    const event = recording(["2026-10-21_20-00-00", "2026-10-21_20-01-00"], ["front", "back"]);
    await open(event, 10);
    const first = instances[0];
    await open(event, 75);
    expect(first.destroyed).toBe(true);
    expect(position()).toBe(75);
    expect(instances).toHaveLength(2);
    expect(instances[1].url).toContain("/2026-10-21_20-01-00/front/stream.m3u8");
    expect(instances[1].video!.currentTime).toBe(15);
  });
});


describe("seeking across recording gaps and missing cameras", () => {
  it("steps across clips and back using the same clock as the arrow keys", async () => {
    await open(recording(["2026-10-21_20-00-00", "2026-10-21_20-01-00"], ["front"]), 58);
    const next = container.querySelector<HTMLButtonElement>('[aria-label="Forward 5 seconds"]')!;
    const previous = container.querySelector<HTMLButtonElement>('[aria-label="Back 5 seconds"]')!;
    await act(async () => next.click());
    expect(position()).toBe(63);
    expect(instances.at(-1)!.video!.currentTime).toBe(3);
    expect(instances.at(-1)!.url).toContain("20-01-00/front");
    await act(async () => previous.click());
    expect(position()).toBe(58);
    expect(instances.at(-1)!.video!.currentTime).toBe(58);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" })); });
    expect(position()).toBe(63);
    expect(container.querySelector('[aria-label="Play"]')).not.toBeNull();
  });

  it("clamps consecutive taps to the available footage, even if another camera is longer", async () => {
    await open(recording(["2026-10-21_20-00-00"], ["front", "back"]), 0);
    const next = container.querySelector<HTMLButtonElement>('[aria-label="Forward 5 seconds"]')!;
    const previous = container.querySelector<HTMLButtonElement>('[aria-label="Back 5 seconds"]')!;
    expect(previous.disabled).toBe(true);
    await act(async () => instances[0].complete(8));
    await act(async () => { next.click(); next.click(); });
    expect(position()).toBe(8);
    expect(next.disabled).toBe(true);
    expect(previous.disabled).toBe(false);
    await act(async () => { previous.click(); previous.click(); });
    expect(position()).toBe(0);
    expect(previous.disabled).toBe(true);
    expect(next.disabled).toBe(false);
    expect(instances).toHaveLength(1);
  });

  it("replaces a pending playlist with one that can reach the new seek position", async () => {
    await open(recording(["2026-10-21_20-00-00"], ["front"]), 0);
    const before = instances[0];
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" })); });
    expect(before.destroyed).toBe(true);
    expect(position()).toBe(5);
    expect(new URL(instances[1].url).searchParams.get("start")).toBe("5");
    await act(async () => instances[1].complete(55));
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" })); });
    expect(position()).toBe(10);
    expect(instances).toHaveLength(2);
  });

  it("shows a measured recording gap and lets the user continue at the next source file", async () => {
    const event = recording(["2026-10-21_20-00-00", "2026-10-21_20-01-00"], ["front"]);
    await open(event, 45);
    await act(async () => instances[0].complete(30));
    expect(position()).toBe(45);
    expect(container.textContent).toContain("This camera has no video for this interval");
    await act(async () => (container.querySelector('[aria-label="Next segment"]') as HTMLButtonElement).click());
    expect(position()).toBe(60);
    expect(instances).toHaveLength(2);
    expect(instances[1].url).toContain("/2026-10-21_20-01-00/front/stream.m3u8");
    expect(instances[1].video!.currentTime).toBe(0);
    expect(container.textContent).not.toContain("This camera has no video for this interval");
  });

  it("keeps a missing focused camera explicit after seeking and loads the chosen available camera", async () => {
    const event = recording(["2026-10-21_20-00-00", "2026-10-21_20-01-00"], ["front"]);
    event.clips[1].cameras = ["back"];
    await open(event, 10);
    await act(async () => (container.querySelector('[aria-label="Next segment"]') as HTMLButtonElement).click());
    expect(position()).toBe(60);
    expect(container.textContent).toContain("Front camera has no recorded video in this segment");
    expect((container.querySelector('[aria-label="Play"]') as HTMLButtonElement).disabled).toBe(true);
    expect(instances).toHaveLength(1);
    const picker = container.querySelector('[aria-label="Focused camera"]') as HTMLSelectElement;
    await act(async () => { picker.value = "back"; picker.dispatchEvent(new Event("change", { bubbles: true })); });
    expect(instances).toHaveLength(2);
    expect(instances[1].url).toContain("/2026-10-21_20-01-00/back/stream.m3u8");
    expect(position()).toBe(60);
    expect(container.textContent).not.toContain("Front camera has no recorded video in this segment");
  });
});


describe("media clock synchronization", () => {
  it.each([false, true])("advances on the last active camera's ended event without waiting for a timer (grid=%s)", async (grid) => {
    vi.useFakeTimers();
    const event = recording(["2026-10-21_20-00-00", "2026-10-21_20-01-00"], ["front", "back"]);
    await open(event, 0);
    if (grid) await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "f" })); });
    const playing = instances.filter((hls) => !hls.destroyed);
    expect(playing).toHaveLength(grid ? 2 : 1);
    await act(async () => playing[0].buffered());
    for (const { video } of playing) {
      Object.defineProperties(video!, {
        readyState: { configurable: true, value: 4 },
        duration: { configurable: true, value: 60 },
      });
      await act(async () => { video!.dispatchEvent(new Event("canplay")); });
    }
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Play"]')!.click());
    // A stale notification without an ended media element cannot advance.
    await act(async () => { playing[0].video!.dispatchEvent(new Event("ended")); });
    expect(position()).toBe(0);
    for (const { video } of playing) {
      expect(position()).toBe(0);
      video!.currentTime = 60;
      Object.defineProperty(video!, "ended", { configurable: true, value: true });
      await act(async () => { video!.dispatchEvent(new Event("ended")); });
    }
    expect(position()).toBe(60);
    expect(instances.at(-1)!.url).toContain("/2026-10-21_20-01-00/");
    expect(container.querySelector('[aria-label="Pause"]')).not.toBeNull();
  });

  it.each(["auto 2×", "auto 1×", "background", "standard"])("responds to sustained decoding pressure in Grid (%s)", async (scenario) => {
    vi.useFakeTimers();
    if (scenario === "standard") sessionStorage.setItem("teslacam-grid-quality", "standard");
    if (scenario === "background") vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    await open(recording(["2026-10-21_20-00-00"], ["front", "back"]), 0);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "f" })); });
    const videos = [...container.querySelectorAll("video")];
    let frames = 0;
    for (const stream of instances) await act(async () => stream.complete(60));
    for (const video of videos) {
      Object.defineProperties(video, {
        paused: { configurable: true, value: false },
        readyState: { configurable: true, value: 4 },
        buffered: { configurable: true, value: { length: 1, start: () => 0, end: () => 10 } },
        getVideoPlaybackQuality: { value: () => ({ totalVideoFrames: frames, droppedVideoFrames: frames / 2 }) },
      });
      await act(async () => { video.dispatchEvent(new Event("canplay")); });
    }
    if (scenario !== "auto 1×") {
      const speed = container.querySelector<HTMLSelectElement>('[aria-label="Playback speed"]')!;
      await act(async () => { speed.value = "2"; speed.dispatchEvent(new Event("change", { bubbles: true })); });
    }
    const play = container.querySelector<HTMLButtonElement>('[aria-label="Play"]')!;
    await act(async () => play.click());
    const quality = container.querySelector<HTMLSelectElement>('[aria-label="Grid quality"]')!;
    act(() => vi.advanceTimersByTime(200)); // Record the decoders' initial counters.
    videos[0].currentTime = 1;
    videos[1].currentTime = 0.8;
    frames = 20;
    act(() => vi.advanceTimersByTime(200));
    expect(quality.dataset.preview).toBe("false");
    frames = 40;
    act(() => vi.advanceTimersByTime(200));
    const switching = scenario === "auto 2×";
    expect(quality.dataset.preview).toBe(String(switching));
    if (switching) {
      expect(position()).toBe(1);
      expect(quality.value).toBe("auto");
      expect(play.ariaLabel).toBe("Pause");
      expect(instances.slice(-2).every(({ url }) => url.includes(`/${GRID_PREVIEW_PATH}/`))).toBe(true);
    }
  });

  it.each(["Retry 2×", "Try Data saver", "slow camera", "pause", "pending seek", "auto", "auto pause", "auto failure"])("preserves playback intent during Grid recovery (%s)", async (scenario) => {
    vi.useFakeTimers();
    if (!scenario.startsWith("auto")) sessionStorage.setItem("teslacam-grid-quality", "standard");
    runtime.native = true;
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("probably");
    const cameras = scenario === "pending seek" ? ["front", "back", "left_repeater"] : ["front", "back"];
    await open(recording(["2026-10-21_20-00-00"], cameras), 0);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "f" })); });
    const videos = [...container.querySelectorAll("video")];
    let ready = false;
    for (const video of videos) {
      let paused = true;
      Object.defineProperties(video, {
        readyState: { configurable: true, get: () => ready ? 4 : 2 },
        paused: { configurable: true, get: () => paused },
        buffered: { configurable: true, value: { length: 1, start: () => 0, end: () => ready ? 10 : 0.1 } },
        currentSrc: { configurable: true, get: () => video.src },
      });
      video.play = async () => { paused = false; };
      video.pause = () => { paused = true; };
      ready = true;
      await act(async () => { video.dispatchEvent(new Event("canplay")); });
    }
    const speed = container.querySelector<HTMLSelectElement>('[aria-label="Playback speed"]')!;
    await act(async () => { speed.value = "2"; speed.dispatchEvent(new Event("change", { bubbles: true })); });
    const play = container.querySelector<HTMLButtonElement>('[aria-label="Play"]')!;
    await act(async () => play.click());
    ready = false;
    // Two empty buffers are visible when the first waiting event fires.
    // Freeze together before the next clock tick, without seeking for a small gap.
    videos[1].currentTime = 0.09;
    if (scenario === "pending seek") {
      expect(videos[2].paused).toBe(false);
      videos[2].currentTime = 0.5;
      Object.defineProperties(videos[2], {
        seeking: { configurable: true, get: () => !ready },
        readyState: { configurable: true, get: () => ready ? 4 : 1 },
      });
    }
    act(() => { videos[0].dispatchEvent(new Event("waiting")); });
    expect(videos[1].currentTime).toBe(0.09);
    expect(container.querySelector(".player-sync-status")?.textContent).toContain("Buffering");
    expect(videos.every((video) => video.paused)).toBe(true);
    if (scenario === "pending seek") {
      expect(videos[2].currentTime).toBe(0);
      ready = true;
      act(() => { videos[0].dispatchEvent(new Event("canplay")); });
      act(() => vi.advanceTimersByTime(200));
      expect(videos.every((video) => !video.paused && video.playbackRate === 2)).toBe(true);
      return;
    }
    if (scenario.startsWith("auto")) {
      const quality = container.querySelector<HTMLSelectElement>('[aria-label="Grid quality"]')!;
      act(() => vi.advanceTimersByTime(600));
      expect(videos.every((video) => !video.src.includes(`/${GRID_PREVIEW_PATH}/`))).toBe(true);
      if (scenario === "auto pause") {
        await act(async () => play.click());
        act(() => vi.advanceTimersByTime(2000));
        expect(videos.every((video) => !video.src.includes(`/${GRID_PREVIEW_PATH}/`) && video.paused)).toBe(true);
        return;
      }
      act(() => vi.advanceTimersByTime(100));
      expect(quality.value).toBe("auto");
      expect(quality.selectedOptions[0].textContent).toContain("Saver");
      expect(sessionStorage.getItem("teslacam-grid-quality")).toBeNull();
      expect(videos.every((video) => video.src.includes(`/${GRID_PREVIEW_PATH}/`))).toBe(true);
      if (scenario === "auto failure") {
        Object.defineProperty(videos[0], "error", { configurable: true, value: { code: 3 } });
        act(() => { videos[0].dispatchEvent(new Event("error")); });
        expect(videos.every((video) => !video.src.includes(`/${GRID_PREVIEW_PATH}/`))).toBe(true);
        expect(container.querySelector(".player-video-error")).toBeNull();
        expect(quality.value).toBe("auto");
      }
      ready = true;
      act(() => { videos[0].dispatchEvent(new Event("canplay")); });
      expect(videos.every((video) => !video.paused && video.playbackRate === 2)).toBe(true);
      ready = false;
      act(() => { videos[0].dispatchEvent(new Event("waiting")); });
      act(() => vi.advanceTimersByTime(1000));
      expect(videos.every((video) => video.src.includes(`/${GRID_PREVIEW_PATH}/`) === (scenario === "auto"))).toBe(true);
      return;
    }
    act(() => vi.advanceTimersByTime(700)); // A slow refill needs the temporary 1× rate.
    ready = true;
    act(() => { videos[0].dispatchEvent(new Event("canplay")); });
    act(() => vi.advanceTimersByTime(200));
    expect(videos.every((video) => !video.paused && video.playbackRate === 1)).toBe(true);
    expect(container.querySelector(".player-sync-status")?.textContent).toContain("1×");
    expect(speed.value).toBe("2");
    const buttons = [...container.querySelectorAll<HTMLButtonElement>(".player-sync-status button")];
    const action = scenario === "Retry 2×" ? scenario : "Try Data saver";
    const moment = position();
    await act(async () => buttons.find((button) => button.textContent === action)!.click());
    if (action === "Try Data saver") {
      const quality = container.querySelector<HTMLSelectElement>('[aria-label="Grid quality"]')!;
      expect(document.activeElement).toBe(quality);
      expect(quality.value).toBe("preview");
      expect(sessionStorage.getItem("teslacam-grid-quality")).toBe("preview");
      expect(position()).toBe(moment);
      expect(videos.every((video) => video.src.includes(`/${GRID_PREVIEW_PATH}/`))).toBe(true);
      Object.defineProperty(videos[1], "readyState", { configurable: true, value: 0 });
      await act(async () => { videos[0].dispatchEvent(new Event("canplay")); });
      act(() => vi.advanceTimersByTime(1_000));
      expect(videos.every((video) => video.paused)).toBe(true);
      expect(position()).toBe(moment);
      if (scenario === "pause") {
        await act(async () => play.click());
        act(() => vi.advanceTimersByTime(2_000));
        expect(videos.every((video) => video.paused)).toBe(true);
        expect(play.ariaLabel).toBe("Play");
        return;
      }
      if (scenario === "slow camera") {
        act(() => vi.advanceTimersByTime(1_500));
        expect(videos[0].paused).toBe(false);
        return;
      }
      Object.defineProperty(videos[1], "readyState", { configurable: true, get: () => ready ? 4 : 2 });
      await act(async () => { videos[1].dispatchEvent(new Event("canplay")); });
      expect(videos.every((video) => !video.paused)).toBe(true);
      expect(container.querySelector('[aria-label="Pause"]')).not.toBeNull();
    }
    expect(videos.every((video) => video.playbackRate === 2)).toBe(true);
    expect(container.querySelector(".player-sync-status")).toBeNull();
    ready = false;
    act(() => vi.advanceTimersByTime(200));
    if (action === "Try Data saver") {
      expect(container.querySelector(".player-sync-status")?.textContent).not.toContain(action);
    }
    await act(async () => play.click());
    ready = true;
    act(() => vi.advanceTimersByTime(2500));
    expect(container.querySelector(".player-sync-status")).toBeNull();
    expect(videos.every((video) => video.paused)).toBe(true);
  });

  it("holds a single rate correction through a small drift and seeks only for a large gap", async () => {
    vi.useFakeTimers();
    runtime.native = true;
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("probably");
    await open(recording(["2026-10-21_20-00-00"], ["front", "back"]), 0);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "f" })); });
    const [front, rear] = container.querySelectorAll("video");
    for (const video of [front, rear]) {
      Object.defineProperties(video, {
        readyState: { configurable: true, value: 4 },
        paused: { configurable: true, value: false },
        currentSrc: { configurable: true, get: () => video.src },
      });
      await act(async () => { video.dispatchEvent(new Event("canplay")); });
    }
    const speed = container.querySelector<HTMLSelectElement>('[aria-label="Playback speed"]')!;
    await act(async () => { speed.value = "2"; speed.dispatchEvent(new Event("change", { bubbles: true })); });
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Play"]')!.click());
    const rates = vi.spyOn(rear, "playbackRate", "set");
    function tick(leader: number, follower: number) {
      front.currentTime = leader;
      rear.currentTime = follower;
      act(() => vi.advanceTimersByTime(200));
      expect(front.playbackRate).toBe(2);
      expect(front.currentTime).toBe(leader);
    }
    tick(17, 16.71);
    expect(rear.playbackRate).toBeCloseTo(2.3);
    expect(rear.currentTime).toBe(16.71);
    tick(17.4, 17.22);
    tick(17.8, 17.75);
    expect(rates).toHaveBeenCalledTimes(1);
    tick(18.2, 18.24);
    tick(18.6, 18.55);
    expect(rear.playbackRate).toBe(2);
    expect(rates).toHaveBeenCalledTimes(2);
    tick(19, 19.22);
    expect(rear.playbackRate).toBeCloseTo(1.7);
    expect(rear.currentTime).toBe(19.22);
    tick(19.4, 18.6);
    expect(rear.currentTime).toBe(19.4);
    expect(rear.playbackRate).toBe(2);
  });

  it("aligns on pause and leaves a paused decoder alone even if it reports an approximate frame", async () => {
    vi.useFakeTimers();
    runtime.native = true;
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("probably");
    await open(recording(["2026-10-21_20-00-00"], ["front", "back"]), 0);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "f" })); });
    const videos = [...container.querySelectorAll("video")];
    for (const v of videos) {
      let paused = true;
      Object.defineProperties(v, {
        readyState: { configurable: true, value: 4 },
        paused: { configurable: true, get: () => paused },
        currentSrc: { configurable: true, get: () => v.src },
      });
      v.play = async () => { paused = false; };
      v.pause = () => { paused = true; };
      act(() => { v.dispatchEvent(new Event("canplay")); });
    }
    const [front, rear] = videos;
    const toggle = container.querySelector<HTMLButtonElement>('[aria-label="Play"]')!;
    await act(async () => toggle.click());
    front.currentTime = 2.35;
    rear.currentTime = 2;
    await act(async () => toggle.click());
    expect(rear.currentTime).toBe(2.35);
    const seek = vi.fn();
    Object.defineProperty(rear, "currentTime", { configurable: true, get: () => 2.1, set: seek });
    act(() => vi.advanceTimersByTime(6_000));
    expect(seek).not.toHaveBeenCalled();
    expect(position()).toBe(2.35);
  });

  it("uses the media position through delayed ticks, stalls and a pause between ticks", async () => {
    vi.useFakeTimers();
    runtime.native = true;
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("probably");
    await open(recording(["2026-10-21_20-00-00"], ["front"]), 0);
    const video = container.querySelector("video")!;
    Object.defineProperties(video, {
      readyState: { configurable: true, value: 4 },
      paused: { configurable: true, value: false },
      currentSrc: { configurable: true, get: () => video.src },
    });
    await act(async () => { video.dispatchEvent(new Event("canplay")); });
    const play = container.querySelector<HTMLButtonElement>('[aria-label="Play"]')!;
    await act(async () => play.click());
    video.currentTime = 1.75;
    act(() => vi.advanceTimersByTime(2_000));
    expect(position()).toBe(1.75);
    expect(video.currentTime).toBe(1.75);
    act(() => { video.dispatchEvent(new Event("waiting")); });
    act(() => vi.advanceTimersByTime(3_000));
    expect(position()).toBe(1.75);
    video.currentTime = 2.1;
    act(() => { video.dispatchEvent(new Event("playing")); });
    act(() => vi.advanceTimersByTime(200));
    expect(position()).toBe(2.1);
    video.currentTime = 2.35;
    await act(async () => play.click());
    expect(position()).toBe(2.35);
    expect(play.getAttribute("aria-label")).toBe("Play");
  });

  it("keeps the two-camera grid stable and supports focusing a tile from the keyboard", async () => {
    const event = recording(["2026-10-21_20-00-00", "2026-10-21_20-01-00"], ["front", "back"]);
    event.clips[1].cameras = ["front"];
    await open(event, 0);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "f" })); });
    expect(container.querySelector(".player-videos-grid")?.getAttribute("data-cameras")).toBe("2");
    expect(container.querySelectorAll("button.player-focus-cell")).toHaveLength(2);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Next segment"]')!.click());
    expect(container.querySelectorAll(".player-video-cell")).toHaveLength(2);
    expect(container.querySelector(".player-missing")?.textContent).toContain("No footage");
    expect(container.querySelectorAll("button.player-focus-cell")).toHaveLength(1);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Focus Front camera"]')!.click());
    expect(container.querySelector(".player-videos-focus")).not.toBeNull();
    expect(position()).toBe(60);
  });
});

describe("camera stream lifetime", () => {
  it("keeps grid downloads near the least buffered angle, then restores normal buffering", async () => {
    vi.useFakeTimers();
    await open(recording(["2026-10-21_20-00-00"], ["front", "back"]), 0);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "f" })); });
    const grid = instances.filter((hls) => !hls.destroyed);
    expect(grid).toHaveLength(2);
    let frontBuffer = 0.12;
    for (const [index, stream] of grid.entries()) {
      Object.defineProperty(stream.video!, "buffered", { configurable: true, value: {
        length: 1, start: () => 0, end: () => index ? 4 : frontBuffer,
      } });
    }
    const update = async () => act(async () => { grid[1].buffered(); });
    await update();
    for (const stream of grid) {
      expect(stream.config.maxBufferSize).toBe(0);
      expect(stream.config.maxBufferLength).toBeGreaterThan(0.12);
      expect(stream.config.maxBufferLength).toBeLessThan(1);
    }
    frontBuffer = 3;
    await update();
    expect(grid.map((hls) => hls.config.maxBufferLength)).toEqual([10, 10]);
    frontBuffer = 0;
    await update();
    expect(grid[0].config.maxBufferLength).toBeGreaterThan(0);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "f" })); });
    expect(grid[0].config.maxBufferLength).toBe(10);
    expect(grid[0].config.maxBufferSize).toBe(60_000_000);
  });

  it("hints only on visible fast Front playback of same-origin grid fragments", async () => {
    sessionStorage.setItem("teslacam-grid-quality", "preview");
    await open(recording(["2026-10-21_20-00-00"], ["front", "back"]), 0);
    expect(instances[0].config.xhrSetup).toBeUndefined();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "f" })); });
    const [front, back] = instances.filter((hls) => !hls.destroyed);
    expect(back.config.xhrSetup).toBeUndefined();
    const xhr = new XMLHttpRequest();
    const start = vi.spyOn(xhr, "open").mockImplementation(() => {});
    const header = vi.spyOn(xhr, "setRequestHeader").mockImplementation(() => {});
    const setup = front.config.xhrSetup!;
    const url = new URL("chunk_0123456789abcdef_091.ts", front.url).href;
    const video = front.video!;
    video.playbackRate = 2;
    setup(xhr, url);
    vi.spyOn(video, "paused", "get").mockReturnValue(false);
    video.playbackRate = 1.25; // normal speed with a sync correction
    setup(xhr, url);
    video.playbackRate = 2;
    setup(xhr, front.url);
    setup(xhr, "https://other.example/movie.ts");
    const hidden = vi.spyOn(document, "hidden", "get").mockReturnValue(true);
    setup(xhr, url);
    expect(start).not.toHaveBeenCalled();
    expect(header).not.toHaveBeenCalled();
    hidden.mockReturnValue(false);
    setup(xhr, url);
    expect(start).toHaveBeenCalledExactlyOnceWith("GET", url, true);
    expect(header).toHaveBeenCalledExactlyOnceWith("X-Grid-Playing", "1");
  });

  it("streams only the opening fragment of a focused camera at the start of a file", async () => {
    const event = recording(["2026-10-21_20-00-00", "2026-10-21_20-01-00"], ["front", "back"]);
    await open(event, 0);
    expect(instances[0].config.progressive).toBe(true);
    instances[0].fragmentLoaded();
    expect(instances[0].config.progressive).toBe(false);
    await open(event, 12);
    expect(instances.at(-1)!.config.progressive).toBe(false);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "f" })); });
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Next segment"]')!.click());
    const grid = instances.filter((hls) => !hls.destroyed);
    expect(grid).toHaveLength(2);
    expect(grid.every((hls) => hls.config.progressive === false)).toBe(true);
  });

  it.each([
    "refill", "deadline", "pause", "one angle", "normal speed", "standard", "near end", "focus",
  ])("starts a short Grid fragment at the right moment (%s)", async (scenario) => {
    vi.useFakeTimers();
    sessionStorage.setItem("teslacam-grid-quality", scenario === "standard" ? "standard" : "preview");
    await open(recording(["2026-10-21_20-00-00"], ["front", "back"]), 0);
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "f" })); });
    const grid = instances.filter((hls) => !hls.destroyed);
    expect(grid).toHaveLength(2);
    const buffers = [0.26, scenario === "one angle" ? 2.2 : 0.26];
    await act(async () => grid.forEach((hls, i) => {
      Object.defineProperties(hls.video!, {
        readyState: { configurable: true, value: 4 },
        duration: { configurable: true, value: scenario === "near end" ? 0.26 : 60 },
        buffered: { configurable: true, value: { length: 1, start: () => 0, end: () => buffers[i] } },
      });
      hls.complete(60);
      hls.buffered();
    }));
    if (scenario !== "normal speed") {
      const speed = container.querySelector<HTMLSelectElement>('[aria-label="Playback speed"]')!;
      await act(async () => { speed.value = "2"; speed.dispatchEvent(new Event("change", { bubbles: true })); });
    }
    const play = vi.mocked(HTMLMediaElement.prototype.play);
    play.mockClear();
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Play"]')!.click());
    if (["one angle", "normal speed", "standard", "near end"].includes(scenario)) {
      expect(play).toHaveBeenCalledTimes(2);
      return;
    }
    expect(play).not.toHaveBeenCalled();
    if (scenario === "focus") {
      await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "f" })); });
      play.mockClear();
      await act(async () => vi.advanceTimersByTimeAsync(800));
      expect(play).not.toHaveBeenCalled();
      expect(container.querySelector(".player-timeline")?.getAttribute("aria-busy")).toBe("true");
      return;
    }
    buffers[0] = 2.2;
    await act(async () => grid[0].buffered());
    expect(play).not.toHaveBeenCalled();
    if (scenario === "pause") {
      await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Pause"]')!.click());
    }
    if (scenario === "deadline") {
      await act(async () => vi.advanceTimersByTimeAsync(750));
    } else {
      buffers[1] = 1.1;
      await act(async () => grid[1].buffered());
      expect(play).not.toHaveBeenCalled();
      expect(grid.map(({ config }) => config.maxBufferLength)).toEqual([4, 4]);
      buffers[1] = 2.2;
      await act(async () => grid[1].buffered());
    }
    expect(play).toHaveBeenCalledTimes(scenario === "pause" ? 0 : 2);
    expect(container.querySelector(".player-timeline")?.getAttribute("aria-busy")).toBe("false");
  });

  it("carries the decoded position across camera and quality changes between sync ticks", async () => {
    vi.useFakeTimers();
    await open(recording(["2026-10-21_20-00-00"], ["front", "back"]), 5);
    const ready = async (camera: HlsDouble) => {
      Object.defineProperties(camera.video!, {
        readyState: { configurable: true, value: 4 },
        paused: { configurable: true, value: false },
      });
      await act(async () => {
        camera.complete(60);
        camera.video!.dispatchEvent(new Event("canplay"));
        camera.buffered();
      });
    };
    await ready(instances[0]);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Play"]')!.click());
    instances[0].video!.currentTime = 5.31;
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "2" })); });
    const next = instances.at(-1)!;
    expect(next.video!.currentTime).toBeCloseTo(5.31);
    await ready(next);
    next.video!.currentTime = 5.54;
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "f" })); });
    const grid = instances.filter((camera) => !camera.destroyed);
    expect(grid).toHaveLength(2);
    for (const camera of grid) {
      expect(camera.video!.currentTime).toBeCloseTo(5.54);
      await ready(camera);
      camera.video!.currentTime = 5.92;
    }
    const quality = container.querySelector<HTMLSelectElement>('[aria-label="Grid quality"]')!;
    await act(async () => {
      quality.value = "preview";
      quality.dispatchEvent(new Event("change", { bubbles: true }));
    });
    for (const camera of instances.filter((camera) => !camera.destroyed)) {
      expect(camera.url).toContain(`/${GRID_PREVIEW_PATH}/`);
      expect(camera.video!.currentTime).toBeCloseTo(5.92);
    }
  });

  it("does not rewind a playing camera when the rest of its first fragment arrives", async () => {
    vi.useFakeTimers();
    await open(recording(["2026-10-21_20-00-00"], ["front"]), 0);
    const hls = instances[0];
    const video = hls.video!;
    Object.defineProperty(video, "readyState", { configurable: true, value: 4 });
    await act(async () => hls.complete(60));
    await act(async () => { video.dispatchEvent(new Event("canplay")); });
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Play"]')!.click());
    video.currentTime = 0.55;
    await act(async () => hls.buffered());
    expect(video.currentTime).toBe(0.55);
  });

  it.each([true, false])("releases native HLS when the video leaves the player (engine loaded=%s)", async (loaded) => {
    runtime.native = true;
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("probably");
    const event = recording(["2026-10-21_20-00-00"], ["front"]);
    await act(async () => root.render(<Player event={event} engine={loaded ? Hls : undefined}
      initialTime={0} onBack={() => {}} onRefresh={() => {}} />));
    const video = container.querySelector("video")!;
    expect(video.src).toContain("stream.m3u8");
    const pause = vi.spyOn(video, "pause").mockClear();
    const load = vi.spyOn(video, "load").mockClear();
    await act(async () => root.render(null));
    expect(video.hasAttribute("src")).toBe(false);
    expect(pause).toHaveBeenCalled();
    expect(load).toHaveBeenCalled();
  });

  it("ignores late failures from a replaced playlist, including retries at the same URL", async () => {
    await open(recording(["2026-10-21_20-00-00"], ["front"]), 0);
    const failure = instances[0].queuedFailure();
    vi.spyOn(console, "warn").mockImplementation(() => {});
    await act(async () => failure());
    const retry = container.querySelector<HTMLButtonElement>('[aria-label="Retry Front camera"]')!;
    expect(retry).not.toBeNull();
    await act(async () => retry.click());
    expect(instances[1].url).toBe(instances[0].url);
    await act(async () => failure());
    expect(instances[1].destroyed).toBe(false);
    expect(container.querySelector('[role="alert"]')).toBeNull();
    const later = instances[1].queuedFailure();
    await act(async () => { window.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight" })); });
    expect(instances[1].destroyed).toBe(true);
    await act(async () => later());
    expect(instances[2].destroyed).toBe(false);
    expect(position()).toBe(5);
  });
});

describe("native HLS final-segment seeking", () => {
  it("keeps a native EVENT playlist's infinite duration provisional while preserving the requested position", async () => {
    runtime.native = true;
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("probably");
    await open(recording(["2026-10-21_20-00-00"], ["front"]), 10);
    const video = container.querySelector('video[aria-label="Front camera"]') as HTMLVideoElement;
    Object.defineProperties(video, {
      readyState: { configurable: true, value: 4 },
      duration: { configurable: true, value: Infinity },
      currentSrc: { configurable: true, get: () => video.src },
    });
    await act(async () => {
      video.dispatchEvent(new Event("loadedmetadata"));
      video.dispatchEvent(new Event("durationchange"));
      video.dispatchEvent(new Event("canplay"));
    });
    expect(position()).toBe(10);
    expect(video.currentTime).toBe(10);
    expect(container.querySelector('.player-time')!.textContent).toContain("0:10 / ~1:00");
    expect(container.querySelector('[role="alert"]')).toBeNull();
    expect(container.textContent).not.toContain("Loading segment");
    expect(instances).toHaveLength(0);
  });

  it("corrects a paused native seek when the browser reaches the completed source end", async () => {
    runtime.native = true;
    vi.spyOn(HTMLMediaElement.prototype, "canPlayType").mockReturnValue("probably");
    await open(recording(["2026-10-21_20-00-00"], ["front"]), 55);
    expect(instances).toHaveLength(0);
    const video = container.querySelector('video[aria-label="Front camera"]') as HTMLVideoElement;
    expect(video.src).toContain("/2026-10-21_20-00-00/front/stream.m3u8");
    Object.defineProperties(video, {
      readyState: { configurable: true, value: 4 },
      duration: { configurable: true, value: 43 },
      currentSrc: { configurable: true, get: () => video.src },
      ended: { configurable: true, value: true },
    });
    // WebKit reports readiness before reaching a completed native source's end.
    await act(async () => { video.dispatchEvent(new Event("canplay")); });
    await act(async () => { video.dispatchEvent(new Event("ended")); });
    expect(position()).toBe(43);
    expect(video.currentTime).toBe(43);
    expect(container.querySelector('.player-time')!.textContent).toContain("0:43 / 0:43");
    expect((container.querySelector('[aria-label="Play"]') as HTMLButtonElement).disabled).toBe(false);
  });
});


describe("playback across recorded clock changes", () => {
  it("opens the second occurrence by elapsed capture time and displays its UTC offset", async () => {
    const event = recording(["2026-11-01_01-59-00", "2026-11-01_01-00-00", "2026-11-01_01-01-00"], ["front"]);
    event.clips.forEach((clip, index) => { clip.captureTimeMs = Date.parse("2026-11-01T08:59:00Z") + index * 60_000; });
    await open(event, 75);
    expect(position()).toBe(75);
    expect(instances[0].url).toContain("/2026-11-01_01-00-00/front/stream.m3u8");
    expect(instances[0].video!.currentTime).toBe(15);
    expect(container.querySelector('.player-wall-clock')!.textContent).toContain("1:00:15 AM UTC−08:00");
    expect(container.querySelector('[aria-label="Recording position"]')!.getAttribute("aria-valuemax")).toBe("180");
    expect(container.textContent).toContain("Recorded clock changes: UTC−07:00 → UTC−08:00");
  });

  it("keeps a spring-forward recording on its actual two-minute elapsed axis", async () => {
    const event = recording(["2026-03-08_01-59-00", "2026-03-08_03-00-00"], ["front"]);
    event.clips.forEach((clip, index) => { clip.captureTimeMs = Date.parse("2026-03-08T09:59:00Z") + index * 60_000; });
    await open(event, 75);
    expect(instances[0].url).toContain("/2026-03-08_03-00-00/front/stream.m3u8");
    expect(instances[0].video!.currentTime).toBe(15);
    expect(container.querySelector('.player-wall-clock')!.textContent).toContain("3:00:15 AM UTC−07:00");
    expect(container.querySelector('[aria-label="Recording position"]')!.getAttribute("aria-valuemax")).toBe("120");
  });

  it("offers both possible event moments when the trigger's local time repeats", async () => {
    const event = recording(["2026-11-01_01-00-00", "2026-11-01_01-00-01"], ["front"]);
    event.type = "SavedClips";
    event.timestamp = "2026-11-01T01:00:30";
    event.clips[0].captureTimeMs = Date.parse("2026-11-01T08:00:00Z");
    event.clips[0].durationSec = 3601;
    event.clips[1].captureTimeMs = Date.parse("2026-11-01T09:00:01Z");
    await open(event, 0);
    const second = container.querySelector<HTMLButtonElement>('[aria-label="Jump to possible event moment UTC−08:00"]')!;
    expect(container.querySelector('[aria-label="Jump to possible event moment UTC−07:00"]')).not.toBeNull();
    expect(second).not.toBeNull();
    await act(async () => second.click());
    expect(position()).toBe(3630);
    expect(instances.at(-1)!.video!.currentTime).toBe(29);
  });

  it("uses an explicit trigger offset to show only the matching event moment", async () => {
    const event = recording(["2026-11-01_01-00-00", "2026-11-01_01-00-01"], ["front"]);
    event.type = "SavedClips";
    event.timestamp = "2026-11-01T01:00:30-08:00";
    event.clips[0].captureTimeMs = Date.parse("2026-11-01T08:00:00Z");
    event.clips[0].durationSec = 3601;
    event.clips[1].captureTimeMs = Date.parse("2026-11-01T09:00:01Z");
    await open(event, 0);
    expect(container.querySelectorAll(".player-trigger-btn")).toHaveLength(1);
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Jump to event moment"]')!.click());
    expect(position()).toBe(3630);
  });
});
