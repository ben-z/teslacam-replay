# Playback and archive performance

## Reproduce the measurements

Use Node 22 or newer, FFmpeg with libx264 and a Chromium browser with H.264
support. Run `npm ci`, `npm run build`, then `npm run benchmark`. Set
`CHROME_PATH` to select a browser. Run without other builds or tests competing
for CPU. Repeat on the same machine and compare medians.

The benchmark binds the app and a temporary Drive fixture to loopback. It
generates one H.264/AAC movie, varies the MP4 creation times, and simulates
40 ms latency per Drive request. It checks the following workloads.

- **Cold day.** Read a fresh catalog and one Recent day with 1,241 timestamps,
  six angles each and eight listing pages. Check all 1,241 capture times.
- **Repeat day.** Repeat the request with a warm server cache. This represents
  a viewer without a copy of the day in IndexedDB.
- **Validated day.** Send the prior revision. Expect HTTP 304, an empty day
  body and no MP4 reads. The server still checks the Drive listings.
  After a restart those listings can supply the exact camera and thumbnail
  locations until a day is replaced or evicted. They never become a
  startup preview without a complete recording scan.
- **Changed day.** Replace a single Front movie, preserving its name.
  Check that the revision changes, the new capture time reaches the client
  and the server needs only the header of that movie.
- **New viewer, warm server.** Hold live catalogs and check that the first
  card appears from the server index without a Drive read.
- **Returning viewer.** Populate IndexedDB with 120 days, 4,800 recordings
  and 144,000 clips. Hold network catalogs and previews to isolate local restore. Measure
  the first actionable card in the DOM, all loaded recordings and two
  animation frames after switching to Timeline in a 390 × 844 viewport.
  Switch back and search for September 10. Check that exactly 40 recordings
  match, then clear the search and verify that the first 48 cards return.

The checks fail on missing clips, changed capture times, complete movie
requests while browsing, repeated folder listings or header rereads on a
warm day. Elapsed times are reported separately because they depend on
the machine and browser.

## Audit results

Local comparisons used the same machine for each pair. The reference for
the server and player bundle was `10e5ba0`. The browser comparisons isolate
the change to IndexedDB restore and timeline rendering, respectively.

| Synthetic workload | Before | After |
| --- | ---: | ---: |
| Cold day including its catalog, median of three runs | 2.13 s | 1.42 s |
| MP4 range requests for the cold day | 2,482 | 1,257 |
| Header bytes requested | 10,166,272 | 5,148,672 |
| First actionable card on local restore, median of three runs | 943 ms | 130 ms |
| Switch to Timeline after restore, median of three runs | 127 ms | 36 ms |
| Lazy player JavaScript, gzip | 174.5 kB | 125.9 kB |
| Initial library JavaScript, gzip | 74.1 kB | 83.6 kB |

The player total includes 18.5 kB of controls and 107.4 kB of HLS.js.
Browsers with MediaSource (including managed or prefixed variants) request
both modules in parallel. Native-only playback skips HLS.js. The library
loads neither until preparing to open a recording.

The library shares the same local date and time labels between visible
cards and search. It formats each day and minute on demand, regardless
of how many recordings share that label. Closely spaced keystrokes are
grouped for 90 ms. Clearing a query or changing its length by several
characters updates results immediately. Opening a recording uses the
filtered selection. Only a replaced Recent recording needs its clip
timestamps matched against the new snapshot to preserve navigation.

I compared this with `ddeb711` in a separate desktop Chromium test using
the same 4,800 generated recordings. Four alternating pairs per CPU
setting searched six queries, cleared the field and opened the first
card with the player code already available. Search results appeared in
a median of 20 ms instead of 130 ms. With a fourfold CPU slowdown, the
median changed from 299 to 84 ms. Each query returned the same count.
The delay from clicking the card to mounting the player fell from 77 to
22 ms and from 431 to 138 ms respectively. These timings cover DOM
updates. Decoding the first video frame is a separate measurement.

React and HLS.js have their own immutable URLs. A controlled comparison
changed a single player label and loaded the same direct link again.
Across five pairs at each of 6 Mbps / 100 ms and 30 Mbps / 30 ms, Chromium
downloaded 40.8 kB of JavaScript after this edit, down from 207.9 kB with
the combined bundles at `8174420`. At 6 Mbps the median time to frame
after the edit fell from 889 to 671 ms. First visits transferred an extra
0.5 kB and took 3.34 s in both builds. The fixture and video URL stayed
the same, so these timings isolate code updates with cached video.

The library total includes the startup and shared modules. The startup
script starts IndexedDB and catalog requests during the main download. The main entry
imports that same module URL and reuses its archive. Keep the two module
scripts in order. WebKit can defer an async startup module until after
the larger script. A direct recording link skips catalog discovery.
The browser test holds the main bundle to verify this behavior.

A tab left open across a deployment may refer to retired assets. If a
startup script fails, or a viewer actually opens a player whose code is
missing, the page compares its entry URLs with a fresh same-origin copy
of the HTML. It reloads once when the build changed, preserving the hash
and capture time. There is no update request on a successful load or
while just preparing the player. Going Back cancels the decision. A
failed check, unchanged build, unavailable session storage or another
failure within one minute leaves the manual reload action available.
The startup handler lives in the HTML so it can run without the bundle.
Hosts that block inline scripts still allow manual recovery.

Opening a card can reuse its existing thumbnail until the first video
frame is decoded. This is a labeled recording preview, which can show a
different instant or camera. The player draws the image at most 640 by
480 pixels and makes no extra preview request. It drops the preview on
a seek, error, source change or decoded frame. No image is needed for
playback, and direct links skip the preview.

Selecting a source, date or timeline, or moving to a card, prepares the
player module. The first playlist request still requires opening a
recording. Preparing code and fetching the next clip both respect Data
Saver and 2G connections. A filtered loading indicator covers only that
source and date or the visible week. The private test returns to All
before it checks for late errors across the archive.

For a direct link, the small startup script starts the recording lookup
and the player import while the main library bundle downloads. Both use
the same recording and module requests as the app. The library mounts
only on its first visit and remains mounted during later playback.
Opening a Recent bookmark can otherwise require listing a whole date and
reading every clock after a server restart. A direct link checks IndexedDB
for only the matching day and its catalog. It gives the local read up to
250 ms in parallel with the player download. A complete saved day with an
exact recording ID and revision can start playback while the server
revalidates the day. If the date changes or the check fails, the viewer
offers a refresh. Missing data, a blocked database and bookmarks into the
middle of a session fall back to the recording endpoint. An explicit
refresh always uses that endpoint.

The recording response includes an optional revision over the public
details and each ordered camera's source identity. This is independent
of the full-day validator. An older saved day can still be revalidated
without a revision for every recording. A matching recording revision
lets Refresh retain the current media element, camera and buffers.
A missing revision, a replacement or a failed stream causes the player
to reload the media. The player remains mounted during the check and
after a failed request. If the viewer seeks while waiting, changed
recordings reopen at the latest capture time.

The library can request one in-memory preview while the scripts download.
A one-bit hint in local storage skips this early request once a complete
day has been saved to IndexedDB or read from an existing cache. It holds
no dates or device identifiers. The startup module takes the response
once and validates it like any other preview. A direct recording link
skips this step. All live checks still run.

An upgrade or clearing the hint alone can trigger an extra preview on
the first visit. If local storage is blocked or the hint remains after
clearing IndexedDB, the usual fallback applies. It requests a preview
if local history is empty or takes longer than 100 ms to show a day.
Older browsers that can read local storage but cannot write it may
also request a preview on repeat visits.

In seven alternating Chromium pairs per condition with a complete server
preview, overlapping a first preview with module downloads reduced time
to the first usable card from 500 to 448 ms at 6 Mbps with 100 ms of
latency and from 379 to 292 ms at 30 Mbps with 55 ms of latency. These
tests used the original asynchronous database check in temporary browser
contexts. WebKit showed little change with delayed static assets.

A second comparison used a new persistent Chromium profile per trial.
The asynchronous check sometimes finished too late. The preview started
before live catalog checks in 21 of 42 trials with the old check and all
42 with the hint. With 14 pairs per condition, median first card times
changed from 263 to 216 ms on loopback, 268 to 256 ms at 100 Mbps with
20 ms latency and 884 to 664 ms when also slowing the CPU by a factor
of four. These tests used a generated preview and a 340 ms catalog delay.
The two reloads after confirming three saved days showed little change.
On the slower CPU, every reload still used the 100 ms fallback in both
versions.

A cold browser and server can otherwise spend seconds listing folders
before checking a single recording.
When the server also lacks a snapshot and the catalogs are still pending,
the browser requests up to one newest Saved folder and one Sentry folder.
This can add a short listing per source. The browser can play these folders
immediately and still checks the complete days. Only full days are saved.
The server can use a finished first folder's camera references while its
day is still loading. Publishing a newer day invalidates any older preview
that could otherwise put a removed recording back in the index.
The Recent archive always requires a complete day to group recordings.

An on-demand day missing from the browser can use `?preview=1`. Both
its source catalog and its complete, versioned snapshot must be less
than five minutes old. A miss returns the normal live response in one
request. A hit returns `X-Archive-Preview: 1` with private, no-store
caching. Render it immediately and keep the day pending through an
`If-None-Match` check. Only store a confirmed response in IndexedDB.
A 304 retains the same day object so playing a recording during this
check can distinguish confirmation from replacement. A live error or
a changed day offers Refresh without interrupting playback. Explicit
refreshes and conditional requests always bypass the preview.

The deployment's `?prepare=1` catalog check can prepare a small Saved
or Sentry day before a viewer arrives. This uses the same complete-day
index and five-minute age limit. It works only after a successful clock
handoff. Each source gets one attempt with up to three folder listings
and three metadata files. Any incomplete listing or clock miss leaves
the live reader in charge. No MP4 ranges are requested during this step.
The browser test holds all date lists through playback of the first folder
and checks that reading its full day reuses the camera clocks.

A Recent scan now uses the same paged listing for both conditional and
ordinary requests. A complete snapshot supplies capture times only for
matching source revisions of the camera that provided each time. When
the browser and server have the same snapshot, a changed Front movie
can start its header read as soon as its page arrives. Later pages can
load at the same time. A minute without Front waits for all pages so the
preferred camera is known. After a server restart or when a different
browser supplies another revision, the server first checks the entire
listing. An unchanged day needs no camera reads even with an empty cache.
Readers share in-flight Drive pages by the exact query, including any
continuation token and resource key. Once a page has arrived it no longer
blocks another viewer from checking for changes.

The Drive client lists Recent files and the Saved and Sentry folder
catalogs newest first. A new Front clock can start while the rest of the
date loads. After two full pages a second cursor starts at the oldest end.
For a previous listing with at least three full pages, both requests can
start together. A two-page listing with room for at least two overlapping
names can also start both ends together. The optional page asks for the
expected remainder plus up to 64 entries to allow for new uploads.

The client remembers sizes for at most 64 folders. For the gateway’s
default 30-second cache lifetime it keeps the same starting directions
and page limits so a quick return can hit the exact cached queries.
Only a complete walk updates the size hint. The hint never determines
where to stop. The two walks use separate provider tokens. A join
requires strict ordering and identical
overlapping files in reverse order, including their metadata. Each walk
must advance past the end of the other. A duplicate name, an ignored sort,
a changed overlap or an unavailable second cursor makes the primary walk
continue to the end. The optional request has a five-second timeout.
If the provider rejects the first sort request with HTTP 400 or 422, the
server starts over in default order. It never switches order partway
through a cursor. Camera files still use MP4 time for playback.
Server-Timing reports the number of files supplied from the oldest end
as `joined`. For diagnostics the private journey also compares the same
date in both the default Drive order and the new order without a size
hint. Both traversals validate every returned file before computing a
revision.

The original server comparison used six synthetic cameras with the same
duration and header layout across the day. Different MP4 layouts may require
more range reads. Large Saved and Sentry clips can use a broader first
read of 48 KiB near the end of the file. Learning the location of a short
trailer in one folder does not narrow the next folder's read. This trades some bandwidth
for a shorter chain of requests. The aggregate header budget stays at
64 KiB per clip. Concurrent Recent scans share a small sample of actual cache
misses to learn the most common location. They then use a 4 KiB probe
centered on that cluster, falling back to a box walk as needed. Recent
learns independently of the broader event-folder reads.

During learning, up to 24 large movies (at least 1 MiB) can start
together. Smaller files start with a box walk and keep a limit of eight.
The usual 4 KiB probes start after four results. The extra parallelism
lets a small upload batch complete in one round trip. It can cost about
704 KiB more for the first large batch after a server restart when each
extra wide read replaces a narrow one. The shared limit stays at 128
across all dates. A controlled comparison after restoring 237 clocks
used variable upstream delays and an unseen batch of 24 large movies.
The same 24 requests finished in 1.84 s instead of 3.18 s, using
1,152 KiB instead of 580 KiB. An 11-movie batch with a different trailer
layout took 1.79 s instead of 2.89 s with 528 KiB in both cases. These
comparisons time the clock reader after the listing. The benchmark
fixture can vary slightly by FFmpeg version.
These are local measurements. Live latency depends on the Drive proxy,
network, device, cache ages and recording mix.

## What to check on a regression

1. Check the catalog and day endpoints separately. A catalog hint is
   short-lived and scoped to a single source. A revision validator covers
   file identities and changes to the entire listing. It does not replace
   the need to list the day. Bump the revision format when scan semantics
   or the public day representation change.
2. Check the first frame and a seek near the end of a cold clip. A growing
   HLS playlist can publish the first frame long before it contains the
   requested position. The server waits for coverage of the requested
   position or the final playlist. On a cold seek, the server allows up to
   25 ms extra for a burst of new chunks to cover three seconds of playback.
   This reduces stalls at 2× before the next playlist reload. Initial opens
   at zero and already covered positions skip the extra wait.
   FFmpeg usually needs the beginning and end of the same movie. The
   server overlaps the reads and sends seek response headers immediately
   so FFmpeg can release the initial connection while the tail arrives.
   A 1 MiB rewind buffer covers FFmpeg reopening the start of the file.
   When a fast source fills half the buffer before FFmpeg seeks, only
   the initial probe yields for up to 125 ms. The seek, rewind and
   playback requests run independently. A leading movie index skips
   the pause. The old probe stops when the decoder reopens the media,
   avoiding a duplicate source read after the rewind. Check the number
   of upstream movie requests as well as driving data reuse.
   A player can keep its playlist while an older server pod goes away
   or the storage budget evicts a camera. On a missing fragment, the
   server checks the source and profile hash before starting a shared
   conversion. It waits for the exact fragment to appear in the playlist,
   then reopens it once. A stale revision stays unavailable. The player
   can refresh to load the new recording.
   After selection, a verified recording can name the first Front
   fragment before the playlist arrives. A visible page with MediaSource,
   a reported 4G connection and data saving off can preload it while the
   player starts. Resuming a position skips this step. The playlist still
   decides what plays. The hint and the first HLS request must share the
   same browser transfer, including after a camera change. In the private
   benchmark, check `hint`, `openingLead` (ms before playlist completion)
   and `openingTransfers` (successful network responses, at most one).
   A change to the server encoding profile invalidates day validators.
   When Focus starts at zero, HLS.js can append part of the first fragment
   while it is still downloading. It returns to whole fragments after
   that first load. Streaming every fragment slowed down seeks in tests
   with audio. Grid, nonzero start positions and native HLS keep their
   normal loading behavior. A matching `canplay` can arrive before
   `FRAG_BUFFERED` and must release the initial seek exactly once.
   Pressing Play while a muted MediaSource camera is starting records
   the intent immediately. Wait for at least one decoded frame before
   calling `play()` to avoid a WebKit stall while appending the first
   fragment. Native HLS and audible video keep the click gesture.
3. Check focus and grid playback with `npm run test:browser`. The player
   follows decoded video time and adjusts small drift gradually. Camera
   errors should stay local to the affected angle. The test also exercises
   keyboard navigation, accessibility, playback position after refresh and
   recovery of a failed camera. Repeat in WebKit and Firefox using the
   [browser test instructions](../README.md#verification) when changing the
   synchronization loop. Some decoders stall on every playback rate change.
   If two or more Data saver cameras have less than 1.5 seconds of video
   when starting above 1×, the player gives the group up to 750 ms to
   fill their buffers together. HLS.js requests the next fragment directly.
   Normal speed and a single slow angle start immediately.
   When multiple angles run out of data or repeated frame drops cause drift
   at high speed, Grid can hold for up to 1.5 seconds to refill buffers. It
   reports the temporary 1× rate. A brief shortage gets one early retry.
   The player retries immediately when every camera refills within 650 ms.
   If a burst arrives just after that window, the player can still retry
   during the first three seconds when all angles are aligned and each has
   2.5 seconds buffered. Decoder pressure, a slower refill or another stall
   require eight seconds without further pressure before retrying.
   If several angles exhaust their buffers again at
   1×, Grid can hold for up to 800 ms with at least that much playback
   time between holds. A waiting event with a low buffer checks for a
   stall immediately. The regular sample measures decoder pressure so
   a burst of waiting events cannot repeatedly reset the drop count.
   The high-speed retry requires 1.5 seconds of buffered playback. After
   its window closes, 400 ms is enough to resume at 1×.
   A group pause covers all attached cameras, including ones seeking
   with no decoded frames. An explicit pause aligns the cameras once,
   then stops the synchronization timer. A browser that can only seek to
   a nearby frame can stay on that frame without repeatedly seeking.
   Pause, Focus and speed changes cancel recovery.
   When the lowest camera buffer has less than two seconds for Standard
   or one second for Data saver, HLS.js requests more footage for an angle only while its buffer is within
   650 ms of the lowest one. This gives a large Front fragment time to
   download before smaller cameras fetch several fragments ahead. A
   request already in progress can exceed this margin. An empty camera
   can always request its next fragment.

   Grid defaults to Auto. Before opening four or more cameras, the
   HLS.js player checks the last three Focus transfers covering at
   least half a second of footage each. If two used at least twice a
   single camera’s equal share of playback time at the selected speed,
   Auto starts with Data saver. For six cameras this means a third of
   the available time. The budget excludes the wait for the first byte.
   With less evidence or native HLS it starts with Standard.

   If you choose a faster speed after Grid opens, Auto rechecks the
   same Focus samples against the new playback budget. While paused it
   waits until Play to switch. Changing the selection alone leaves the
   paused image in place. During playback it can switch at the current
   position as soon as the speed increases. Opening Grid at 2× and
   selecting 2× after opening it use the same bandwidth threshold.

   During playback, Auto gives a brief network refill 700 ms to recover
   before switching to Data saver. At 1.5× or 2× it can switch as soon as
   the synchronization controller detects decoder overload. It checks
   for more than 25% dropped frames and more than 150 ms of drift on
   consecutive samples, or the same frame loss and over 500 ms of drift
   on one sample. Each sample needs at least 12 frames across the grid.
   In this case the controller has already ruled out a quick retry at
   the requested rate. Frame drops alone leave the quality unchanged.
   Hidden tabs skip the automatic switch. A failed conversion returns
   Auto to Standard for this recording. Focus always uses Standard.
   A viewer can override Auto in the quality selector or
   choose Data saver directly from the recovery message.
   Both preserve position and playback intent. When changing quality during
   playback, the first converted camera gives the others up to 2.5 seconds
   to refill before starting the group. Normal playback can still start
   immediately. Data saver reuses the same playlist with relative chunk URLs under
   `grid-v2`. FFmpeg encodes each requested local fragment at up to 512
   pixels wide. It keeps the first frame, selects up to 18 frames per
   second on the original 90 kHz clock, and copies the audio. Forcing
   a fixed output rate can move the first picture past a paused seek.
   With 15 fps and B-frames, a 124 ms lead for audio grew to 146 ms
   and Chromium never completed the seek. In a generated comparison
   across 33 video and audio combinations at 4, 5 and 6 seconds, the
   old preview stalled on 24 of 99 seeks. Both the original and the
   timestamp-preserving preview completed all 99. The browser check
   also jumps forward and back across a boundary on six cameras.
   Existing tabs can still use `grid-v1` during an update. The server
   prevents caching the new encoding under the previous URL.
   An x264 rate limit scales down for small fragments. A one-second
   transfer can exceed that rate due to the keyframe, audio and framing.
   No second source download is needed to convert a cached fragment.
   A visible HLS.js Front view playing at 1.5× or faster can signal
   `X-Grid-Playing: 1` on its normal Data saver request. For fragments
   of at least 1 MiB the server can start the next local fragment while
   delivering this one. It skips missing files and never extends the
   playlist or opens Drive for this hint. Only a request for that next
   fragment can advance the work again. One such sequence is allowed
   across all viewers. The current and next conversions can overlap,
   sharing the same three workers. The server skips the hint if six
   conversions are already waiting. Other clip prefetches stay behind
   playback. A pause or seek may waste one conversion. Work started from
   a hint expires after 2.3 seconds unless a playback request joins.

   A controlled comparison used a generated 1440p Front movie and five
   smaller angles at 30 Mbps with 30 ms latency. It restarted the server
   for each run, retaining the original HLS files and clearing converted
   fragments. Six alternating Chromium pairs on separate CPU sets for
   browser and server cut median Front delivery from 522 to 362 ms and
   waiting events during playback from 63 to one. Five of six selected
   2× trials sustained the speed target over 12 seconds, up from one.
   With one CPU shared between browser and server, the same comparison
   reduced stalls from 36 to 20 but increased dropped frames from 3.3%
   to 4.3%. Measure again with real footage and the intended client.

   The tradeoffs are less detail, server CPU and extra latency on a miss.
   The deployment keeps three encoders, a 300m CPU request and a 2700m
   ceiling. The extra capacity is available only if the node can supply
   it. Evaluate the cost using `sustained` rows with fresh conversions.
   A sample mostly served from preview cache can hide encoder saturation.
   A six-camera grid at 2× can start about twelve FFmpeg processes
   per second. The Docker build compiles the needed formats and filters
   into the tools to reduce startup cost. To check a media upgrade, run
   the packaged playback test with audio and repeat the sustained Grid
   test. Compare fresh conversions separately from cache hits. When
   updating `deploy/build-ffmpeg.sh`, verify the archive digest against
   the upstream release and the Alpine package for the same version.
   At most three encodes run at once with 15 queued. Viewers share work
   on a fragment, and leaving cancels unneeded work. A 64 MiB memory
   cache serves short rewinds. HLS.js buffers up to about four seconds
   ahead for this mode. Choosing Focus restores the standard stream at
   the current position. Explicit choices last for the tab. Automatic
   decisions stay within one recording. Both are independent of the
   browser's Data Saver connection flag.

   Near the end of a clip, the browser can prepare the following clip's
   playlist and first immutable chunk at low priority. It only prepares
   selected cameras, skips Data Saver and 2G connections and cancels
   outstanding requests on pause or navigation. A chunk must declare a
   length of at most 4 MiB before the browser buffers it for reuse.
4. Monitor writable cache space. At most eight FFmpeg conversions and two
   driving data reads run concurrently. Completed HLS outputs use a
   least-recently-used budget. In-progress files, other encoding profiles
   and disk-based capture times require additional space. A production pod
   replacement starts with an empty media cache. Browser snapshots can
   still be revalidated without rereading video headers.
   During rolling updates the new pod can also retrieve up to 65,536
   encrypted capture-time records (3.25 MiB) from the old pod. Older
   versions can still send and receive their original 832 KiB maximum.
   The app checks the current file ID, modification time, size and checksum when
   available. A changed or unrecognized revision requires reading its
   MP4 again. This cache does not replace the Drive listing. It also
   cannot survive the loss of all replicas.
   The same work queue implementation handles each resource independently.
   A pending driving data request leaves its queue when its last viewer
   disconnects. Event headers take priority over queued bulk Recent reads.
5. Check for a second movie read when opening Driving data. On a revisioned
   Front movie with a complete trailing index, the server collects small
   H.264 SEI messages from the bytes already flowing to FFmpeg. It checks
   the final byte count and trailer before publishing them and only decodes
   the protobufs on demand. An interrupted stream or unsupported index
   leaves playback alone. Driving data waits up to 2.5 seconds for an
   eligible stream before reading the original itself. A single in-memory
   cache covers at most 24 movie revisions and 65,536 frames, including
   packets awaiting decoding. The original remains the fallback on eviction.

## Measure the deployed app with real recordings

Run **Measure private playback** manually on `main` after the matching release
passes its private health checks. This workflow uses the production
environment's Tailscale identity. It never deploys, clears caches, changes
Drive or uploads browser artifacts. It reads private recordings in an
ephemeral Chrome profile with a normal HTTP cache. A private window can
evict earlier chunks of a large recording well before a repeat visit.
Only numeric performance summaries should appear
in the measurement log. The job needs no Azure, Kubernetes or Drive credentials.

Chrome makes three visits in the same profile. Each visit opens a Saved,
Sentry and Recent recording when available, starts playback and seeks. It
also plays the Saved grid at 2× for five seconds. This can prepare several
full camera files on the server and consumes Drive bandwidth. Run it when
that traffic is appropriate. The first visit has a fresh browser profile.
Server and sidecar caches may already be warm.

On the private runner, each visit and Grid trial ends with a `link` row.
The runner reads the active Tailscale connection to the app from its local
daemon. One of `direct`, `peerRelay` or `derp` is set when the path can
be identified. Zero for all three means unknown. `statusAvailable` records
whether the daemon returned a peer map. `matched` requires a single active
peer with the verified IP or its exact /32 route, including a service IP
routed by a gateway. Broader subnet routes do not count. This is a snapshot
after playback, so earlier requests could have used a different path. No peer addresses,
identities or relay locations are logged.

To compare the viewing modes, enable **compare_grid**. This adds eight
separate browser profiles after the other tests. Each opens the first
Saved recording at 1280 × 800, plays in Focus and seeks. The first six
enter Grid and then select the requested rate with no imposed network
limit. At each of
1× and 2× the order is Auto, Standard and Data saver. Auto starts with no
saved preference. The fixed modes are set before opening the recording so
a quality switch does not inflate startup time. The profiles have empty
browser caches and share the server, including conversions made by earlier
tests. This can transfer hundreds of additional megabytes. Leave it off
for a regular archive check.

The last two profiles use Auto with a 60 Mbps ceiling and 30 ms of delay.
The `speed-first2` trial selects 2× in Focus before entering Grid.
The `grid-first2` trial opens Grid at 1×, waits for every camera to be
ready and selects 2×. `smallOpening` reports whether the first paused Grid
used Data saver. Compare it with `smallStart` immediately after Play and
`smallEnd` at the end of the sample. Progress starts from the paused frame
in both trials, including any delay to switch quality during playback.
`toPlay` covers the interaction between that frame and the start of
sampling. It includes selecting the speed in the second profile.

Compare the `compare-auto`, `compare-standard` and `compare-preview` rows
at the same rate. They cover twelve seconds after Play when the current
file is long enough, otherwise five. While those first five seconds play,
the comparison and later-segment trials recheck growing playlists.
`confirmedAt` records the milliseconds from Play until all cameras show
enough footage from the initial position, including one second of margin.
A value of −1 means the sample stayed short. Check the planned `duration`
and actual `elapsed` before comparing progress.

`shownMin` and `shownMax` are the smallest and largest per-camera counts
of total frames minus dropped frames during the sample. Divide by
elapsed seconds to estimate presentation rate. The counters come from
the browser and can reset on a quality change. They do not measure the
physical display. `switchedAt` is the time in milliseconds to the first
observed quality change after Play, or zero if none was observed. Read
it alongside `smallStart` and `smallEnd`. A well-aligned grid can still
lose many frames, even on a fast link.

The `library` row measures the first response byte, the mounted library
shell, the first enabled card and the time from shell to card. If the
server preview finishes before that card, `afterPreview` measures the
remaining interval. Where supported, `longest` reports the longest
observed main-thread task over 50 ms before the card. `blocking` sums
the part above 50 ms per task. These intervals can overlap network
requests. The optional journey searches for the clock shown on the
first recording, verifies the result and clears it. It emits only
elapsed times and a failure indicator.

The separate **timeline** option opens a full week in another mobile
profile. A cold week can read several thousand MP4 header ranges.
Use `REPLAY_TIMELINE=true` for the equivalent local run. To sample
an older week, set **weeks_back** (`REPLAY_WEEKS_BACK`) to 1–8. Each
step uses the calendar's previous-week shortcut from the latest Recent
date and skips gaps. The browser reads only the chosen historical date
before opening its week. `timeline-anchor` measures time to that card.
A skipped or empty date has no recording to open.

The optional **second_viewer** switch (`REPLAY_SECOND_VIEWER=true`)
uses another phone profile to select the last pending Recent date while
the first viewer loads a week. `timeline-selected` reports time to a
usable card, click to first frame, queue sizes at selection and display,
and any extra listing or header reads in the selected response. It skips
the comparison if fewer than two dates are still waiting. This mode
changes scheduling, so keep it off for single-viewer comparisons.

The browser opens the first listed recording as soon as possible, returns to the library and
checks for errors and horizontal overflow. `timeline-open` measures time
from selecting Timeline to clicking the recording, whether scans were
pending, and time from click to first frame. `timeline-week` measures
completion of the week independently of the player. Requests include
temporary results and validation. `firstRecent` is time to the first new
Recent day response. It is zero if no such request was needed. This
response can be a preview. `coldDays` counts Recent dates requiring MP4
ranges. `firstCold` and `halfCold` are elapsed times to the first and
median of these responses, or zero if no ranges were needed. `outbound`,
`fresh`, `connect`, `firstByte` and `upstream` sum the gateway's
header-read counters across all dates. Divide the time totals by
`outbound` for the mean per exchange. Elapsed wall time is shorter
because these requests run concurrently.

A failed week stays in the results. The measurement waits for the
remaining dates, even after one fails. Use elapsed time as a completion
time only for a successful week. `responses` and `httpErrors` include
responses discarded by the browser before Resource Timing could record
them. `transport` counts network failures separately. Chrome also reports
a cancelled body after some 304 and error responses, which is expected.
`resourceErrors` counts the visible retry actions for specific sources.

For the first HTTP error, `status` is the API response and
`upstreamStatus` is the Drive gateway status when known. `issue` is 0
when unavailable, 1 for Drive metadata, 2 for a range read, 3 for a
timeout, 4 for a full queue, 5 for a missing camera clock, 6 for a clock
collision, 7 for a disagreement with the filename, 8 for a duplicate
camera, 9 for an unsupported layout and 10 for a missing or invalid
size. Code 11 means the copies have different sizes or checksums.
The browser shows a fixed description. No paths, identifiers or
exception messages are included in the measurements.

When a listing repeats a camera filename, `copies` counts additional
files with equal size and a matching Drive MD5 checksum. `repeated`
counts identical entries for the same Drive ID. The page order cannot
change the selected source. If the same name is ambiguous on a fresh
server, playback checks the entire parent listing before choosing a
matching file. An incomplete or conflicting date is never published.

In the app, the progress line counts distinct dates in the selected range.
It distinguishes missing dates, checks of previously loaded dates and
the neighboring folders used to find recordings crossing midnight.
Compare the longest wait before sending a day request (`beforeRequestMax`)
with `beforeRequest` on the playlist. These include connection setup.
`multiplexed` reports whether Chrome used HTTP/2 or HTTP/3.

When a date range needs more requests than a single day, the client
marks those scans low priority, including follow-up validation of previews.
Browsers negotiating HTTP/1.x for the page use up to five outstanding bulk
requests through response headers, leaving a connection for the playlist
and first segment in a six-connection browser. Individual date and player
requests bypass this queue. HTTP/2, HTTP/3 and unknown transports keep
their native concurrency.

Large Recent batches also mark each request with `batch=1`. Camera
header reads have one shared limit of 128. A free slot goes first to
a short Saved or Sentry folder, then a standalone Recent date, then
the earliest batch date with a waiting read. Later pages for the same
date keep their place. Idle slots can serve other dates while a listing
arrives. An active download always finishes, and a second reader can
join an existing scan. Date ordering affects neither the returned
events nor the eligibility of a cached clock.

Choosing a pending Recent date from the calendar reissues that one
background request as a foreground read. If it was still in the browser
queue, only the foreground request reaches the server. If the server
already started the scan, it keeps working even when the first connection
closes. The foreground request joins it and promotes queued and future
camera reads for that date. Another viewer who chooses the same date
can promote it too. Once a response begins, the browser finishes reading
that body without interruption. A visible preview can continue its
conditional check in the background.

Each date uses one queue across all Drive pages. A date can have up to
256 active workers, including those waiting for a slot in the shared
128-read pool. A worker takes the next file as soon as it finishes.
A slow camera no longer holds up the next page or another worker.
A listing or header failure stops admission and drains work already
in progress before the scanner reports the error. Only the final,
complete date is eligible for the index.

Select **journey** to extend the third visit. It jumps to ten seconds before
the first file change in Saved and plays through it. The boundary gap is
the time between two video frame presentations, including one normal frame
interval. The chunk counters measure requests, total transfer size and
cache hits for first fragments during this crossing. The test then checks
the position after Refresh, records whether the active video retained its
source and counts any new playlists. It opens Driving data and measures
time until the panel shows a result, including any Drive movie read.
When that read was avoided, the test requests a fresh extraction with
`refresh=1`. This check costs one full camera download from Drive.
It compares the two complete JSON responses on the runner and reports
only a numeric match flag, timings and status. No vehicle data is logged.
It picks an earlier date
by keyboard at 390 × 844, opens a recording and reloads its direct link at
844 × 390. The Saved link should make zero archive requests. An HLS EVENT
can present a frame before it lists the full movie. The `resume` check
allows up to ten seconds for the playable video to exceed eight seconds
in duration. It reports this interval separately as `wait`. A shorter
window reports `skipped=1` and leaves the paused and backstep checks
unmeasured. Otherwise the check uses the five-second forward button and
reloads again. It checks the timeline and the decoded camera independently
and reports only their offsets from the requested position. With a Grid
available, the `paused` check opens Data saver at that same position,
waits for each active decoder and reports the largest playhead shift
in milliseconds, time to ready, camera count, playlists and chunks.
A shift over 50 ms fails the check. It returns to Focus. The `backstep`
check uses the matching back button and verifies the paused media, slider,
disabled button at the start and unchanged link. The browser
stores the capture time in that history entry on seeks and pauses and
approximately every two seconds during playback. Rapid seeks are
coalesced to stay below browser history limits. The bookmark
check reopens a Recent bookmark, measures the first presented frame and
reports whether its day was revalidated without loading any catalogs.
The `directSaved`, `directSentry` and `directRecent` checks open one
link per available source. Each starts with an empty phone profile and
expects one recording request and no catalog loads. Compare `lookup` and `player`
with `libraryEnd` to see when the requests started relative to the main
bundle finishing its download. All three are relative to navigation.
On the small screen, the browser then opens Recent and chooses the
previous available day, plays its first recording and seeks forward.
These `previous` rows cover a mature date even if the current date
has just started. The listing comparison runs later so it cannot warm
the UI test. After that comparison, a second mobile profile opens the
same previous date with empty IndexedDB and HTTP caches. Compare
`previous-card` and `repeat-card` with the corresponding `-check` rows.
A `preview` response requires a matching conditional request (`checked`).
The final status and time cover the live check independently of how
quickly a recording could open. Stages can be skipped if there is no
suitable second clip or earlier day. To repeat
this against a local fixture set `REPLAY_JOURNEY=true` and
`TESLACAM_URL=http://127.0.0.1:3001` when running
`node test/live-performance.mjs`.

The extension also makes two library-only visits at 390 × 844 in separate
browser contexts, each with an empty HTTP cache. Both share the warm server.
The first uses native lazy image loading alone. The second uses the
library's normal preview window, which requests images up to 420 pixels
outside the scrolling area. Compare transfers only when the card counts
match. Each visible preview must finish loading. These visits let Drive
finish returning images that immediate playback might interrupt.

The extension opens Saved seven times in separate empty browser contexts
with Chrome's 30 Mbps download limit and 30 ms added latency. Each plays
1.65 seconds before seeking five seconds, leaving less than half a second
in a typical one-second fragment. Each Grid quality is tested at 1× and 2×.
Data saver readiness includes the time to change the setting. Each run
starts with an empty browser cache but shares the server cache, so the
second Data saver run may reuse conversions. Both check the return to
Focus within 250 ms of the paused position. The fourth run tests Standard
at 2×. If the cameras fall behind, another five seconds of playback
measure the **Try Data saver** shortcut, including readiness and playhead
advance while the streams switch. When all cameras have enough footage
left in the current file, the test continues for another 12 seconds.
Use the `sustained` row to see whether the new conversions keep up
after the already prepared fragments run out. The first three visits
and the fixed-quality trials start with an explicit Standard preference
to keep results comparable. The next two profiles use the default
Auto setting and may reuse conversions. The final Auto profile opens
the next segment, if available, and plays at 2× for up to 12 seconds.
Compare `encodes` and `previewHits` on this separate segment to
distinguish fresh work from a repeat run. The `smallStart` and `smallEnd`
flags indicate whether Data saver was active at the beginning and end
of each sample.

`encodes` counts new conversions completed for this sample's requests.
`queueMedian`, `queueMax`, `encodeMedian` and `encodeMax` are milliseconds
spent waiting for a worker and running FFmpeg, respectively. These
durations can overlap across cameras. `previewHits` counts server cache
hits and `previewJoins` counts shared conversions. The browser can reuse a
fragment without a transfer. Its original Server-Timing is ignored then.
Inspect these counters before interpreting a warm result as encoder speed.

The listing check requests `/api/archive/RecentClips/:date/listing` for the
previous available Recent date with `order=default` and `order=recent`.
Both requests run together. This costs two full listings but no camera
reads. The browser compares the file count and complete listing validator
before discarding the results. The `listing` row gives elapsed milliseconds,
number of Drive pages, gateway-local responses, number of files supplied
by the other end (`joined`) and a numeric equality result. A nonzero
`joined` indicates a successful overlap. `serialFirstByte` and
`pairedFirstByte` give the mean milliseconds per upstream request from
connection acquisition to its first response byte. The deployed gateway
omits web and export links on sorted listings. The default listing
retains the full selection. This experiment changes both ordering and
fields, so compare the same strategy across releases and check page
counts, file counts and local hits before interpreting timing changes.

- **Library** measures navigation to the first enabled card. **Open**
  measures click to player shell, decoded frame and first presented frame.
  `poster` is the delay from click to showing the card preview. `ahead`
  measures how long it was available before video presentation. Both
  are zero when the card had no usable preview or video arrived first.
- **Play** reports the delay to playback and the elapsed time to advance
  1.2 seconds. `rewind` measures the largest backward movement before the
  first intentional seek. A movement of 150 ms or more fails the check.
  A positive `chunkLead` means Chrome presented a frame that many
  milliseconds before the first transport stream response finished.
  A negative number means the frame followed the completed download.
- **Grid** measures readiness of all recorded angles, time from Play to
  alignment within 150 ms after advancing one second of footage, and the
  median and largest gaps in the last four seconds. A zero alignment time
  means the target was never reached. Waiting counts samples taken about
  every 100 ms while an angle was paused, seeking or short of playable data.
  Compare synchronized samples with total samples, progress of the slowest
  camera, and the number of seeks and waiting events across all angles.
  Initial and median buffer give the least footage ahead of any camera in
  milliseconds. Low counts samples below 250 ms. Total and dropped video
  frames come from the browser's playback quality counters. Chunk counts,
  transfer bytes and longest transfer cover completed media requests since
  grid selection. A healthy buffer with a high drop rate points to local
  playback pressure. An empty buffer calls for checking segment delivery.
  For successful network responses (`deliveries`), compare the median
  and longest waits for the first byte (`waitMedian`, `waitMax`) with
  the longest body transfer (`bodyMax`). The total time receiving
  response bodies (`receiving`) counts overlapping intervals once.
  `activeMbps` is payload throughput during those intervals. It excludes
  browser hits and gaps between downloads, so it can exceed sustained
  playback throughput. `timed` counts deliveries reporting application
  time. `appMax` and `driveMax` are the maximum application and Drive
  times reported before response headers, in milliseconds. The two
  maxima can come from different requests. A slow transfer of a cached
  fragment may have little server preparation time. Use the media and
  playlist counters to check which request opened a source movie.
  `previewChunks` and `previewBytes` count only
  Data saver transfers. Compare the median duration (`frontMedian`) of
  all completed Front preview transfers (`frontAll`) across builds.
  This includes joined conversions (`frontJoins`) and hits on the
  server cache (`frontHits`). It excludes browser hits. Conversions
  started in advance can appear as joins or hits, so `encodes` alone
  undercounts server work. For conversions started by a Front request
  (`frontNew`), compare median delivery time (`frontDelivery`) with queue and
  conversion medians (`frontQueue`, `frontEncode`). One second of footage
  must arrive in about 500 ms to sustain 2× without a head start.
  `movies` and `previewMovies` count manifest responses reporting a
  source open. Check upstream logs for the actual number of range reads.
  `filling` counts samples with all cameras paused while loading.
  `limited` counts samples showing the recovery message, including
  `holding` samples spent waiting for a refill. `rateMet` is
  one if no recovery was needed and the slowest camera sustained at least
  90% of the selected speed. A synchronized run can
  still miss the selected speed. Check both. Missing alignment, median
  drift of 150 ms or more, or less than 2.5 seconds of media progress in
  the five-second sample fails the check.
- **Network** rows describe the first resource of each kind and the count,
  failures and longest duration across the group. The SavedFirst and
  SentryFirst rows measure the optional early folders. Start times are
  relative to navigation. Times are in milliseconds.
  `transfers` counts positive transfer sizes. `cacheHits` counts successful
  responses with zero transfer size. Aborted requests can have both zero
  size and zero status. A validated day has HTTP 304.
- **Startup** records `handoffRestored`, the number of encrypted records
  received during startup, and `handoffEntries`, the current cache size.
  These include unverified records. A hit requires an exact revision
  match and a successful authentication check.
- **Server-Timing** reports application time until headers and the union of
  active Drive proxy reads. Every HLS playlist and fragment includes those
  two measurements, even a later fragment that had to be reconstructed.
  Smaller fragments retain their Grid conversion timings alongside them.
  Server timing separates path resolution, listing pages,
  text metadata, MP4 header ranges, preview response headers, movie range
  response headers and streamed movie reads. Each operation reports calls
  started and the longest completed call. The range counters give the
  number of uncached movie clocks probed and total range bytes requested.
  Compare header calls with those clocks to measure extra round trips.
  `inheritedClocks` and `localClocks` count successful lookups in the
  rolling deployment cache by origin. A scan that already has the clock
  in a complete day snapshot can skip this cache altogether.
  Within `list-page` and `header`, the `list-wait` and `header-wait`
  intervals end when the proxy supplies HTTP response headers. The list
  proxy fetches and decodes its upstream page before sending those headers.
  Time waiting for one request can overlap reading the body of another.
  Shared requests attribute the work to the initiating request. Background work
  after the response and HTTP cache hits require separate interpretation.
- **Gateway timing** breaks down completed response headers from the
  instrumented loopback sidecar. The browser receives separate totals
  for `up-list` (pages), `up-header` (capture times), `up-media` (movie
  and image reads) and `up-metadata` (path and text lookups). The manual
  test removes the hyphen from the prefix. An older gateway omits the
  metrics entirely.

| Measurement suffix | Meaning |
| --- | --- |
| `Responses` | Gateway responses observed before the app sent headers |
| `Local` | Responses requiring no outbound HTTP connection, including cache hits |
| `Calls` | Outbound exchanges, including redirects or token refresh |
| `Fresh` | Exchanges on a new connection |
| `Connect` | Total milliseconds obtaining connections, including pool waits and handshakes |
| `First` | Total milliseconds from connection acquisition to the first upstream response byte |
| `Total` | Total milliseconds in the gateway up to response headers, including all of the above |

The gateway values sum concurrent exchanges. Divide `First` by `Calls` for
the mean upstream wait shown as the metric duration in browser tools.
Use the app's union timers for elapsed time. On sequential pages,
`Total - Connect - First` includes downloading and decoding the page,
cache lookups and other gateway work. For streamed media these metrics
stop before the body finishes. `First` includes network latency and Google
processing. It cannot isolate Google's own execution time.
Compare a fresh day with a
validated one and compare player shell, manifest, first chunk and first
presented frame before changing concurrency or encoding settings.
