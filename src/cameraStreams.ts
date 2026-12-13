import Hls, { type FragBufferedData } from "hls.js/light";
import { bufferedAhead, SYNC_THRESHOLD } from "./cameraSync";
import { prepareGridChunk } from "./clipPrefetch";
import type { CameraAngle } from "./types";

// A cold manifest may wait for server-side segmentation.
const HLS_LOAD_TIMEOUT_MS = 120_000;
const BUFFER_SECONDS = 10;
const PREVIEW_SECONDS = 4;
const GRID_HEADROOM_SECONDS = 0.65;
const GRID_SWITCH_LIMIT_MS = 2_500;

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

function prepareShortSeek(hls: Hls, stream: Stream) {
  hls.once(Hls.Events.FRAG_LOADING, (_, { frag }) => {
    const remaining = frag.end - stream.startPosition;
    if (remaining <= 0 || remaining >= 0.6 || typeof frag.sn !== "number") return;
    const details = hls.latestLevelDetails;
    // Don't compete with ongoing segmentation on a growing playlist.
    if (!details || details.live) return;
    const nextNumber = frag.sn + 1;
    const nextUrl = details.fragments.find((item) => item.sn === nextNumber)?.url;
    if (!nextUrl) return;
    const prepared = prepareGridChunk(stream.url, nextUrl);
    if (!prepared) return;
    hls.once(Hls.Events.DESTROYING, prepared.cancel);
    // HLS.js leaves the original URL intact when this hook doesn't open
    // the request. Consume only this fragment, once, including on retry.
    hls.config.xhrSetup = (xhr, url) => {
      if (url !== nextUrl) return;
      hls.config.xhrSetup = undefined;
      return prepared.attach(xhr);
    };
  });
}

/** One live attachment per camera. The attachment is also the generation
 * token for callbacks, since retries can have exactly the same URL. */
export class CameraStreams {
  private readonly active = new Map<CameraAngle, Stream>();
  private pendingStart?: () => void;

  get(camera: CameraAngle) {
    return this.active.get(camera);
  }

  // If even the faster of two consecutive Focus transfers needs half
  // its playback time, adding three or more angles risks an early stall.
  // Ignore the initial server wait, which can include opening a movie.
  tightBandwidth(camera: CameraAngle, angles: number, rate: number) {
    const samples = this.get(camera)?.recentTransfers;
    return angles >= 4 && samples?.length === 2 && Math.min(...samples) * rate >= 0.5;
  }

  // Small side-camera fragments can finish several requests while Front
  // is still downloading one. Give that bandwidth back when any camera
  // is low. A positive target always lets an empty camera fetch more.
  balanceBuffers = () => {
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
      hls.config.maxBufferSize = least < 2 || preview ? 0 : Hls.DefaultConfig.maxBufferSize;
      hls.config.maxBufferLength = least < 2 ? least + GRID_HEADROOM_SECONDS : preview ? PREVIEW_SECONDS : BUFFER_SECONDS;
    }
  };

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
    if (Hls.isSupported()) {
      const hls = new Hls({
        startPosition: source.startPosition,
        progressive: source.focused && source.startPosition === 0,
        maxBufferLength: source.preview ? PREVIEW_SECONDS : BUFFER_SECONDS,
        maxMaxBufferLength: source.preview ? PREVIEW_SECONDS : 30,
        manifestLoadingTimeOut: HLS_LOAD_TIMEOUT_MS,
        levelLoadingTimeOut: HLS_LOAD_TIMEOUT_MS,
        fragLoadingTimeOut: HLS_LOAD_TIMEOUT_MS,
      });
      stream.hls = hls;
      hls.on(Hls.Events.FRAG_BUFFERED, this.balanceBuffers);
      if (source.preview && source.startPosition > 0) prepareShortSeek(hls, stream);
      // A camera can present the first keyframe before the whole fragment
      // arrives. Leave later fragments intact for efficient buffered seeks.
      if (source.focused) {
        hls.on(Hls.Events.FRAG_LOADED, (_, { frag }) => {
          hls.config.progressive = false;
          if (this.active.size !== 1 || frag.duration < 0.5 || document.hidden) return;
          const { first, end } = frag.stats.loading;
          const transfers = stream.recentTransfers ??= [];
          transfers.push((end - first) / (1_000 * frag.duration));
          if (transfers.length > 2) transfers.shift();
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

  // A single ready camera is enough for normal playback. When changing
  // quality mid-Grid all sources were replaced. Let them refill together
  // so one fast conversion cannot drag the others past the chosen moment.
  whenReady(cameras: CameraAngle[], together: boolean, notify: () => void) {
    this.cancelStart();
    let deadline: number | undefined;
    const start = () => {
      if (this.pendingStart !== cancel) return;
      this.cancelStart();
      notify();
    };
    const ready = () => {
      if (this.pendingStart !== cancel) return;
      if (!together || cameras.every((camera) => {
        const video = this.get(camera)?.video;
        if (!video || video.ended) return true;
        if (video.seeking || video.readyState < 3 || !this.ready(camera)) return false;
        return bufferedAhead(video) >= 0.5 || video.duration - video.currentTime <= 0.5;
      })) start();
      else deadline ??= window.setTimeout(start, GRID_SWITCH_LIMIT_MS);
    };
    const cleanups = cameras.map((camera) => this.watch(camera, ready));
    const cancel = () => {
      window.clearTimeout(deadline);
      for (const cleanup of cleanups) cleanup?.();
    };
    this.pendingStart = cancel;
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
    hls?.on(Hls.Events.FRAG_BUFFERED, buffered);
    // With progressive delivery, playback can start before the full
    // fragment arrives. Accept the first matching signal only.
    video.addEventListener("canplay", playable);
    return () => {
      hls?.off(Hls.Events.FRAG_BUFFERED, buffered);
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
