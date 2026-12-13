import { memo, useCallback, useId, useMemo, useRef, useState } from "react";
import { thumbnailUrl } from "../api";
import { formatUtcOffset, recordingOffsetMs } from "../playback";
import { formatReason, type DashcamEvent } from "../types";
import { Icon } from "./Icon";
import type { createRecordingLabels } from "./recordingLabels";
import { RECORDING_SOURCES } from "./recordingSources";

function formatDuration(seconds: number): string {
  if (seconds <= 0) return "No video";
  if (seconds < 60) return `~${Math.round(seconds)} sec`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `~${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder ? `~${hours}h ${remainder}m` : `~${hours}h`;
}

// Native lazy loading alone can request several screens of Drive previews
// on a phone. Observe the scrolling library once and prepare the next rows.
export function createPreviewLoader() {
  let observer: IntersectionObserver | undefined;
  return (image: HTMLImageElement | null) => {
    if (!image) return;
    if (typeof IntersectionObserver === "undefined") {
      image.src = image.dataset.src!;
      return;
    }
    observer ??= new IntersectionObserver((entries, current) => {
      for (const { target, isIntersecting } of entries) {
        if (!isIntersecting || !target.isConnected || !(target instanceof HTMLImageElement)) continue;
        current.unobserve(target);
        target.src = target.dataset.src!;
      }
    }, { root: image.closest(".browse-content"), rootMargin: "420px 0px" });
    observer.observe(image);
    return () => observer?.unobserve(image);
  };
}

export const EventCard = memo(function EventCard({
  event,
  showUtcOffset,
  onSelect,
  onPrepare,
  loadPreview,
  labels,
  active,
}: {
  event: DashcamEvent;
  showUtcOffset: boolean;
  onPrepare?: () => void;
  loadPreview: ReturnType<typeof createPreviewLoader>;
  labels: ReturnType<typeof createRecordingLabels>;
  onSelect: (event: DashcamEvent, image?: HTMLImageElement) => void;
  active: boolean;
}) {
  const detailId = useId();
  const openButton = useRef<HTMLButtonElement>(null);
  const cardImage = useRef<HTMLImageElement>(null);
  const observeImage = useCallback((image: HTMLImageElement | null) => {
    cardImage.current = image;
    const stop = loadPreview(image);
    return () => {
      stop?.();
      cardImage.current = null;
    };
  }, [loadPreview]);
  const badge = RECORDING_SOURCES[event.type];
  const formattedTimestamp = labels.timestamp(event.timestamp);
  const clockLabel = useMemo(() => {
    const offsets = new Set(event.clips.map(recordingOffsetMs));
    if (offsets.size > 1) return "Clock changes";
    return showUtcOffset && event.clips.length > 0 ? formatUtcOffset(recordingOffsetMs(event.clips[0])) : null;
  }, [event.clips, showUtcOffset]);
  const cameraCount = useMemo(() => {
    if (event.cameraCount != null) return event.cameraCount;
    return new Set(event.clips.flatMap((c) => c.cameras)).size;
  }, [event]);
  const compact = Boolean(event.city || (event.lat != null && event.lon != null));
  const previewUrl = thumbnailUrl(event.type, event.id, event.thumbnailVersion, event.thumbnailSegment);
  const previewKey = `${event.hasThumbnail}:${previewUrl}`;
  const [preview, setPreview] = useState<{
    key: string; status: "loading" | "loaded" | "error"; attempt: number;
  } | null>(null);
  const image = preview?.key === previewKey
    ? preview
    : { key: previewKey, status: "loading" as const, attempt: 0 };
  const thumbState = event.hasThumbnail ? image.status : "absent";
  const requestUrl = image.attempt === 0
    ? previewUrl
    : `${previewUrl}${previewUrl.includes("?") ? "&" : "?"}attempt=${image.attempt}`;

  const handleClick = useCallback(() => {
    const current = cardImage.current;
    onSelect(event, current?.hasAttribute("src") ? current : undefined);
  }, [event, onSelect]);

  return (
    <article className="browse-card">
      <button ref={openButton} type="button" className="browse-card-open"
        onPointerEnter={onPrepare} onPointerDown={onPrepare} onFocus={onPrepare} onClick={handleClick}
        aria-label={`Open ${badge.label} recording from ${formattedTimestamp}${clockLabel ? `; ${clockLabel}` : ""}${event.city ? ` in ${event.city}` : ""}`}
        aria-describedby={detailId} />
      <div aria-hidden="true">
        <div className="browse-card-thumb">
          {active && event.hasThumbnail && thumbState !== "error" ? (
            <>
              {thumbState === "loading" && <div className="browse-card-shimmer" />}
              <img
                key={`${previewKey}:${image.attempt}`}
                data-src={requestUrl}
                ref={observeImage}
                alt=""
                className={`browse-card-img ${thumbState === "loaded" ? "loaded" : ""}`}
                loading="lazy"
                decoding="async"
                onLoad={() => setPreview({ ...image, status: "loaded" })}
                onError={() => setPreview({ ...image, status: "error" })}
              />
            </>
          ) : (
            <div className="browse-card-placeholder">
              <Icon name={event.clips.length ? "video" : "film"} size={30} />
              <span>{thumbState === "error" ? "Preview couldn’t load" : "No preview"}</span>
            </div>
          )}
          {event.clips.length > 0 && thumbState !== "error" && (
            <span className="browse-card-play"><Icon name="play" size={19} /></span>
          )}
          <span className="browse-card-badge">
            <span className="browse-dot" style={{ background: badge.color }} />
            {badge.label}
          </span>
          <span className="browse-card-duration">
            {formatDuration(event.totalDurationSec)}
          </span>
        </div>
        <div className="browse-card-info">
          <div className="browse-card-title">
            <span className="browse-card-date" title={`Recorded local time: ${event.timestamp}`}>
              {labels.time(event.timestamp)}
            </span>
            {clockLabel && <span className="browse-card-clock">{clockLabel}</span>}
            {event.reason && <span className="browse-card-reason" title={formatReason(event.reason)}>{formatReason(event.reason)}</span>}
          </div>
          <div className="browse-card-meta">
            {event.clips.length === 0 ? "No archived video" : (
              <>
                <span title={`${event.clips.length} segments`}><Icon name="film" size={14} />
                  {compact ? event.clips.length : `${event.clips.length} segment${event.clips.length === 1 ? "" : "s"}`}
                </span>
                <span title={`${cameraCount} cameras`}><Icon name="video" size={15} />
                  {compact ? cameraCount : `${cameraCount} camera${cameraCount === 1 ? "" : "s"}`}
                </span>
              </>
            )}
            {event.city && (event.lat == null || event.lon == null) &&
              <span className="browse-card-city"><Icon name="pin" size={14} />{event.city}</span>}
          </div>
        </div>
      </div>
      <span id={detailId} hidden>
        {formatReason(event.reason)} {formatDuration(event.totalDurationSec)}
        {event.clips.length > 0 && `, ${event.clips.length} segment${event.clips.length === 1 ? "" : "s"}, ${cameraCount} camera${cameraCount === 1 ? "" : "s"}`}
      </span>
      {active && thumbState === "error" && (
        <button
          type="button"
          className="browse-card-preview-retry"
          aria-label={`Retry ${badge.label} preview for ${formattedTimestamp}`}
          onClick={() => {
            openButton.current!.focus();
            setPreview({ ...image, status: "loading", attempt: image.attempt + 1 });
          }}
        >Retry</button>
      )}
      {event.lat != null && event.lon != null && (
        <a href={`https://maps.google.com/?q=${event.lat},${event.lon}`} target="_blank" rel="noopener noreferrer" className="browse-card-gps" aria-label={`Open ${event.city || "location"} of ${formattedTimestamp} in Google Maps`}>
          <Icon name="pin" size={14} /><span>{event.city || "Map"}</span><Icon name="external" size={12} />
        </a>
      )}
    </article>
  );
});
