# TeslaCam Replay

Web app for browsing and replaying Tesla dashcam footage with synchronized multi-camera playback.

## Features

- **Find a recording.** Choose Saved, Sentry or Recent. Use **All dates** to jump directly to a day, or press `/` to search loaded recordings by date, time, city or reason.
- **Browse the timeline.** Choose a week ending on any archive date. Expand a day for a keyboard-accessible list, or click the coverage bar to start at a specific time. **Earlier 7 days** extends the range.
- **Watch up to six cameras.** Each recording opens in Focus. Switch cameras or select Grid to compare angles. If several cameras stall, Grid can pause briefly so they catch up together. At higher speeds it can temporarily return to 1×. Select **Retry** to restore your chosen speed immediately, or let the player retry automatically. FFmpeg prepares HLS segments on demand.
- **Choose Grid quality.** Auto starts at full quality unless recent downloads indicate a slow connection. If several cameras keep falling behind, Auto switches to Data saver for that recording. The selector shows the current choice. Pick **Standard** for fine detail or **Data saver** for smaller views up to 512 pixels wide at 18 fps. The first conversion can take longer. Your choice lasts for this tab. Select any camera to see the standard stream in Focus at the same moment.
- **Go to an exact time.** Tap either side of Play to skip five seconds, even across clips. For longer jumps, drag the seek bar or use **Jump to time**. Times follow the car’s clock. If a local time repeats, choose the occurrence by UTC offset.
- **Refresh a recording.** Refresh pauses at your current moment and checks Drive. If nothing changed, the player can keep the frame and buffered video. You can still watch or retry after a failed check. A change to how Recent clips are grouped preserves the capture time whenever that moment is still available.
- **Reopen a Recent link.** With a matching saved day, the player opens the recording while checking for changes. If the day has changed or the check fails, a notice lets you refresh without losing your place.
- **Resume in this tab.** Reload or use browser Forward to reopen a recording paused near the last moment. This uses browser history. The address stays the same, so a fresh link or a new card selection still starts at the beginning.
- **Inspect driving data.** Press `T` to show speed, GPS and other information when the clip contains H.264 SEI metadata.
- **Use the keyboard.** Press `?` for help, Space to play or pause, the arrow keys to seek, Shift with an arrow to change clips, `F` to switch layouts, `1`–`6` to select an angle, and `[` or `]` to change recordings. Browser history and recording links work across views.

The library restores recent saved days from IndexedDB while it checks Drive. Older saved recordings become searchable as restoration finishes. When a day is missing locally, the browser can show a complete server copy checked in the past five minutes, including a date you select from the calendar. It checks Drive before saving the day. If a recording is already open when this check fails or finds a change, you can refresh it without losing your place. When both caches are empty, you can open the newest Saved or Sentry recording while the full lists are loading. **Refresh** checks the visible days. Previews, local metadata and converted video can contain private information. Use a trusted browser profile and restrict network access to the app.

## Architecture

```
┌──────────────────┐         ┌────────────────────┐
│  Static Frontend │  HTTP   │  Node.js Server    │
│  (React + Vite)  │ ──────> │  Hono + ffmpeg     │
│                  │         │                    │
│  Same origin /  │         │  Reads dashcam     │
│  any static host │         │  files via         │
│                  │         │  gdrive-serve-lite │
└──────────────────┘         └────────────────────┘
```

The frontend is a static SPA. When hosting it separately, proxy `/api` to the backend. The backend serves the API, pages through TeslaCam folders via `gdrive-serve-lite`, and streams video via HLS. `gdrive-serve-lite` owns Google Drive auth, pagination, path resolution, and range-capable file reads.

## Quick Start

### Prerequisites

- Node.js 22+
- ffmpeg installed and on PATH with libx264 for Grid Data saver
- `gdrive-serve-lite` serving the TeslaCam folder root

### Local Development

```bash
# Clone and install
git clone https://github.com/ben-z/teslacam-replay.git
cd teslacam-replay
npm ci

# Start gdrive-serve-lite separately, for example:
/path/to/gdrive-serve-lite --remote gdrive-ro:/TeslaCam --addr 127.0.0.1:8765

# Configure this app
cp .env.example .env
# Edit .env if your gdrive-serve-lite URL or credentials differ

# Run (starts both frontend dev server and backend)
npm run dev
```

Opens at http://localhost:5173. The backend runs on port 3001.

### Production

```bash
npm run build
npm start
```

This builds the frontend to `dist/` and starts the server (which also serves the static files).

### Docker

The Docker image includes both the API server and the frontend. It's automatically built and pushed to `ghcr.io/ben-z/teslacam-replay` on every push to `main`.

Choose a published commit, or use a local build. On Linux use the host gateway or a shared Docker network to reach the Drive proxy.

```bash
docker build -t teslacam-replay .
docker run -d \
  -p 127.0.0.1:3001:3001 \
  -e GDRIVE_BASE_URL=http://host.docker.internal:8765 \
  teslacam-replay
```

The production frontend and API use the same HTTPS origin. Local development uses the Vite proxy to the API on port 3001.

The first Docker build compiles FFmpeg and FFprobe and may take several minutes. BuildKit can reuse the media stage on later builds. The image supports the viewer’s MP4, HLS and MPEG-TS operations, including H.264 and HEVC input, AAC audio and libx264 encoding. See [the build script](deploy/build-ffmpeg.sh) for the full list. The image includes the matching FFmpeg source, build script and license under `/usr/local/share/ffmpeg`. A local installation can continue to use the system FFmpeg.

Release images use `ghcr.io/ben-z/teslacam-replay:sha-<full commit SHA>`. The app runs as UID and GID 65532. If you mount a cache, make its directory writable by this user.

## Environment Variables

| Variable | Required | Description |
|---|---|---|
| `GDRIVE_BASE_URL` | No | Base URL for `gdrive-serve-lite`, including `--baseurl` if configured. Defaults to `http://127.0.0.1:8765` |
| `GDRIVE_USER` | No | Basic Auth username when `gdrive-serve-lite` uses `--user` |
| `GDRIVE_PASS` | No | Basic Auth password when `gdrive-serve-lite` uses `--pass` |
| `BASIC_AUTH_USER` | No | HTTP Basic Auth username for the frontend and API; must be set with `BASIC_AUTH_PASSWORD` |
| `BASIC_AUTH_PASSWORD` | No | HTTP Basic Auth password for the frontend and API; must be set with `BASIC_AUTH_USER` |
| `GDRIVE_LIST_TIMEOUT_MS` | No | Timeout for each Drive-lite listing page (default: `120000`) |
| `GDRIVE_METADATA_TIMEOUT_MS` | No | Timeout for small metadata reads such as `event.json` (default: `30000`) |
| `GDRIVE_READ_TIMEOUT_MS` | No | Timeout for larger file proxy reads used by thumbnails/telemetry (default: `300000`) |
| `EVENT_PAGE_SIZE` | No | Default for the legacy Saved/Sentry page API (`48`). The library loads complete days. |
| `EVENT_PAGE_SCAN_CONCURRENCY` | No | Number of event folders scanned concurrently per day or page (default `8`) |
| `APP_ORIGIN` | No | Exact HTTP(S) origin allowed to make browser API requests. Omit the trailing slash. |
| `CACHE_DIR` | No | Root for capture times and HLS media. Defaults to `./cache`. |
| `CLOCK_HANDOFF_ORIGIN` | No | Enable bounded in-memory capture times and read them once from a trusted prior replica at startup. For rolling deployments only. Leave unset to keep capture times on disk. See [deployment notes](deploy/README.md). |
| `HLS_CACHE_MAX_MIB` | No | Target for completed HLS output in the active encoding (default `8192`). Allow extra room for running jobs, the newest video, and metadata. |
| `HLS_BITRATE` | No | Optional video bitrate such as `4M` to re-encode. The default copies the original streams. |
| `HLS_WIDTH` | No | Output width when re-encoding, preserving aspect ratio. |
| `TELEMETRY_MAX_MIB` | No | Per-file limit for in-memory driving data parsing (default `256`). Larger movies still play. |
| `GDRIVE_EVENT_ORDER_BY` | No | Must be `name desc` so archive-day paging can advance chronologically |
| `PORT` | No | Server port (default: `3001`) |
| `SERVE_FRONTEND` | No | Set to `true` to serve the frontend from `dist/` (default: `true` in Docker) |

The production Kubernetes deployment and release procedure are documented in
[`deploy/README.md`](deploy/README.md).

## Dashcam Folder Structure

TeslaCam Replay reads the standard Tesla dashcam folders and TeslaUSB archives:

```
TeslaCam/
├── SavedClips/
│   └── 2026-01-15_10-30-00/
│       ├── 2026-01-15_10-30-00-front.mp4
│       ├── 2026-01-15_10-30-00-back.mp4
│       ├── 2026-01-15_10-30-00-left_repeater.mp4
│       └── ...
├── SentryClips/
│   └── 2026-01-15_14-20-00/
│       └── ...
└── RecentClips/
    ├── 2026-01-15/
    │   └── 2026-01-15_10-30-00-front.mp4
    └── 2026-01-16/
        └── 2026-01-16_10-30-00-front.mp4
```

Recent footage lives in `RecentClips/YYYY-MM-DD/`, using each video filename's
recording date. Each day load handles Drive pagination internally. The server
reads small MP4 header ranges for capture times and validates unchanged days
from file listings on subsequent visits. Playback can read full videos.
Driving data reuses metadata collected during Front playback when possible.
It can also read the original movie separately.
The root-level `metadata` folder is excluded from recording discovery. Flat files,
duplicate date folders, videos in the wrong day, unsupported cameras and invalid
video sizes fail with an explicit error.
For repeated camera filenames, the scanner accepts an unchanged Drive
object or separate files with equal size and matching Drive MD5 checksums.
It chooses a stable copy across pages. Conflicting or unverified copies
stop the day scan and leave any previously loaded recordings in place.
The viewer never modifies or deletes the originals.
Historical `RecentClips-before-YYYY-MM-DD` folders are not recording sources.
Migrate their videos into the dated layout before deploying this reader.

## Verification

```bash
npm ci
npm audit
npm test
npx tsc --noEmit
npm run build
npm run test:browser
npm run benchmark
```

The last two checks require FFmpeg with libx264 and a Chrome or Chromium build
that plays H.264. Set `CHROME_PATH` if the executable is outside the standard
Linux paths. These checks use a temporary cache and generated footage on
loopback. They require no production credentials. See the
[performance notes](docs/performance.md) for workloads and interpretation.

To run the same playback and accessibility checks in Firefox and WebKit,
install the Playwright builds and their media dependencies on a test machine.

```bash
npx playwright-core install --with-deps firefox webkit
REPLAY_BROWSER=firefox npm run test:browser
REPLAY_BROWSER=webkit npm run test:browser
```

## Related

- [gdrive-serve-lite](https://github.com/ben-z/gdrive-serve-lite) — Lightweight Google Drive HTTP server with pagination and range-capable file reads
- [teslausb-ng](https://github.com/ben-z/teslausb-ng) — Runs onboard the vehicle to offload dashcam data automatically

## License

MIT
