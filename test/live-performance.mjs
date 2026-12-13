// Read-only, manual measurement against the deployed private app or a local
// fixture. Keep URLs, page content, console logs and exception messages private.
import { execFileSync } from "node:child_process";
import { lookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";
import { measureJourney, measurePreviews, measureBookmark, measureRecentListing, selectPreviousDate } from "./playback-journey.mjs";

const origin = process.env.TESLACAM_URL ?? "";
const chrome = process.env.CHROME_PATH || ["/usr/bin/google-chrome", "/usr/bin/chromium"].find(existsSync);
const sources = ["Saved", "Sentry", "Recent"];
let stage = "configuration";
let browser;
let failed = false;

function report(label, values) {
  // Only labels from this script and finite numbers are valid output.
  if (!/^[a-zA-Z0-9_-]+$/.test(label)) throw new Error();
  const metrics = Object.entries(values).map(([name, value]) => {
    if (!/^[a-zA-Z]+$/.test(name) || !Number.isFinite(value)) throw new Error();
    return name + "=" + Math.round(value);
  });
  console.log("MEASURE", label, ...metrics);
}

async function target() {
  if (!process.env.GITHUB_ACTIONS && /^http:\/\/127\.0\.0\.1:\d+$/.test(origin)) return "127.0.0.1";
  if (!/^https:\/\/[a-zA-Z0-9.-]+$/.test(origin)) throw new Error();
  const hosts = await lookup(new URL(origin).hostname, { all: true });
  const addresses = new Set(hosts.map(({ address }) => address));
  if (addresses.size !== 1 || !/^100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(hosts[0].address)) throw new Error();
  return hosts[0].address;
}

// Read the runner's local Tailscale status after measurement. Keep only
// the route type for the same address that served the verified page.
function reportLink(prefix, address) {
  if (process.env.GITHUB_ACTIONS !== "true") return;
  const link = { direct: 0, peerRelay: 0, derp: 0 };
  try {
    const status = JSON.parse(execFileSync("tailscale", ["status", "--active", "--json"], {
      encoding: "utf8", timeout: 1500, stdio: ["ignore", "pipe", "ignore"],
    }));
    const app = Object.values(status.Peer ?? {}).find((p) => p.TailscaleIPs?.includes(address));
    if (app?.CurAddr) link.direct = 1;
    else if (app?.PeerRelay) link.peerRelay = 1;
    else if (app?.Relay) link.derp = 1;
  } catch {
    // Missing status leaves all flags zero. Never log identities or errors.
  }
  report(prefix + "-link", link);
}

function observe() {
  performance.setResourceTimingBufferSize(3000);
  const marks = window.bench = {};
  const mark = (key) => { marks[key] ??= performance.now(); };
  // Account for main-thread work between navigation and the first card.
  // Never export script names, attribution, URLs or individual task entries.
  if (PerformanceObserver.supportedEntryTypes.includes("longtask")) {
    marks.blocking = marks.longest = 0;
    const tasks = new PerformanceObserver((list) => {
      for (const task of list.getEntries()) {
        const elapsed = Math.min(task.duration, (marks.card ?? Infinity) - task.startTime);
        if (elapsed > 50) {
          marks.blocking += elapsed - 50;
          marks.longest = Math.max(marks.longest, elapsed);
        }
      }
      if (marks.card) tasks.disconnect();
    });
    tasks.observe({ type: "longtask", buffered: true });
  }
  new MutationObserver(() => {
    if (!marks.library && document.querySelector(".browse-content")) mark("library");
    if (!marks.card && document.querySelector(".browse-card-open:enabled")) mark("card");
    if (marks.click && !marks.shell && document.querySelector(".player-container")) mark("shell");
    if (marks.click && !marks.poster && !marks.frame &&
        document.querySelector(".player-opening-image canvas:not([hidden])")) mark("poster");
  }).observe(document, { childList: true, subtree: true, attributes: true, attributeFilter: ["hidden"] });
  document.addEventListener("load", (event) => {
    if (event.target instanceof HTMLImageElement && event.target.closest(".browse-card")) mark("preview");
  }, true);
  document.addEventListener("click", (event) => {
    if (event.target.closest(".browse-card-open, .timeline-session-button")) {
      Object.assign(marks, {
        click: performance.now(), shell: null, poster: null, decoded: null, frame: null, played: null, furthest: 0, rewind: 0,
      });
    }
  }, true);
  document.addEventListener("loadstart", (event) => {
    if (event.target instanceof HTMLVideoElement) event.target.requestVideoFrameCallback(() => mark("frame"));
  }, true);
  document.addEventListener("loadeddata", () => mark("decoded"), true);
  document.addEventListener("playing", () => mark("played"), true);
}

// Resource Timing includes browser queueing and transfer, while Server-Timing
// measures the app's work up to response headers. Keep only numeric summaries.
function resources(mediaOnly) {
  const metrics = {};
  for (const entry of performance.getEntriesByType("resource")) {
    const { pathname: path, searchParams } = new URL(entry.name);
    const archive = path.match(/^\/api\/archive\/(Saved|Recent|Sentry)Clips(\/|$)/);
    const first = path === "/api/events/page" && /^(Saved|Sentry)Clips$/.exec(searchParams.get("type"));
    const key = archive ? archive[1] + (archive[2] ? "Day" : "Catalog")
      : first ? first[1] + "First"
      : path === "/api/archive" ? "Startup" : path.endsWith("/thumbnail") ? "Preview"
      : /^\/assets\/index-.*\.js$/.test(path) ? "LibraryJS"
      : /^\/assets\/startup-.*\.js$/.test(path) ? "StartupJS"
      : /^\/assets\/Player-.*\.js$/.test(path) ? "PlayerJS"
      : /^\/assets\/react-.*\.js$/.test(path) ? "ReactJS"
      : /^\/assets\/hls-.*\.js$/.test(path) ? "HlsJS"
      : /^\/assets\/Icon-.*\.js$/.test(path) ? "SharedJS"
      : /^\/assets\/index-.*\.css$/.test(path) ? "LibraryCSS"
      : path.endsWith("/stream.m3u8") ? "Manifest" : path.endsWith(".ts") ? "Chunk" : null;
    if (!key || (key === "Manifest" || key === "Chunk") !== mediaOnly) continue;
    if (mediaOnly && entry.startTime < window.bench.click) continue;
    const values = {
      start: entry.startTime, ms: entry.duration, ttfb: entry.responseStart - entry.startTime, bytes: entry.encodedBodySize,
      status: entry.responseStatus, cached: Number(!entry.transferSize && entry.responseStatus === 200),
      transfer: entry.transferSize,
    };
    if (key === "Manifest" || key.endsWith("Day")) {
      values.beforeRequest = Math.max(0, entry.requestStart - entry.startTime);
      values.multiplexed = Number(["h2", "h3"].includes(entry.nextHopProtocol));
    }
    if (key === "Chunk" && entry.transferSize && entry.responseStatus === 200) {
      values.body = entry.responseEnd - entry.responseStart;
    }
    // A cached response can replay Server-Timing from an earlier request.
    for (const metric of entry.transferSize ? entry.serverTiming : []) {
      if (["up-list", "up-header", "up-media", "up-metadata"].includes(metric.name)) {
        const valuesOnly = /^responses=(\d+) local=(\d+) calls=(\d+) fresh=(\d+) connect=([\d.]+) first=([\d.]+) total=([\d.]+)$/.exec(metric.description);
        if (valuesOnly) {
          const key = metric.name.replace("-", "");
          const labels = ["Responses", "Local", "Calls", "Fresh", "Connect", "First", "Total"];
          labels.forEach((label, i) => { values[key + label] = Number(valuesOnly[i + 1]); });
        }
        continue;
      }
      if (metric.name === "copies") {
        const copies = /^matched=(\d+) repeated=(\d+)$/.exec(metric.description);
        if (copies) {
          values.copies = Number(copies[1]);
          values.repeated = Number(copies[2]);
        }
        continue;
      }
      if (metric.name === "joined") {
        const joined = /^files=(\d+)$/.exec(metric.description);
        if (joined) values.joined = Number(joined[1]);
        continue;
      }
      if (metric.name === "handoff") {
        const cache = /^restored=(\d+) entries=(\d+)$/.exec(metric.description);
        if (cache) {
          values.handoffRestored = Number(cache[1]);
          values.handoffEntries = Number(cache[2]);
        }
        continue;
      }
      if (metric.name === "clocks") {
        const hits = /^inherited=(\d+) local=(\d+)$/.exec(metric.description);
        if (hits) {
          values.inheritedClocks = Number(hits[1]);
          values.localClocks = Number(hits[2]);
        }
        continue;
      }
      if (metric.name === "ranges") {
        const range = /^clocks=(\d+) bytes=(\d+)$/.exec(metric.description);
        if (range) {
          values.clocks = Number(range[1]);
          values.headerBytes = Number(range[2]);
        }
        continue;
      }
      if (!["app", "drive", "resolve", "list-page", "list-wait", "read-text", "header", "header-wait", "movie", "movie-read", "preview"].includes(metric.name)) continue;
      const name = metric.name.replace("-", "");
      values[name] = metric.duration;
      const details = /^count=(\d+) max=([\d.]+)ms$/.exec(metric.description);
      if (details) {
        values[name + "Calls"] = Number(details[1]);
        values[name + "Max"] = Number(details[2]);
      }
    }
    (metrics[key] ??= []).push(values);
  }
  return metrics;
}

async function summarize(page, prefix, mediaOnly) {
  const rows = await page.evaluate(resources, mediaOnly);
  for (const [key, entries] of Object.entries(rows)) {
    const bodies = entries.flatMap((e) => e.body === undefined ? [] : [e.body]).sort((a, b) => a - b);
    report(prefix + "-" + key, {
      ...(bodies.length ? { bodyMin: bodies[0], bodyMedian: bodies[Math.floor(bodies.length / 2)], bodyMax: bodies.at(-1) } : {}),
      ...entries[0], requests: entries.length,
      cacheHits: entries.filter((entry) => entry.cached).length,
      transfers: entries.filter((entry) => entry.transfer > 0).length,
      totalTransfer: entries.reduce((sum, entry) => sum + entry.transfer, 0),
      slowest: Math.max(...entries.map((entry) => entry.ms)),
      failures: entries.filter(({ status }) => status >= 400).length,
    });
  }
}

// Distinguish data starvation from an overloaded decoder or repeated
// synchronization seeks. Record only aggregates across the grid, including
// time spent out of sync after the first alignment.
async function measureGrid({ gridAt, rate, duration = 5000, extend = false, opening }) {
  const start = performance.now();
  const angles = [...document.querySelectorAll(".player-focus-cell")].map((node) => node.parentElement.querySelector("video"));
  if (!angles.length) throw new Error();
  const position = () => Math.min(...angles.map((v) => v.currentTime));
  const buffer = (video) => {
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= video.currentTime && video.currentTime < video.buffered.end(i)) {
        return (video.buffered.end(i) - video.currentTime) * 1000;
      }
    }
    return 0;
  };
  const quality = document.querySelector('[aria-label="Grid quality"]');
  const small = () => Number(quality?.dataset.preview === "true");
  const smallStart = small();
  // A quality change on Play can replace all six sources. In the order
  // trials, count progress from the known, paused frame before that click.
  const initial = opening?.position ?? position();
  // A growing playlist can initially list just a few fragments. Keep
  // measuring from Play while it fills in. Require a spare second on
  // every camera and anchor the check to the original playback position.
  const ends = extend ? angles.map((video) => (opening?.position ?? video.currentTime) + rate * 12 + 1) : null;
  let confirmedAt = -1;
  const initialBuffer = Math.min(...angles.map(buffer));
  // Auto can replace a media source mid-sample and reset decoder counters.
  const previous = angles.map((video) => video.getVideoPlaybackQuality());
  const presented = angles.map(() => 0);
  let frames = 0, dropped = 0, switchedAt = 0;
  const countFrames = () => angles.forEach((video, i) => {
    const next = video.getVideoPlaybackQuality();
    const reset = next.totalVideoFrames < previous[i].totalVideoFrames || next.droppedVideoFrames < previous[i].droppedVideoFrames;
    const total = next.totalVideoFrames - (reset ? 0 : previous[i].totalVideoFrames);
    const lost = next.droppedVideoFrames - (reset ? 0 : previous[i].droppedVideoFrames);
    frames += total;
    dropped += lost;
    presented[i] += total - lost;
    previous[i] = next;
  });
  const samples = [], buffers = [];
  let aligned = 0, waiting = 0, seeking = 0, low = 0, synchronized = 0, seeks = 0, stalls = 0;
  let limited = 0, holding = 0, filling = 0;
  const listeners = new AbortController();
  for (const angle of angles) {
    angle.addEventListener("seeking", () => seeks++, { signal: listeners.signal });
    angle.addEventListener("waiting", () => stalls++, { signal: listeners.signal });
  }
  while (performance.now() - start < duration) {
    const elapsed = performance.now() - start;
    if (ends && confirmedAt < 0 && angles.every((video, i) => Number.isFinite(video.duration) && video.duration > ends[i])) {
      duration = 12_000;
      confirmedAt = elapsed;
    }
    if (!switchedAt && small() !== smallStart) switchedAt = elapsed;
    countFrames();
    const times = angles.map((v) => v.currentTime);
    const spread = Math.max(...times) - Math.min(...times);
    const ahead = Math.min(...angles.map(buffer));
    buffers.push(ahead);
    if (ahead < 250) low++;
    const recovery = document.querySelector(".player-sync-status");
    if (recovery) limited++;
    if (document.querySelector('.player-timeline[aria-busy="true"]') && angles.every((v) => v.paused)) filling++;
    if (recovery?.dataset.recovery === "buffering") holding++;
    if (angles.some((v) => v.seeking)) seeking++;
    if (angles.some((v) => v.paused || v.seeking || v.readyState < 3)) waiting++;
    else if (Math.min(...times) > initial + 1 && spread < 0.15) {
      aligned ||= elapsed;
      synchronized++;
    }
    if (elapsed > 1000) samples.push(spread * 1000);
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  listeners.abort();
  countFrames();
  if (!samples.length) throw new Error();
  const elapsed = performance.now() - start;
  const activity = performance.getEntriesByType("resource").filter((entry) => entry.startTime >= gridAt);
  const requests = activity.filter((entry) => new URL(entry.name).pathname.endsWith(".ts"));
  const previews = requests.filter((entry) => new URL(entry.name).pathname.includes("/grid-v"));
  const deliveries = requests.filter((entry) => entry.transferSize && entry.responseStart > 0 && entry.responseStatus === 200);
  // Read server timing only on completed network transfers. A cache
  // hit can retain the timing of the original server response.
  const durations = (name, entries = deliveries) => entries.flatMap((entry) =>
    entry.serverTiming.filter((metric) => metric.name === name).map((metric) => metric.duration));
  const app = durations("app");
  const drive = durations("drive");
  // Overlapping camera requests share one link. Count each interval of
  // active response bodies just once and omit browser cache hits.
  let receiving = 0, lastEnd = 0, transferred = 0;
  for (const entry of deliveries.sort((a, b) => a.responseStart - b.responseStart)) {
    receiving += Math.max(0, entry.responseEnd - Math.max(lastEnd, entry.responseStart));
    lastEnd = Math.max(lastEnd, entry.responseEnd);
    transferred += entry.encodedBodySize;
  }
  // One high-resolution camera can be the limiting factor even with
  // short median queue and conversion times across the whole grid.
  const frontAll = deliveries.filter((entry) => new URL(entry.name).pathname.includes("/front/grid-v"));
  const front = frontAll.filter((entry) => entry.serverTiming.some((m) => m.name === "grid-encode"));
  const encodes = durations("grid-encode");
  const queues = durations("grid-queue");
  // Count manifests that opened a source movie, ignoring cached Server-Timing.
  const movies = activity.filter((entry) => entry.transferSize && new URL(entry.name).pathname.endsWith("/stream.m3u8") &&
    entry.serverTiming.some((metric) => metric.name === "movie"));
  const median = (items) => items.sort((a, b) => a - b)[Math.floor(items.length / 2)];
  const progress = (position() - initial) * 1000;
  const rateMet = Number(!limited && progress >= 0.9 * rate * elapsed);
  return {
    duration, elapsed, ...(extend ? { confirmedAt } : {}),
    ...(opening ? { smallOpening: opening.small, toPlay: start - opening.time } : {}),
    aligned, waiting, driftMedian: median(samples), driftMax: samples.at(-1),
    failed: document.querySelectorAll(".player-video-error").length,
    cameras: angles.length, samples: buffers.length, synchronized, seeking, seeks, stalls, limited, holding, filling,
    initialBuffer, bufferMedian: median(buffers), low, progress, rateMet,
    frames, dropped, shownMin: Math.min(...presented), shownMax: Math.max(...presented),
    smallStart, smallEnd: small(), switchedAt,
    movies: movies.length, previewMovies: movies.filter((entry) => new URL(entry.name).pathname.includes("/grid-v")).length,
    encodes: encodes.length, encodeMedian: median(encodes) ?? 0, encodeMax: Math.max(0, ...encodes),
    queueMedian: median(queues) ?? 0, queueMax: Math.max(0, ...queues),
    frontAll: frontAll.length, frontMedian: median(frontAll.map((entry) => entry.duration)) ?? 0,
    frontJoins: durations("grid-join", frontAll).length, frontHits: durations("grid-cache", frontAll).length,
    frontNew: front.length, frontDelivery: median(front.map((entry) => entry.duration)) ?? 0,
    frontQueue: median(durations("grid-queue", front)) ?? 0, frontEncode: median(durations("grid-encode", front)) ?? 0,
    previewHits: durations("grid-cache").length, previewJoins: durations("grid-join").length,
    previewChunks: previews.length, previewBytes: previews.reduce((sum, entry) => sum + entry.transferSize, 0),
    chunks: requests.length, bytes: requests.reduce((sum, entry) => sum + entry.transferSize, 0),
    slowest: Math.max(0, ...requests.map((entry) => entry.duration)),
    deliveries: deliveries.length, receiving, activeMbps: receiving > 0 ? transferred * 8 / (1_000 * receiving) : 0,
    timed: app.length, appMax: Math.max(0, ...app), driveMax: Math.max(0, ...drive),
    waitMedian: median(deliveries.map((entry) => entry.responseStart - entry.startTime)) ?? 0,
    waitMax: Math.max(0, ...deliveries.map((entry) => entry.responseStart - entry.startTime)),
    bodyMax: Math.max(0, ...deliveries.map((entry) => entry.responseEnd - entry.responseStart)),
    failures: requests.filter((entry) => entry.responseStatus >= 400).length,
  };
}

function validGrid(result, cameras = result.cameras) {
  return result.cameras === cameras && result.aligned && !result.failed && !result.failures &&
    result.driftMedian < 150 && result.progress >= result.duration / 2;
}

async function enoughFootage(page, rate, duration) {
  return page.evaluate((seconds) => [...document.querySelectorAll(".player-focus-cell")]
    .every((node) => {
      const video = node.parentElement.querySelector("video");
      return Number.isFinite(video.duration) && video.duration - video.currentTime > seconds;
    }), rate * duration / 1000 + 1);
}

async function measureRecovery(page, rate, cameras) {
  const action = page.getByRole("button", { name: "Try Data saver", exact: true });
  if (!await action.isVisible()) return { skipped: 1 };
  const start = await page.evaluate(() => ({
    gridAt: performance.now(), position: Number(document.querySelector('[aria-label="Recording position"]').ariaValueNow),
  }));
  try {
    await action.click({ timeout: 1500 });
  } catch (error) {
    // The selected speed may have recovered while the button was visible.
    if (error.name === "TimeoutError" && !await action.isVisible()) return { skipped: 1 };
    throw error;
  }
  const ready = await page.waitForFunction(({ cameras, gridAt, position }) => {
    const angles = [...document.querySelectorAll(".player-focus-cell")].map((node) => node.parentElement.querySelector("video"));
    const chunks = performance.getEntriesByType("resource").filter((entry) => entry.startTime >= gridAt &&
      entry.name.includes("/grid-v") && new URL(entry.name).pathname.endsWith(".ts"));
    if (angles.length !== cameras || chunks.length < cameras ||
        !angles.every((v) => v?.currentSrc && !v.paused && v.readyState >= 3 && !v.seeking)) return false;
    const elapsed = Number(document.querySelector('[aria-label="Recording position"]').ariaValueNow) - position;
    return { ready: performance.now() - gridAt, advance: elapsed * 1000 };
  }, { cameras, ...start });
  const result = await page.evaluate(measureGrid, { gridAt: start.gridAt, rate });
  const quality = await page.getByLabel("Grid quality").inputValue();
  if (quality !== "preview" || result.previewChunks < cameras || !validGrid(result, cameras)) failed = true;
  return { rate, ...await ready.jsonValue(), ...result };
}

function comparesOrder(trial) {
  return trial === "speed-first" || trial === "grid-first";
}

async function play(page, prefix, rate, mode = "standard", trial = "visit") {
  const preview = mode === "preview";
  const compare = trial === "compare";
  const later = trial === "later";
  // Keep the fixed-quality comparisons independent of adaptive decisions.
  // The fresh Auto profiles below have no stored preference.
  if (rate && mode !== "auto") {
    // Compare starting qualities without charging Data saver for an
    // abandoned Standard load. The 30 Mbps test still changes it by hand.
    await page.evaluate(value => sessionStorage.setItem("teslacam-grid-quality", value), compare ? mode : "standard");
  }
  const button = (name) => page.getByRole("button", { name, exact: true });
  const now = () => page.evaluate(() => performance.now());
  stage = prefix + "-open";
  await page.locator(".browse-card-open").first().click();
  await page.waitForFunction(() => window.bench.decoded && window.bench.frame &&
    [...document.querySelectorAll("video")].some((v) => v.currentSrc && v.readyState >= 2 && !v.seeking));
  const { click, shell, poster, frame, decoded } = await page.evaluate(() => window.bench);
  report(stage, {
    click, shell: shell - click, frame: frame - click, decoded: decoded - click,
    poster: poster ? poster - click : 0, ahead: poster ? Math.max(0, frame - poster) : 0,
  });
  if (later) {
    // Keep the same event but request different fragments so the fixed
    // quality trials cannot precompute the conversions for this visit.
    stage = prefix + "-next";
    const next = button("Next segment");
    if (!await next.isVisible() || !await next.isEnabled()) return report(stage, { skipped: 1 });
    const previous = await page.locator(".player-video-cell.focused video").evaluate((v) => v.currentSrc);
    const from = await now();
    await next.click();
    await page.waitForFunction((previous) => {
      const video = document.querySelector(".player-video-cell.focused video");
      return video?.currentSrc && video.currentSrc !== previous && video.readyState >= 2 && !video.seeking;
    }, previous);
    report(stage, { ms: (await now()) - from });
  }
  stage = prefix + "-play";
  const playAt = await now();
  await button("Play").click();
  await page.waitForFunction((until) => {
    const video = [...document.querySelectorAll("video")].find((v) => !v.paused && v.currentSrc);
    if (!video) return false;
    // Playback can start before the first fragment finishes downloading.
    // A late buffer notification must never send it back to the beginning.
    const marks = window.bench;
    marks.rewind = Math.max(marks.rewind, (marks.furthest - video.currentTime) * 1_000);
    marks.furthest = Math.max(marks.furthest, video.currentTime);
    return video.currentTime >= until;
  }, trial === "visit" ? 1.2 : 1.65);
  await button("Pause").click();
  const { played, rewind, ...opening } = await page.evaluate(() => {
    const { played, rewind, click, frame } = window.bench;
    const rows = performance.getEntriesByType("resource").filter((row) => row.startTime >= click);
    const first = rows.find((row) => new URL(row.name).pathname.endsWith(".ts"));
    if (!first) return { played, rewind };
    const requests = rows.filter((row) => row.name === first.name);
    const playlist = rows.find((row) => new URL(row.name).pathname.endsWith("/stream.m3u8"));
    return {
      played, rewind, chunkLead: first.responseEnd - frame,
      hint: Number(first.initiatorType === "link"), openingRequests: requests.length,
      openingTransfers: requests.filter((row) => row.transferSize > 0 && row.responseStatus === 200).length,
      ...(playlist && { openingLead: playlist.responseEnd - first.startTime }),
    };
  });
  const before = await page.evaluate(() => [...document.querySelectorAll("video")].find((v) => v.currentSrc).currentTime);
  report(stage, { playDelay: played - playAt, elapsed: (await now()) - playAt, rewind,
    ...opening });
  if (rewind >= 150 || opening.openingTransfers > 1) failed = true;
  stage = prefix + "-seek";
  const start = await now();
  await page.getByRole("slider", { name: "Recording position" }).press("ArrowRight");
  await page.waitForFunction((from) => [...document.querySelectorAll("video")].some((v) =>
    v.currentSrc && !v.seeking && v.readyState >= 2 && v.currentTime > from + 1), before);
  report(stage, { ms: (await now()) - start });
  await summarize(page, prefix, true);
  if (rate && await button("Grid").isVisible() && await button("Grid").isEnabled()) {
    stage = prefix + "-grid";
    const speed = page.getByLabel("Playback speed");
    if (trial === "speed-first") await speed.selectOption(String(rate));
    const gridAt = await now();
    await button("Grid").click();
    const quality = page.getByLabel("Grid quality");
    if (preview && !compare) await quality.selectOption("preview");
    if (await quality.inputValue() !== mode) throw new Error();
    await page.waitForFunction(({ preview, gridAt }) => {
      const active = [...document.querySelectorAll(".player-focus-cell")].map((node) => node.parentElement.querySelector("video"));
      if (preview && !performance.getEntriesByType("resource").some((r) =>
        r.startTime >= gridAt && r.name.includes("/grid-v") && new URL(r.name).pathname.endsWith(".ts"))) return false;
      return active.length > 0 && active.every((v) => v?.currentSrc && v.readyState >= 3 && !v.seeking);
    }, { preview, gridAt });
    const ready = await now();
    const opening = comparesOrder(trial) ? await page.evaluate(() => ({
      time: performance.now(),
      position: Math.min(...[...document.querySelectorAll(".player-focus-cell")]
        .map((node) => node.parentElement.querySelector("video").currentTime)),
      small: Number(document.querySelector('[aria-label="Grid quality"]').dataset.preview === "true"),
    })) : undefined;
    if (trial !== "speed-first") await speed.selectOption(String(rate));
    await button("Play").click();
    const result = await page.evaluate(measureGrid, { gridAt, rate, opening, extend: later || compare || Boolean(opening) });
    report(stage, { rate, ready: ready - gridAt, ...result });
    if (!validGrid(result)) failed = true;
    if ((preview || result.smallEnd) && result.previewChunks < result.cameras) failed = true;
    if (mode === "standard" && result.previewChunks) failed = true;
    let switched = false;
    if (trial === "constrained" && mode === "standard" && rate === 2) {
      stage = prefix + "-recovery";
      const recovery = await measureRecovery(page, rate, result.cameras);
      report(stage, recovery);
      switched = !recovery.skipped;
      if (switched) {
        // Move beyond the short conversions cached by the two quality
        // trials. Avoid a file boundary or end-of-event during sampling.
        stage = prefix + "-sustained";
        const duration = 12_000;
        if (await enoughFootage(page, rate, duration)) {
          const sustained = await page.evaluate(measureGrid, { gridAt: await now(), rate, duration });
          report(stage, { rate, ...sustained });
          if (!validGrid(sustained, result.cameras)) failed = true;
        } else report(stage, { skipped: 1 });
      }
    }
    await button("Pause").click();
    if (preview || switched || result.smallEnd) {
      stage = prefix + "-focus";
      const cell = page.locator(".player-focus-cell").first();
      const position = await cell.evaluate((node) => node.parentElement.querySelector("video").currentTime);
      const focusAt = await now();
      await cell.click();
      await page.waitForFunction((from) => {
        // Detached MSE elements can retain currentSrc after unloading.
        const active = document.querySelector(".player-video-cell.focused video");
        return active?.readyState >= 2 && !active.seeking && active.paused &&
          performance.getEntriesByType("resource").some((r) => r.startTime >= from &&
            !r.name.includes("/grid-v") && new URL(r.name).pathname.endsWith(".ts"));
      }, focusAt);
      const restored = await page.locator(".player-video-cell.focused video").evaluate((v) => v.currentTime);
      const shift = Math.abs(position - restored) * 1000;
      report(stage, { ms: (await now()) - focusAt, shift });
      if (shift > 250) failed = true;
    }
  }
  stage = prefix + "-return";
  const bookmark = page.url();
  await button("Back to browse").click();
  await page.locator(".browse-card-open").first().waitFor();
  return bookmark;
}

async function openLibrary(page, prefix, address) {
  stage = prefix + "-navigation";
  const response = await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
  if (!response?.ok() || new URL(page.url()).origin !== origin || (await response.serverAddr())?.ipAddress !== address) throw new Error();
  if (process.env.GITHUB_ACTIONS && !await page.evaluate(async (expected) =>
    (await (await fetch("/api/version", { redirect: "error" })).json()).version === expected, process.env.GITHUB_SHA)) throw new Error();
  stage = prefix + "-library";
  await page.waitForFunction(() => window.bench.card);
  const navigation = await page.evaluate(() => {
    const { library, card, blocking, longest } = window.bench;
    const preview = performance.getEntriesByName(location.origin + "/api/archive", "resource")[0];
    return {
      ttfb: performance.getEntriesByType("navigation")[0].responseStart,
      card, shell: library, afterShell: card - library,
      ...(preview?.responseEnd && preview.responseEnd <= card && { afterPreview: card - preview.responseEnd }),
      ...(longest !== undefined && { longest, blocking }),
    };
  });
  report(stage, navigation);
}

async function visit(page, visit, address) {
  const prefix = "visit" + visit;
  await openLibrary(page, prefix, address);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const bookmarks = {};
  for (const source of sources) {
    const group = prefix + "-" + source;
    stage = group + "-card";
    await button(source).click();
    await page.waitForFunction(() => document.querySelector(".browse-card-open") ||
      (!document.querySelector(".browse-progress") && document.querySelector(".browse-tz")));
    if (!await page.locator(".browse-card-open").count()) {
      report(stage, { empty: 1 });
      continue;
    }
    bookmarks[source] = await play(page, group, source === "Saved" ? 2 : 0);
  }
  stage = prefix + "-archive";
  // A filtered view finishes independently. Include every source when
  // collecting the whole archive's results, including late errors.
  await button("All").click();
  await page.locator(".browse-progress").waitFor({ state: "hidden" });
  const summary = await page.evaluate(() => ({
    preview: window.bench.preview ?? 0, errors: document.querySelectorAll(".browse-error").length,
    paint: performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? 0,
  }));
  report(stage, summary);
  if (summary.errors) failed = true;
  await summarize(page, prefix, false);
  reportLink(prefix, address);
  return bookmarks;
}

async function freshPage(viewport, run) {
  const context = await browser.browser().newContext({
    viewport, locale: "en-US", serviceWorkers: "block", acceptDownloads: false,
  });
  try {
    const page = await context.newPage();
    page.on("pageerror", () => { failed = true; });
    page.setDefaultTimeout(150_000);
    await page.addInitScript(observe);
    await run(page, context);
  } finally {
    await context.close();
  }
}

// Open the first recording as soon as it appears. Time the live check
// separately so a fast preview can't conceal a failed or slow refresh.
async function previousDate(page, address, repeat = false) {
  const prefix = repeat ? "visit3-journey-repeat" : "visit3-journey-previous";
  await openLibrary(page, prefix, address);
  stage = prefix + "-card";
  await page.getByRole("button", { name: "Recent", exact: true }).click();
  await page.locator(".browse-progress").waitFor({ state: "hidden" });
  await page.evaluate(() => performance.clearResourceTimings());
  let preview = 0, checked = 0;
  const observeDay = (response) => {
    if (!/^\/api\/archive\/RecentClips\/\d{4}-\d{2}-\d{2}$/.test(new URL(response.url()).pathname)) return;
    if (response.headers()["x-archive-preview"] === "1") preview++;
    else if (preview && response.request().headers()["if-none-match"]) checked++;
  };
  page.on("response", observeDay);
  try {
    const selected = await selectPreviousDate(page);
    report(stage, selected);
    if (selected.skipped || selected.empty) return;
    await summarize(page, prefix, false);
    await play(page, prefix, 0);
    stage = prefix + "-check";
    await page.locator(".browse-progress").waitFor({ state: "hidden" });
    const { RecentDay: requests = [] } = await page.evaluate(resources, false);
    const errors = await page.locator(".browse-error").count();
    const status = requests.at(-1)?.status ?? 0;
    const invalid = errors || preview !== checked || (repeat && !requests.length) ||
      (requests.length && status !== 200 && status !== 304);
    report(stage, { ...requests.at(-1), requests: requests.length, preview, checked, errors, failed: Number(Boolean(invalid)) });
    if (invalid) failed = true;
  } finally {
    page.off("response", observeDay);
  }
}

// A second viewer chooses a date queued near the end of the original
// viewer's week. The selected date and recording stay inside the test.
async function selectPendingDate(page, address, pending) {
  await openLibrary(page, "timeline-second", address);
  stage = "timeline-selected";
  const button = (name) => page.getByRole("button", { name, exact: true });
  await button("Recent").click();
  await page.locator(".browse-progress").waitFor({ state: "hidden" });
  if (pending.size < 2) return report(stage, { skipped: 1 });
  const request = [...pending].at(-1);
  const date = new URL(request.url()).pathname.split("/").at(-1);
  await button(/^Archive date,/).click();
  await page.getByLabel("Archive month").selectOption(date.slice(0, 7));
  const label = new Intl.DateTimeFormat("en-US", { dateStyle: "full", timeZone: "UTC" }).format(Date.parse(date));
  const day = button(label);
  await day.waitFor();
  if (!pending.has(request)) return report(stage, { skipped: 1 });
  const queued = pending.size;
  const start = await page.evaluate(() => {
    performance.clearResourceTimings();
    return performance.now();
  });
  await day.click();
  await day.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.querySelector(".browse-card-open:enabled, .browse-error") ||
    (!document.querySelector(".browse-progress") && document.querySelector(".browse-empty")));
  const remaining = pending.size;
  if (await page.locator(".browse-error").count()) throw new Error();
  const card = page.locator(".browse-card-open:enabled").first();
  if (!await card.count()) return report(stage, { empty: 1 });
  const ms = await page.evaluate((since) => performance.now() - since, start);
  const { RecentDay: reads = [] } = await page.evaluate(resources, false);
  await card.click();
  await page.waitForFunction(() => window.bench.frame);
  const frame = await page.evaluate(() => window.bench.frame - window.bench.click);
  report(stage, { ms, frame, queued, remaining, requests: reads.length,
    pages: reads.reduce((n, row) => n + (row.listpageCalls ?? 0), 0),
    headers: reads.reduce((n, row) => n + (row.headerCalls ?? 0), 0) });
}

// Run separately by request. A single week can include thousands of
// capture times. Keep all date labels and recording identities private.
async function timelineWeek(page, address) {
  const prefix = "timeline";
  await openLibrary(page, prefix, address);
  const button = (name) => page.getByRole("button", { name, exact: true });
  const now = () => page.evaluate(() => performance.now());
  const weeks = Number(process.env.REPLAY_WEEKS_BACK || 0);
  if (!Number.isInteger(weeks) || weeks < 0 || weeks > 8) throw new Error();
  await button(weeks ? "Recent" : "All").click();
  await page.locator(".browse-progress").waitFor({ state: "hidden" });
  if (weeks) {
    // Move the calendar cursor without reading the intervening days.
    // Time the historical day independently of the rest of its week.
    await page.evaluate(() => performance.clearResourceTimings());
    stage = prefix + "-anchor";
    const anchor = await selectPreviousDate(page, weeks);
    report(stage, { weeks, ...anchor });
    if (anchor.skipped || anchor.empty) return;
    await page.locator(".browse-progress").waitFor({ state: "hidden" });
    if (await page.locator(".browse-error").count()) throw new Error();
    await summarize(page, stage, false);
  }
  await page.evaluate(() => performance.clearResourceTimings());
  // Resource Timing can omit a failed request whose body was cancelled.
  // Collect its HTTP outcome separately. Never export a URL or error text.
  const isDay = (url) => /^\/api\/archive\/(Saved|Recent|Sentry)Clips\/\d{4}-\d{2}-\d{2}$/.test(new URL(url).pathname);
  const issues = ["drive", "header", "timeout", "busy", "movie", "conflict", "offset", "duplicate", "layout", "empty", "different"];
  // Chromium also emits requestfailed for consumed 304s and for an
  // HTTP error whose body the viewer discarded. Count either just once.
  const noBody = new WeakSet();
  const pendingDays = new Set();
  const secondViewer = process.env.REPLAY_SECOND_VIEWER === "true";
  if (secondViewer) {
    page.on("request", (request) => {
      const url = new URL(request.url());
      if (isDay(url) && url.pathname.includes("/RecentClips/") && url.searchParams.has("batch") &&
          !request.headers()["if-none-match"]) pendingDays.add(request);
    });
  }
  let responses = 0, httpErrors = 0, transport = 0, status = 0, issue = 0, upstreamStatus = 0;
  page.on("response", (response) => {
    if (!isDay(response.url())) return;
    pendingDays.delete(response.request());
    responses++;
    if (response.ok()) return;
    noBody.add(response.request());
    if (response.status() === 304) return;
    httpErrors++;
    if (httpErrors > 1) return;
    status = response.status();
    const headers = response.headers();
    issue = issues.indexOf(headers["x-archive-issue"]) + 1;
    const code = headers["x-archive-upstream"];
    if (/^[1-5]\d\d$/.test(code)) upstreamStatus = Number(code);
  });
  page.on("requestfailed", (request) => {
    pendingDays.delete(request);
    if (isDay(request.url()) && !noBody.has(request)) transport++;
  });
  stage = prefix + "-open";
  const start = await now();
  await button("Timeline").click();
  // The library stays mounted during playback. Measure its completion
  // independently of how long we spend in the player.
  const loaded = page.waitForFunction(() => document.querySelector(".recent-scan-status") &&
    document.querySelector('.browse-header[data-loading="false"]') &&
    (document.querySelector(".browse-error") || !document.querySelector(".timeline-loading, .browse-progress")) &&
    performance.now(), undefined, { timeout: 360_000 }).then((handle) => handle.jsonValue()).catch(() => 0);
  await page.locator(".timeline-recordings summary").first().click();
  const recording = page.locator(".timeline-session-button:visible").first();
  await recording.waitFor();
  const pending = await page.locator(".browse-progress").count();
  await recording.click();
  await page.waitForFunction(() => window.bench.frame &&
    [...document.querySelectorAll("video")].some((v) => v.currentSrc && v.readyState >= 2));
  const { frame, click } = await page.evaluate(() => window.bench);
  report(stage, { ms: click - start, frame: frame - click, pending });
  await summarize(page, prefix, true);
  await button("Back to browse").click();
  if (secondViewer) {
    if (pendingDays.size < 2) report("timeline-selected", { skipped: 1 });
    else await freshPage({ width: 390, height: 844 }, (tab) => selectPendingDate(tab, address, pendingDays));
  }
  stage = prefix + "-week";
  await page.locator(".recent-scan-status").waitFor();
  const completed = await loaded;
  if (!completed) throw new Error();
  const result = await page.evaluate(() => ({
    days: document.querySelectorAll(".timeline-day").length,
    sessions: document.querySelectorAll(".timeline-segment").length,
    resourceErrors: document.querySelectorAll(".browse-error button").length,
    errors: document.querySelectorAll(".browse-error").length,
    overflow: Math.max(0, document.documentElement.scrollWidth - innerWidth),
  }));
  const ms = completed - start;
  const rows = await page.evaluate(resources, false);
  const recent = rows.RecentDay ?? [];
  const days = [...(rows.SavedDay ?? []), ...(rows.SentryDay ?? []), ...recent];
  const sum = (key) => days.reduce((total, entry) => total + (entry[key] ?? 0), 0);
  const firstRecent = recent.length ? Math.min(...recent.map((entry) => entry.start + entry.ms)) - start : 0;
  const cold = recent.filter((entry) => entry.headerCalls > 0)
    .map((entry) => entry.start + entry.ms - start).sort((a, b) => a - b);
  const failures = days.filter((entry) => entry.status !== 200 && entry.status !== 304).length;
  const invalid = httpErrors || transport || failures || result.errors || result.overflow || !result.days || !result.sessions;
  report(stage, {
    ...result, ms, weeks, requests: days.length, recent: recent.length, firstRecent,
    responses, httpErrors, transport, status, issue, upstreamStatus,
    coldDays: cold.length, firstCold: cold[0] ?? 0, halfCold: cold[Math.ceil(cold.length / 2) - 1] ?? 0,
    copies: sum("copies"), repeated: sum("repeated"),
    clocks: sum("clocks"), inherited: sum("inheritedClocks"), local: sum("localClocks"),
    outbound: sum("upheaderCalls"), fresh: sum("upheaderFresh"),
    connect: sum("upheaderConnect"), firstByte: sum("upheaderFirst"), upstream: sum("upheaderTotal"),
    pages: sum("listpageCalls"), headers: sum("headerCalls"), headerBytes: sum("headerBytes"),
    headerWait: sum("headerwait"), slowest: Math.max(0, ...days.map((entry) => entry.ms)),
    beforeRequestMax: Math.max(0, ...days.map((entry) => entry.beforeRequest)),
    failures, failed: Number(Boolean(invalid)),
  });
  if (invalid) failed = true;
  await summarize(page, prefix, false);
}

// A fresh profile for every quality and speed. Change only the link
// conditions for the constrained profiles, never the shared server.
async function gridTrial(address, rate, mode, trial = "constrained") {
  const label = trial === "constrained" ? { preview: "saver", auto: "auto", standard: "constrained" }[mode]
    : trial === "compare" ? "compare-" + mode : trial;
  const prefix = "visit3-journey-" + label + rate;
  stage = prefix;
  await freshPage({ width: 1280, height: 800 }, async (page, context) => {
    if (trial !== "compare") {
      const session = await context.newCDPSession(page);
      await session.send("Network.enable");
      await session.send("Network.emulateNetworkConditions", {
        offline: false, latency: 30, downloadThroughput: (comparesOrder(trial) ? 60_000_000 : 30_000_000) / 8,
        uploadThroughput: -1,
      });
    }
    await openLibrary(page, prefix, address);
    await page.getByRole("button", { name: "Saved", exact: true }).click();
    await page.locator(".browse-progress").waitFor({ state: "hidden" });
    if (!await page.locator(".browse-card-open").count()) return report(prefix, { empty: 1 });
    await play(page, prefix, rate, mode, trial);
  });
  reportLink(prefix, address);
}

try {
  const address = await target();
  // A private context can evict the start of a recording before the
  // viewer reopens it. Use a normal HTTP cache in a fresh temporary
  // profile, deleted by Playwright on close and by the runner on exit.
  browser = await chromium.launchPersistentContext("", {
    executablePath: chrome, args: [
      "--no-proxy-server", "--disable-quic",
      `--host-resolver-rules=MAP ${new URL(origin).hostname} ${address}, MAP * ~NOTFOUND`,
    ],
    viewport: { width: 1280, height: 800 }, locale: "en-US", serviceWorkers: "block", acceptDownloads: false,
  });
  const page = browser.pages()[0] ?? await browser.newPage();
  page.on("pageerror", () => { failed = true; });
  page.setDefaultTimeout(150_000);
  await page.addInitScript(observe);
  try {
    let bookmarks;
    for (let run = 1; run <= 3; run++) bookmarks = await visit(page, run, address);
    if (process.env.REPLAY_JOURNEY === "true") {
      await measureJourney(page, (name) => { stage = "visit3-journey-" + name; }, (values) => {
        report(stage, values);
        if (values.failed) failed = true;
      });
      if (bookmarks.Recent) {
        stage = "visit3-journey-bookmark";
        report(stage, await measureBookmark(page, bookmarks.Recent, origin, "Recent"));
      }
      for (const source of sources) {
        if (!bookmarks[source]) continue;
        stage = "visit3-journey-direct" + source;
        await freshPage({ width: 390, height: 844 }, async (tab) => {
          const result = await measureBookmark(tab, bookmarks[source], origin, source);
          report(stage, result);
          if (result.checked || result.events !== 1) failed = true;
        });
      }
      if (bookmarks.Recent) {
        // A newly started recording date may contain only a few minutes.
        // Exercise the previous date through the full UI before the
        // comparison requests can warm the gateway's listing cache.
        await previousDate(page, address);
      }
      for (const mode of ["native", "windowed"]) {
        stage = "visit3-journey-previews-" + mode;
        const result = await measurePreviews(browser.browser(), origin, address, observe, mode);
        report(stage, result);
        if (result.errors || result.visible !== result.ready) failed = true;
      }
      // Keep the first conversion trial cold. Follow the recovery shortcut
      // with fresh default profiles using the same position and network.
      await gridTrial(address, 1, "standard");
      await gridTrial(address, 1, "preview");
      await gridTrial(address, 2, "preview");
      await gridTrial(address, 2, "standard");
      await gridTrial(address, 1, "auto");
      await gridTrial(address, 2, "auto");
      await gridTrial(address, 2, "auto", "later");
      if (bookmarks.Recent) {
        stage = "visit3-journey-listing";
        const listing = await measureRecentListing(page);
        report(stage, listing);
        if (listing.failed) failed = true;
        // Reuse the same server with no saved days or HTTP cache.
        await freshPage({ width: 390, height: 844 }, (tab) => previousDate(tab, address, true));
      }
    }
    if (process.env.REPLAY_TIMELINE === "true") {
      await freshPage({ width: 390, height: 844 }, (tab) => timelineWeek(tab, address));
    }
    if (process.env.REPLAY_COMPARE_GRID === "true") {
      // Keep all prior measurements independent of this extra traffic.
      for (const rate of [1, 2]) {
        for (const mode of ["auto", "standard", "preview"]) {
          await gridTrial(address, rate, mode, "compare");
        }
      }
      // A connection can carry six angles at 1× but fall behind at 2×.
      // Compare the same speed and recording with the controls reversed.
      await gridTrial(address, 2, "auto", "speed-first");
      await gridTrial(address, 2, "auto", "grid-first");
    }
  } catch (error) {
    await summarize(page, "partial", false).catch(() => {});
    await summarize(page, "partial", true).catch(() => {});
    throw error;
  }
  stage = "complete";
} catch {
  failed = true;
} finally {
  await browser?.close().catch(() => { failed = true; });
  report(stage, { failed: Number(failed) });
  if (failed) process.exitCode = 1;
}
