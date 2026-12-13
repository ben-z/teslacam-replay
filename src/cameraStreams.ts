import type { default as Hls, FragBufferedData } from "hls.js/light";
import { bufferedAhead, cameraSeekTime, SYNC_THRESHOLD } from "./cameraSync";
import { openingRequest } from "./openingChunk";
import type { CameraAngle } from "./types";

// A cold manifest may wait for server-side segmentation.
const HLS_LOAD_TIMEOUT_MS = 120_000;
const BUFFER_SECONDS = 10;
const PREVIEW_SECONDS = 4;
const GRID_HEADROOM_SECONDS = 0.65;
const GRID_SWITCH_LIMIT_MS = 2_500;
const GRID_REFILL_SECONDS = 1.5;
const GRID_REFILL_LIMIT_MS = 750;

interface Source {
  url: string;
  eventKey: string;
  timestamp: string;
  preview: boolean;
  startPosition: number;
}

interface Stream extends Source {
  video: HTMLVideoElement;
  hls?: Hls;
  lastPlay?: Promise<void>;
  recentTransfers?: number[];
}

/** One live attachment per camera. The attachment is also the generation
 * token for callbacks, since retries can have exactly the same URL. */
export class CameraStreams {
  private readonly active = new Map<CameraAngle, Stream>();
  private pendingStart?: () => void;

  constructor(private readonly engine?: typeof Hls) {}

  get(camera: CameraAngle) {
    return this.active.get(camera);
  }

  // A large Focus view can reasonably use twice an equal share. If two
  // of the last three bodies exceeded that budget, start the grid small.
  // A short fragment or a slow response header cannot decide on its own.
  tightBandwidth(camera: CameraAngle, angles: number, rate: number) {
    const samples = this.get(camera)?.recentTransfers ?? [];
    return angles >= 4 && samples.filter((fraction) => fraction * rate >= 2 / angles).length >= 2;
  }

  // Small side-camera fragments can finish several requests while Front
  // is still downloading one. Give that bandwidth back when any camera
  // is low. A positive target always lets an empty camera fetch more.
  balanceBuffers = () => {
    if (!this.engine) return;
    let least = Infinity;
    if (this.active.size > 1) {
      for (const { hls, video } of this.active.values()) {
        if (hls && !video.ended) least = Math.min(least, bufferedAhead(video));
      }
    }
    for (const { hls, preview } of this.active.values()) {
      if (!hls) continue;
      // HLS.js normally takes the larger of its byte and time targets.
      // Use time alone while catching up. Keep the decoder's hard cap.
      // Converted fragments are small. As soon as everyone has a second
      // of data, let the encoders work ahead independently.
      const catchingUp = least < (preview ? 1 : 2);
      hls.config.maxBufferSize = catchingUp || preview ? 0 : this.engine.DefaultConfig.maxBufferSize;
      hls.config.maxBufferLength = catchingUp ? least + GRID_HEADROOM_SECONDS : preview ? PREVIEW_SECONDS : BUFFER_SECONDS;
    }
  };

  // A camera mid-seek may have no decoded frame to sample but still
  // has a live playback request. Pause the entire group, including it.
  pause(hold?: { position: number; rate: number }) {
    for (const { video } of this.active.values()) {
      video.pause();
      if (!hold || video.ended) continue;
      video.playbackRate = hold.rate;
      // Replace an older, unfinished seek once on entering a hold.
      // The playback tick leaves the new seek alone until it settles.
      if (video.readyState >= 1 && Math.abs(video.currentTime - hold.position) > SYNC_THRESHOLD) {
        video.currentTime = cameraSeekTime(hold.position, Number.isFinite(video.duration) ? video.duration : undefined);
      }
    }
  }

  release(camera: CameraAngle) {
    const stream = this.get(camera);
    if (!stream) return;
    // Detach before notifying the media element or HLS of the change.
    this.active.delete(camera);
    stream.video.pause();
    stream.hls?.destroy();
    if (this.active.size === 1) this.balanceBuffers();
    if (stream.video.hasAttribute("src")) {
      stream.video.removeAttribute("src");
      stream.video.load();
    }
  }

  clear() {
    this.cancelStart();
    for (const camera of this.active.keys()) this.release(camera);
  }

  attach(
    camera: CameraAngle, video: HTMLVideoElement, source: Source & { focused: boolean },
    onFailure: (camera: CameraAngle) => void,
    onDuration: (camera: CameraAngle, url: string, duration: number) => void,
  ) {
    this.release(camera);
    const stream: Stream = { ...source, url: new URL(source.url, location.href).href, video };
    this.active.set(camera, stream);
    const Hls = this.engine;
    if (Hls?.isSupported()) {
      const hls = new Hls({
        startPosition: source.startPosition,
        fetchSetup: openingRequest,
        // Hint on the existing fragment request. Never ask for more video
        // when the user is paused, at normal speed, or in a hidden tab.
        xhrSetup: source.preview && camera === "front" ? (xhr, url) => {
          if (video.paused || video.playbackRate < 1.5 || document.hidden || !url.endsWith(".ts")
            || new URL(url, location.href).origin !== location.origin) return;
          xhr.open("GET", url, true);
          xhr.setRequestHeader("X-Grid-Playing", "1");
        } : undefined,
        progressive: source.focused && source.startPosition === 0,
        maxBufferLength: source.preview ? PREVIEW_SECONDS : BUFFER_SECONDS,
        maxMaxBufferLength: source.preview ? PREVIEW_SECONDS : 30,
        manifestLoadingTimeOut: HLS_LOAD_TIMEOUT_MS,
        levelLoadingTimeOut: HLS_LOAD_TIMEOUT_MS,
        fragLoadingTimeOut: HLS_LOAD_TIMEOUT_MS,
      });
      stream.hls = hls;
      hls.on(Hls.Events.FRAG_BUFFERED, this.balanceBuffers);
      // A camera can present the first keyframe before the whole fragment
      // arrives. Leave later fragments intact for efficient buffered seeks.
      if (source.focused) {
        hls.on(Hls.Events.FRAG_LOADED, (_, { frag }) => {
          hls.config.progressive = false;
          if (this.active.size !== 1 || frag.duration < 0.5 || document.hidden) return;
          const { first, end } = frag.stats.loading;
          const transfers = stream.recentTransfers ??= [];
          transfers.push((end - first) / (1_000 * frag.duration));
          if (transfers.length > 3) transfers.shift();
        });
      }
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (data.fatal && this.get(camera) === stream) {
          console.warn(`HLS fatal error [${camera}]:`, data.type, data.details);
          onFailure(camera);
        }
      });
      hls.on(Hls.Events.LEVEL_LOADED, (_event, { details }) => {
        if (!details.live && this.get(camera) === stream) onDuration(camera, details.url, details.totalduration);
      });
      hls.loadSource(source.url);
      if (this.get(camera) === stream) hls.attachMedia(video);
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      video.src = source.url;
      video.load();
    } else {
      onFailure(camera);
    }
  }

  ready(camera: CameraAngle) {
    const stream = this.get(camera);
    if (!stream || stream.video.readyState < 2) return false;
    return stream.hls ? stream.hls.latestLevelDetails?.url === stream.url : stream.video.src === stream.url;
  }

  cancelStart() {
    this.pendingStart?.();
    this.pendingStart = undefined;
  }

  // A seek can leave just the tail of a fragment on several cameras.
  // At high speed it runs out before the next conversions can finish.
  needsRefill(cameras: CameraAngle[]) {
    let short = 0;
    for (const camera of cameras) {
      const stream = this.get(camera);
      if (!stream?.hls || !stream.preview || !this.ready(camera)) continue;
      const { video } = stream;
      if (video.ended || video.seeking || video.duration - video.currentTime <= GRID_REFILL_SECONDS) continue;
      if (bufferedAhead(video) < GRID_REFILL_SECONDS && ++short >= 2) return true;
    }
    return false;
  }

  // On a quality switch the first ready camera starts the deadline.
  // For high-speed Play it starts at the click, even if no data arrives.
  whenReady(cameras: CameraAngle[], mode: "first" | "switch" | "refill", notify: () => void) {
    const target = mode === "refill" ? GRID_REFILL_SECONDS : 0.5;
    this.cancelStart();
    let deadline: number | undefined;
    const start = () => {
      if (this.pendingStart !== cancel) return;
      this.cancelStart();
      notify();
    };
    const ready = () => {
      if (this.pendingStart !== cancel) return;
      if (mode === "first" || cameras.every((camera) => {
        const video = this.get(camera)?.video;
        if (!video || video.ended) return true;
        if (video.seeking || video.readyState < 3 || !this.ready(camera)) return false;
        return bufferedAhead(video) >= target || video.duration - video.currentTime <= target;
      })) start();
      else deadline ??= window.setTimeout(start, GRID_SWITCH_LIMIT_MS);
    };
    const cleanups = cameras.map((camera) => this.watch(camera, ready));
    const cancel = () => {
      window.clearTimeout(deadline);
      for (const cleanup of cleanups) cleanup?.();
    };
    this.pendingStart = cancel;
    if (mode === "refill") deadline = window.setTimeout(start, GRID_REFILL_LIMIT_MS);
  }

  private watch(camera: CameraAngle, notify: () => void) {
    const stream = this.get(camera);
    if (!stream) return;
    const { hls, video, url } = stream;
    const buffered = (_event: string, data: FragBufferedData) => {
      if (this.get(camera) === stream && data.frag.baseurl === url) notify();
    };
    const playable = () => {
      if (this.get(camera) === stream && video.readyState >= 3 && this.ready(camera)) notify();
    };
    if (this.engine) hls?.on(this.engine.Events.FRAG_BUFFERED, buffered);
    // With progressive delivery, playback can start before the full
    // fragment arrives. Accept the first matching signal only.
    video.addEventListener("canplay", playable);
    return () => {
      if (this.engine) hls?.off(this.engine.Events.FRAG_BUFFERED, buffered);
      video.removeEventListener("canplay", playable);
    };
  }

  // The browser clamps a seek past a growing EVENT playlist to its
  // temporary live edge. Request a playlist covering the target instead.
  needsPlaylist(camera: CameraAngle, position: number) {
    const stream = this.get(camera);
    if (!stream) return false;
    const details = stream.hls?.latestLevelDetails;
    if (details) return details.live && position >= details.totalduration;
    const ranges = stream.video.seekable;
    if (ranges.length) return position >= ranges.end(ranges.length - 1);
    return Math.abs(stream.startPosition - position) > SYNC_THRESHOLD;
  }
}
