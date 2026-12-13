import { useState, useEffect, useCallback, useMemo, useRef, useSyncExternalStore, Component } from "react";
import type { ReactNode } from "react";
import { canPrefetch } from "./connection";
import { prepareOpeningChunk } from "./openingChunk";
import { archiveEvents, RecordingArchive } from "./recordingArchive";
import { archiveDayKey, type ArchiveDay } from "./archive";
import { captureAt, createPositionSaver, currentEntry, loadPlayer, parseHash, PlayerUnavailable, writeEntry, type RecordingRoute } from "./recordingRoute";
import { EventBrowser } from "./components/EventBrowser";
import type { DashcamEvent, ViewMode } from "./types";
import { compareRecordingOrder } from "./events";

function preloadPlayer() {
  // Fetch the player chunk on deliberate interaction, never the video itself.
  if (canPrefetch()) {
    void loadPlayer().catch(() => { /* Opening the recording will surface an error. */ });
  }
}

type OpenRecording = Awaited<ReturnType<typeof loadPlayer>> & {
  event: DashcamEvent;
  sourceDay?: ArchiveDay;
  initialTime: number;
  cardImage?: WeakRef<HTMLImageElement>;
  refreshing?: boolean;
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

export function App({ library }: { library?: RecordingArchive }) {
  const [recordings] = useState(() => library ?? new RecordingArchive());
  const [rememberPosition] = useState(createPositionSaver);
  const archive = useSyncExternalStore(recordings.subscribe, recordings.getSnapshot);
  const events = useMemo(() => archiveEvents(archive), [archive.days, archive.details]);
  const [eventError, setEventError] = useState<Error | null>(null);
  const routeRequest = useRef(0);
  const [view, setView] = useState<ViewMode>(() =>
    parseHash() ? "player" : "browse"
  );
  const [opened, setOpened] = useState<OpenRecording | null>(null);
  const selectedEvent = opened?.event;
  const sourceDayKey = opened?.sourceDay && archiveDayKey(opened.sourceDay);
  const archiveNotice = !sourceDayKey ? undefined
    : archive.errors[sourceDayKey] ? "Couldn’t check for changes"
    : archive.days[sourceDayKey] !== opened?.sourceDay ? "Recordings changed for this day" : undefined;
  // A direct link has no library to preserve. Once visited, keep even
  // an empty library mounted so Back restores the filters and scroll.
  const [browseList, setBrowseList] = useState<DashcamEvent[]>();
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

  const loadRoute = useCallback(async (route: RecordingRoute, check?: "retry" | Refresh, image?: HTMLImageElement) => {
    const request = ++routeRequest.current;
    const active = typeof check === "object" ? check : undefined;
    const entry = currentEntry();
    setView("player");
    setOpened(active ? { ...active.current, refreshing: true } : null);
    setEventError(null);
    try {
      // Resolve the code and recording together. A direct link may
      // already have started both before the library mounted.
      const current = () => request === routeRequest.current;
      const recording = recordings.openRecording(route, !!check, current);
      if (!check && entry.captureTimeMs === undefined) {
        void recording.then((result) => {
          if (current() && result) prepareOpeningChunk(result.event);
        }).catch(() => { /* Playback can always start from the playlist. */ });
      }
      const [result, { Player, engine }] = await Promise.all([recording, active?.current ?? loadPlayer()]);
      if (!result || request !== routeRequest.current) return;
      const { event: canonical, fetched, sourceDay } = result;
      // Keep the decoded frame, camera selections and buffers when Drive
      // confirms every file. A failed stream still needs a fresh playlist.
      if (active && !active.reload && canonical.revision && canonical.revision === active.current.event.revision) {
        setOpened({ ...active.current, refreshing: false, sourceDay: undefined });
        return;
      }
      // A day can take seconds to scan. Respect a seek during that wait.
      const requestedCaptureTime = active
        ? captureAt(active.current.event, active.position()) : entry.captureTimeMs;
      if (fetched) recordings.rememberRecording(canonical);
      writeEntry(canonical, { ...entry, captureTimeMs: requestedCaptureTime });
      const initialTime = requestedCaptureTime === undefined || !canonical.clips.length ? 0 : Math.max(0,
        (requestedCaptureTime - canonical.clips[0].captureTimeMs) / 1000);
      // The player takes ownership during startup. The route can outlive
      // the detached thumbnail by hours, so let the browser reclaim it.
      const cardImage = image && canonical === route && !initialTime && typeof WeakRef === "function"
        ? new WeakRef(image) : undefined;
      setOpened({ event: canonical, initialTime, Player, engine, sourceDay, cardImage });
    } catch (error) {
      if (request === routeRequest.current) {
        if (active) setOpened({ ...active.current, refreshing: false });
        // A speculative import must never reload a tab. Only the current
        // selection can request an update check after an import failure.
        if (error instanceof PlayerUnavailable) document.dispatchEvent(new Event("replay:player-unavailable"));
        setEventError(error instanceof Error ? error : new Error(String(error)));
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

  const handleSelectEvent = useCallback((event: DashcamEvent, filteredList?: DashcamEvent[], startTime?: number, image?: HTMLImageElement) => {
    if (view === "browse" && document.activeElement instanceof HTMLElement) {
      browseFocusRef.current = document.activeElement;
    }
    if (filteredList) setBrowseList(filteredList);
    writeEntry(event, { fromLibrary: view === "browse", captureTimeMs: captureAt(event, startTime) }, view === "browse");
    void loadRoute(event, undefined, image);
  }, [view, loadRoute]);

  const handleBack = () => {
    routeRequest.current++;
    if (currentEntry().fromLibrary) {
      history.back();
    } else {
      // Direct load via URL or navigation - just go to browse
      setBrowseList([]);
      setOpened(null);
      setView("browse");
      history.replaceState(null, "", location.pathname + location.search);
    }
  };

  // Navigation uses the filtered list the user was browsing
  const navList = useMemo(() => {
    if (view !== "player") return [];
    if (!browseList?.length) return [...events].sort(compareRecordingOrder);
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
        writeEntry(next, { fromLibrary: currentEntry().fromLibrary });
        void loadRoute(next);
      }
    },
    [navList, selectedIdx, loadRoute]
  );

  return (
    <ErrorBoundary>
      <div style={{ height: "100%", display: "flex", flexDirection: "column" }}>
        <div hidden={view !== "browse"} style={{ height: "100%" }}>
          {(view === "browse" || browseList !== undefined) && <EventBrowser
            active={view === "browse"}
            events={events}
            archive={archive}
            onSelectEvent={handleSelectEvent}
            onPreparePlayer={preloadPlayer}
            onRefresh={recordings.refresh}
            onLoadCatalog={recordings.loadCatalog}
            onLoadDays={recordings.loadDays}
          />}
        </div>
        {view === "player" && (opened ? (
          <div style={{ display: "flex", flexDirection: "column", flex: 1, minHeight: 0 }}>
            <opened.Player
              event={opened.event}
              engine={opened.engine}
              archiveNotice={archiveNotice}
              initialTime={opened.initialTime}
              cardImage={opened.cardImage}
              onBack={handleBack}
              onPosition={rememberPosition}
              refreshing={opened.refreshing}
              refreshError={eventError?.message}
              onRefresh={(position, reload) => void loadRoute(opened.event, { current: opened, position, reload })}
              onNavigate={handleNavigate}
              hasPrev={selectedIdx > 0}
              hasNext={selectedIdx >= 0 && selectedIdx < navList.length - 1}
            />
          </div>
        ) : (
          <div className="event-loading" role="status">
            <p>{eventError?.message ?? "Loading recording…"}</p>
            {eventError && !(eventError instanceof PlayerUnavailable) && <button onClick={() => { const route = parseHash(); if (route) void loadRoute(route, "retry"); }}>Retry recording</button>}
            {eventError && <button onClick={() => location.reload()}>Reload app</button>}
            <button ref={recordingBackRef} onClick={handleBack}>Back to recordings</button>
          </div>
        ))}
      </div>
    </ErrorBoundary>
  );
}
