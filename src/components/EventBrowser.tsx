import { Fragment, memo, useState, useMemo, useCallback, useEffect, useRef, useId } from "react";
import { thumbnailUrl } from "../api";
import { archiveDayKey, RECORDING_TYPES, type ArchiveDayKey, type RecordingType } from "../archive";
import { catalogKey, type ArchiveState } from "../recordingArchive";
import type { DashcamEvent } from "../types";
import { formatReason } from "../types";
import { Timeline } from "./Timeline";
import { ArchiveDatePicker } from "./ArchiveDatePicker";
import { Icon } from "./Icon";
import { formatUtcOffset, recordingOffsetMs, recordingWallTimeMs } from "../playback";
import { compareRecordingOrder } from "../events";
import { earlierTimelineDate, timelinePaging, TIMELINE_WINDOW_DAYS } from "../timelinePaging";
import "./EventBrowser.css";

interface Props {
  active: boolean;
  events: DashcamEvent[];
  archive: ArchiveState;
  onPreparePlayer?: () => void;
  onSelectEvent: (event: DashcamEvent, filteredList: DashcamEvent[], startTime?: number, image?: HTMLImageElement) => void;
  onRefresh: (days: ArchiveDayKey[]) => void;
  onLoadCatalog: (type: RecordingType) => void;
  onLoadDays: (days: ArchiveDayKey[], refresh: boolean) => void;
}

type FilterType = "all" | RecordingType;
type ViewType = "events" | "timeline";

const PAGE_SIZE = 48;
const SOURCE_TYPES = RECORDING_TYPES;
const EMPTY_TIMELINE = { fromDate: undefined, newestDate: undefined, requiredDays: [], loadDays: [], rangeIncomplete: false, hasOlder: false };
const RANGE_FORMATTER = new Intl.DateTimeFormat("en-US", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
const TIME_FORMATTER = new Intl.DateTimeFormat("en-US", { hour: "numeric", minute: "2-digit", timeZone: "UTC" });
const TIMESTAMP_FORMATTER = new Intl.DateTimeFormat("en-US", {
  weekday: "short",
  month: "short",
  day: "numeric",
  year: "numeric",
  hour: "numeric",
  minute: "2-digit",
  timeZone: "UTC",
});
const DATE_GROUP_FORMATTER = new Intl.DateTimeFormat("en-US", {
  timeZone: "UTC",
  weekday: "long",
  month: "long",
  day: "numeric",
  year: "numeric",
});
function timelineProgress(page: ReturnType<typeof timelinePaging>, archive: ArchiveState) {
  const loading = page.loadDays.filter((day) => archive.errors[archiveDayKey(day)] === undefined);
  const checking = page.requiredDays.filter((day) => archive.pending.has(archiveDayKey(day)));
  const remaining = loading.length ? loading : checking;
  // Multiple sources can cover the same calendar date. Boundary scans
  // for overnight clips are outside the range printed in the heading.
  const { fromDate, newestDate } = page;
  if (remaining.length && fromDate && newestDate) {
    const dates = new Set(remaining.map(({ date }) => date)
      .filter((date) => date >= fromDate && date <= newestDate));
    if (!dates.size) return "Checking overnight clips…";
    return `${loading.length ? "Loading" : "Checking"} ${dates.size} date${dates.size === 1 ? "" : "s"}…`;
  }
  if (page.loadDays.length || SOURCE_TYPES.some((type) => !archive.catalogs[type] && archive.errors[catalogKey(type)] !== undefined)) {
    return "Some dates need a retry.";
  }
  return page.rangeIncomplete ? "Finding recording dates…" : "Checking for updates…";
}

function formatTimestamp(ts: string): string {
  return TIMESTAMP_FORMATTER.format(new Date(recordingWallTimeMs(ts)));
}

function formatDuration(seconds: number): string {
  if (seconds <= 0) return "No video";
  if (seconds < 60) return `~${Math.round(seconds)} sec`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `~${minutes} min`;
  const hours = Math.floor(minutes / 60);
  const remainder = minutes % 60;
  return remainder ? `~${hours}h ${remainder}m` : `~${hours}h`;
}

function formatDateGroup(ts: string): string {
  return DATE_GROUP_FORMATTER.format(new Date(recordingWallTimeMs(ts)));
}

function dateKey(ts: string): string {
  return ts.slice(0, 10);
}

export const EventBrowser = memo(function EventBrowser({
  active,
  events,
  archive,
  onSelectEvent,
  onPreparePlayer,
  onRefresh,
  onLoadCatalog,
  onLoadDays,
}: Props) {
  const [view, setView] = useState<ViewType>("events");
  const [filter, setFilter] = useState<FilterType>("all");
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [visibleCount, setVisibleCount] = useState(PAGE_SIZE);
  const [timelineFromDate, setTimelineFromDate] = useState<string>();
  const [timelineEnd, setTimelineEnd] = useState("");
  const [selectedDate, setSelectedDate] = useState("");
  const [mobileSearch, setMobileSearch] = useState(false);
  const content = useRef<HTMLElement>(null);
  const loadPreview = useMemo(createPreviewLoader, []);
  const searchButton = useRef<HTMLButtonElement>(null);
  const sources = useMemo(() => view === "timeline" || filter === "all" ? SOURCE_TYPES : [filter], [view, filter]);
  const dates = useMemo(() => [...new Set(sources.flatMap((type) => archive.catalogs[type]?.dates ?? []))].sort().reverse(),
    [archive.catalogs, sources]);
  const date = view === "events" ? selectedDate : timelineEnd;
  const archiveDate = dates.includes(date) ? date : "";
  const listDate = view === "events" ? archiveDate : "";
  const timelineThrough = view === "timeline" ? archiveDate || undefined : undefined;

  function changeDate(value: string) {
    onPreparePlayer?.();
    // The week may already be loading this date at background priority.
    const selection = { type: "RecentClips" as const, date: value };
    const key = archiveDayKey(selection);
    if (value && sources.includes(selection.type) && archive.pending.has(key) && !archive.days[key]) {
      onLoadDays([selection], false);
    }
    if (view === "timeline") {
      setTimelineEnd(value);
      setTimelineFromDate(undefined);
    } else {
      setSelectedDate(value);
      setVisibleCount(PAGE_SIZE);
      setTimelineEnd(value);
      setTimelineFromDate(undefined);
    }
    content.current?.scrollTo(0, 0);
  }
  const searchInputRef = useRef<HTMLInputElement>(null);
  const recordingsTabRef = useRef<HTMLButtonElement>(null);
  const timelineTabRef = useRef<HTMLButtonElement>(null);
  const retryFocusRef = useRef<HTMLButtonElement | null>(null);
  const failedResources = useMemo(() => !Object.keys(archive.errors).length ? [] : SOURCE_TYPES.flatMap((type) => {
    const resources = [{ key: catalogKey(type), label: `${BADGE_STYLES[type].label} dates`, type, date: null as string | null }];
    for (const date of archive.catalogs[type]?.dates ?? []) {
      resources.push({ key: archiveDayKey({ type, date }), label: `${BADGE_STYLES[type].label} ${date}`, type, date });
    }
    return resources.filter((resource) => archive.errors[resource.key] !== undefined);
  }), [archive.catalogs, archive.errors]);
  useEffect(() => {
    const retryButton = retryFocusRef.current;
    if (!retryButton || retryButton.isConnected) return;
    retryFocusRef.current = null;
    if (active && document.hasFocus() && document.activeElement === document.body) {
      (view === "events" ? recordingsTabRef : timelineTabRef).current!.focus();
    }
  }, [active, archive.errors, view]);

  const clearSearch = () => {
    setSearchInput("");
    setSearch("");
    setVisibleCount(PAGE_SIZE);
    searchInputRef.current!.focus();
    content.current?.scrollTo(0, 0);
  };

  useEffect(() => {
    if (mobileSearch) searchInputRef.current?.focus();
  }, [mobileSearch]);

  useEffect(() => {
    if (!active || view !== "events") return;
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "/" || event.ctrlKey || event.metaKey || event.altKey ||
        (event.target instanceof HTMLElement && event.target.closest("input,select,textarea,[contenteditable], [role=dialog]"))) return;
      event.preventDefault();
      setMobileSearch(true);
      searchInputRef.current?.focus();
    };
    document.addEventListener("keydown", onKeyDown);
    return () => document.removeEventListener("keydown", onKeyDown);
  }, [active, view]);

  // Debounce search input
  useEffect(() => {
    if (searchInput === search) return;
    const timeout = setTimeout(() => {
      setSearch(searchInput);
      setVisibleCount(PAGE_SIZE);
      content.current?.scrollTo(0, 0);
    }, 90);
    return () => clearTimeout(timeout);
  }, [searchInput, search]);

  const loadedEvents = useMemo(() => view !== "events" ? [] : events
    .filter((event) => (filter === "all" || event.type === filter) && (!listDate || event.id.slice(0, 10) === listDate))
    .sort(compareRecordingOrder), [events, filter, listDate, view]);

  const filtered = useMemo(() => {
    const query = search.trim().toLowerCase();
    if (!query) return loadedEvents;
    return loadedEvents.filter((event) =>
      event.city?.toLowerCase().includes(query) ||
      event.id.toLowerCase().includes(query) ||
      formatReason(event.reason).toLowerCase().includes(query) ||
      formatTimestamp(event.timestamp).toLowerCase().includes(query) ||
      formatDateGroup(event.timestamp).toLowerCase().includes(query)
    );
  }, [loadedEvents, search]);
  const oldestLoadedDate = loadedEvents.at(-1)?.timestamp.slice(0, 10);
  const newestLoadedDate = loadedEvents[0]?.timestamp.slice(0, 10);

  const setFilterAndReset = useCallback((f: FilterType) => {
    onPreparePlayer?.();
    setView("events");
    setFilter(f);
    if (f !== "all" && !archive.catalogs[f]?.dates.includes(selectedDate)) setSelectedDate("");
    setVisibleCount(PAGE_SIZE);
    content.current?.scrollTo(0, 0);
  }, [archive.catalogs, selectedDate, onPreparePlayer]);

  // Count events per date (from full filtered list for accurate counts)
  const dateCounts = useMemo(() => {
    const m = new Map<string, number>();
    for (const e of filtered) {
      const k = dateKey(e.timestamp);
      m.set(k, (m.get(k) || 0) + 1);
    }
    return m;
  }, [filtered]);

  const visible = useMemo(() => filtered.slice(0, visibleCount), [filtered, visibleCount]);
  const clockOffsetsByDate = useMemo(() => {
    // Label a repeated hour even when the other occurrence is filtered out.
    // Only dates with visible cards need clock comparisons.
    const dates = new Map(visible.map((event) => [dateKey(event.timestamp), new Set<number>()]));
    for (const event of loadedEvents) {
      const offsets = dates.get(dateKey(event.timestamp));
      if (!offsets || offsets.size > 1) continue;
      for (const clip of event.clips) {
        offsets.add(recordingOffsetMs(clip));
        if (offsets.size > 1) break;
      }
    }
    return dates;
  }, [loadedEvents, visible]);
  const hasMoreLoaded = view === "events" && visibleCount < filtered.length;
  const timelinePage = useMemo(() => view === "timeline"
    ? timelinePaging(events, archive.catalogs, archive.days, timelineFromDate, timelineThrough)
    : EMPTY_TIMELINE, [view, events, archive.catalogs, archive.days, timelineFromDate, timelineThrough]);
  const nextDays = view !== "events" || listDate ? [] : sources.flatMap((type) => {
    const date = archive.catalogs[type]?.dates.find((date) => {
      const key = archiveDayKey({ type, date });
      return !archive.days[key] && !archive.pending.has(key) && archive.errors[key] === undefined;
    });
    return date ? [{ type, date }] : [];
  });
  const hasMoreRemote = !listDate && sources.some((type) => archive.catalogs[type]?.dates.some(
    (date) => !archive.days[archiveDayKey({ type, date })]));
  const canLoadRemote = nextDays.length > 0;
  const hasMore = hasMoreLoaded || hasMoreRemote;
  const loadedEventCount = events.length;
  const listDays = useMemo(() => sources.flatMap((type) => {
    const catalog = archive.catalogs[type];
    const date = listDate || catalog?.dates[0];
    return date && catalog?.dates.includes(date) ? [{ type, date }] : [];
  }), [sources, listDate, archive.catalogs]);
  const listReady = archive.restored && sources.every((type) => archive.catalogs[type]) &&
    listDays.every((day) => archive.days[archiveDayKey(day)]);
  const loadingList = !listReady && (!archive.restored || sources.some((type) =>
    !archive.catalogs[type] && !archive.errors[catalogKey(type)]) ||
    listDays.some((day) => !archive.days[archiveDayKey(day)] && !archive.errors[archiveDayKey(day)]));
  useEffect(() => {
    if (!active || !archive.restored) return;
    const missing = view === "timeline" ? timelinePage.loadDays : listDays;
    const needed = missing.filter((day) => {
      const key = archiveDayKey(day);
      return !archive.days[key] && !archive.pending.has(key) && archive.errors[key] === undefined;
    });
    if (needed.length > 0) onLoadDays(needed, false);
  }, [active, view, archive.restored, archive.days, archive.pending, archive.errors, timelinePage, listDays, onLoadDays]);
  const scopeSummary = search.trim()
    ? `${filtered.length} matches in ${loadedEvents.length} loaded recordings`
    : `${filtered.length} recordings loaded`;
  const handleCardSelect = useCallback(
    (event: DashcamEvent, image?: HTMLImageElement) => onSelectEvent(event, filtered, undefined, image),
    [onSelectEvent, filtered]
  );
  const handleLoadMore = () => {
    if (hasMoreLoaded) setVisibleCount((count) => count + PAGE_SIZE);
    else onLoadDays(nextDays, false);
  };
  const refreshDays = useMemo(() => {
    if (view === "timeline") return timelinePage.requiredDays;
    const keys = new Set([...visible.map((event) => `${event.type}/${event.id.slice(0, 10)}`), ...listDays.map(archiveDayKey)]);
    return Object.values(archive.days).filter((day) => keys.has(archiveDayKey(day))).map(({ type, date }) => ({ type, date }));
  }, [view, visible, listDays, timelinePage, archive.days]);
  // A background Recent scan can outlast the entire visit to Saved.
  // The indicator describes the current filter, date or week.
  const loadingSources = sources.filter((type) => {
    if (archive.pending.has(catalogKey(type))) return true;
    if (view === "timeline") return timelinePage.requiredDays.some((day) =>
      day.type === type && archive.pending.has(archiveDayKey(day)));
    if (listDate) return archive.pending.has(archiveDayKey({ type, date: listDate }));
    return [...archive.pending].some((key) => key.startsWith(`${type}/`));
  }).map((type) => BADGE_STYLES[type].label);
  const pending = loadingSources.length > 0;
  const timelineStatus = view === "timeline" && (pending || !archive.restored || timelinePage.rangeIncomplete) ? (
    <span className={`browse-progress${timelinePage.rangeIncomplete ? " timeline-loading" : ""}`} role="status">
      {pending && <span className="browse-busy" />}
      {timelineProgress(timelinePage, archive)}
      {pending && <span className="browse-progress-sources">{loadingSources.join(" · ")}</span>}
    </span>
  ) : undefined;
  const timelineFooter = timelinePage.hasOlder ? (
    <div className="browse-load-more">
      <button
        type="button"
        className="browse-load-more-hint"
        onClick={() => {
          if (!timelinePage.fromDate) return;
          setTimelineFromDate(earlierTimelineDate(timelinePage.fromDate, TIMELINE_WINDOW_DAYS));
        }}
      >Earlier {TIMELINE_WINDOW_DAYS} days</button>
    </div>
  ) : null;

  return (
    <div className="browse-container">
      <header className="browse-header" data-loading={pending}>
        <div className={`browse-toolbar ${view === "timeline" ? "timeline-toolbar-view" : ""}`}>
          <h1 className="browse-title">TeslaCam Replay</h1>
          <div className="browse-view-toggle" role="group" aria-label="View">
            <button ref={recordingsTabRef} type="button"
              onClick={() => { setView("events"); setVisibleCount(PAGE_SIZE); content.current?.scrollTo(0, 0); }}
              className="browse-view-btn" aria-pressed={view === "events"}>
              <Icon name="grid" size={16} />Recordings ({loadedEventCount})
            </button>
            <button ref={timelineTabRef} type="button"
              onClick={() => {
                onPreparePlayer?.();
                if (view === "events" && listDate) { setTimelineEnd(listDate); setTimelineFromDate(undefined); }
                setView("timeline");
                content.current?.scrollTo(0, 0);
              }}
              className="browse-view-btn" aria-pressed={view === "timeline"}>
              <Icon name="timeline" size={17} />Timeline
            </button>
          </div>
          <button onClick={() => onRefresh(refreshDays)}
            disabled={!archive.restored && !Object.keys(archive.catalogs).length}
            className="browse-refresh-btn" title="Refresh recordings">
            <Icon name="refresh" size={16} /><span>Refresh</span>
          </button>
          {view === "events" && (
            <>
              <div className="browse-filter-group" role="group" aria-label="Filter by type">
                <button type="button" onClick={() => setFilterAndReset("all")} aria-pressed={filter === "all"}>All</button>
                {SOURCE_TYPES.map((type) => (
                  <button key={type} type="button" onClick={() => setFilterAndReset(type)} aria-pressed={filter === type}>
                    <span className="browse-dot" style={{ background: BADGE_STYLES[type].color }} />
                    {BADGE_STYLES[type].label}
                  </button>
                ))}
              </div>
              <button type="button" ref={searchButton} className="browse-search-toggle"
                aria-label="Search loaded recordings" aria-expanded={mobileSearch}
                onClick={() => setMobileSearch(!mobileSearch)}>
                <Icon name="search" />
              </button>
              <div className={`browse-search-wrapper ${mobileSearch || searchInput ? "expanded" : ""}`}>
                <Icon name="search" size={17} />
                <input ref={searchInputRef} type="text" placeholder="Search city, date or reason" value={searchInput}
                  onChange={(e) => setSearchInput(e.target.value)}
                  onKeyDown={(event) => {
                    if (event.key !== "Escape") return;
                    event.preventDefault();
                    if (searchInput) clearSearch();
                    else {
                      setMobileSearch(false);
                      searchButton.current?.focus();
                      searchInputRef.current?.blur();
                    }
                  }}
                  className="browse-search" aria-label="Search loaded recordings by city, date or reason" />
                {searchInput || mobileSearch ? (
                  <button onClick={() => {
                    if (searchInput) clearSearch();
                    else { setMobileSearch(false); searchButton.current?.focus(); }
                  }} className="browse-search-clear" aria-label={searchInput ? "Clear search" : "Close search"}>
                    <Icon name="close" size={16} />
                  </button>
                ) : <kbd aria-hidden="true">/</kbd>}
              </div>
            </>
          )}
          {view === "timeline" && <p className="browse-timeline-heading">Week ending</p>}
          <ArchiveDatePicker dates={dates} value={archiveDate} onChange={changeDate}
            emptyLabel={view === "timeline" ? "Latest week" : "All dates"} />
        </div>
      </header>

      <main className="browse-content" ref={content} aria-label={view === "events" ? "Recordings" : "Timeline"}>
        <div className="browse-inner">
        {archive.cacheError && <p className="browse-error" role="alert">{archive.cacheError}</p>}
        {failedResources.map((resource) => (
          <div className="browse-error" role="alert" key={resource.key}>
            {resource.label}: {archive.errors[resource.key]}
            {(resource.date ? archive.days[resource.key] : archive.catalogs[resource.type]) && (
              <> Previously loaded recordings are still shown.</>
            )}
            {" "}<button
              onBlur={() => { retryFocusRef.current = null; }}
              onClick={(event) => {
                retryFocusRef.current = event.currentTarget;
                if (resource.date) onLoadDays([{ type: resource.type, date: resource.date }], true);
                else onLoadCatalog(resource.type);
              }}
            >Retry {resource.label}</button>
          </div>
        ))}
        <div className="browse-scope"
          data-compact={view === "timeline" || (!search.trim() && filter === "all" && !listDate && visible.length > 0)}>
          {view === "events" &&
            <span aria-live="polite" className={search.trim() || filter !== "all" || listDate ? undefined : "sr-only"}>
              {scopeSummary}
              {search.trim() && oldestLoadedDate && (
                <> · {oldestLoadedDate}{oldestLoadedDate !== newestLoadedDate && ` – ${newestLoadedDate}`}</>
              )}
            </span>}
          {listDate && <button type="button" className="browse-reset-day" onClick={() => changeDate("")}>
            All dates <Icon name="close" size={14} />
          </button>}
          {view === "events" && (pending || !archive.restored) ? (
            <span className="browse-progress" role="status">
              <span className="browse-busy" />
              {!loadingList && loadedEvents.length > 0 ? "Checking for recording updates…" : "Loading recordings…"}
              {loadingSources.length > 0 && <span className="browse-progress-sources">{loadingSources.join(" · ")}</span>}
            </span>
          ) : <span className="browse-tz"><Icon name="clock" size={14} />Times shown as recorded</span>}
        </div>

        {view === "timeline" ? (
          <>
            <div className="recent-scan-status" aria-live="polite">
              <span>
                {timelinePage.fromDate && timelinePage.newestDate
                  ? <>
                    <span className="sr-only">Timeline range: {timelinePage.fromDate}–{timelinePage.newestDate}. </span>
                    <strong>{RANGE_FORMATTER.formatRange(Date.parse(timelinePage.fromDate), Date.parse(timelinePage.newestDate))}</strong>
                    {!timelinePage.rangeIncomplete && <span className="sr-only">Archive days loaded for this range.</span>}
                  </>
                  : timelinePage.rangeIncomplete ? "Timeline" : "No older recordings."}
              </span>
            </div>
            <Timeline
              events={events}
              fromDate={timelinePage.fromDate}
              throughDate={timelineThrough}
              onSelectEvent={onSelectEvent}
              progress={timelineStatus}
              footer={timelineFooter}
            />
          </>
        ) : filtered.length === 0 ? (
          <div className="browse-empty">
            {loadingList && <LoadingCards />}
            {listReady && (search.trim() || filter !== "all" || listDate ? (
              <>
                <p>No loaded recordings match your filters</p>
                <button
                  onClick={() => { setFilter("all"); setSelectedDate(""); clearSearch(); }}
                  className="browse-clear-filters-btn"
                >
                  Clear filters
                </button>
              </>
            ) : (
              <p>No recordings in the loaded archive days</p>
            ))}
            {hasMoreRemote && !listDate && (listReady || failedResources.length > 0) && (
              <button className="browse-clear-filters-btn" onClick={handleLoadMore} disabled={!canLoadRemote}>
                Load older recordings
              </button>
            )}
          </div>
        ) : (
          <>
            <div className="browse-grid">
              {visible.map((event, i) => {
                const prevDate = i > 0 ? dateKey(visible[i - 1].timestamp) : null;
                const curDate = dateKey(event.timestamp);
                const showHeader = curDate !== prevDate;
                return (
                  <Fragment key={`${event.type}/${event.id}`}>
                    {showHeader && (
                      <h2 className="browse-date-header">
                        {formatDateGroup(event.timestamp)}
                        <span className="browse-date-count">
                          {dateCounts.get(curDate) || 0} recording{(dateCounts.get(curDate) || 0) !== 1 ? "s" : ""}
                        </span>
                      </h2>
                    )}
                    <EventCard
                      event={event}
                      showUtcOffset={clockOffsetsByDate.get(curDate)!.size > 1}
                      onSelect={handleCardSelect}
                      active={active}
                      loadPreview={loadPreview}
                      onPrepare={onPreparePlayer}
                    />
                  </Fragment>
                );
              })}
            </div>
            {hasMore && (
              <div className="browse-load-more">
                <button
                  type="button"
                  className="browse-load-more-hint"
                  disabled={!hasMoreLoaded && !canLoadRemote}
                  onClick={handleLoadMore}
                >
                  {hasMoreLoaded
                    ? "Show more recordings"
                    : "Load more recordings"}
                </button>
              </div>
            )}
          </>
        )}
        {view === "timeline" && <span className="sr-only">{loadedEventCount} recordings loaded</span>}
        </div>
      </main>
    </div>
  );
// Let the transition to hidden run to release previews and shortcuts.
// Preserve the browsing position while the player is receiving updates.
}, (previous, next) => !previous.active && !next.active);

function LoadingCards() {
  return (
    <div className="browse-grid browse-skeleton" aria-hidden="true">
      {Array.from({ length: 8 }, (_, i) => (
        <div className="browse-card" key={i}>
          <div className="browse-card-thumb"><div className="browse-card-shimmer" /></div>
          <div className="browse-card-info"><span /><span /></div>
        </div>
      ))}
    </div>
  );
}

const BADGE_STYLES: Record<string, { label: string; color: string }> = {
  SentryClips: { label: "Sentry", color: "var(--sentry-color)" },
  RecentClips: { label: "Recent", color: "var(--recent-color)" },
  SavedClips: { label: "Saved", color: "var(--saved-color)" },
};

// Native lazy loading alone can request several screens of Drive previews
// on a phone. Observe the scrolling library once and prepare the next rows.
function createPreviewLoader() {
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

const EventCard = memo(function EventCard({
  event,
  showUtcOffset,
  onSelect,
  onPrepare,
  loadPreview,
  active,
}: {
  event: DashcamEvent;
  showUtcOffset: boolean;
  onPrepare?: () => void;
  loadPreview: ReturnType<typeof createPreviewLoader>;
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
  const badge = BADGE_STYLES[event.type];
  const formattedTimestamp = useMemo(
    () => formatTimestamp(event.timestamp),
    [event.timestamp]
  );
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
              {TIME_FORMATTER.format(recordingWallTimeMs(event.timestamp))}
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
