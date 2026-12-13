import { useState, useRef, useCallback, useEffect, useMemo } from "react";
import type Hls from "hls.js/light";
import { CameraStreams } from "../cameraStreams";
import { hlsManifestUrl } from "../api";
import { prepareNextClip } from "../clipPrefetch";
import type { DashcamEvent, CameraAngle } from "../types";
import { ALL_CAMERAS, CAMERA_LABELS, formatReason } from "../types";
import { CameraSync, cameraSeekTime, lowOnData, SYNC_THRESHOLD } from "../cameraSync";
import { usePlaybackState } from "../usePlaybackState";
import { useTelemetry } from "../useTelemetry";
import { TelemetryOverlay } from "./TelemetryOverlay";
import { Icon } from "./Icon";
import { DrivingDataPanel } from "./DrivingDataPanel";
import { hasReachedPlaybackEnd, playbackBoundary, playbackParticipants, playbackTimeline, recordingWallTimeMs, recordingClockAt, recordingSegmentAt, recordingTimeCandidates, formatUtcOffset, type CompletedDurations } from "../playback";
import { OpeningImage } from "./OpeningImage";
import { RecordingNavigation } from "./RecordingNavigation";
import { PlayerShortcuts } from "./PlayerShortcuts";
import { GridQuality, useGridQuality } from "./GridQuality";
import { formatPlaybackTime as formatTime, RECORDING_NAVIGATION } from "../recordingNavigation";
import "./Player.css";

interface Props {
  engine?: typeof Hls;
  event: DashcamEvent;
  archiveNotice?: string;
  initialTime: number;
  cardImage?: WeakRef<HTMLImageElement>;
  onBack: () => void;
  onPosition?: (event: DashcamEvent, seconds: number) => void;
  onRefresh: (position: () => number, reload: boolean) => void;
  refreshing?: boolean;
  refreshError?: string;
  onNavigate?: (direction: -1 | 1) => void;
  hasPrev?: boolean;
  hasNext?: boolean;
}

type Layout = "grid" | "focus";

const SYNC_INTERVAL = 200; // ms - how often to check sync
const SPEED_OPTIONS = [0.5, 1, 1.5, 2];
const NEXT_SEGMENT_PREFETCH_WINDOW = 15; // seconds before boundary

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

export function Player({ event, engine, archiveNotice, initialTime, cardImage, onBack, onPosition, onRefresh, refreshing, refreshError, onNavigate, hasPrev, hasNext }: Props) {
  const recordingTitleRef = useRef<HTMLHeadingElement>(null);
  const [dismissedNotice, setDismissedNotice] = useState<string>();
  const [openingCard, setOpeningCard] = useState(cardImage);
  const openingImage = openingCard === cardImage ? openingCard?.deref() : undefined;
  const [layout, setLayout] = useState<Layout>("focus");
  const qualityControl = useRef<HTMLSelectElement>(null);
  const [focusCamera, setFocusCamera] = useState<CameraAngle>("front");
  const { state, live, update, setCamera } = usePlaybackState(initialTime);
  const { isPlaying, displayTime, segmentIdx, segmentLoading, videoErrors, bufferingCameras, endedCameras } = state;
  const [seekTarget, setSeekTarget] = useState({ time: initialTime });
  const [playbackRate, setPlaybackRate] = useState(1);
  const [isMuted, setIsMuted] = useState(true);
  const [showTelemetry, setShowTelemetry] = useState(false);
  const [isFullscreen, setIsFullscreen] = useState(false);
  const [playerError, setPlayerError] = useState<string | null>(null);
  const eventKey = `${event.type}/${event.id}`;
  const [completedDurationState, setCompletedDurationState] = useState<{ eventKey: string; durations: CompletedDurations }>({ eventKey, durations: {} });
  const completedDurations = completedDurationState.eventKey === eventKey ? completedDurationState.durations : {};
  const completedDurationsRef = useRef(completedDurations);
  completedDurationsRef.current = completedDurations;
  const pendingFinalSeekRef = useRef<{ eventKey: string; timestamp: string; time: number; cameras: CameraAngle[]; layout: Layout; focusCamera: CameraAngle } | null>(null);
  const [streams] = useState(() => new CameraStreams(engine));
  const eventKeyRef = useRef(eventKey);
  eventKeyRef.current = eventKey;

  useEffect(() => {
    if (document.hasFocus() && document.activeElement === document.body) {
      recordingTitleRef.current?.focus({ preventScroll: true });
    }
  }, []);

  // Refs for mutable state (avoid stale closures)
  const videoElsRef = useRef<Map<CameraAngle, HTMLVideoElement>>(new Map());
  const [sync] = useState(() => new CameraSync());
  const [recovery, setRecovery] = useState<"buffering" | "limited" | null>(null);
  const { mode, preview, select: selectQuality, startSmall } = useGridQuality(
    eventKey, layout === "grid", isPlaying && !segmentLoading && recovery !== null, videoErrors.size > 0,
  );
  const segmentOffsetsRef = useRef<number[]>([0]);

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
  const selectionRef = useRef({ layout, focusCamera, preview });
  selectionRef.current = { layout, focusCamera, preview };
  const loadedParticipantsRef = useRef({ key: "", preview: false });
  const allCamerasFailed = participantCameras.length > 0 && participantCameras.every((camera) => videoErrors.has(camera));
  const audioAvailable = participantCameras.includes("front");
  const { frame: currentTelemFrame, data: telemetryData, loading: telemetryLoading, error: telemetryError, available: telemetryAvailable } =
    useTelemetry(event, showTelemetry && participantCameras.length > 0 ? segmentIdx : -1, displayTime, segmentOffsets);

  useEffect(() => {
    sync.reset(playbackRate);
    setRecovery(null);
  }, [sync, playbackRate, layout, preview, eventKey, isPlaying]);

  const videoRefs = useMemo(() => new Map(ALL_CAMERAS.map((camera) => [
    camera,
    (el: HTMLVideoElement | null) => {
      if (el) videoElsRef.current.set(camera, el);
      else videoElsRef.current.delete(camera);
    },
  ])), []);

  // --- HLS helpers ---

  const clearBuffering = useCallback((cam: CameraAngle) => {
    setOpeningCard(undefined);
    setCamera("bufferingCameras", cam, false);
  }, []);

  const handleVideoError = useCallback((cam: CameraAngle) => {
    if (!participantCamerasRef.current.includes(cam)) return;
    if (pendingFinalSeekRef.current?.cameras.includes(cam)) pendingFinalSeekRef.current = null;
    setCamera("videoErrors", cam, true);
    clearBuffering(cam);
    streams.release(cam);
    if (participantCamerasRef.current.length > 0 && participantCamerasRef.current.every((camera) => live.current.videoErrors.has(camera))) {
      streams.cancelStart();
      update({ segmentLoading: false, isPlaying: false });
      streams.pause();
    }
  }, [clearBuffering, streams]);

  const playCamera = useCallback((camera: CameraAngle, video: HTMLVideoElement) => {
    if (sync.holding || !participantCamerasRef.current.includes(camera) || live.current.videoErrors.has(camera)) return;
    const source = streams.get(camera);
    if (source?.video !== video) return;
    const localTime = live.current.displayTime - segmentOffsetsRef.current[live.current.segmentIdx];
    const duration = completedDurationsRef.current[source.timestamp]?.[camera];
    if (duration !== undefined && localTime >= duration) {
      video.pause();
      const boundary = playbackBoundary(0, null, participantCamerasRef.current.filter((cam) => !live.current.videoErrors.has(cam)).map((cam) => completedDurationsRef.current[source.timestamp]?.[cam]));
      if (live.current.segmentIdx === segmentOffsetsRef.current.length - 2 && boundary !== null && localTime >= boundary) {
        update({ isPlaying: false });
      }
      return;
    }
    // Calling play() while MediaSource is still appending its first
    // frame can hang WebKit. Muted cameras can wait for loadeddata.
    // Keep native HLS and audible playback inside the user gesture.
    if (source.hls && video.muted && video.readyState < 2) return;
    const attempt = video.play();
    source.lastPlay = attempt;
    attempt.catch((error: unknown) => {
      // A quick pause and resume can cancel an older attempt on the same
      // attachment after its replacement has already begun playing.
      if (source.lastPlay !== attempt || streams.get(camera) !== source ||
          sync.holding || !live.current.isPlaying || !participantCamerasRef.current.includes(camera)) return;
      update({ isPlaying: false });
      streams.pause();
      setPlayerError(`Playback could not start: ${error instanceof Error ? error.message : String(error)}`);
    });
  }, [sync, streams]);

  const handleMediaReady = useCallback((cam: CameraAngle) => {
    const source = streams.get(cam);
    if (!source || source.eventKey !== eventKeyRef.current || !participantCamerasRef.current.includes(cam) || !streams.ready(cam)) return;
    const wasBuffering = live.current.bufferingCameras.has(cam);
    clearBuffering(cam);
    const { video } = source;
    if (wasBuffering && live.current.isPlaying && !live.current.segmentLoading && video.paused && !video.ended) {
      playCamera(cam, video);
    }
  }, [clearBuffering, playCamera, streams]);

  const recordCompletedDuration = useCallback((cam: CameraAngle, url: string, duration: number) => {
    const source = streams.get(cam);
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
  }, [handleVideoError, streams]);

  const attachHls = useCallback((cam: CameraAngle, timestamp: string, startPosition: number) => {
    const video = videoElsRef.current.get(cam);
    if (!video) return;
    const { layout, preview } = selectionRef.current;
    const url = hlsManifestUrl(event.type, event.id, timestamp, cam, startPosition, preview);
    streams.attach(cam, video, {
      url, eventKey: eventKeyRef.current, timestamp, startPosition, preview, focused: layout === "focus",
    }, handleVideoError, recordCompletedDuration);
  }, [event.type, event.id, handleVideoError, recordCompletedDuration, streams]);

  // Ended events avoid an extra sync interval at each file change. The
  // sampling loop uses the same check if the browser missed a notification.
  const advanceSegmentRef = useRef<() => void>(() => {});
  const advanceIfEnded = useCallback((playable: CameraAngle[]) => {
    if (!live.current.isPlaying || live.current.segmentLoading) return false;
    const videos = playable.map((camera) => videoElsRef.current.get(camera));
    if (!hasReachedPlaybackEnd(videos.map((video) => ({ ended: Boolean(video?.ended) })))) return false;
    const segmentStart = segmentOffsetsRef.current[live.current.segmentIdx];
    const end = segmentStart + Math.max(...videos.map((video) => video!.currentTime));
    update({ displayTime: Math.max(live.current.displayTime, end) });
    advanceSegmentRef.current();
    return true;
  }, []);

  const handleEnded = useCallback((cam: CameraAngle) => {
    // Ignore ended events during segment loading (stale events from previous segment)
    if (live.current.segmentLoading || !participantCamerasRef.current.includes(cam)) return;
    const video = videoElsRef.current.get(cam);
    const source = streams.get(cam);
    if (!video?.ended || !source) return;
    recordCompletedDuration(cam, source.url, video.duration);
    if (advanceIfEnded(participantCamerasRef.current.filter((camera) => !live.current.videoErrors.has(camera)))) return;
    setCamera("endedCameras", cam, true);
  }, [advanceIfEnded, recordCompletedDuration, streams]);

  const handleWaiting = useCallback((cam: CameraAngle) => {
    if (!participantCamerasRef.current.includes(cam) || live.current.videoErrors.has(cam)) return;
    setCamera("bufferingCameras", cam, true);
  }, []);

  const handlePlaying = useCallback((cam: CameraAngle) => {
    handleMediaReady(cam);
    setCamera("endedCameras", cam, false);
  }, [handleMediaReady]);

  // --- Retry ---

  const retryCamera = useCallback((cam: CameraAngle) => {
    const seg = event.clips[live.current.segmentIdx];
    if (!seg || !participantCamerasRef.current.includes(cam)) return;

    setCamera("videoErrors", cam, false);

    const localTime = live.current.displayTime - segmentOffsetsRef.current[live.current.segmentIdx];
    handleWaiting(cam);
    const seekTime = cameraSeekTime(localTime, completedDurationsRef.current[seg.timestamp]?.[cam]);
    attachHls(cam, seg.timestamp, seekTime);

    // Sync to current displayTime
    const v = videoElsRef.current.get(cam);
    if (v) {
      v.currentTime = seekTime;
      v.playbackRate = sync.rate;
      if (live.current.isPlaying) playCamera(cam, v);
    }
  }, [event.clips, attachHls, playCamera, handleWaiting, sync]);

  // Follow the first healthy camera (normally Front, which carries audio).
  // Elapsed wall time also includes stalls, delayed timers and time spent
  // seeking. Using it to drive the video makes it skip frames after a stall.
  const samplePlayback = useCallback((segmentStart: number, boundary: number | null) => {
    if (!live.current.isPlaying || live.current.segmentLoading) return;
    const previous = live.current.displayTime;
    for (const camera of participantCamerasRef.current) {
      if (live.current.videoErrors.has(camera) || live.current.bufferingCameras.has(camera)) continue;
      const video = videoElsRef.current.get(camera);
      if (!video?.currentSrc || video.paused || video.ended || video.seeking || video.readyState < 3) continue;
      const time = segmentStart + video.currentTime;
      if (time < previous - SYNC_THRESHOLD) continue; // a camera still catching up
      const next = Math.max(previous, Math.min(time, boundary ?? Infinity));
      if (next !== previous) {
        update({ displayTime: next });
      }
      return camera;
    }
  }, []);

  const synchronize = useCallback(() => {
    if (!live.current.isPlaying || live.current.segmentLoading) return;

    const segOff = segmentOffsetsRef.current[live.current.segmentIdx] || 0;
    const active = participantCamerasRef.current;
    if (active.length > 1) streams.balanceBuffers();
    const errors = live.current.videoErrors;
    const buffering = live.current.bufferingCameras;
    const playable = active.filter((cam) => !errors.has(cam));
    if (active.length > 0 && playable.length === 0) {
      update({ isPlaying: false });
      return;
    }
    if (advanceIfEnded(playable)) return;
    const cameraDurations = playable.map((cam) => {
      const source = streams.get(cam);
      return source ? completedDurationsRef.current[source.timestamp]?.[cam] : undefined;
    });
    const nextStart = live.current.segmentIdx < segmentOffsetsRef.current.length - 2 ? segmentOffsetsRef.current[live.current.segmentIdx + 1] : null;
    const boundary = playbackBoundary(segOff, nextStart, cameraDurations);

    const leader = samplePlayback(segOff, boundary);

    const now = performance.now();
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
      if (!holding) streams.pause({ position: live.current.displayTime - segOff, rate: sync.rate });
      return;
    }

    // Correct each camera independently. On a loaded grid a seek can take
    // longer than one tick, so repeated seeks never let the decoder catch up.
    const expectedLocal = live.current.displayTime - segOff;
    const finishingLastSegment = nextStart === null && boundary !== null && live.current.displayTime >= boundary;

    for (const cam of active) {
      const v = videoElsRef.current.get(cam);
      if (!v?.currentSrc || errors.has(cam) || v.seeking) continue;
      // Skip videos past their data range (short cameras)
      if (v.ended || (isFinite(v.duration) && expectedLocal > v.duration + 0.5)) continue;
      // Resume videos that should be playing but got paused (e.g., ended then seeked)
      if (v.paused && !buffering.has(cam)) {
        v.playbackRate = sync.rate;
        playCamera(cam, v);
      }
      if (finishingLastSegment || v.readyState < 2 || buffering.has(cam)) continue;
      // If every decoder is waiting, the last sample is stale. A seek
      // back to that timestamp would interrupt the decoder trying to catch up.
      if (!leader) continue;
      const source = streams.get(cam);
      const duration = source && completedDurationsRef.current[source.timestamp]?.[cam];
      sync.correct(v, expectedLocal, duration, cam !== leader, now);
    }

    // Auto-advance at the next clip's recorded time.
    if (nextStart !== null && boundary !== null && live.current.displayTime >= boundary) {
      advanceSegmentRef.current();
    }
  }, [advanceIfEnded, samplePlayback, playCamera, sync, playbackRate, streams]);

  useEffect(() => {
    if (!isPlaying || segmentLoading) return;
    const interval = setInterval(synchronize, SYNC_INTERVAL);
    return () => clearInterval(interval);
  }, [isPlaying, segmentLoading, synchronize]);

  const needsPlaylist = useCallback((camera: CameraAngle, position: number) => {
    const source = streams.get(camera);
    return source !== undefined && completedDurationsRef.current[source.timestamp]?.[camera] === undefined
      && streams.needsPlaylist(camera, position);
  }, [streams]);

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
      const key = `${eventKey}/${seg.timestamp}/${participants.join(",")}`;
      if (loadedParticipantsRef.current.key && loadedParticipantsRef.current.key !== key) setOpeningCard(undefined);
      const changedQuality = loadedParticipantsRef.current.preview !== selection.preview;
      loadedParticipantsRef.current = { key, preview: selection.preview };

      streams.cancelStart();
      const errors = newSegment || changedQuality ? new Set<CameraAngle>() : live.current.videoErrors;
      const playable = participants.filter((camera) => !errors.has(camera));
      update({
        segmentIdx: idx,
        displayTime: segmentOffsetsRef.current[idx] + seekTime,
        segmentLoading: playable.length > 0,
        videoErrors: errors,
        bufferingCameras: new Set(playable),
        endedCameras: new Set(),
      });
      setPlayerError(null);

      for (const camera of videoElsRef.current.keys()) {
        if (!participants.includes(camera)) streams.release(camera);
      }

      if (playable.length === 0) {
        update({ isPlaying: false });
        return;
      }

      const onReady = () => {
        update({ segmentLoading: false });
        const localTime = live.current.displayTime - segmentOffsetsRef.current[idx];
        for (const camera of playable) {
          const video = videoElsRef.current.get(camera);
          if (!video || !participantCamerasRef.current.includes(camera)) continue;
          const completedDuration = completedDurationsRef.current[seg.timestamp]?.[camera];
          const target = cameraSeekTime(localTime, completedDuration);
          if (Math.abs(video.currentTime - target) > SYNC_THRESHOLD) video.currentTime = target;
          video.playbackRate = sync.rate;
          if (live.current.isPlaying && video.paused) playCamera(camera, video);
        }
      };

      let bufferedAtPosition = false;
      for (const camera of playable) {
        const video = videoElsRef.current.get(camera);
        if (!video) continue;
        const source = streams.get(camera);
        const cameraTime = cameraSeekTime(seekTime, completedDurationsRef.current[seg.timestamp]?.[camera]);
        const sameSource = source?.eventKey === eventKey && source.timestamp === seg.timestamp
          && source.preview === selection.preview && source.video === video && !needsPlaylist(camera, cameraTime);
        if (!sameSource) {
          attachHls(camera, seg.timestamp, cameraTime);
        }
        if (Math.abs(video.currentTime - cameraTime) > (sameSource ? SYNC_THRESHOLD : 0)) video.currentTime = cameraTime;
        video.playbackRate = sync.rate;
        if (sameSource && streams.ready(camera)) {
          clearBuffering(camera);
          for (let range = 0; range < video.buffered.length; range++) {
            if (video.buffered.start(range) <= cameraTime && video.buffered.end(range) >= cameraTime) {
              if (video.readyState >= 3) bufferedAtPosition = true;
              break;
            }
          }
        }
      }
      if (bufferedAtPosition) onReady();
      else {
        const together = changedQuality && live.current.isPlaying && playable.length > 1;
        streams.whenReady(playable, together ? "switch" : "first", onReady);
      }
    },
    [event.clips, eventKey, allEventCameras, needsPlaylist, attachHls, playCamera, clearBuffering, sync, streams]
  );

  // Advance to next segment
  const advanceSegment = useCallback(() => {
    const nextIdx = live.current.segmentIdx + 1;
    if (nextIdx >= event.clips.length) {
      update({ isPlaying: false });
      streams.pause();
      return;
    }
    loadSegment(nextIdx, 0, true);
  }, [event.clips.length, loadSegment, streams]);
  advanceSegmentRef.current = advanceSegment;

  // Seek to global time
  const seekTo = useCallback(
    (globalTime: number) => {
      const offsets = segmentOffsetsRef.current;
      const requested = Math.max(0, Math.min(globalTime, totalDuration));
      if (!event.clips.length) return;
      setOpeningCard(undefined);
      const newSegIdx = recordingSegmentAt(event.clips, requested);
      const target = event.clips[newSegIdx];
      const selection = selectionRef.current;
      const cameras = target ? playbackParticipants(target.cameras as CameraAngle[], selection.layout === "focus" ? selection.focusCamera : null).filter((camera) => newSegIdx !== live.current.segmentIdx || !live.current.videoErrors.has(camera)) : [];
      const finalSeek = newSegIdx === event.clips.length - 1;
      const boundary = finalSeek && target ? playbackBoundary(offsets[newSegIdx], null, cameras.map((camera) => completedDurationsRef.current[target.timestamp]?.[camera])) : null;
      const clamped = boundary === null ? requested : Math.min(requested, boundary);
      pendingFinalSeekRef.current = finalSeek && boundary === null && cameras.length > 0
        ? { eventKey, timestamp: target.timestamp, time: requested, cameras, ...selection }
        : null;
      if (boundary !== null && clamped === boundary) {
        update({ isPlaying: false });
        streams.pause();
      }
      const localTime = clamped - offsets[newSegIdx];
      setSeekTarget({ time: clamped });
      onPosition?.(event, clamped);

      if (newSegIdx !== live.current.segmentIdx) {
        loadSegment(newSegIdx, localTime, true);
      } else if (cameras.some((cam) => needsPlaylist(cam, localTime))) {
        loadSegment(newSegIdx, localTime, false);
      } else {
        // Failed cameras remain available through their explicit Retry control.
        update({ displayTime: clamped, endedCameras: new Set() });
        videoElsRef.current.forEach((v, cam) => {
          if (!participantCamerasRef.current.includes(cam) || live.current.videoErrors.has(cam) || !v.currentSrc) return;
          v.currentTime = cameraSeekTime(localTime, completedDurationsRef.current[target.timestamp]?.[cam]);
          if (live.current.isPlaying) playCamera(cam, v);
        });
      }
    },
    [event, eventKey, loadSegment, totalDuration, playCamera, needsPlaylist, onPosition, streams]
  );

  // An explicit seek can precede the final playlist becoming complete.
  useEffect(() => {
    const pending = pendingFinalSeekRef.current;
    if (!pending) return;
    if (pending.eventKey !== eventKey || pending.timestamp !== event.clips[live.current.segmentIdx]?.timestamp || pending.layout !== layout || pending.focusCamera !== focusCamera) {
      pendingFinalSeekRef.current = null;
      return;
    }
    const boundary = playbackBoundary(segmentOffsetsRef.current[live.current.segmentIdx], null, pending.cameras.map((camera) => completedDurations[pending.timestamp]?.[camera]));
    if (boundary === null) return;
    pendingFinalSeekRef.current = null;
    if (pending.time >= boundary) seekTo(boundary);
  }, [completedDurations, event.clips, eventKey, layout, focusCamera, seekTo]);

  // Pause and refresh can happen between sync ticks.
  const currentPosition = useCallback(() => {
    const offsets = segmentOffsetsRef.current;
    const index = live.current.segmentIdx;
    samplePlayback(offsets[index], index < offsets.length - 2 ? offsets[index + 1] : null);
    return live.current.displayTime;
  }, [samplePlayback]);

  // Browser reload can snapshot history before pagehide. Checkpoint
  // playback occasionally, and save explicit seeks and pauses immediately.
  useEffect(() => {
    if (!onPosition || !isPlaying || !event.clips.length) return;
    const save = () => onPosition(event, currentPosition());
    const hidden = () => { if (document.hidden) save(); };
    const checkpoint = setInterval(() => onPosition(event, live.current.displayTime), 2000);
    window.addEventListener("pagehide", save);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      clearInterval(checkpoint);
      window.removeEventListener("pagehide", save);
      document.removeEventListener("visibilitychange", hidden);
    };
  }, [event, isPlaying, onPosition, currentPosition]);

  function leaveRecording() {
    onPosition?.(event, currentPosition());
    onBack();
  }

  // Play/Pause
  const togglePlay = useCallback(() => {
    if (participantCamerasRef.current.length === 0) return;
    if (live.current.isPlaying) {
      const position = currentPosition();
      onPosition?.(event, position);
      update({ isPlaying: false });
      // Align once at the captured moment. Older decoders can land on
      // a nearby frame, and continuous correction would seek forever.
      streams.pause({ position: position - segmentOffsetsRef.current[live.current.segmentIdx], rate: playbackRate });
    } else {
      setPlayerError(null);
      const atLastSegment = live.current.segmentIdx === event.clips.length - 1;
      const playable = participantCamerasRef.current.filter((camera) => !live.current.videoErrors.has(camera));
      const segmentStart = segmentOffsetsRef.current[live.current.segmentIdx];
      const timestamp = event.clips[live.current.segmentIdx]?.timestamp;
      const completedEnd = playbackBoundary(segmentStart, null, playable.map((camera) => completedDurationsRef.current[timestamp]?.[camera]));
      const atAvailableEnd = hasReachedPlaybackEnd(playable.map((camera) => ({ ended: Boolean(videoElsRef.current.get(camera)?.ended) })))
        || (completedEnd !== null && live.current.displayTime >= completedEnd);
      if (atLastSegment && atAvailableEnd) seekTo(0);
      update({ isPlaying: true });
      const start = () => videoElsRef.current.forEach((v, cam) => {
        if (!participantCamerasRef.current.includes(cam) || live.current.videoErrors.has(cam) || !v.currentSrc || !v.paused) return;
        v.playbackRate = sync.rate;
        playCamera(cam, v);
      });
      if (playbackRate > 1 && !live.current.segmentLoading && streams.needsRefill(playable)) {
        update({ segmentLoading: true });
        streams.whenReady(playable, "refill", () => {
          update({ segmentLoading: false });
          if (live.current.isPlaying) start();
        });
      } else {
        start();
      }
    }
  }, [event, seekTo, playCamera, currentPosition, sync, onPosition, streams, playbackRate]);

  useEffect(() => {
    if (finalDurationKnown && live.current.displayTime > totalDuration) {
      update({ displayTime: totalDuration });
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
    if (upcoming) return prepareNextClip(event, upcoming, focused, preview);
  }, [event, upcoming, focused, preview]);

  // Reset state and load first segment when event changes
  useEffect(() => {
    update({ isPlaying: false });
    streams.clear();
    pendingFinalSeekRef.current = null;
    setCompletedDurationState({ eventKey, durations: {} });

    const offsets = segmentOffsetsRef.current;
    const startTime = Math.max(0, Math.min(initialTime, offsets.at(-1)!));
    setSeekTarget({ time: startTime });
    if (!event.clips.length) {
      update({
        segmentIdx: 0, displayTime: startTime, segmentLoading: false,
        videoErrors: new Set(), bufferingCameras: new Set(), endedCameras: new Set(),
      });
      return;
    }
    const initialSegment = recordingSegmentAt(event.clips, startTime);
    const available = allEventCameras.filter((camera) => event.clips[initialSegment].cameras.includes(camera));
    const current = selectionRef.current.focusCamera;
    const initialCamera = available.includes(current) ? current : available[0];
    if (initialCamera !== undefined) {
      setFocusCamera(initialCamera);
      selectionRef.current = { ...selectionRef.current, focusCamera: initialCamera };
    }

    const selection = selectionRef.current;
    const cameras = playbackParticipants(available, selection.layout === "focus" ? selection.focusCamera : null);
    if (initialSegment === event.clips.length - 1 && cameras.length > 0) {
      pendingFinalSeekRef.current = { eventKey, timestamp: event.clips[initialSegment].timestamp, time: startTime, cameras, ...selection };
    }

    loadSegment(initialSegment, startTime - offsets[initialSegment], true);
  }, [eventKey, initialTime, loadSegment, streams]);

  // A layout/camera change reconciles sources without resetting playback.
  useEffect(() => {
    const seg = event.clips[live.current.segmentIdx];
    if (!seg) return;
    const key = `${eventKey}/${seg.timestamp}/${participantCamerasRef.current.join(",")}`;
    if (key === loadedParticipantsRef.current.key && preview === loadedParticipantsRef.current.preview) return;
    pendingFinalSeekRef.current = null;
    loadSegment(live.current.segmentIdx, live.current.displayTime - segmentOffsetsRef.current[live.current.segmentIdx], false);
  }, [layout, focusCamera, preview, event.clips, eventKey, loadSegment]);

  // Cleanup on unmount
  useEffect(() => () => streams.clear(), [streams]);

  function stepSegment(direction: -1 | 1) {
    const index = live.current.segmentIdx + direction;
    const offsets = segmentOffsetsRef.current;
    if (index >= 0 && index < offsets.length - 1) seekTo(offsets[index]);
  }

  // The decoder can be several frames ahead of the last sync tick.
  // Sample it while the old camera and its source are still attached.
  function selectView(next: Layout, camera?: CameraAngle) {
    currentPosition();
    if (layout === "focus" && next === "grid" && streams.tightBandwidth(focusCamera, activeCameras.length, playbackRate)) {
      startSmall();
    }
    if (camera) setFocusCamera(camera);
    setLayout(next);
  }

  function changeQuality(value: typeof mode) {
    currentPosition();
    selectQuality(value);
  }

  function handleShortcut(event: KeyboardEvent) {
    const key = event.key;
    if (key === "Escape") {
      if (document.fullscreenElement === containerRef.current && document.fullscreenElement) {
        event.preventDefault();
        void toggleFullscreen();
      } else leaveRecording();
    } else if (key === "[" && hasPrev) onNavigate?.(-1);
    else if (key === "]" && hasNext) onNavigate?.(1);
    else if (!allEventCameras.length) return;
    else if (key === " ") {
      event.preventDefault();
      if (!event.repeat && !allCamerasFailed) togglePlay();
    } else if (key === "ArrowLeft" || key === "ArrowRight") {
      event.preventDefault();
      const direction = key === "ArrowLeft" ? -1 : 1;
      if (event.shiftKey) stepSegment(direction);
      else seekTo(live.current.displayTime + direction * RECORDING_NAVIGATION.seekStepSec);
    } else if (!event.repeat) {
      if (key === "f") selectView(layout === "focus" ? "grid" : "focus");
      if (key === "m") toggleMute();
      if (key === "t") setShowTelemetry((current) => !current);
      const camera = /^[1-6]$/.test(key) && allEventCameras[Number(key) - 1];
      if (camera) selectView("focus", camera);
    }
  }

  const recordedClock = event.clips.length ? recordingClockAt(event.clips, displayTime) : null;
  const wallClockDisplay = recordedClock === null ? null
    : `${WALL_CLOCK_FORMATTER.format(recordedClock.wallTimeMs)} ${formatUtcOffset(recordedClock.utcOffsetMs)}`;
  const headerDateDisplay = useMemo(
    () => HEADER_DATE_FORMATTER.format(recordingWallTimeMs(event.timestamp)),
    [event.timestamp]
  );

  const { label: badgeLabel, color: badgeColor } = BADGE_MAP[event.type];

  function refreshRecording() {
    if (refreshing) return;
    if (live.current.isPlaying) togglePlay();
    onRefresh(currentPosition, live.current.videoErrors.size > 0 || !!playerError);
  }

  const refreshMessage = refreshError ? (
    <div className="player-media-status player-refresh-error" role="alert">
      <span>{refreshError}</span>
      <button onClick={refreshRecording}>Retry recording</button>
    </div>
  ) : null;

  const navigation = (
    <div className="player-nav-group">
      <button onClick={leaveRecording} className="player-back-btn" aria-label="Back to browse">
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
      <button onClick={refreshRecording} className="player-back-btn player-refresh-btn" aria-label="Refresh recording"
        aria-disabled={refreshing} aria-busy={!!refreshing} title={refreshing ? "Checking Drive…" : "Refresh recording"}>
        <Icon name="refresh" size={16} />
      </button>
      <span className="sr-only" role="status">{refreshing ? "Checking for recording updates…" : ""}</span>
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
                onClick={() => selectView(l)}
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
          <select className="player-camera-select" aria-label="Focused camera" value={focusCamera} onChange={(e) => selectView("focus", e.target.value as CameraAngle)}>
            {allEventCameras.map((camera) => <option key={camera} value={camera}>{CAMERA_LABELS[camera]}</option>)}
          </select>
        </label>
      )}
      {allEventCameras.length > 0 && layout === "grid" && (
        <GridQuality ref={qualityControl} mode={mode} preview={preview} onChange={changeQuality} />
      )}
      <PlayerShortcuts available={allEventCameras.length > 0} onKey={handleShortcut} />
    </header>
  );

  if (allEventCameras.length === 0) {
    return (
      <main className="player-container" ref={containerRef}>
        {header}
        {refreshMessage}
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
      {refreshMessage}

      {playerError && <p className="player-media-status" role="alert">{playerError}</p>}
      {allCamerasFailed && (
        <p className="player-media-status" role="alert">{layout === "focus" ? "This camera failed to load. Retry it or choose another camera." : "All cameras failed to load for this segment. Retry a camera to try again."}</p>
      )}

      {/* Video area: stable DOM — all cameras always rendered, inactive hidden */}
      <div className={`player-videos player-videos-${layout}`} data-cameras={allEventCameras.length}>
        {archiveNotice && archiveNotice !== dismissedNotice && (
          <div className="player-bookmark-notice" role="status">
            <span>{archiveNotice}</span>
            <button onClick={refreshRecording} aria-disabled={refreshing}>{refreshing ? "Checking…" : "Refresh"}</button>
            <button aria-label="Dismiss update" onClick={() => {
              setDismissedNotice(archiveNotice);
              recordingTitleRef.current?.focus();
            }}><Icon name="close" size={14} /></button>
          </div>
        )}
        {allEventCameras.map((cam) => {
          const isActive = activeCameras.includes(cam);
          const completedDuration = segment && completedDurations[segment.timestamp]?.[cam];
          const atCompletedEnd = completedDuration !== undefined && displayTime >= segmentOffsets[segmentIdx] + completedDuration;
          const initialLoading = bufferingCameras.has(cam) && !streams.ready(cam);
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
                  const video = e.currentTarget;
                  if (video.error && video.currentSrc && streams.get(cam)?.video === video) handleVideoError(cam);
                }}
                onEnded={() => handleEnded(cam)}
                onWaiting={({ currentTarget }) => {
                  handleWaiting(cam);
                  // Check imminent underruns immediately. A burst of decoder
                  // events must not split one frame sample into many tiny ones.
                  if (live.current.isPlaying && !sync.holding && !currentTarget.paused &&
                    participantCamerasRef.current.length > 1 && lowOnData(currentTarget)) synchronize();
                }}
                onLoadedData={() => handleMediaReady(cam)}
                onCanPlay={() => handleMediaReady(cam)}
                onPlaying={() => handlePlaying(cam)}
              />
              {openingImage && initialLoading && isFocused && !videoErrors.has(cam) && segmentIdx === 0 && !displayTime && !inRecordingGap && (
                <OpeningImage image={openingImage} />
              )}
              {layout === "grid" && isActive ? (
                <button type="button" className="player-focus-cell" aria-label={`Focus ${CAMERA_LABELS[cam]} camera`}
                  onClick={() => {
                    selectView("focus", cam);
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
          <div className="player-sync-status" role="status" data-recovery={recovery}>
            <span>{recovery === "buffering" ? "Buffering cameras…" : "1× to keep cameras in sync"}</span>
            <button type="button" onClick={() => changeRate(playbackRate)}>Retry {playbackRate}×</button>
            {!preview && (
              <button type="button" title="Lower Grid resolution to reduce data use and decoding load. Focus keeps standard quality."
                onClick={() => {
                  changeQuality("preview");
                  qualityControl.current?.focus({ preventScroll: true });
                }}>Try Data saver</button>
            )}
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
              disabled={!activeCameras.includes(camera)} onClick={() => selectView("focus", camera)}>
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
            onClick={() => stepSegment(-1)}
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
            onClick={() => stepSegment(1)}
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
