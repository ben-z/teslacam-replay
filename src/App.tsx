import { useState, useEffect, useCallback, useMemo, useRef, useSyncExternalStore, Component } from "react";
import type { ReactNode } from "react";
import { fetchEvent } from "./api";
import { archiveEvents, RecordingArchive } from "./recordingArchive";
import { archiveDayKey, type ArchiveDay, type ArchiveDayKey, type RecordingType } from "./archive";
import { EventBrowser } from "./components/EventBrowser";
import type { DashcamEvent, ViewMode } from "./types";
import { compareRecordingOrder } from "./events";

const loadPlayer = () => import("./components/Player");
function preloadPlayer() {
  // Fetch the player chunk on deliberate interaction, never the video itself.
  if (!(navigator as Navigator & { connection?: { saveData?: boolean } }).connection?.saveData) {
    void loadPlayer().catch(() => { /* Opening the recording will surface an error. */ });
  }
}

type OpenRecording = {
  event: DashcamEvent;
  bookmark?: ArchiveDay;
  initialTime: number;
  refreshing?: boolean;
  Player: typeof import("./components/Player").Player;
};

type Refresh = { current: OpenRecording; position: () => number; reload: boolean };

class ErrorBoundary extends Component<
  { children: ReactNode },
  { error: Error | null; resetKey: number }
> {
  state: { error: Error | null; resetKey: number } = { error: null, resetKey: 0 };
  static getDerivedStateFromError(error: Error) {
    return { error };
  }
  render() {
    if (this.state.error) {
      return (
        <div style={{ padding: 32, color: "#f87171", textAlign: "center" }}>
          <h2>Something went wrong</h2>
          <p style={{ color: "#999", fontSize: 14 }}>
            {this.state.error.message}
          </p>
          <button
            onClick={() => this.setState((s) => ({ error: null, resetKey: s.resetKey + 1 }))}
            style={{
              marginTop: 16,
              padding: "8px 16px",
              background: "#333",
              color: "#fff",
              border: "none",
              borderRadius: 6,
              cursor: "pointer",
            }}
          >
            Try again
          </button>
        </div>
      );
    }
    // Key change forces children to fully remount, clearing any corrupted state
    return <div key={this.state.resetKey} style={{ height: "100%" }}>{this.props.children}</div>;
  }
}

// Parse hash: "#/event/SavedClips/2025-..." -> { type, id }
type RecordingRoute = { type: RecordingType; id: string };

// A fresh Drive listing can join Recent fragments into an earlier recording.
// Anchor calendar selections and refreshes to the actual capture time.
function recordingPosition(event: DashcamEvent, elapsedSec: number) {
  // Saved and Sentry folders may contain just event.json or a thumbnail.
  if (!event.clips.length) return null;
  return {
    type: event.type,
    id: event.id,
    captureTimeMs: event.clips[0].captureTimeMs + elapsedSec * 1000,
  };
}

function parseHash(): RecordingRoute | null {
  const m = location.hash.match(/^#\/event\/(SavedClips|SentryClips|RecentClips)\/(\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2})$/);
  return m ? { type: m[1] as RecordingType, id: m[2] } : null;
}

export function App({ library }: { library?: RecordingArchive }) {
  const [recordings] = useState(() => library ?? new RecordingArchive());
  const archive = useSyncExternalStore(recordings.subscribe, recordings.getSnapshot);
  const events = useMemo(() => archiveEvents(archive), [archive.days, archive.details]);
  const [eventError, setEventError] = useState<string | null>(null);
  const routeRequest = useRef(0);
  const [view, setView] = useState<ViewMode>(() =>
    parseHash() ? "player" : "browse"
  );
  const [opened, setOpened] = useState<OpenRecording | null>(null);
  const selectedEvent = opened?.event;
  const bookmarkKey = opened?.bookmark && archiveDayKey(opened.bookmark);
  const bookmarkNotice = !bookmarkKey ? undefined
    : archive.errors[bookmarkKey] ? "Couldn’t check for changes"
    : archive.days[bookmarkKey] !== opened?.bookmark ? "Recordings changed for this day" : undefined;
  const pendingStartTime = useRef<ReturnType<typeof recordingPosition> | null>(null);
  // The filtered list of events the user was browsing when they selected an event
  const [browseList, setBrowseList] = useState<DashcamEvent[]>([]);
  const pushedHashRef = useRef(false);
  const browseFocusRef = useRef<HTMLElement | null>(null);
  const recordingBackRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (view !== "browse") return;
    const opener = browseFocusRef.current;
    browseFocusRef.current = null;
    if (opener?.isConnected) opener.focus({ preventScroll: true });
  }, [view]);

  useEffect(() => {
    if (view !== "player" || selectedEvent || !document.hasFocus()) return;
    if (document.activeElement === document.body || document.activeElement === browseFocusRef.current) {
      recordingBackRef.current?.focus({ preventScroll: true });
    }
  }, [view, selectedEvent, eventError]);

  const loadRoute = useCallback(async (route: RecordingRoute, check?: "retry" | Refresh) => {
    const request = ++routeRequest.current;
    const active = typeof check === "object" ? check : undefined;
    const pending = pendingStartTime.current;
    const calendarTime = pending?.type === route.type && pending.id === route.id ? pending.captureTimeMs : undefined;
    if (calendarTime === undefined) pendingStartTime.current = null;
    setView("player");
    setOpened(active ? { ...active.current, refreshing: true } : null);
    setEventError(null);
    try {
      const resolve = async () => {
        const bookmark = !check && route.type === "RecentClips"
          ? await recordings.restoreRecentBookmark(route.id) : undefined;
        if (request !== routeRequest.current) return;
        const known = !check && recordings.readyRecording(route.type, route.id);
        const event = known || await fetchEvent(route.type, route.id, !!check);
        return { event, fetched: !known, bookmark: bookmark?.events.includes(event) ? bookmark : undefined };
      };
      // Resolve the code and recording together. Suspending on a second
      // import during render delays even a fully cached first frame.
      const [result, { Player }] = await Promise.all([resolve(), active?.current ?? loadPlayer()]);
      if (!result || request !== routeRequest.current) return;
      const { event: canonical, fetched, bookmark } = result;
      // Keep the decoded frame, camera selections and buffers when Drive
      // confirms every file. A failed stream still needs a fresh playlist.
      if (active && !active.reload && canonical.revision && canonical.revision === active.current.event.revision) {
        setOpened({ ...active.current, refreshing: false, bookmark: undefined });
        return;
      }
      // A day can take seconds to scan. Respect a seek during that wait.
      const requestedCaptureTime = active
        ? recordingPosition(active.current.event, active.position())?.captureTimeMs : calendarTime;
      if (fetched) recordings.rememberRecording(canonical);
      history.replaceState(null, "", `#/event/${canonical.type}/${canonical.id}`);
      const initialTime = requestedCaptureTime === undefined || !canonical.clips.length ? 0 : Math.max(0,
        (requestedCaptureTime - canonical.clips[0].captureTimeMs) / 1000);
      pendingStartTime.current = null;
      setOpened({ event: canonical, initialTime, Player, bookmark });
    } catch (error) {
      if (request === routeRequest.current) {
        if (active) setOpened({ ...active.current, refreshing: false });
        setEventError(error instanceof Error ? error.message : String(error));
      }
    }
  }, [recordings]);

  useEffect(() => {
    if (view === "browse") void recordings.start();
  }, [view, recordings]);

  useEffect(() => {
    const onHashChange = () => {
      const route = parseHash();
      if (route) {
        void loadRoute(route);
      } else {
        routeRequest.current++;
        pendingStartTime.current = null;
        pushedHashRef.current = false;
        setBrowseList([]);
        setOpened(null);
        setView("browse");
      }
    };
    onHashChange();
    window.addEventListener("hashchange", onHashChange);
    return () => {
      routeRequest.current++;
      window.removeEventListener("hashchange", onHashChange);
    };
  }, [loadRoute]);

  const handleLoadDays = useCallback((days: ArchiveDayKey[], refresh: boolean) => {
    for (const day of days) void recordings.loadDay(day, refresh);
  }, [recordings]);

  const handleSelectEvent = useCallback((event: DashcamEvent, filteredList?: DashcamEvent[], startTime?: number) => {
    pendingStartTime.current = startTime === undefined ? null : recordingPosition(event, startTime);
    if (view === "browse" && document.activeElement instanceof HTMLElement) {
      browseFocusRef.current = document.activeElement;
    }
    if (filteredList) setBrowseList(filteredList);
    const hash = `#/event/${event.type}/${event.id}`;
    if (location.hash === hash) {
      void loadRoute(event);
    } else {
      pushedHashRef.current = true;
      location.hash = hash;
    }
  }, [view, loadRoute]);

  const handleBack = () => {
    routeRequest.current++;
    pendingStartTime.current = null;
    if (pushedHashRef.current) {
      // We pushed a hash, so history.back() returns to browse
      pushedHashRef.current = false;
      history.back();
    } else {
      // Direct load via URL or navigation - just go to browse
      setOpened(null);
      setView("browse");
      history.replaceState(null, "", location.pathname + location.search);
    }
  };

  // Navigation uses the filtered list the user was browsing
  const navList = useMemo(() => {
    if (view !== "player") return [];
    if (browseList.length === 0) return [...events].sort(compareRecordingOrder);
    const keys = new Set<string>();
    const recent = new Set<string>();
    for (const event of browseList) {
      keys.add(`${event.type}/${event.id}`);
      if (event.type === "RecentClips") {
        for (const clip of event.clips) recent.add(clip.timestamp);
      }
    }
    return events.filter((event) => keys.has(`${event.type}/${event.id}`)
      || (event.type === "RecentClips" && event.clips.some((clip) => recent.has(clip.timestamp))))
      .sort(compareRecordingOrder);
  }, [view, browseList, events]);

  const selectedIdx = useMemo(() => {
    if (!selectedEvent) return -1;
    return navList.findIndex(
      (e) => e.type === selectedEvent.type && e.id === selectedEvent.id
    );
  }, [navList, selectedEvent]);

  const handleNavigate = useCallback(
    (direction: -1 | 1) => {
      const nextIdx = selectedIdx + direction;
      if (selectedIdx >= 0 && nextIdx >= 0 && nextIdx < navList.length) {
        const next = navList[nextIdx];
        pendingStartTime.current = null;
        history.replaceState(null, "", `#/event/${next.type}/${next.id}`);
        void loadRoute(next);
      }
    },
    [navList, selectedIdx, loadRoute]
  );

  return (
    <ErrorBoundary>
      <div style={{ height: "100%", display: "flex", flexDirection: "column" }}>
        <div hidden={view !== "browse"} style={{ height: "100%" }}>
          <EventBrowser
            active={view === "browse"}
            events={events}
            archive={archive}
            onSelectEvent={handleSelectEvent}
            onPreparePlayer={preloadPlayer}
            onRefresh={recordings.refresh}
            onLoadCatalog={recordings.loadCatalog}
            onLoadDays={handleLoadDays}
          />
        </div>
        {view === "player" && (opened ? (
          <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
            <opened.Player
              event={opened.event}
              bookmarkNotice={bookmarkNotice}
              initialTime={opened.initialTime}
              onBack={handleBack}
              refreshing={opened.refreshing}
              refreshError={eventError ?? undefined}
              onRefresh={(position, reload) => void loadRoute(opened.event, { current: opened, position, reload })}
              onNavigate={handleNavigate}
              hasPrev={selectedIdx > 0}
              hasNext={selectedIdx >= 0 && selectedIdx < navList.length - 1}
            />
          </div>
        ) : (
          <div className="event-loading" role="status">
            <p>{eventError ?? "Loading recording…"}</p>
            {eventError && <button onClick={() => { const route = parseHash(); if (route) void loadRoute(route, "retry"); }}>Retry recording</button>}
            {eventError && <button onClick={() => location.reload()}>Reload app</button>}
            <button ref={recordingBackRef} onClick={handleBack}>Back to recordings</button>
          </div>
        ))}
      </div>
    </ErrorBoundary>
  );
}
