// Keep timing decisions independent of the React render cycle. Playback
// follows decoded media, even when the browser delays a timer or a decode.
export const SYNC_THRESHOLD = 0.15;
const SEEK_THRESHOLD = 0.5;
const RATE_THRESHOLD = 0.075;
const RATE_TOLERANCE = 0.03;
const CORRECTION_COOLDOWN_MS = 1_000;
const RECOVERY_MS = 8_000;
const BUFFER_HOLD_MS = 1_500;
const FAST_REFILL_MS = 650;
const RETRY_WINDOW_MS = 3_000;
const REFILL_MS = 800;

type Video = Pick<HTMLVideoElement, "currentTime" | "duration" | "playbackRate" | "readyState"
  | "seeking" | "paused" | "buffered" | "getVideoPlaybackQuality">;

export function bufferedAhead({ currentTime, buffered }: Pick<Video, "currentTime" | "buffered">) {
  for (let i = 0; i < buffered.length; i++) {
    if (buffered.start(i) <= currentTime && currentTime <= buffered.end(i)) {
      return buffered.end(i) - currentTime;
    }
  }
  return 0;
}

// A decoder can report "waiting" while it still has seconds of data.
// Ignore pending seeks, slow starts and the tail of a complete file.
export function lowOnData(video: Video) {
  if (video.seeking || video.readyState < 2) return false;
  if (Number.isFinite(video.duration) && video.duration - video.currentTime < 0.5) return false;
  return Boolean(video.buffered.length || video.readyState < 3) && bufferedAhead(video) < 0.2;
}

export function cameraSeekTime(time: number, completedDuration: number | undefined): number {
  const nonnegative = Math.max(0, time);
  return completedDuration === undefined ? nonnegative : Math.min(nonnegative, completedDuration);
}

function bufferedGroup(videos: Video[], seconds: number) {
  return videos.every((v) => !v.seeking && v.readyState >= 3 && bufferedAhead(v) >= seconds);
}

export class CameraSync {
  rate = 1;
  private lastSeek = new WeakMap<Video, number>();
  private previous = new WeakMap<Video, VideoPlaybackQuality>();
  private decoderStrained = false;
  private recoverAt = 0;
  private retrySince = -Infinity;
  private resumeBy = 0;
  private refillAfter = 0;

  get holding() {
    return this.resumeBy > 0;
  }

  reset(rate: number) {
    this.rate = rate;
    this.recoverAt = 0;
    this.retrySince = -Infinity;
    this.resumeBy = 0;
    this.refillAfter = 0;
    this.previous = new WeakMap();
    this.decoderStrained = false;
    this.lastSeek = new WeakMap();
  }

  /** When several decoders stall or drop frames and the grid drifts,
   * let the cameras recover together. Retry the selected speed once calm.
   * A single slow camera should not hold up the rest of a healthy grid. */
  pace(videos: Video[], requested: number, now: number, participants = videos.length) {
    if (requested < 1 || participants < 2) {
      if (this.rate !== requested || this.recoverAt) this.reset(requested);
      return;
    }
    const complete = videos.length === participants;
    const elapsed = now - this.retrySince;
    if (this.holding) {
      const fast = complete && elapsed <= FAST_REFILL_MS;
      // A prompt retry at high speed needs more runway than resuming
      // at 1×. Stop waiting for that extra data once the retry expires.
      const minimumBuffer = fast ? 1.5 : 0.4;
      if (now >= this.resumeBy || bufferedGroup(videos, minimumBuffer)) {
        // A seek near the end of a fragment can starve a fast connection
        // briefly. If every buffer refilled quickly, try the selected rate
        // immediately. Another stall within the recovery window stays at 1×.
        if (fast) {
          this.rate = requested;
          this.retrySince = -Infinity;
        }
        this.resumeBy = 0;
        this.refillAfter = now + REFILL_MS;
      }
      return;
    }
    // A missing sample during a stall is not evidence of recovery.
    if (videos.length < 2) {
      this.decoderStrained = false;
      return;
    }
    let frames = 0, dropped = 0, starved = 0, stalled = false;
    let earliest = Infinity, latest = -Infinity;
    for (const video of videos) {
      const quality = video.getVideoPlaybackQuality?.();
      if (quality) {
        // Compare only matching decoders. Joining or leaving the grid
        // changes the aggregate counters even when no frames were lost.
        const prior = this.previous.get(video);
        if (prior && quality.totalVideoFrames >= prior.totalVideoFrames && quality.droppedVideoFrames >= prior.droppedVideoFrames) {
          frames += quality.totalVideoFrames - prior.totalVideoFrames;
          dropped += quality.droppedVideoFrames - prior.droppedVideoFrames;
        }
        this.previous.set(video, quality);
      }
      if (video.seeking) continue;
      earliest = Math.min(earliest, video.currentTime);
      latest = Math.max(latest, video.currentTime);
      if (lowOnData(video)) {
        starved++;
        stalled ||= video.readyState < 3;
      }
    }
    // A decoder catching up after Play can drop a burst of frames. Give
    // rate correction a tick to work, unless the gap already needs a seek.
    const spread = latest - earliest;
    const dropping = frames >= 12 && dropped > frames * 0.25;
    const strained = dropping && spread > SYNC_THRESHOLD;
    const overloaded = strained && (this.decoderStrained || spread > SEEK_THRESHOLD);
    this.decoderStrained = strained;
    if ((starved >= 2 && (stalled || spread > RATE_THRESHOLD)) || overloaded) {
      this.retrySince = this.rate > 1 && !dropping && now >= this.recoverAt ? now : -Infinity;
      if (this.rate > 1) {
        this.resumeBy = now + BUFFER_HOLD_MS;
      } else if (starved >= 2 && stalled && now >= this.refillAfter) {
        // A slow connection can empty the grid again even at 1×. Leave
        // at least as much time for playback as for each additional hold.
        this.resumeBy = now + REFILL_MS;
      }
      this.recoverAt = now + RECOVERY_MS;
      this.rate = 1;
      // A refill cannot resolve sustained frame loss and drift. At
      // higher speeds this already rules out an early retry at full
      // resolution. At normal speed, keep correcting individual angles.
      if (requested > 1 && overloaded) return "overloaded";
    } else if (now >= this.recoverAt || (elapsed <= RETRY_WINDOW_MS && complete && !dropping
      && spread <= SYNC_THRESHOLD && bufferedGroup(videos, 2.5))) {
      // A burst arriving just after a hold can refill the entire grid
      // while it plays at 1×. Allow one retry with extra buffer. Keep
      // recoverAt so a second stall observes the full cooldown.
      this.rate = requested;
      this.retrySince = -Infinity;
    }
  }

  /** Use a fixed rate adjustment until the camera catches up. Some
   * decoders briefly stall every time their playback rate changes. */
  correct(video: Video, expected: number, duration: number | undefined, following: boolean, now: number) {
    const drift = expected - video.currentTime;
    const correcting = drift > 0 ? video.playbackRate > this.rate : video.playbackRate < this.rate;
    const threshold = correcting ? RATE_TOLERANCE : RATE_THRESHOLD;
    const cooling = !video.paused && now - (this.lastSeek.get(video) ?? -Infinity) < CORRECTION_COOLDOWN_MS;
    const adjust = following && !video.paused && Math.abs(drift) > threshold
      && (Math.abs(drift) <= SEEK_THRESHOLD || cooling);
    // At 1×, correct a quarter-second gap in about one second. Higher
    // rates already close the gap quickly with a smaller adjustment.
    const correction = this.rate === 1 ? 0.25 : 0.15;
    const rate = adjust ? this.rate * (drift > 0 ? 1 + correction : 1 - correction) : this.rate;
    if (Math.abs(video.playbackRate - rate) > 0.01) video.playbackRate = rate;
    if (!adjust && !cooling && Math.abs(drift) > SYNC_THRESHOLD) {
      this.lastSeek.set(video, now);
      video.currentTime = cameraSeekTime(expected, duration);
    }
  }
}
