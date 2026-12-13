// Read-only, manual measurement against the deployed private app or a local
// fixture. Keep URLs, page content, console logs and exception messages private.
import { lookup } from "node:dns/promises";
import { existsSync } from "node:fs";
import { chromium } from "playwright-core";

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

function observe() {
  performance.setResourceTimingBufferSize(3000);
  const marks = window.bench = {};
  const mark = (key) => { marks[key] ??= performance.now(); };
  new MutationObserver(() => {
    if (!marks.card && document.querySelector(".browse-card-open:enabled")) mark("card");
    if (marks.click && !marks.shell && document.querySelector(".player-container")) mark("shell");
  }).observe(document, { childList: true, subtree: true });
  document.addEventListener("load", (event) => {
    if (event.target instanceof HTMLImageElement && event.target.closest(".browse-card")) mark("preview");
  }, true);
  document.addEventListener("click", (event) => {
    if (event.target.closest(".browse-card-open")) {
      Object.assign(marks, { click: performance.now(), shell: null, decoded: null, frame: null, played: null });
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
    const path = new URL(entry.name).pathname;
    const archive = path.match(/^\/api\/archive\/(Saved|Recent|Sentry)Clips(\/|$)/);
    const key = archive ? archive[1] + (archive[2] ? "Day" : "Catalog")
      : path.endsWith("/thumbnail") ? "Preview"
      : path.endsWith("/stream.m3u8") ? "Manifest" : path.endsWith(".ts") ? "Chunk" : null;
    if (!key || (key === "Manifest" || key === "Chunk") !== mediaOnly) continue;
    if (mediaOnly && entry.startTime < window.bench.click) continue;
    const values = {
      ms: entry.duration, ttfb: entry.responseStart - entry.startTime, bytes: entry.encodedBodySize,
      status: entry.responseStatus, cached: Number(!entry.transferSize),
    };
    // A cached response can replay Server-Timing from an earlier request.
    for (const metric of entry.transferSize ? entry.serverTiming : []) {
      if (!["app", "drive", "resolve", "list-page", "read-text", "header", "movie", "movie-read", "preview"].includes(metric.name)) continue;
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
    report(prefix + "-" + key, {
      ...entries[0], requests: entries.length,
      slowest: Math.max(...entries.map((entry) => entry.ms)),
      failures: entries.filter(({ status }) => status >= 400).length,
    });
  }
}
async function play(page, prefix, grid) {
  const button = (name) => page.getByRole("button", { name, exact: true });
  const now = () => page.evaluate(() => performance.now());
  stage = prefix + "-open";
  await page.locator(".browse-card-open").first().click();
  await page.waitForFunction(() => window.bench.decoded && window.bench.frame &&
    [...document.querySelectorAll("video")].some((v) => v.currentSrc && v.readyState >= 2 && !v.seeking));
  const { click, shell, frame, decoded } = await page.evaluate(() => window.bench);
  report(stage, { click, shell: shell - click, frame: frame - click, decoded: decoded - click });
  stage = prefix + "-play";
  const playAt = await now();
  await button("Play").click();
  await page.waitForFunction(() => [...document.querySelectorAll("video")].some((v) => !v.paused && v.currentTime >= 1.2));
  await button("Pause").click();
  const played = await page.evaluate(() => window.bench.played);
  const before = await page.evaluate(() => [...document.querySelectorAll("video")].find((v) => v.currentSrc).currentTime);
  report(stage, { playDelay: played - playAt, elapsed: (await now()) - playAt });
  stage = prefix + "-seek";
  const start = await now();
  await page.getByRole("slider", { name: "Recording position" }).press("ArrowRight");
  await page.waitForFunction((from) => [...document.querySelectorAll("video")].some((v) =>
    v.currentSrc && !v.seeking && v.readyState >= 2 && v.currentTime > from + 1), before);
  report(stage, { ms: (await now()) - start });
  await summarize(page, prefix, true);
  if (grid && await button("Grid").isVisible() && await button("Grid").isEnabled()) {
    stage = prefix + "-grid";
    const gridAt = await now();
    await button("Grid").click();
    await page.waitForFunction(() => {
      const active = [...document.querySelectorAll(".player-focus-cell")].map((node) => node.parentElement.querySelector("video"));
      return active.length > 0 && active.every((v) => v?.currentSrc && v.readyState >= 3 && !v.seeking);
    });
    const ready = await now();
    await page.getByLabel("Playback speed").selectOption("2");
    await button("Play").click();
    const result = await page.evaluate(async () => {
      const start = performance.now();
      const angles = [...document.querySelectorAll("video")].filter((v) => v.currentSrc);
      const initial = Math.min(...angles.map((v) => v.currentTime));
      const samples = [];
      let aligned = 0, waiting = 0;
      while (performance.now() - start < 5000) {
        const elapsed = performance.now() - start;
        const times = angles.map((v) => v.currentTime);
        const spread = Math.max(...times) - Math.min(...times);
        if (angles.some((v) => v.paused || v.seeking || v.readyState < 3)) waiting++;
        else if (Math.min(...times) > initial + 1 && spread < 0.15) aligned ||= elapsed;
        if (elapsed > 1000) samples.push(spread * 1000);
        await new Promise((resolve) => setTimeout(resolve, 100));
      }
      samples.sort((a, b) => a - b);
      return {
        aligned, waiting, driftMedian: samples[Math.floor(samples.length / 2)],
        driftMax: samples.at(-1), failed: document.querySelectorAll(".player-video-error").length,
      };
    });
    report(stage, { ready: ready - gridAt, ...result });
    if (!result.aligned || result.failed) failed = true;
    await button("Pause").click();
  }
  stage = prefix + "-return";
  await button("Back to browse").click();
  await page.locator(".browse-card-open").first().waitFor();
}

async function visit(page, visit, address) {
  const prefix = "visit" + visit;
  stage = prefix + "-navigation";
  const response = await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
  if (!response?.ok() || new URL(page.url()).origin !== origin || (await response.serverAddr())?.ipAddress !== address) throw new Error();
  if (process.env.GITHUB_ACTIONS && !await page.evaluate(async (expected) =>
    (await (await fetch("/api/version", { redirect: "error" })).json()).version === expected, process.env.GITHUB_SHA)) throw new Error();
  const button = (name) => page.getByRole("button", { name, exact: true });
  stage = prefix + "-library";
  await page.waitForFunction(() => window.bench.card);
  const navigation = await page.evaluate(() => ({
    ttfb: performance.getEntriesByType("navigation")[0].responseStart,
    card: window.bench.card,
  }));
  report(stage, navigation);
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
    await play(page, group, source === "Saved");
  }
  stage = prefix + "-archive";
  await page.locator(".browse-progress").waitFor({ state: "hidden" });
  const summary = await page.evaluate(() => ({
    preview: window.bench.preview ?? 0, errors: document.querySelectorAll(".browse-error").length,
    paint: performance.getEntriesByName("first-contentful-paint")[0]?.startTime ?? 0,
  }));
  report(stage, summary);
  if (summary.errors) failed = true;
  await summarize(page, prefix, false);
}

try {
  const address = await target();
  browser = await chromium.launch({ executablePath: chrome, args: [
    "--no-proxy-server", "--disable-quic",
    `--host-resolver-rules=MAP ${new URL(origin).hostname} ${address}, MAP * ~NOTFOUND`,
  ] });
  const page = await browser.newPage({
    viewport: { width: 1280, height: 800 }, locale: "en-US", serviceWorkers: "block", acceptDownloads: false,
  });
  page.on("pageerror", () => { failed = true; });
  page.setDefaultTimeout(150_000);
  await page.addInitScript(observe);
  try {
    for (let run = 1; run <= 3; run++) await visit(page, run, address);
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
