import { useState, useRef, useCallback, useEffect, useMemo } from "react";
import Hls, { type FragBufferedData } from "hls.js/light";
import { hlsManifestUrl } from "../api";
import { prepareNextClip } from "../clipPrefetch";
import type { DashcamEvent, CameraAngle } from "../types";
import { ALL_CAMERAS, CAMERA_LABELS, formatReason } from "../types";
import { CameraSync, cameraSeekTime, SYNC_THRESHOLD } from "../cameraSync";
import { useTelemetry } from "../useTelemetry";
import { TelemetryOverlay } from "./TelemetryOverlay";
import { Icon } from "./Icon";
import { DrivingDataPanel } from "./DrivingDataPanel";
import { hasReachedPlaybackEnd, playbackBoundary, playbackParticipants, playbackTimeline, recordingWallTimeMs, recordingClockAt, recordingTimeCandidates, formatUtcOffset, type CompletedDurations } from "../playback";
import { RecordingNavigation } from "./RecordingNavigation";
import { formatPlaybackTime as formatTime, RECORDING_NAVIGATION } from "../recordingNavigation";
import "./Player.css";

interface Props {
  event: DashcamEvent;
  bookmarkNotice?: string;
  initialTime: number;
  onBack: () => void;
  onRefresh: (position: number) => void;
  onNavigate?: (direction: -1 | 1) => void;
  hasPrev?: boolean;
  hasNext?: boolean;
}

type Layout = "grid" | "focus";

const SYNC_INTERVAL = 200; // ms - how often to check sync
const SPEED_OPTIONS = [0.5, 1, 1.5, 2];
const NEXT_SEGMENT_PREFETCH_WINDOW = 15; // seconds before boundary
const HLS_LOAD_TIMEOUT_MS = 120_000; // first-run server-side segmentation can take tens of seconds
const WALL_CLOCK_FORMATTER = new Intl.DateTimeFormat("en-US", {
  hour: "numeric",
  minute: "2-digit",
  second: "2-digit",
  timeZone: "UTC",
});
const HEADER_DATE_FORMATTER = new Intl.DateTimeFormat("en-US", {
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "UTC",
});

const BADGE_MAP = {
  SentryClips: { label: "Sentry", color: "var(--sentry-color)" },
  RecentClips: { label: "Recent", color: "var(--recent-color)" },
  SavedClips: { label: "Saved", color: "var(--saved-color)" },
} as const;

export function Player({ event, bookmarkNotice, initialTime, onBack, onRefresh, onNavigate, hasPrev, hasNext }: Props) {
  const recordingTitleRef = useRef<HTMLHeadingElement>(null);
  const [dismissedNotice, setDismissedNotice] = useState<string>();
  const [layout, setLayout] = useState<Layout>("focus");
  const [focusCamera, setFocusCamera] = useState<CameraAngle>("front");
  const [isPlaying, setIsPlaying] = useState(false);
  const [displayTime, setDisplayTime] = useState(initialTime);
  const [seekTarget, setSeekTarget] = useState({ time: initialTime });
  const [playbackRate, setPlaybackRate] = useState(1);
  const [segmentIdx, setSegmentIdx] = useState(0);

  const [videoErrors, setVideoErrors] = useState<Set<CameraAngle>>(new Set());
  const [bufferingCameras, setBufferingCameras] = useState<Set<CameraAngle>>(new Set());
  const [endedCameras, setEndedCameras] = useState<Set<CameraAngle>>(new Set());
  const [segmentLoading, setSegmentLoading] = useState(false);
  const [isMuted, setIsMuted] = useState(true);
  const [showShortcuts, setShowShortcuts] = useState(false);
  const shortcutsCloseRef = useRef<HTMLButtonElement>(null);
  const [showTelemetry, setShowTelemetry] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [playerError, setPlayerError] = useState<string | null>(null);
  const eventKey = `${event.type}/${event.id}`;
  const [completedDurationState, setCompletedDurationState] = useState<{ eventKey: string; durations: CompletedDurations }>({ eventKey, durations: {} });
  const completedDurations = completedDurationState.eventKey === eventKey ? completedDurationState.durations : {};
  const completedDurationsRef = useRef(completedDurations);
  completedDurationsRef.current = completedDurations;
  const pendingFinalSeekRef = useRef<{ eventKey: string; timestamp: string; time: number; cameras: CameraAngle[]; layout: Layout; focusCamera: CameraAngle } | null>(null);
  const hlsSourcesRef = useRef<Map<CameraAngle, { url: string; eventKey: string; timestamp: string; startPosition: number }>>(new Map());
  const eventKeyRef = useRef(eventKey);
  eventKeyRef.current = eventKey;

  useEffect(() => {
    if (document.hasFocus() && document.activeElement === document.body) {
      recordingTitleRef.current?.focus({ preventScroll: true });
    }
  }, []);

  // Refs for mutable state (avoid stale closures)
  const videoElsRef = useRef<Map<CameraAngle, HTMLVideoElement>>(new Map());
  const hlsInstancesRef = useRef<Map<CameraAngle, Hls>>(new Map());
  const isPlayingRef = useRef(false);
  const segmentIdxRef = useRef(0);
  const [sync] = useState(() => new CameraSync());
  const [recovery, setRecovery] = useState<"buffering" | "limited" | null>(null);
  const displayTimeRef = useRef(0);
  const segmentLoadingRef = useRef(false);
  const canplayCleanupRef = useRef<(() => void) | null>(null);
  const segmentOffsetsRef = useRef<number[]>([0]);
  const bufferingCamerasRef = useRef<Set<CameraAngle>>(new Set());
  const videoErrorsRef = useRef<Set<CameraAngle>>(new Set());

  // Keep refs in sync with state (displayTimeRef is omitted — it's the
  // source of truth, written by the sync interval and seekTo/loadSegment)
  bufferingCamerasRef.current = bufferingCameras;
  videoErrorsRef.current = videoErrors;

  const timeline = useMemo(() => playbackTimeline(event.clips, completedDurations), [event.clips, completedDurations]);
  const completedSegments = useMemo(() => event.clips.map((clip) =>
    clip.cameras.length > 0 && clip.cameras.every((camera) => completedDurations[clip.timestamp]?.[camera] !== undefined)),
    [event.clips, completedDurations]);
  const segmentOffsets = timeline.offsets;

  segmentOffsetsRef.current = segmentOffsets;

  const finalDurationKnown = Boolean(completedSegments.at(-1));
  const totalDuration = finalDurationKnown ? segmentOffsets[segmentOffsets.length - 1] : Math.max(segmentOffsets[segmentOffsets.length - 1], displayTime);

  // A local trigger can occur twice when the recorded clock moves backward.
  const triggerTimesGlobal = useMemo(() => {
    if (event.type === "RecentClips" || !event.timestamp || !event.clips.length) return [];
    let candidates: number[];
    if (/(?:Z|[+-]\d{2}:\d{2})$/.test(event.timestamp)) {
      const instant = Date.parse(event.timestamp);
      if (!Number.isFinite(instant)) throw new Error(`Invalid event timestamp: ${event.timestamp}`);
      candidates = [(instant - event.clips[0].captureTimeMs) / 1000];
    } else {
      candidates = recordingTimeCandidates(event.clips, totalDuration, recordingWallTimeMs(event.timestamp)).map((candidate) => candidate.timeSec);
    }
    return candidates.filter((time) => segmentOffsets.some((offset, index) => index < event.clips.length
      && time >= offset && time <= offset + timeline.durations[index]));
  }, [event.type, event.timestamp, event.clips, totalDuration, segmentOffsets, timeline.durations]);

  const segment = event.clips[segmentIdx];

  // Collect all cameras that appear anywhere in this event (stable across segments)
  const allEventCameras = useMemo(() => {
    const cams = new Set<CameraAngle>();
    for (const clip of event.clips) {
      for (const c of clip.cameras) cams.add(c as CameraAngle);
    }
    // Return in canonical order
    return ALL_CAMERAS.filter((c) => cams.has(c));
  }, [event.clips]);

  // Cameras available in the current segment (memoized to prevent callback churn)
  const activeCameras = useMemo(
    () => segment
      ? allEventCameras.filter((c) => segment.cameras.includes(c))
      : [],
    [allEventCameras, segment]
  );

  const participantCameras = playbackParticipants(activeCameras, layout === "focus" ? focusCamera : null);
  const selectedCameraMissing = layout === "focus" && Boolean(segment && !segment.cameras.includes(focusCamera));
  const participantDuration = segment
    ? playbackBoundary(0, null, participantCameras.map((camera) => completedDurations[segment.timestamp]?.[camera]))
    : null;
  const inRecordingGap = Boolean(segment && participantDuration !== null && segmentIdx < event.clips.length - 1 && displayTime >= segmentOffsets[segmentIdx] + participantDuration && displayTime < segmentOffsets[segmentIdx + 1]);
  const participantCamerasRef = useRef<CameraAngle[]>([]);
  participantCamerasRef.current = participantCameras;
  const selectionRef = useRef({ layout, focusCamera });
  selectionRef.current = { layout, focusCamera };
  const loadedParticipantsRef = useRef("");
  const allCamerasFailed = participantCameras.length > 0 && participantCameras.every((camera) => videoErrors.has(camera));
  const audioAvailable = participantCameras.includes("front");
  const { frame: currentTelemFrame, data: telemetryData, loading: telemetryLoading, error: telemetryError, available: telemetryAvailable } =
    useTelemetry(event, showTelemetry && participantCameras.length > 0 ? segmentIdx : -1, displayTime, segmentOffsets);

  useEffect(() => {
    sync.reset(playbackRate);
    setRecovery(null);
  }, [sync, playbackRate, layout, eventKey, isPlaying]);

  const videoRefs = useMemo(() => new Map(ALL_CAMERAS.map((camera) => [
    camera,
    (el: HTMLVideoElement | null) => {
      if (el) videoElsRef.current.set(camera, el);
      else videoElsRef.current.delete(camera);
    },
  ])), []);

  // --- HLS helpers ---

  const clearBuffering = useCallback((cam: CameraAngle) => {
    setBufferingCameras((previous) => {
      if (!previous.has(cam)) return previous;
      const next = new Set(previous);
      next.delete(cam);
      return next;
    });
  }, []);

  const handleMediaReady = useCallback((cam: CameraAngle) => {
    const video = videoElsRef.current.get(cam);
    const source = hlsSourcesRef.current.get(cam);
    const hls = hlsInstancesRef.current.get(cam);
    if (!participantCamerasRef.current.includes(cam) || !video || video.readyState < 2 || !source || source.eventKey !== eventKeyRef.current) return;
    if (hls ? hls.latestLevelDetails?.url !== source.url : video.src !== source.url) return;
    clearBuffering(cam);
  }, [clearBuffering]);

  const handleVideoError = useCallback((cam: CameraAngle) => {
    if (!participantCamerasRef.current.includes(cam)) return;
    if (pendingFinalSeekRef.current?.cameras.includes(cam)) pendingFinalSeekRef.current = null;
    const errors = new Set(videoErrorsRef.current);
    errors.add(cam);
    clearBuffering(cam);
    videoErrorsRef.current = errors;
    setVideoErrors(errors);
    // Destroy HLS instance on fatal error — HLS.js can't recover in-place.
    // attachHls will create a fresh instance when the camera is retried.
    const hls = hlsInstancesRef.current.get(cam);
    if (hls) { hls.destroy(); hlsInstancesRef.current.delete(cam); }
    if (participantCamerasRef.current.length > 0 && participantCamerasRef.current.every((camera) => errors.has(camera))) {
      canplayCleanupRef.current?.();
      canplayCleanupRef.current = null;
      segmentLoadingRef.current = false;
      setSegmentLoading(false);
      isPlayingRef.current = false;
      setIsPlaying(false);
      videoElsRef.current.forEach((video) => video.pause());
    }
  }, [clearBuffering]);

  const playCamera = useCallback((camera: CameraAngle, video: HTMLVideoElement) => {
    if (sync.holding || !participantCamerasRef.current.includes(camera) || videoErrorsRef.current.has(camera)) return;
    const source = hlsSourcesRef.current.get(camera);
    const localTime = displayTimeRef.current - segmentOffsetsRef.current[segmentIdxRef.current];
    const duration = source && completedDurationsRef.current[source.timestamp]?.[camera];
    if (duration !== undefined && localTime >= duration) {
      video.pause();
      const boundary = playbackBoundary(0, null, participantCamerasRef.current.filter((cam) => !videoErrorsRef.current.has(cam)).map((cam) => source && completedDurationsRef.current[source.timestamp]?.[cam]));
      if (segmentIdxRef.current === segmentOffsetsRef.current.length - 2 && boundary !== null && localTime >= boundary) {
        isPlayingRef.current = false;
        setIsPlaying(false);
      }
      return;
    }
    video.play().catch((error: unknown) => {
      // Pausing or replacing a source intentionally cancels its pending play.
      if (sync.holding || !isPlayingRef.current || !participantCamerasRef.current.includes(camera) || hlsSourcesRef.current.get(camera) !== source) return;
      isPlayingRef.current = false;
      setIsPlaying(false);
      videoElsRef.current.forEach((element) => element.pause());
      setPlayerError(`Playback could not start: ${error instanceof Error ? error.message : String(error)}`);
    });
  }, [sync]);

  const recordCompletedDuration = useCallback((cam: CameraAngle, url: string, duration: number) => {
    const source = hlsSourcesRef.current.get(cam);
    if (!source || source.eventKey !== eventKeyRef.current || source.url !== new URL(url, location.href).href) return;
    if (!Number.isFinite(duration) || duration <= 0) {
      console.error(`Invalid completed video duration for ${source.timestamp}/${cam}: ${duration}`);
      handleVideoError(cam);
      return;
    }
    setCompletedDurationState((previous) => {
      const durations = previous.eventKey === source.eventKey ? previous.durations : {};
      if (durations[source.timestamp]?.[cam] === duration) return previous;
      return {
        eventKey: source.eventKey,
        durations: { ...durations, [source.timestamp]: { ...durations[source.timestamp], [cam]: duration } },
      };
    });
  }, [handleVideoError]);

  const attachHls = useCallback((cam: CameraAngle, url: string, timestamp: string, startPosition: number) => {
    const video = videoElsRef.current.get(cam);
    if (!video) return;
    hlsSourcesRef.current.set(cam, { url: new URL(url, location.href).href, eventKey: eventKeyRef.current, timestamp, startPosition });

    const existing = hlsInstancesRef.current.get(cam);
    if (existing) {
      hlsInstancesRef.current.delete(cam);
      existing.destroy();
    }

    if (Hls.isSupported()) {
      const hls = new Hls({
        startPosition,
        maxBufferLength: 10,
        maxMaxBufferLength: 30,
        manifestLoadingTimeOut: HLS_LOAD_TIMEOUT_MS,
        levelLoadingTimeOut: HLS_LOAD_TIMEOUT_MS,
        fragLoadingTimeOut: HLS_LOAD_TIMEOUT_MS,
      });
      hls.loadSource(url);
      hls.attachMedia(video);
      hls.on(Hls.Events.ERROR, (_event, data) => {
        if (data.fatal) {
          console.warn(`HLS fatal error [${cam}]:`, data.type, data.details);
          handleVideoError(cam);
        }
      });
      hls.on(Hls.Events.LEVEL_LOADED, (_event, data) => {
        if (!data.details.live) recordCompletedDuration(cam, data.details.url, data.details.totalduration);
      });
      hlsInstancesRef.current.set(cam, hls);
    } else if (video.canPlayType("application/vnd.apple.mpegurl")) {
      // Safari native HLS
      video.src = url;
      video.load();
    } else {
      handleVideoError(cam);
    }
  }, [handleVideoError, recordCompletedDuration]);

  // Ended events avoid an extra sync interval at each file change. The
  // sampling loop uses the same check if the browser missed a notification.
  const advanceSegmentRef = useRef<() => void>(() => {});
  const advanceIfEnded = useCallback((playable: CameraAngle[]) => {
    if (!isPlayingRef.current || segmentLoadingRef.current) return false;
    const videos = playable.map((camera) => videoElsRef.current.get(camera));
    if (!hasReachedPlaybackEnd(videos.map((video) => ({ ended: Boolean(video?.ended) })))) return false;
    const segmentStart = segmentOffsetsRef.current[segmentIdxRef.current];
    const end = segmentStart + Math.max(...videos.map((video) => video!.currentTime));
    displayTimeRef.current = Math.max(displayTimeRef.current, end);
    setDisplayTime(displayTimeRef.current);
    advanceSegmentRef.current();
    return true;
  }, []);

  const handleEnded = useCallback((cam: CameraAngle) => {
    // Ignore ended events during segment loading (stale events from previous segment)
    if (segmentLoadingRef.current || !participantCamerasRef.current.includes(cam)) return;
    const video = videoElsRef.current.get(cam);
    const source = hlsSourcesRef.current.get(cam);
    if (!video?.ended || !source) return;
    recordCompletedDuration(cam, source.url, video.duration);
    if (advanceIfEnded(participantCamerasRef.current.filter((camera) => !videoErrorsRef.current.has(camera)))) return;
    setEndedCameras((prev) => {
      if (prev.has(cam)) return prev;
      const next = new Set(prev);
      next.add(cam);
      return next;
    });
  }, [advanceIfEnded, recordCompletedDuration]);

  const handleWaiting = useCallback((cam: CameraAngle) => {
    if (!participantCamerasRef.current.includes(cam) || videoErrorsRef.current.has(cam)) return;
    setBufferingCameras((prev) => {
      if (prev.has(cam)) return prev;
      const next = new Set(prev);
      next.add(cam);
      return next;
    });
  }, []);

  const handlePlaying = useCallback((cam: CameraAngle) => {
    handleMediaReady(cam);
    setEndedCameras((prev) => {
      if (!prev.has(cam)) return prev;
      const next = new Set(prev);
      next.delete(cam);
      return next;
    });
  }, [handleMediaReady]);

  // --- Retry ---

  const retryCamera = useCallback((cam: CameraAngle) => {
    const seg = event.clips[segmentIdxRef.current];
    if (!seg || !participantCamerasRef.current.includes(cam)) return;

    const errors = new Set(videoErrorsRef.current);
    errors.delete(cam);
    videoErrorsRef.current = errors;
    setVideoErrors(errors);

    const localTime = displayTimeRef.current - segmentOffsetsRef.current[segmentIdxRef.current];
    handleWaiting(cam);
    const seekTime = cameraSeekTime(localTime, completedDurationsRef.current[seg.timestamp]?.[cam]);
    attachHls(cam, hlsManifestUrl(event.type, event.id, seg.timestamp, cam, seekTime), seg.timestamp, seekTime);

    // Sync to current displayTime
    const v = videoElsRef.current.get(cam);
    if (v) {
      v.currentTime = seekTime;
      v.playbackRate = sync.rate;
      if (isPlayingRef.current) playCamera(cam, v);
    }
  }, [event.clips, event.type, event.id, attachHls, playCamera, handleWaiting, sync]);

  // Follow the first healthy camera (normally Front, which carries audio).
  // Elapsed wall time also includes stalls, delayed timers and time spent
  // seeking. Using it to drive the video makes it skip frames after a stall.
  const samplePlayback = useCallback((segmentStart: number, boundary: number | null) => {
    if (!isPlayingRef.current || segmentLoadingRef.current) return;
    const previous = displayTimeRef.current;
    for (const camera of participantCamerasRef.current) {
      if (videoErrorsRef.current.has(camera) || bufferingCamerasRef.current.has(camera)) continue;
      const video = videoElsRef.current.get(camera);
      if (!video?.currentSrc || video.paused || video.ended || video.seeking || video.readyState < 3) continue;
      const time = segmentStart + video.currentTime;
      if (time < previous - SYNC_THRESHOLD) continue; // a camera still catching up
      const next = Math.max(previous, Math.min(time, boundary ?? Infinity));
      if (next !== previous) {
        displayTimeRef.current = next;
        setDisplayTime(next);
      }
      return camera;
    }
  }, []);

  useEffect(() => {
    const syncInterval = setInterval(() => {
      if (segmentLoadingRef.current) return;

      const segOff = segmentOffsetsRef.current[segmentIdxRef.current] || 0;
      const active = participantCamerasRef.current;
      const errors = videoErrorsRef.current;
      const buffering = bufferingCamerasRef.current;
      const playable = active.filter((cam) => !errors.has(cam));
      if (isPlayingRef.current && active.length > 0 && playable.length === 0) {
        isPlayingRef.current = false;
        setIsPlaying(false);
        return;
      }
      if (advanceIfEnded(playable)) return;
      const cameraDurations = playable.map((cam) => {
        const source = hlsSourcesRef.current.get(cam);
        return source ? completedDurationsRef.current[source.timestamp]?.[cam] : undefined;
      });
      const nextStart = segmentIdxRef.current < segmentOffsetsRef.current.length - 2 ? segmentOffsetsRef.current[segmentIdxRef.current + 1] : null;
      const boundary = playbackBoundary(segOff, nextStart, cameraDurations);

      const leader = samplePlayback(segOff, boundary);

      const now = performance.now();
      if (isPlayingRef.current) {
        const videos = playable.map((camera) => videoElsRef.current.get(camera))
          .filter((video): video is HTMLVideoElement => Boolean(video?.currentSrc && !video.ended &&
            (sync.holding || (!video.paused && video.readyState >= 2))));
        const previous = sync.rate;
        const holding = sync.holding;
        sync.pace(videos, playbackRate, now, playable.length);
        if (previous !== sync.rate || holding !== sync.holding) {
          setRecovery(sync.holding ? "buffering" : sync.rate !== playbackRate ? "limited" : null);
        }
        if (sync.holding) {
          if (!holding) {
            const local = displayTimeRef.current - segOff;
            for (const video of videos) {
              video.pause();
              video.playbackRate = sync.rate;
              if (!video.seeking && Math.abs(video.currentTime - local) > 0.06) {
                video.currentTime = Math.min(local, Number.isFinite(video.duration) ? video.duration : Infinity);
              }
            }
          }
          return;
        }
      }

      // Correct each camera independently. On a loaded grid a seek can take
      // longer than one tick, so repeated seeks never let the decoder catch up.
      const expectedLocal = displayTimeRef.current - segOff;
      const finishingLastSegment = nextStart === null && boundary !== null && displayTimeRef.current >= boundary;

      for (const cam of active) {
        const v = videoElsRef.current.get(cam);
        if (!v?.currentSrc || errors.has(cam) || v.seeking) continue;
        // Skip videos past their data range (short cameras)
        if (v.ended || (isFinite(v.duration) && expectedLocal > v.duration + 0.5)) continue;
        // Resume videos that should be playing but got paused (e.g., ended then seeked)
        if (isPlayingRef.current && v.paused && !buffering.has(cam)) {
          playCamera(cam, v);
        }
        if (finishingLastSegment || v.readyState < 2 || buffering.has(cam)) continue;
        const source = hlsSourcesRef.current.get(cam);
        const duration = source && completedDurationsRef.current[source.timestamp]?.[cam];
        sync.correct(v, expectedLocal, duration, leader !== undefined && cam !== leader, now);
      }

      // Auto-advance at the next clip's recorded time.
      if (isPlayingRef.current) {
        if (nextStart !== null && boundary !== null && displayTimeRef.current >= boundary) {
          advanceSegmentRef.current();
        }
      }
    }, SYNC_INTERVAL);
    return () => clearInterval(syncInterval);
  }, [advanceIfEnded, samplePlayback, playCamera, sync, playbackRate]);

  // A seek beyond a growing EVENT playlist is clamped to its temporary
  // live edge by the browser. Ask for a playlist covering the target instead.
  const needsPlaylist = useCallback((camera: CameraAngle, position: number) => {
    const source = hlsSourcesRef.current.get(camera);
    if (!source || completedDurationsRef.current[source.timestamp]?.[camera] !== undefined) return false;
    const details = hlsInstancesRef.current.get(camera)?.latestLevelDetails;
    if (details) return details.live && position >= details.totalduration;
    const ranges = videoElsRef.current.get(camera)?.seekable;
    if (ranges?.length) return position >= ranges.end(ranges.length - 1);
    return Math.abs(source.startPosition - position) > SYNC_THRESHOLD;
  }, []);

  // Loading a new segment resets its errors. Changing the displayed cameras
  // preserves the current segment, source metadata, and recording position.
  const loadSegment = useCallback(
    (idx: number, seekTime: number, newSegment: boolean) => {
      const seg = event.clips[idx];
      if (!seg) return;
      const available = allEventCameras.filter((camera) => seg.cameras.includes(camera));
      const selection = selectionRef.current;
      const participants = playbackParticipants(available, selection.layout === "focus" ? selection.focusCamera : null);
      participantCamerasRef.current = participants;
      loadedParticipantsRef.current = `${eventKey}/${seg.timestamp}/${participants.join(",")}`;

      canplayCleanupRef.current?.();
      canplayCleanupRef.current = null;
      if (newSegment) {
        videoErrorsRef.current = new Set();
        setVideoErrors(videoErrorsRef.current);
      }
      bufferingCamerasRef.current = new Set(participants.filter((camera) => !videoErrorsRef.current.has(camera)));
      setBufferingCameras(bufferingCamerasRef.current);
      setEndedCameras(new Set());
      setPlayerError(null);
      setSegmentLoading(true);
      segmentLoadingRef.current = true;
      const targetGlobalTime = segmentOffsetsRef.current[idx] + seekTime;
      setDisplayTime(targetGlobalTime);
      displayTimeRef.current = targetGlobalTime;

      for (const [camera, video] of videoElsRef.current) {
        if (participants.includes(camera)) continue;
        video.pause();
        const hls = hlsInstancesRef.current.get(camera);
        if (hls) {
          hls.destroy();
          hlsInstancesRef.current.delete(camera);
        }
        if (video.hasAttribute("src")) {
          video.removeAttribute("src");
          video.load();
        }
      }

      const playable = participants.filter((camera) => !videoErrorsRef.current.has(camera));
      if (playable.length === 0) {
        segmentLoadingRef.current = false;
        setSegmentLoading(false);
        isPlayingRef.current = false;
        setIsPlaying(false);
        return;
      }

      let readyFired = false;
      const cleanups: (() => void)[] = [];
      const onReady = () => {
        if (readyFired) return;
        readyFired = true;
        cleanups.forEach((cleanup) => cleanup());
        canplayCleanupRef.current = null;
        setSegmentLoading(false);
        segmentLoadingRef.current = false;
        const localTime = displayTimeRef.current - segmentOffsetsRef.current[idx];
        for (const camera of playable) {
          const video = videoElsRef.current.get(camera);
          if (!video || !participantCamerasRef.current.includes(camera)) continue;
          const completedDuration = completedDurationsRef.current[seg.timestamp]?.[camera];
          const target = cameraSeekTime(localTime, completedDuration);
          if (Math.abs(video.currentTime - target) > SYNC_THRESHOLD) video.currentTime = target;
          video.playbackRate = sync.rate;
          if (isPlayingRef.current && video.paused) playCamera(camera, video);
        }
      };

      let bufferedAtPosition = false;
      for (const camera of playable) {
        const video = videoElsRef.current.get(camera);
        if (!video) continue;
        const source = hlsSourcesRef.current.get(camera);
        const cameraTime = cameraSeekTime(seekTime, completedDurationsRef.current[seg.timestamp]?.[camera]);
        const existing = hlsInstancesRef.current.get(camera);
        const sameSource = source?.eventKey === eventKey && source.timestamp === seg.timestamp
          && (existing || video.hasAttribute("src")) && !needsPlaylist(camera, cameraTime);
        if (!sameSource) {
          attachHls(camera, hlsManifestUrl(event.type, event.id, seg.timestamp, camera, cameraTime), seg.timestamp, cameraTime);
        }
        const hls = hlsInstancesRef.current.get(camera);
        const expectedSource = hlsSourcesRef.current.get(camera);
        if (hls) {
          const handler = (_event: string, data: FragBufferedData) => {
            if (hlsSourcesRef.current.get(camera) !== expectedSource || data.frag.baseurl !== expectedSource?.url) return;
            onReady();
          };
          hls.on(Hls.Events.FRAG_BUFFERED, handler);
          cleanups.push(() => hls.off(Hls.Events.FRAG_BUFFERED, handler));
        }
        if (!hls || sameSource) {
          const readyHandler = () => {
            if (hlsSourcesRef.current.get(camera) !== expectedSource || video.readyState < 3) return;
            if (hls && hls.latestLevelDetails?.url !== expectedSource?.url) return;
            onReady();
          };
          video.addEventListener("canplay", readyHandler);
          cleanups.push(() => video.removeEventListener("canplay", readyHandler));
        }
        if (Math.abs(video.currentTime - cameraTime) > (sameSource ? SYNC_THRESHOLD : 0)) video.currentTime = cameraTime;
        video.playbackRate = sync.rate;
        if (sameSource && (!hls || hls.latestLevelDetails?.url === expectedSource?.url) && video.readyState >= 2) {
          clearBuffering(camera);
          for (let range = 0; range < video.buffered.length; range++) {
            if (video.buffered.start(range) <= cameraTime && video.buffered.end(range) >= cameraTime) {
              if (video.readyState >= 3) bufferedAtPosition = true;
              break;
            }
          }
        }
      }
      canplayCleanupRef.current = () => cleanups.forEach((cleanup) => cleanup());
      if (bufferedAtPosition) onReady();
    },
    [event.clips, event.type, event.id, eventKey, allEventCameras, needsPlaylist, attachHls, playCamera, clearBuffering, sync]
  );

  // Advance to next segment
  const advanceSegment = useCallback(() => {
    const nextIdx = segmentIdxRef.current + 1;
    if (nextIdx >= event.clips.length) {
      isPlayingRef.current = false;
      setIsPlaying(false);
      videoElsRef.current.forEach((video) => video.pause());
      return;
    }
    segmentIdxRef.current = nextIdx;
    setSegmentIdx(nextIdx);
    loadSegment(nextIdx, 0, true);
  }, [event.clips.length, loadSegment]);
  advanceSegmentRef.current = advanceSegment;

  // Seek to global time
  const seekTo = useCallback(
    (globalTime: number) => {
      const offsets = segmentOffsetsRef.current;
      const requested = Math.max(0, Math.min(globalTime, totalDuration));
      // Find which segment this global time falls in
      let newSegIdx = 0;
      for (let i = event.clips.length - 1; i >= 0; i--) {
        if (requested >= offsets[i]) { newSegIdx = i; break; }
      }
      const target = event.clips[newSegIdx];
      const selection = selectionRef.current;
      const cameras = target ? playbackParticipants(target.cameras as CameraAngle[], selection.layout === "focus" ? selection.focusCamera : null).filter((camera) => newSegIdx !== segmentIdxRef.current || !videoErrorsRef.current.has(camera)) : [];
      const finalSeek = newSegIdx === event.clips.length - 1;
      const boundary = finalSeek && target ? playbackBoundary(offsets[newSegIdx], null, cameras.map((camera) => completedDurationsRef.current[target.timestamp]?.[camera])) : null;
      const clamped = boundary === null ? requested : Math.min(requested, boundary);
      pendingFinalSeekRef.current = finalSeek && boundary === null && cameras.length > 0
        ? { eventKey, timestamp: target.timestamp, time: requested, cameras, ...selection }
        : null;
      if (boundary !== null && clamped === boundary) {
        isPlayingRef.current = false;
        setIsPlaying(false);
        videoElsRef.current.forEach((video) => video.pause());
      }
      const localTime = clamped - offsets[newSegIdx];
      setSeekTarget({ time: clamped });
      setDisplayTime(clamped);
      displayTimeRef.current = clamped;

      if (newSegIdx !== segmentIdxRef.current) {
        segmentIdxRef.current = newSegIdx;
        setSegmentIdx(newSegIdx);
        loadSegment(newSegIdx, localTime, true);
      } else if (cameras.some((cam) => needsPlaylist(cam, localTime))) {
        loadSegment(newSegIdx, localTime, false);
      } else {
        // Failed cameras remain available through their explicit Retry control.
        setEndedCameras(new Set());
        videoElsRef.current.forEach((v, cam) => {
          if (!participantCamerasRef.current.includes(cam) || videoErrorsRef.current.has(cam) || !v.currentSrc) return;
          v.currentTime = cameraSeekTime(localTime, completedDurationsRef.current[target.timestamp]?.[cam]);
          if (isPlayingRef.current) playCamera(cam, v);
        });
      }
    },
    [event.clips, eventKey, loadSegment, totalDuration, playCamera, needsPlaylist]
  );

  // An explicit seek can precede the final playlist becoming complete.
  useEffect(() => {
    const pending = pendingFinalSeekRef.current;
    if (!pending) return;
    if (pending.eventKey !== eventKey || pending.timestamp !== event.clips[segmentIdxRef.current]?.timestamp || pending.layout !== layout || pending.focusCamera !== focusCamera) {
      pendingFinalSeekRef.current = null;
      return;
    }
    const boundary = playbackBoundary(segmentOffsetsRef.current[segmentIdxRef.current], null, pending.cameras.map((camera) => completedDurations[pending.timestamp]?.[camera]));
    if (boundary === null) return;
    pendingFinalSeekRef.current = null;
    if (pending.time >= boundary) seekTo(boundary);
  }, [completedDurations, event.clips, eventKey, layout, focusCamera, seekTo]);

  // Pause and refresh can happen between sync ticks.
  const currentPosition = useCallback(() => {
    const offsets = segmentOffsetsRef.current;
    const index = segmentIdxRef.current;
    samplePlayback(offsets[index], index < offsets.length - 2 ? offsets[index + 1] : null);
    return displayTimeRef.current;
  }, [samplePlayback]);

  // Play/Pause
  const togglePlay = useCallback(() => {
    if (participantCamerasRef.current.length === 0) return;
    if (isPlayingRef.current) {
      currentPosition();
      isPlayingRef.current = false;
      setIsPlaying(false);
      videoElsRef.current.forEach((v) => v.pause());
    } else {
      setPlayerError(null);
      const atLastSegment = segmentIdxRef.current === event.clips.length - 1;
      const playable = participantCamerasRef.current.filter((camera) => !videoErrorsRef.current.has(camera));
      const segmentStart = segmentOffsetsRef.current[segmentIdxRef.current];
      const timestamp = event.clips[segmentIdxRef.current]?.timestamp;
      const completedEnd = playbackBoundary(segmentStart, null, playable.map((camera) => completedDurationsRef.current[timestamp]?.[camera]));
      const atAvailableEnd = hasReachedPlaybackEnd(playable.map((camera) => ({ ended: Boolean(videoElsRef.current.get(camera)?.ended) })))
        || (completedEnd !== null && displayTimeRef.current >= completedEnd);
      if (atLastSegment && atAvailableEnd) seekTo(0);
      isPlayingRef.current = true;
      setIsPlaying(true);
      videoElsRef.current.forEach((v, cam) => {
        if (!participantCamerasRef.current.includes(cam) || videoErrorsRef.current.has(cam) || !v.currentSrc) return;
        v.playbackRate = sync.rate;
        playCamera(cam, v);
      });
    }
  }, [event.clips, seekTo, playCamera, currentPosition, sync]);

  useEffect(() => {
    if (finalDurationKnown && displayTimeRef.current > totalDuration) {
      displayTimeRef.current = totalDuration;
      setDisplayTime(totalDuration);
    }
  }, [finalDurationKnown, totalDuration]);

  const containerRef = useRef<HTMLDivElement>(null);

  // The browser can leave fullscreen through Escape or its own controls.
  useEffect(() => {
    const changed = () => setIsFullscreen(Boolean(document.fullscreenElement && document.fullscreenElement === containerRef.current));
    document.addEventListener("fullscreenchange", changed);
    return () => document.removeEventListener("fullscreenchange", changed);
  }, []);

  const toggleFullscreen = useCallback(async () => {
    setPlayerError(null);
    try {
      if (!document.fullscreenEnabled) throw new Error("This browser does not support fullscreen.");
      const container = containerRef.current;
      if (!container) throw new Error("The player is not available.");
      if (document.fullscreenElement === container) await document.exitFullscreen();
      else await container.requestFullscreen();
    } catch (error) {
      setPlayerError(`The browser could not change fullscreen: ${error instanceof Error ? error.message : String(error)}`);
    }
  }, []);

  // Audio toggle (only front camera has audio)
  const toggleMute = useCallback(() => {
    if (!participantCamerasRef.current.includes("front")) return;
    setIsMuted((prev) => {
      const next = !prev;
      const frontEl = videoElsRef.current.get("front");
      if (frontEl) frontEl.muted = next;
      return next;
    });
  }, []);

  // Playback speed
  const changeRate = useCallback((rate: number) => {
    setPlaybackRate(rate);
    sync.reset(rate);
    setRecovery(null);
    videoElsRef.current.forEach((v) => {
      v.playbackRate = rate;
    });
  }, [sync]);

  // Keep one request per selected camera through ordinary clock ticks.
  // Pausing, seeking out of range or changing the view cancels pending work.
  const mediaEnd = segmentOffsets[segmentIdx] + (participantDuration ?? Infinity);
  const boundary = Math.min(mediaEnd, segmentOffsets[segmentIdx + 1]);
  const upcoming = isPlaying && !segmentLoading && boundary - displayTime <= NEXT_SEGMENT_PREFETCH_WINDOW
    ? event.clips[segmentIdx + 1] : undefined;
  const focused = layout === "focus" ? focusCamera : null;
  useEffect(() => {
    if (upcoming) return prepareNextClip(event, upcoming, focused);
  }, [event, upcoming, focused]);

  // Reset state and load first segment when event changes
  useEffect(() => {
    // Stop existing playback
    isPlayingRef.current = false;
    setIsPlaying(false);
    videoElsRef.current.forEach((v) => v.pause());

    // Destroy all HLS instances (fresh start for new event)
    hlsInstancesRef.current.forEach((hls) => hls.destroy());
    hlsInstancesRef.current.clear();
    hlsSourcesRef.current.clear();
    pendingFinalSeekRef.current = null;
    setCompletedDurationState({ eventKey, durations: {} });

    const offsets = segmentOffsetsRef.current;
    const startTime = Math.max(0, Math.min(initialTime, offsets.at(-1)!));
    let initialSegment = 0;
    for (let index = event.clips.length - 1; index >= 0; index--) {
      if (startTime >= offsets[index]) { initialSegment = index; break; }
    }
    segmentIdxRef.current = initialSegment;
    setSegmentIdx(initialSegment);
    setDisplayTime(startTime);
    displayTimeRef.current = startTime;
    setSeekTarget({ time: startTime });
    setVideoErrors(new Set());
    setBufferingCameras(new Set());
    setEndedCameras(new Set());
    const initialCamera = allEventCameras.find((camera) => event.clips[initialSegment]?.cameras.includes(camera));
    if (initialCamera !== undefined) {
      setFocusCamera(initialCamera);
      selectionRef.current = { ...selectionRef.current, focusCamera: initialCamera };
    }

    const selection = selectionRef.current;
    const available = allEventCameras.filter((camera) => event.clips[initialSegment]?.cameras.includes(camera));
    const cameras = playbackParticipants(available, selection.layout === "focus" ? selection.focusCamera : null);
    if (initialSegment === event.clips.length - 1 && cameras.length > 0) {
      pendingFinalSeekRef.current = { eventKey, timestamp: event.clips[initialSegment].timestamp, time: startTime, cameras, ...selection };
    }

    loadSegment(initialSegment, startTime - offsets[initialSegment], true);
  }, [eventKey, initialTime, loadSegment]);

  // A layout/camera change reconciles sources without resetting playback.
  useEffect(() => {
    const seg = event.clips[segmentIdxRef.current];
    if (!seg) return;
    const key = `${eventKey}/${seg.timestamp}/${participantCamerasRef.current.join(",")}`;
    if (key === loadedParticipantsRef.current) return;
    pendingFinalSeekRef.current = null;
    loadSegment(segmentIdxRef.current, displayTimeRef.current - segmentOffsetsRef.current[segmentIdxRef.current], false);
  }, [layout, focusCamera, event.clips, eventKey, loadSegment]);

  // Cleanup on unmount
  useEffect(() => {
    return () => {
      canplayCleanupRef.current?.();
      hlsInstancesRef.current.forEach((hls) => hls.destroy());
      hlsInstancesRef.current.clear();
      hlsSourcesRef.current.clear();
      videoElsRef.current.forEach((v) => {
        v.pause();
        v.removeAttribute("src");
        v.load();
      });
      videoElsRef.current.clear();
    };
  }, []);

  // Keyboard shortcuts (refs prevent churn from displayTime updates)
  useEffect(() => {
    if (!showShortcuts) return;
    const previous = document.activeElement;
    shortcutsCloseRef.current?.focus();
    return () => { if (previous instanceof HTMLElement) previous.focus(); };
  }, [showShortcuts]);

  useEffect(() => {
    const handle = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      const t = e.target instanceof HTMLElement ? e.target : null;
      if (showShortcuts) {
        if (e.key === "Escape") setShowShortcuts(false);
        // The dialog has only one interactive element.
        if (e.key === "Tab") {
          e.preventDefault();
          shortcutsCloseRef.current?.focus();
        }
        return;
      }
      if (e.altKey || e.ctrlKey || e.metaKey || t?.closest("input, textarea, select") || t?.isContentEditable) return;
      if (t?.closest("button, a") && (e.key === " " || e.key === "Enter")) return;
      switch (e.key) {
        case " ":
          e.preventDefault();
          togglePlay();
          break;
        case "ArrowLeft":
          e.preventDefault();
          if (e.shiftKey) {
            // Shift+Left: jump to previous segment
            if (segmentIdxRef.current > 0) {
              seekTo(segmentOffsetsRef.current[segmentIdxRef.current - 1]);
            }
          } else {
            seekTo(displayTimeRef.current - RECORDING_NAVIGATION.seekStepSec);
          }
          break;
        case "ArrowRight":
          e.preventDefault();
          if (e.shiftKey) {
            // Shift+Right: jump to next segment
            if (segmentIdxRef.current < segmentOffsetsRef.current.length - 2) {
              seekTo(segmentOffsetsRef.current[segmentIdxRef.current + 1]);
            }
          } else {
            seekTo(displayTimeRef.current + RECORDING_NAVIGATION.seekStepSec);
          }
          break;
        case "[":
          if (onNavigate && hasPrev) onNavigate(-1);
          break;
        case "]":
          if (onNavigate && hasNext) onNavigate(1);
          break;
        case "f":
          setLayout((l) => (l === "focus" ? "grid" : "focus"));
          break;
        case "Escape":
          if (document.fullscreenElement && document.fullscreenElement === containerRef.current) {
            e.preventDefault();
            void toggleFullscreen();
          } else onBack();
          break;
        case "?":
          if (allEventCameras.length > 0) setShowShortcuts((s) => !s);
          break;
        case "m":
          toggleMute();
          break;
        case "t":
          setShowTelemetry((s) => !s);
          break;
        case "1": case "2": case "3": case "4": case "5": case "6": {
          const idx = parseInt(e.key) - 1;
          if (idx < allEventCameras.length) {
            setFocusCamera(allEventCameras[idx]);
            setLayout("focus");
          }
          break;
        }
      }
    };
    window.addEventListener("keydown", handle);
    return () => window.removeEventListener("keydown", handle);
  }, [togglePlay, seekTo, onBack, onNavigate, hasPrev, hasNext, toggleMute, allEventCameras, showShortcuts, toggleFullscreen]);

  const recordedClock = event.clips.length ? recordingClockAt(event.clips, displayTime) : null;
  const wallClockDisplay = recordedClock === null ? null
    : `${WALL_CLOCK_FORMATTER.format(recordedClock.wallTimeMs)} ${formatUtcOffset(recordedClock.utcOffsetMs)}`;
  const headerDateDisplay = useMemo(
    () => HEADER_DATE_FORMATTER.format(recordingWallTimeMs(event.timestamp)),
    [event.timestamp]
  );

  const { label: badgeLabel, color: badgeColor } = BADGE_MAP[event.type];

  const navigation = (
    <div className="player-nav-group">
      <button onClick={onBack} className="player-back-btn" aria-label="Back to browse">
        <Icon name="back" /><span>Back</span>
      </button>
      {onNavigate && (hasPrev || hasNext) && (
        <div className="player-recording-nav" role="group" aria-label="Recording navigation">
          <span className="player-nav-label">Recordings</span>
          <button
            onClick={() => onNavigate(-1)}
            disabled={!hasPrev}
            className="player-nav-btn"
            title="Previous recording ([)"
            aria-label="Previous recording"
          >
            <Icon name="previous" />
          </button>
          <button
            onClick={() => onNavigate(1)}
            disabled={!hasNext}
            className="player-nav-btn"
            title="Next recording (])"
            aria-label="Next recording"
          >
            <Icon name="next" />
          </button>
        </div>
      )}
      <button onClick={() => onRefresh(currentPosition())} className="player-back-btn player-refresh-btn" aria-label="Refresh recording" title="Refresh recording"><Icon name="refresh" size={16} /></button>
    </div>
  );

  const header = (
    <header className="player-header">
      {navigation}
      <div className="player-header-info">
        <span
          className="player-badge"
          style={{ color: badgeColor }}
        >
          {badgeLabel}
        </span>
        <h1
          ref={recordingTitleRef}
          tabIndex={-1}
          className="player-header-title"
          aria-label={`${badgeLabel} recording from ${headerDateDisplay}${event.city ? ` in ${event.city}` : ""}`}
        >
          {event.city}
          <span className={event.city ? "player-header-date" : undefined} title="Recorded local time">
            {event.city && <span className="player-date-separator"> · </span>}
            {headerDateDisplay}
          </span>
        </h1>
        {event.reason && (
          <span className="player-header-reason">
            {formatReason(event.reason)}
          </span>
        )}
        {event.lat != null && event.lon != null && (
          <a
            href={`https://maps.google.com/?q=${event.lat},${event.lon}`}
            target="_blank"
            rel="noopener noreferrer"
            className="player-header-gps"
            title={`${event.lat.toFixed(4)}, ${event.lon.toFixed(4)}`}
          >
            <Icon name="pin" size={16} /><span className="sr-only">Open in Google Maps</span>
          </a>
        )}
      </div>

      {allEventCameras.length > 0 && (
        <div className="player-view-actions">
          <div className="player-layout-toggle" role="group" aria-label="Layout">
            {(["grid", "focus"] as const).map((l) => (
              <button
                key={l}
                onClick={() => setLayout(l)}
                className={`player-layout-btn ${layout === l ? "active" : ""}`}
                aria-pressed={layout === l}
              >
                <Icon name={l} size={16} /><span>{l === "grid" ? "Grid" : "Focus"}</span>
              </button>
            ))}
          </div>
          <button
            className={`player-view-btn ${showTelemetry ? "active" : ""}`}
            aria-pressed={showTelemetry}
            title={`${showTelemetry ? "Hide" : "Show"} driving data (T)`}
            onClick={() => setShowTelemetry((visible) => !visible)}
          >
            <Icon name="stats" /><span>Driving data</span>
          </button>
          <button
            className={`player-view-btn ${isFullscreen ? "active" : ""}`}
            aria-label={document.fullscreenEnabled ? (isFullscreen ? "Exit fullscreen" : "Enter fullscreen") : "Fullscreen unavailable in this browser"}
            aria-pressed={isFullscreen}
            disabled={!document.fullscreenEnabled}
            title={document.fullscreenEnabled ? (isFullscreen ? "Exit fullscreen" : "Enter fullscreen") : "This browser does not support fullscreen"}
            onClick={toggleFullscreen}
          >
            <Icon name={isFullscreen ? "collapse" : "expand"} /><span>Fullscreen</span>
          </button>
        </div>
      )}
      {allEventCameras.length > 0 && layout === "focus" && (
        <label className="player-camera-picker">
          <span>Camera</span>
          <select className="player-camera-select" aria-label="Focused camera" value={focusCamera} onChange={(e) => setFocusCamera(e.target.value as CameraAngle)}>
            {allEventCameras.map((camera) => <option key={camera} value={camera}>{CAMERA_LABELS[camera]}</option>)}
          </select>
        </label>
      )}
      {allEventCameras.length > 0 && <button
        className="player-shortcuts-hint"
        onClick={() => setShowShortcuts((s) => !s)}
        aria-label="Keyboard shortcuts"
      >
        <Icon name="help" />
      </button>}
    </header>
  );

  if (allEventCameras.length === 0) {
    return (
      <main className="player-container" ref={containerRef}>
        {header}
        <div className="player-empty">
          <h2>No archived video</h2>
          <p>This recording has no playable video files in the archive.</p>
        </div>
      </main>
    );
  }

  return (
    <main className={`player-container${showTelemetry ? " player-container-with-data" : ""}`} ref={containerRef}>
      {/* Header */}
      {header}

      {playerError && <p className="player-media-status" role="alert">{playerError}</p>}
      {allCamerasFailed && (
        <p className="player-media-status" role="alert">{layout === "focus" ? "This camera failed to load. Retry it or choose another camera." : "All cameras failed to load for this segment. Retry a camera to try again."}</p>
      )}

      {showShortcuts && (
        <div className="player-shortcuts-overlay" onClick={() => setShowShortcuts(false)}>
          <div className="player-shortcuts-panel" role="dialog" aria-modal="true" aria-labelledby="player-shortcuts-title" onClick={(e) => e.stopPropagation()} onKeyDown={(e) => { if (e.key === "Tab") { e.preventDefault(); shortcutsCloseRef.current?.focus(); } }}>
            <div className="player-shortcuts-title" id="player-shortcuts-title">
              Keyboard Shortcuts
              <button ref={shortcutsCloseRef} className="player-shortcuts-close" onClick={() => setShowShortcuts(false)} aria-label="Close">&times;</button>
            </div>
            <div className="player-shortcuts-grid">
              {([
                ["Space", "Play / Pause"],
                ["\u2190 \u2192", "Seek \u00b15 seconds"],
                ["Shift+\u2190 \u2192", "Previous / Next segment"],
                ["Home / End", "First / Last position on timeline"],
                ["Page Up / Down", "Seek by timeline window"],
                ["[ ]", "Previous / Next recording"],
                ["F", "Toggle grid / focus layout"],
                ["M", "Mute / Unmute"],
                ["T", "Toggle telemetry HUD"],
                ["1\u20136", "Switch camera"],
                ["Esc", "Exit fullscreen / Back to browse"],
              ] as const).map(([key, desc]) => (
                <div key={key} className="player-shortcut-row">
                  <kbd>{key}</kbd>
                  <span>{desc}</span>
                </div>
              ))}
            </div>
          </div>
        </div>
      )}

      {/* Video area: stable DOM — all cameras always rendered, inactive hidden */}
      <div className={`player-videos player-videos-${layout}`} data-cameras={allEventCameras.length}>
        {bookmarkNotice && bookmarkNotice !== dismissedNotice && (
          <div className="player-bookmark-notice" role="status">
            <span>{bookmarkNotice}</span>
            <button onClick={() => onRefresh(currentPosition())}>Refresh</button>
            <button aria-label="Dismiss update" onClick={() => {
              setDismissedNotice(bookmarkNotice);
              recordingTitleRef.current?.focus();
            }}><Icon name="close" size={14} /></button>
          </div>
        )}
        {allEventCameras.map((cam) => {
          const isActive = activeCameras.includes(cam);
          const video = videoElsRef.current.get(cam);
          const hls = hlsInstancesRef.current.get(cam);
          const source = hlsSourcesRef.current.get(cam);
          const completedDuration = segment && completedDurations[segment.timestamp]?.[cam];
          const atCompletedEnd = completedDuration !== undefined && displayTime >= segmentOffsets[segmentIdx] + completedDuration;
          const initialLoading = bufferingCameras.has(cam) && (!video || video.readyState < 2 || (hls && hls.latestLevelDetails?.url !== source?.url));
          const isFocused = cam === focusCamera && layout === "focus";
          const isOverlayCam = (layout === "focus" && cam === focusCamera) ||
            (layout === "grid" && cam === "front");
          const showOverlay = participantCameras.includes(cam) && !inRecordingGap && showTelemetry && currentTelemFrame && isOverlayCam;
          const showTelemLoading = participantCameras.includes(cam) && showTelemetry && telemetryLoading && !currentTelemFrame && isOverlayCam;
          return (
            <div
              key={cam}
              className={`player-video-cell ${isFocused ? "focused" : ""}`}
              hidden={layout === "focus" && (!isActive || !isFocused)}
              onClick={isFocused && isActive ? togglePlay : undefined}
              onDoubleClick={isFocused ? toggleFullscreen : undefined}
            >
              <video
                ref={videoRefs.get(cam)}
                muted={cam === "front" ? isMuted : true}
                playsInline
                aria-label={`${CAMERA_LABELS[cam]} camera`}
                style={{ visibility: !isActive || inRecordingGap || initialLoading ? "hidden" : undefined }}
                onError={(e) => {
                  // Only report error if video has media loaded (ignore errors from clearing src)
                  if ((e.target as HTMLVideoElement).currentSrc) handleVideoError(cam);
                }}
                onEnded={() => handleEnded(cam)}
                onWaiting={() => handleWaiting(cam)}
                onLoadedData={() => handleMediaReady(cam)}
                onCanPlay={() => handleMediaReady(cam)}
                onPlaying={() => handlePlaying(cam)}
              />
              {layout === "grid" && isActive ? (
                <button type="button" className="player-focus-cell" aria-label={`Focus ${CAMERA_LABELS[cam]} camera`}
                  onClick={() => {
                    setFocusCamera(cam);
                    setLayout("focus");
                    recordingTitleRef.current?.focus({ preventScroll: true });
                  }}>
                  <span className="player-cam-label">{CAMERA_LABELS[cam]}</span>
                </button>
              ) : (
                <span className="player-cam-label">{CAMERA_LABELS[cam]}</span>
              )}
              {layout === "grid" && !isActive && <span className="player-missing">No footage</span>}
              {bufferingCameras.has(cam) && !videoErrors.has(cam) && (
                <span className="player-video-buffering" role="status">{initialLoading ? "Loading" : "Buffering"} {CAMERA_LABELS[cam]}...</span>
              )}
              {!inRecordingGap && (endedCameras.has(cam) || atCompletedEnd) && !videoErrors.has(cam) && (
                <span className="player-video-ended">End of clip</span>
              )}
              {isActive && videoErrors.has(cam) && (
                <button
                  className="player-video-error player-video-retry"
                  aria-label={`Retry ${CAMERA_LABELS[cam]} camera`}
                  onClick={(e) => { e.stopPropagation(); retryCamera(cam); }}
                >
                  Failed to load &middot; Retry
                </button>
              )}
              {showOverlay && <TelemetryOverlay frame={currentTelemFrame} />}
              {showTelemLoading && <div className="telem-loading">Loading telemetry...</div>}
            </div>
          );
        })}
        {layout === "grid" && recovery && !inRecordingGap && (
          <div className="player-sync-status" role="status">
            <span>{recovery === "buffering" ? "Buffering cameras…" : "1× to keep cameras in sync"}</span>
            <button type="button" onClick={() => changeRate(playbackRate)}>Retry {playbackRate}×</button>
          </div>
        )}
        {selectedCameraMissing && (
          <div className="player-loading-overlay" role="status">{CAMERA_LABELS[focusCamera]} camera has no recorded video in this segment. Choose another camera or segment.</div>
        )}
        {inRecordingGap && <div className="player-loading-overlay" role="status">{layout === "focus" ? "This camera has no video for this interval. Choose another camera or use Next segment." : "No archived video for this interval. Use Next segment to continue."}</div>}
      </div>

      {layout === "focus" && allEventCameras.length > 1 && (
        <div className="player-camera-strip" role="group" aria-label="Camera angles">
          {allEventCameras.map((camera) => (
            <button type="button" key={camera} aria-pressed={focusCamera === camera}
              disabled={!activeCameras.includes(camera)} onClick={() => setFocusCamera(camera)}>
              <Icon name={camera === focusCamera ? "check" : "video"} size={15} />{CAMERA_LABELS[camera]}
            </button>
          ))}
        </div>
      )}

      {event.clips.length > 0 && totalDuration > 0 && <RecordingNavigation
        key={eventKey}
        clips={event.clips}
        total={totalDuration}
        position={displayTime}
        seekTarget={seekTarget}
        offsets={segmentOffsets}
        durations={timeline.durations}
        completed={completedSegments}
        triggers={triggerTimesGlobal}
        loading={segmentLoading}
        estimated={timeline.estimated}
        footageEnd={segmentIdx === event.clips.length - 1 && participantDuration !== null && segmentOffsets[segmentIdx] + participantDuration < totalDuration ? segmentOffsets[segmentIdx] + participantDuration : null}
        onSeek={seekTo}
      />}

      {/* Transport controls */}
      <div className="player-controls">
        <button
          onClick={togglePlay}
          className="player-play-btn"
          disabled={allCamerasFailed || participantCameras.length === 0}
          aria-label={isPlaying ? "Pause" : "Play"}
        >
          {isPlaying ? (
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
              <rect x="6" y="4" width="4" height="16" />
              <rect x="14" y="4" width="4" height="16" />
            </svg>
          ) : (
            <Icon name="play" size={19} />
          )}
        </button>

        <button
          onClick={toggleMute}
          className="player-mute-btn"
          disabled={!audioAvailable}
          aria-label={audioAvailable ? (isMuted ? "Unmute" : "Mute") : "Audio is available only when the Front camera is active"}
          title={audioAvailable ? (isMuted ? "Unmute (M)" : "Mute (M)") : "Audio is available only when the Front camera is active"}
        >
          {isMuted ? (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
              <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0014 8.3v1.5a3 3 0 010 4.4v1.5a4.5 4.5 0 002.5-3.7z"/>
              <path d="M2 2l20 20" stroke="currentColor" strokeWidth="2" fill="none"/>
            </svg>
          ) : (
            <svg width="16" height="16" viewBox="0 0 24 24" fill="currentColor">
              <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0014 8.3v1.5a3 3 0 010 4.4v1.5a4.5 4.5 0 002.5-3.7zM14 3.2v1.5a8.5 8.5 0 010 14.6v1.5a10 10 0 000-17.6z"/>
            </svg>
          )}
        </button>

        {triggerTimesGlobal.map((time) => {
          const offset = formatUtcOffset(recordingClockAt(event.clips, time).utcOffsetMs);
          const label = triggerTimesGlobal.length > 1 ? `Jump to possible event moment ${offset}` : "Jump to event moment";
          return <button key={time} onClick={() => seekTo(time)} className="player-trigger-btn" title={label} aria-label={label}>
            Event{triggerTimesGlobal.length > 1 ? ` ${offset}` : ""}
          </button>;
        })}

        <span className="player-time">
          <span>{formatTime(displayTime)} / {timeline.estimated ? "~" : ""}{formatTime(totalDuration)}</span>
          {wallClockDisplay && (
            <span className="player-wall-clock" title="Recorded local time"> {wallClockDisplay}</span>
          )}
        </span>

        {event.clips.length > 1 && <div className="player-segment-group" role="group" aria-label="Segment navigation">
          <span className="player-nav-label">Clips</span>
          <button
            className="player-segment-btn"
            disabled={segmentIdx === 0}
            onClick={() => seekTo(segmentOffsetsRef.current[segmentIdx - 1])}
            title="Previous segment (Shift+Left)"
            aria-label="Previous segment"
          >
            <Icon name="previous" />
          </button>
          <span className="player-segment" aria-label={`Segment ${segmentIdx + 1} of ${event.clips.length}`}>
            {segmentIdx + 1}/{event.clips.length}
          </span>
          <button
            className="player-segment-btn"
            disabled={segmentIdx >= event.clips.length - 1}
            onClick={() => seekTo(segmentOffsetsRef.current[segmentIdx + 1])}
            title="Next segment (Shift+Right)"
            aria-label="Next segment"
          >
            <Icon name="next" />
          </button>
        </div>}

        <label className="player-speed-group">
          <span>Speed</span>
          <select className="player-speed-select" aria-label="Playback speed" value={playbackRate} onChange={(e) => changeRate(Number(e.target.value))}>
            {SPEED_OPTIONS.map((rate) => <option key={rate} value={rate}>{rate}×</option>)}
          </select>
        </label>
      </div>
      {showTelemetry && <DrivingDataPanel frame={inRecordingGap ? null : currentTelemFrame} data={telemetryData} loading={telemetryLoading} error={telemetryError} available={telemetryAvailable} />}
    </main>
  );
}
