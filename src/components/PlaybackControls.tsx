import { formatUtcOffset, recordingClockAt } from "../playback";
import { formatPlaybackTime, RECORDING_NAVIGATION, type RecordingTimelineProps } from "../recordingNavigation";
import { Icon } from "./Icon";

const SPEED_OPTIONS = [0.5, 1, 1.5, 2];
const WALL_CLOCK = new Intl.DateTimeFormat("en-US", {
  hour: "numeric", minute: "2-digit", second: "2-digit", timeZone: "UTC",
});

type Direction = -1 | 1;

interface Props extends RecordingTimelineProps {
  index: number;
  playing: boolean;
  playable: boolean;
  muted: boolean;
  audioAvailable: boolean;
  rate: number;
  onPlay: () => void;
  onMute: () => void;
  onSkip: (direction: Direction) => void;
  onSegment: (direction: Direction) => void;
  onRate: (rate: number) => void;
}

function SkipButton({ direction, disabled, onSkip }: Pick<Props, "onSkip"> & { direction: Direction; disabled: boolean }) {
  const back = direction === -1;
  const seconds = RECORDING_NAVIGATION.seekStepSec;
  const label = `${back ? "Back" : "Forward"} ${seconds} seconds`;
  return (
    <button type="button" className="player-skip-btn" disabled={disabled} onClick={() => onSkip(direction)}
      aria-label={label} title={`${label} (${back ? "Left" : "Right"})`}>
      <svg aria-hidden="true" width="26" height="26" viewBox="0 0 28 28" fill="currentColor">
        <path transform={back ? "translate(28) scale(-1 1)" : undefined}
          d="M17 5.5a10 10 0 1 0 6.4 6 M13.8 1.8 17.5 5.5 13.8 9"
          fill="none" stroke="currentColor" strokeWidth="1.9" strokeLinecap="round" strokeLinejoin="round" />
        <text x="14" y="19.2" textAnchor="middle" fontSize="11" fontWeight="700">{seconds}</text>
      </svg>
    </button>
  );
}

// The transport renders the player's current snapshot. Buttons and shortcuts
// share the same position, segment and camera-aware seek actions.
export function PlaybackControls({
  clips, index, position, total, estimated, footageEnd, triggers, playing, playable, muted, audioAvailable, rate,
  onPlay, onMute, onSkip, onSeek, onSegment, onRate,
}: Props) {
  const clock = clips.length ? recordingClockAt(clips, position) : null;
  const audio = audioAvailable ? (muted ? "Unmute" : "Mute") : "Audio is available only when the Front camera is active";
  return (
    <div className="player-controls" data-segments={clips.length > 1 || undefined} data-triggers={triggers.length}>
      <div className="player-transport" role="group" aria-label="Playback">
        <SkipButton direction={-1} disabled={position <= 0} onSkip={onSkip} />
        <button type="button" className="player-play-btn" disabled={!playable} onClick={onPlay}
          aria-label={playing ? "Pause" : "Play"} title={playing ? "Pause (Space)" : "Play (Space)"}>
          {playing ? (
            <svg aria-hidden="true" width="18" height="18" viewBox="0 0 24 24" fill="currentColor">
              <path d="M6 4h4v16H6zm8 0h4v16h-4z" />
            </svg>
          ) : <Icon name="play" size={19} />}
        </button>
        <SkipButton direction={1} disabled={position >= (footageEnd ?? total)} onSkip={onSkip} />
        <button type="button" className="player-mute-btn" disabled={!audioAvailable} onClick={onMute}
          aria-label={audio} title={audioAvailable ? `${audio} (M)` : audio}>
          <svg aria-hidden="true" width="19" height="19" viewBox="0 0 24 24" fill="currentColor">
            <path d="M3 9v6h4l5 5V4L7 9H3zm13.5 3A4.5 4.5 0 0014 8.3v1.5a3 3 0 010 4.4v1.5a4.5 4.5 0 002.5-3.7z" />
            {muted ? <path d="M2 2l20 20" stroke="currentColor" strokeWidth="2" />
              : <path d="M14 3.2v1.5a8.5 8.5 0 010 14.6v1.5a10 10 0 000-17.6z" />}
          </svg>
        </button>
      </div>

      <span className="player-time">
        <span>{formatPlaybackTime(position)} / {estimated ? "~" : ""}{formatPlaybackTime(total)}</span>
        {clock && <span className="player-wall-clock" title="Recorded local time">
          {WALL_CLOCK.format(clock.wallTimeMs)} {formatUtcOffset(clock.utcOffsetMs)}
        </span>}
      </span>

      {triggers.length > 0 && <div className="player-event-moments" role="group" aria-label="Event time">
        {triggers.map((time) => {
          const offset = formatUtcOffset(recordingClockAt(clips, time).utcOffsetMs);
          const repeated = triggers.length > 1;
          const label = repeated ? `Jump to possible event moment ${offset}` : "Jump to event moment";
          return <button type="button" key={time} onClick={() => onSeek(time)}
            className="player-trigger-btn" title={label} aria-label={label}>
            {repeated ? <><span>Event <span>UTC</span></span>{offset.slice(3)}</> : "Event"}
          </button>;
        })}
      </div>}

      {clips.length > 1 && <div className="player-segment-group" role="group" aria-label="Segment navigation">
        <span className="player-nav-label">Clips</span>
        <button type="button" className="player-segment-btn" disabled={index === 0} onClick={() => onSegment(-1)}
          title="Previous segment (Shift+Left)" aria-label="Previous segment">
          <Icon name="previous" />
        </button>
        <span className="player-segment" aria-label={`Segment ${index + 1} of ${clips.length}`}>
          {index + 1}/{clips.length}
        </span>
        <button type="button" className="player-segment-btn" disabled={index >= clips.length - 1} onClick={() => onSegment(1)}
          title="Next segment (Shift+Right)" aria-label="Next segment">
          <Icon name="next" />
        </button>
      </div>}

      <label className="player-speed-group">
        <span>Speed</span>
        <select className="player-speed-select" aria-label="Playback speed" value={rate} onChange={e => onRate(Number(e.target.value))}>
          {SPEED_OPTIONS.map(speed => <option key={speed} value={speed}>{speed}×</option>)}
        </select>
      </label>
    </div>
  );
}
