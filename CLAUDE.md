# CLAUDE.md

## Project Overview

TeslaCam Replay is a full-stack TypeScript application for browsing and replaying Tesla dashcam footage with synchronized multi-camera playback. It reads Google Drive through `gdrive-serve-lite`, performs on-demand HLS streaming via ffmpeg, and shows telemetry extracted from H.264 SEI metadata.

## Tech Stack

- **Frontend**: React 19, TypeScript, Vite 7, HLS.js
- **Backend**: Node.js, Hono, tsx (TypeScript runtime)
- **Testing**: Vitest, Playwright Core, axe-core and generated FFmpeg fixtures
- **Video**: ffmpeg (HLS segmentation), protobufjs (telemetry parsing)
- **Storage access**: `gdrive-serve-lite` HTTP API
- **Deployment**: Docker (Node 22 Alpine + ffmpeg), app-owned AKS deployment

## Repository Structure

```
src/                    # Frontend (React + TypeScript)
  App.tsx               # Root component, hash-based routing, event state
  startup.ts            # Shared entry starts library reads during the production JS download
  recordingArchive.ts   # Client catalogs, day snapshots, requests and recovery
  recordingRoute.ts     # Hash routing, position history and lazy player modules
  recordingCache.ts     # IndexedDB day and catalog persistence
  recordingNavigation.ts # Playhead windows and time formatting
  archiveIssue.ts       # Error classification for browsing
  workPool.ts           # Shared priority queue for browser and server reads
  cameraSync.ts         # Multi-camera clock correction and overload recovery
  usePlaybackState.ts   # One playback snapshot for media callbacks and React
  cameraStreams.ts      # One active HLS or native video attachment per camera
  clipPrefetch.ts       # Low-priority preparation for the next file
  openingChunk.ts       # Reuse the first video request when opening a recording
  api.ts                # API client (events, HLS, telemetry)
  types.ts              # Shared TypeScript interfaces
  useTelemetry.ts       # Custom hook for telemetry frame syncing
  components/
    Player.tsx          # Multi-camera synchronized video player
    PlaybackControls.tsx # Transport, event times, speed and clip selection
    recordingSources.ts # Source labels and colors for library, timeline and player
    EventBrowser.tsx    # Event list with filtering, search, pagination
    EventCard.tsx       # One recording and its lazy thumbnail
    recordingLabels.ts  # Shared local date and time labels for cards and search
    ArchiveDatePicker.tsx # Direct archive date and week selection
    Timeline.tsx        # Wall-clock coverage by day and UTC offset
    RecordingNavigation.tsx # Player time window, seek and local time picker
    TelemetryOverlay.tsx # Speed, GPS, steering overlay
    GridQuality.tsx     # Grid Auto decisions, per-tab preference and recovery
    OpeningImage.tsx    # Show the selected card's preview until video is ready
server/                 # Backend (Hono + Node.js)
  index.ts              # Main server, API routes, caching, middleware
  folder-pages.ts       # Verified overlapping listing pages for catalogs and Recent dates
  gdrive-lite.ts        # Thin HTTP client for gdrive-serve-lite
  scan.ts               # Drive listing scanner (SavedClips, SentryClips, RecentClips)
  capture-time.ts       # Cached MP4 clock and bounded range reads
  clock-handoff.ts      # Optional revision-bound time cache across a rolling update
  recording-library.ts  # One index and shared scans for catalogs, day queries, bookmarks and older clients
  recording-index.ts    # Recording references and aliases by archive day
  archive-revision.ts   # Comparisons for conditional day reads
  recording-copies.ts   # Identify matching duplicate camera files
  recent-archive.ts     # Recent day paging, prioritized clock reads and assembly
  hls.ts                # On-demand HLS segmentation via ffmpeg
  grid-preview.ts       # Bounded previews of existing local HLS fragments
  movie-stream.ts       # Per-job loopback source with overlapped MP4 reads
  hls-cache.ts          # Completed video output budget and eviction
  driving-data.ts       # Shares cached and in-progress reads per movie revision
  mp4-samples.ts        # Video sample index and presentation time mapping
  playback-telemetry.ts # Collects SEI messages during a verified sequential read
  sei.ts                # H.264 SEI messages and Tesla protobuf decoding
  lru-cache.ts          # Entry and size budgets for in-memory caches
  paths.ts              # Cache/config path constants
  dashcam.proto         # Protobuf schema for SEI telemetry
  *.test.ts             # Tests co-located with source
test/                   # Browser checks, synthetic archive benchmark and private playback measurements
docs/                   # Performance notes and reproducible measurements
```

## Commands

```bash
# Install dependencies
npm install

# Development (starts both frontend + backend concurrently)
npm run dev
# Frontend only: http://localhost:5173 (Vite with HMR)
# Backend only: http://localhost:3001 (tsx with --watch)

# Production build
npm run build           # Builds frontend to dist/
npm start               # Runs server + serves frontend

# Verification
npm test                # Runs vitest in non-watch mode
npx tsc --noEmit
npm run test:browser    # Requires production build, Chromium and ffmpeg
npm run benchmark       # Synthetic archive requests and IndexedDB restore
# For real data, run Measure private playback on the deployed main revision.
# The journey option covers file changes, refresh, date selection and mobile playback.

# Docker
docker build -t teslacam-replay .
docker run -p 3001:3001 -e GDRIVE_BASE_URL=http://host.docker.internal:8765 teslacam-replay
```

## Architecture

### Frontend
- **State management**: React hooks only (no external state library)
- **Routing**: Hash-based (`#/event/SavedClips/...`), parsed in `recordingRoute.ts`
- **Browsing state**: `RecordingArchive` owns catalogs and complete day snapshots, exposed to React with `useSyncExternalStore` and persisted independently in IndexedDB. Pending requests and errors use the same source/day keys. Recording details are separate view overrides and do not establish day coverage. Visits check catalogs and the newest archive day; Refresh checks the visible window.
- **Styling**: Component-scoped CSS files + global CSS variables in `index.css` (dark theme)
- **Error handling**: React ErrorBoundary class component in App.tsx

### Backend
- **Drive access**: `gdrive-lite.ts` talks to `gdrive-serve-lite`; file IDs and direct read URLs are retained while building pages so playback does not re-resolve paths
- The event index holds 32 source and date partitions. A complete day replaces its partition and removes old bookmark aliases. After a restart, an HTTP 304 can supply private file references for playback. Only a complete scan can also supply a public preview.
- **HLS streaming**: On-demand ffmpeg transcoding/remuxing with segment caching below the configured `CACHE_DIR`
- **Day browsing**: `/api/archive` previews recently checked complete days for a browser without a saved snapshot. `/api/archive/:type` lists available archive dates from folder names; `/api/archive/:type/:date` returns one complete partition. Saved/Sentry use the event-folder date; Recent uses its native date folder. Clip dates can cross partition boundaries. Timeline requests the visible window plus each source’s nearest preceding archive day, draws loaded footage while missing days arrive, and never gates navigation on background checks or disk writes. `/api/events/page` provides one early Saved or Sentry folder on cold startup and also serves older clients. Never persist a partial day. Player routes use the in-memory event index or single-folder resolution.

### Multi-Camera Sync
- 6 cameras: front, back, left_repeater, right_repeater, left_pillar, right_pillar
- HLS.js light per active camera or native HLS. Check drift every 200 ms and on stalls, adjust follower rates for small differences, and seek for larger offsets.
- `CameraStreams` owns the video element while a source is attached and clears it on release. Match callbacks to the current attachment because consecutive retries can use the same URL. Keep HLS downloads near the least buffered camera when the grid is low.
- Grid defaults to Auto with tab-scoped Standard and Data saver overrides. Focus always uses Standard. Changing quality replaces active sources at the same playhead. Keep the variant in chunk URLs and in the next-clip prefetch. Bump `GRID_PREVIEW_PATH` for any change to preview bytes because chunks are immutable.
- Recording refresh keeps the player mounted during Drive checks. A matching recording revision can keep a healthy stream attached. Missing or different revisions and failed video require reloading. The revision covers every angle, including files that did not supply the clock.

## Development Notes

### Dev Server Proxy
Vite proxies `/api` requests to `http://localhost:3001` during development (configured in `vite.config.ts`).

### Environment Setup
Start `gdrive-serve-lite` separately, then copy `.env.example` to `.env` and configure:
- `GDRIVE_BASE_URL`: Base URL for `gdrive-serve-lite`, including its `--baseurl` path if set
- `GDRIVE_USER` / `GDRIVE_PASS`: Basic Auth credentials when Drive-lite is started with `--user` and `--pass`
- `GDRIVE_LIST_TIMEOUT_MS`, `GDRIVE_METADATA_TIMEOUT_MS`, `GDRIVE_READ_TIMEOUT_MS`: Optional request timeout knobs for large/slow Drive roots
- `EVENT_PAGE_SIZE`: Event folders requested per page (default 48)
- `EVENT_PAGE_SCAN_CONCURRENCY`: Event-folder scans per page (default 8)
- `GDRIVE_EVENT_ORDER_BY`: Saved/Sentry folder ordering; must be `name desc` for archive-day paging
- `PORT`: Server port (default 3001)

### Testing Patterns
- Tests use Vitest with `vi.fn()` for mocking
- Mock Drive-lite listings for scanner tests
- Unit tests are co-located with source in `server/` and `src/`. Browser tests use `test/`.
- Run with `npm test` (non-watch mode)

### Code Conventions
- ES modules throughout (`"type": "module"` in package.json)
- TypeScript strict mode enabled
- No monorepo — single package.json for both frontend and backend
- Component CSS files are co-located with their components in `src/components/`
- Backend runs from TypeScript source via tsx (no separate compile step)

### CI/CD
- **docker.yml** builds and pushes the Docker image, then deploys the frontend and API together at the private HTTPS origin after checks pass

### Key Constants
- HLS target duration is 1 second. Actual boundaries follow keyframes.
- Completed HLS budget defaults to 8192 MiB. Driving data reads default to 256 MiB per file.
- Session gap threshold: 120 seconds
- Events per page: 48
- Page scan concurrency: 8 folders
- Auto-refresh default: off
