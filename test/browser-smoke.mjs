import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium, firefox, webkit } from "playwright-core";
import axe from "axe-core";
import { measurePausedGrid, measureSearch, waitForResumeWindow } from "./playback-journey.mjs";
import { checkViewerUpdate } from "./viewer-update.mjs";
import { startDrive, startReplay } from "./drive-fixture.mjs";

const engine = process.env.REPLAY_BROWSER || "chromium";
const browserType = [chromium, firefox, webkit].find((type) => type.name() === engine);
assert(browserType, "Set REPLAY_BROWSER to chromium, firefox or webkit.");
const executablePath = browserType === chromium
  ? process.env.CHROME_PATH || ["/usr/bin/google-chrome", "/usr/bin/chromium"].find(existsSync)
  : browserType.executablePath();
assert(executablePath && existsSync(executablePath), browserType === chromium
  ? "Set CHROME_PATH to a Chrome or Chromium executable that supports H.264."
  : `Run npx playwright-core install --with-deps ${engine} first.`);
assert(existsSync("dist/index.html"), "Build the frontend with npm run build first.");
const cache = await mkdtemp(join(tmpdir(), "replay-browser-"));
let drive, server, browser;
try {
  drive = await startDrive(cache, { minutes: 3, previews: 24, videoSize: "640x360", telemetry: true, bFrames: true });
  server = await startReplay(cache, drive);
  browser = await browserType.launch({ executablePath });
  const page = await browser.newPage({ viewport: { width: 1280, height: 800 }, locale: "en-US", timezoneId: "Asia/Tokyo" });
  page.setDefaultTimeout(15_000);
  const errors = [], requests = [];
  const firstTiming = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/events/page" &&
    new URL(response.url()).searchParams.get("type") === "SavedClips" && response.status() === 200);
  const dayTiming = page.waitForResponse((response) =>
    new URL(response.url()).pathname === "/api/archive/SavedClips/2026-11-15" && response.status() === 200);
  page.on("pageerror", (error) => errors.push(error.message));
  page.on("request", (request) => requests.push(new URL(request.url()).pathname));
  const button = (name) => page.getByRole("button", { name, exact: true });
  async function accessibility(label) {
    const violations = await page.evaluate(async () => {
      const result = await window.axe.run(document);
      return result.violations.map(({ id, nodes }) => ({ id, target: nodes[0].target, reason: nodes[0].failureSummary }));
    });
    assert.deepEqual(violations, [], label + " accessibility");
  }
  const origin = "http://127.0.0.1:" + server.address().port;
  const catalogs = ["SavedClips", "SentryClips", "RecentClips"].map((type) => "/api/archive/" + type);
  // Hold the large bundle. The small startup entry should already be
  // loading all catalogs, and React should reuse the very same requests.
  let release;
  const gate = new Promise((resolve) => { release = resolve; });
  let releaseCatalogs;
  const listings = new Promise((resolve) => { releaseCatalogs = resolve; });
  const dateLists = "**/api/archive/*Clips";
  await page.route(dateLists, async (route) => {
    await listings;
    await route.continue();
  });
  const mainScript = "**/assets/index-*.js";
  await page.route(mainScript, async (route) => {
    await gate;
    await route.continue();
  }, { times: 1 });
  // A profile with no saved days can fetch its preview before either
  // module is ready. Releasing startup hands it the single response.
  let releaseStartup;
  const startupGate = new Promise(resolve => { releaseStartup = resolve; });
  const startupScript = "**/assets/startup-*.js";
  await page.route(startupScript, async route => {
    await startupGate;
    await route.continue();
  }, { times: 1 });
  try {
    await Promise.all([
      page.waitForRequest(startupScript), page.waitForRequest(mainScript),
      page.waitForRequest(origin + "/api/archive"),
      page.goto(origin, { waitUntil: "commit" }),
    ]);
    const catalogRequests = Promise.all(catalogs.map(path => page.waitForRequest(origin + path)));
    releaseStartup();
    await catalogRequests;
    await page.getByText("Loading the viewer…").waitFor();
  } finally {
    releaseStartup();
    release();
  }
  await page.waitForLoadState();
  assert.equal(requests.filter(path => path === "/api/archive").length, 1, "Reuse one startup preview");
  assert(await page.evaluate(() => !("replayPreview" in window)), "Release the early response");
  await page.addScriptTag({ content: axe.source });
  const card = button(/^Open Saved recording/);
  try {
    await card.first().waitFor();
    assert(!requests.some((path) => path.startsWith("/api/archive/SavedClips/")));
    const usesEngine = await page.evaluate(() =>
      "MediaSource" in window || "ManagedMediaSource" in window || "WebKitMediaSource" in window);
    const engines = () => requests.filter((path) => /^\/assets\/hls-.*\.js$/.test(path));
    assert.equal(engines().length, 0, "The library should not request a video engine");
    const prepared = page.waitForResponse("**/assets/Player-*.js");
    await button("Saved").click();
    assert.ok((await prepared).ok());
    assert(!requests.some((path) => path.startsWith("/api/hls/")), "Filtering should prepare only the player code");
    await card.first().click();
    await page.waitForFunction(() => document.querySelector("video")?.readyState >= 3);
    assert.equal(engines().length, Number(usesEngine), "Share the engine download across preparation and playback");
    assert(!requests.some((path) => /^\/api\/events\/[^/]+\/[^/]+$/.test(path)), "A single complete folder should play immediately");
    await button("Back to browse").click();
    await card.first().waitFor();
  } finally {
    releaseCatalogs();
  }
  for (const path of catalogs) assert.equal(requests.filter((item) => item === path).length, 1, path);
  assert.match((await firstTiming).headers()["server-timing"], /header;dur=[\d.]+;desc="count=[1-9]/);
  assert.doesNotMatch((await dayTiming).headers()["server-timing"], /header;dur=/, "Reuse the first folder's movie clocks");
  await page.unroute(dateLists);
  await accessibility("Library");
  assert.equal((await measureSearch(page)).failed, 0, "Find a recording by the time on its card");
  await button("Saved").click();
  await button(/^Archive date,/).click();
  await page.getByLabel("Archive month").selectOption("2026-07");
  await button(/July 1, 2026/).click();
  await button(/Open Saved recording .*Oakland/).waitFor();
  assert(!requests.includes("/api/archive/SavedClips/2026-10-01"), "A date jump should skip intermediate days");
  const unchanged = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/archive/SavedClips/2026-07-01"
    && res.status() === 304);
  await button("Refresh").click();
  await unchanged;
  await page.keyboard.press("/");
  const search = page.getByRole("textbox", { name: /Search loaded recordings/ });
  await search.pressSequentially("no such");
  await search.press("Escape");
  assert.equal(await search.inputValue(), "");
  await card.waitFor();
  // Replace a pending keystroke with a complete pasted query, then
  // select the matching result by the reason displayed on its card.
  await search.press("z");
  await search.fill("no such city");
  await card.waitFor({ state: "hidden" });
  await search.fill("saved by honk");
  const manifest = page.waitForResponse((response) =>
    new URL(response.url()).pathname.endsWith("/stream.m3u8") && response.status() === 200);
  const opening = page.waitForResponse((response) =>
    new URL(response.url()).pathname.endsWith("_000.ts") && response.status() === 200);
  await card.click();
  // Either the playlist or the early fragment owns the shared movie read.
  const [playlist, fragment] = await Promise.all([manifest, opening]);
  const reads = [playlist, fragment].filter((response) =>
    /movie;dur=[\d.]+;desc="count=[1-9]/.test(response.headers()["server-timing"]));
  assert.equal(reads.length, 1, "The first fragment and playlist should share one conversion");
  const front = page.locator('video[aria-label="Front camera"]');
  await page.waitForFunction(() => document.querySelector("video")?.readyState >= 3);
  assert(!requests.some((path) => /^\/api\/events\/[^/]+\/[^/]+$/.test(path)), "Opening a complete day should not scan it again");
  const openingTransfers = await page.evaluate((url) =>
    performance.getEntriesByName(url).filter((resource) => resource.transferSize > 0).length, fragment.url());
  assert(openingTransfers <= 1, "Do not download the opening fragment twice");
  await accessibility("Player");
  const shortcuts = page.getByRole("dialog", { name: "Keyboard shortcuts" });
  const timelinePosition = page.getByRole("slider", { name: "Recording position" });
  await timelinePosition.focus();
  await page.keyboard.press("?");
  await shortcuts.waitFor();
  await page.keyboard.press("f");
  assert.equal(await page.locator(".player-videos-focus").count(), 1, "Suppress player shortcuts in the dialog");
  await accessibility("Keyboard shortcuts");
  await page.keyboard.press("Escape");
  await shortcuts.waitFor({ state: "hidden" });
  assert(await timelinePosition.evaluate((el) => el === document.activeElement), "Restore timeline focus");
  await button("Keyboard shortcuts").click();
  await button("Close keyboard shortcuts").click();
  await shortcuts.waitFor({ state: "hidden" });
  async function checkControls(width, height) {
    await page.setViewportSize({ width, height });
    const overflow = await page.evaluate(() => [...document.querySelectorAll("main button, main select")]
      .filter((control) => {
        const rect = control.getBoundingClientRect();
        if (!rect.width) return false;
        if (rect.x < -1 || rect.right > innerWidth + 1 || rect.y < -1 || rect.bottom > innerHeight + 1) return true;
        if (!(control instanceof HTMLSelectElement)) return false;
        // A select can fit the screen while clipping its longest option.
        const natural = control.cloneNode(true);
        Object.assign(natural.style, { position: "absolute", visibility: "hidden", width: "max-content", minWidth: 0, maxWidth: "none" });
        control.after(natural);
        const clipped = natural.offsetWidth > rect.width + 1;
        natural.remove();
        return clipped;
      }).map((button) => button.ariaLabel ?? button.innerText));
    assert.deepEqual(overflow, [], "Controls should fit " + width + "x" + height);
  }
  for (const [width, height] of [[320, 568], [390, 844], [600, 810], [844, 390], [1280, 800]]) {
    await checkControls(width, height);
  }
  await button("Jump to time").click();
  await page.getByLabel("Recorded local time").fill("2026-07-01T10:00:45");
  await button("Go").click();
  async function verifyJump() {
    await page.waitForFunction(() => {
      const video = document.querySelector("video");
      return video?.readyState >= 2 && !video.seeking && Math.abs(video.currentTime - 15) < 0.2;
    });
    assert.equal(await page.getByRole("slider", { name: "Recording position" }).getAttribute("aria-valuenow"), "45");
  }
  await verifyJump();
  const refreshPath = "**/api/events/SavedClips/2026-07-01_10-00-00?refresh=1";
  const manifests = () => requests.filter((path) => path.endsWith("/stream.m3u8")).length;
  const initialManifests = manifests();
  await page.route(refreshPath, (route) => route.fulfill({ status: 503 }), { times: 1 });
  await button("Refresh recording").click();
  await button("Retry recording").waitFor();
  await verifyJump();
  assert.equal(manifests(), initialManifests, "A failed refresh should leave the video available");
  await accessibility("Recording refresh error");
  const refreshed = page.waitForResponse((res) => new URL(res.url()).pathname === "/api/events/SavedClips/2026-07-01_10-00-00"
    && res.status() === 200);
  await button("Retry recording").click();
  await refreshed;
  await page.locator('.player-refresh-btn[aria-busy="false"]').waitFor();
  assert.equal(await button("Retry recording").count(), 0);
  await verifyJump();
  assert.equal(manifests(), initialManifests, "An unchanged camera should retain the decoded frame");
  await button("Driving data").click();
  await page.getByText("No driving data in this clip.").waitFor();
  await button("Driving data").click();
  const unavailable = "**/right_pillar/stream.m3u8*";
  await page.route(unavailable, (route) => route.fulfill({ status: 404 }));
  await button("Grid").click();
  await button("Retry Right Pillar camera").waitFor();
  await page.unroute(unavailable);
  await button("Retry Right Pillar camera").click();
  await page.waitForFunction(() => [...document.querySelectorAll("video")].filter((v) => v.readyState >= 3).length === 6);
  await page.getByLabel("Playback speed").selectOption("2");
  await button("Play").click();
  await page.waitForFunction(() => {
    const videos = [...document.querySelectorAll("video")];
    const times = videos.map((video) => video.currentTime);
    // Cross the first playlist reload after a cold seek. The cameras can
    // look aligned at first, then stall independently near the live edge.
    return videos.length === 6 && videos.every((video) => !video.paused && !video.seeking && video.readyState >= 3) &&
      Math.min(...times) > 19 &&
      Math.max(...times) - Math.min(...times) < 0.15;
  });
  await button("Pause").click();
  assert(await front.evaluate((video) => video.paused));
  const gridQuality = page.getByLabel("Grid quality");
  assert.equal(await gridQuality.inputValue(), "auto");
  const pausedAt = await front.evaluate((video) => video.currentTime);
  await gridQuality.selectOption("preview");
  await page.waitForFunction((pausedAt) => {
    const angles = [...document.querySelectorAll("video")];
    return angles.length === 6 && angles.every((v) => v.readyState >= 3 && !v.seeking &&
      v.videoWidth === 512 && v.paused && Math.abs(v.currentTime - pausedAt) < 0.25);
  }, pausedAt);
  assert(requests.some((path) => path.includes("/grid-v2/") && path.endsWith(".ts")));
  await accessibility("Grid");
  for (const [width, height] of [[320, 568], [390, 844], [844, 390], [1280, 800]]) {
    await checkControls(width, height);
  }
  await page.getByLabel("Playback speed").selectOption("1");
  await button("Play").click();
  await page.waitForFunction((pausedAt) => {
    const times = [...document.querySelectorAll("video")].map((video) => video.currentTime);
    return Math.min(...times) > pausedAt + 1 && Math.max(...times) - Math.min(...times) < 0.15;
  }, pausedAt);
  await button("Pause").click();
  await button("Focus Rear camera").press("Enter");
  await page.waitForFunction(() => {
    const rear = document.querySelector('video[aria-label="Rear camera"]');
    return rear?.readyState >= 2 && rear.videoWidth === 640;
  });
  assert.equal(await page.getByLabel("Focused camera").inputValue(), "back");
  const beforeBack = Number(await timelinePosition.getAttribute("aria-valuenow"));
  await button("Back to browse").click();
  await card.waitFor();
  assert(await card.evaluate((element) => element === document.activeElement), "Restore keyboard focus to the opened card");
  assert.equal(await search.inputValue(), "saved by honk");
  await page.goForward();
  await page.waitForFunction((time) => {
    const slider = document.querySelector('[aria-label="Recording position"]');
    const video = document.querySelector("video");
    return video?.readyState >= 2 && video.paused && !video.seeking &&
      Math.abs(Number(slider?.getAttribute("aria-valuenow")) - time) < 0.02;
  }, beforeBack);
  await button("Back to browse").click();
  await card.waitFor();
  assert.equal(await search.inputValue(), "saved by honk");
  await button("Timeline").click();
  await page.locator(".timeline-segment").first().waitFor({ state: "attached" });
  await accessibility("Timeline");
  await page.goto("about:blank");
  requests.length = 0;
  let releaseLibrary;
  const libraryDownload = new Promise((resolve) => { releaseLibrary = resolve; });
  await page.route(mainScript, async (route) => {
    await libraryDownload;
    await route.continue();
  }, { times: 1 });
  // Publish just the first fragment on the initial request. A direct
  // link can be playable well before the completed playlist arrives.
  await page.route("**/front/stream.m3u8*", async (route) => {
    const response = await route.fetch();
    const first = (await response.text()).split("#EXTINF:").slice(0, 2).join("#EXTINF:");
    await route.fulfill({ response, body: first });
  }, { times: 1 });
  const direct = "/api/events/SavedClips/2026-07-01_10-00-00";
  try {
    await Promise.all([
      page.waitForRequest(mainScript), page.waitForRequest(origin + direct),
      page.waitForRequest("**/assets/Player-*.js"),
      page.goto(origin + "/#/event/SavedClips/2026-07-01_10-00-00", { waitUntil: "commit" }),
    ]);
  } finally {
    releaseLibrary();
  }
  await front.waitFor();
  assert.equal(requests.filter((path) => path === direct).length, 1);
  assert.equal(await page.locator(".browse-content").count(), 0, "Direct links have no hidden library");
  assert(!requests.some((path) => path === "/api/archive" || catalogs.includes(path)), "Direct playback should skip the library");
  assert.equal(await timelinePosition.getAttribute("aria-valuenow"), "0", "A new visit starts fresh");
  assert.equal((await waitForResumeWindow(page)).skipped, 0, "Wait for the playlist to grow before testing resume");
  const shortSeek = seconds => page.waitForFunction(target => {
    const video = document.querySelector("video");
    return video?.paused && video.readyState >= 2 && !video.seeking && Math.abs(video.currentTime - target) < 0.2;
  }, seconds);
  assert(await button("Back 5 seconds").isDisabled());
  await button("Forward 5 seconds").click();
  await shortSeek(5);
  await button("Back 5 seconds").click();
  await shortSeek(0);
  assert(await button("Back 5 seconds").isDisabled());
  await timelinePosition.press("ArrowRight");
  await shortSeek(5);
  const recordingLink = page.url();
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => {
    const video = document.querySelector("video");
    return video?.paused && video.readyState >= 2 && !video.seeking && Math.abs(video.currentTime - 5) < 0.2;
  });
  assert.equal(page.url(), recordingLink, "Resuming should keep the same link");
  // Reuse the saved quality exactly on a fragment boundary, then seek
  // with the same six cameras already attached in both directions.
  const paused = await measurePausedGrid(page, 5);
  assert.equal(paused.cameras, 6);
  assert(paused.shift < 50);
  for (const seconds of [10, 5]) {
    await button(seconds === 10 ? "Forward 5 seconds" : "Back 5 seconds").click();
    await page.waitForFunction((seconds) => {
      const cameras = [...document.querySelectorAll("video")];
      return cameras.length === 6 && cameras.every((v) => v.videoWidth === 512 && v.paused &&
        v.readyState >= 2 && !v.seeking && Math.abs(v.currentTime - seconds) < 0.05);
    }, seconds);
  }
  await gridQuality.selectOption("standard");

  // The previously visited Recent day should play even while Drive checks
  // its revision. A failed check must leave playback and a retry available.
  await page.goto("about:blank");
  await page.setViewportSize({ width: 390, height: 844 });
  let releaseDay;
  const dayCheck = new Promise((resolve) => { releaseDay = resolve; });
  const recent = origin + "/api/archive/RecentClips/2026-11-15";
  await page.route(recent, async (route) => {
    await dayCheck;
    await route.fulfill({ status: 503, body: "" });
  });
  requests.length = 0;
  try {
    await page.goto(origin + "/#/event/RecentClips/2026-11-15_00-00-00");
    await page.waitForFunction(() => document.querySelector("video")?.readyState >= 3);
    assert(!requests.some((path) => catalogs.includes(path) || path.startsWith("/api/events/")), "Use the exact saved day");
    assert.equal(requests.filter((path) => path === new URL(recent).pathname).length, 1);
  } finally {
    releaseDay();
  }
  await page.getByText("Couldn’t check for changes").waitFor();
  await button("Dismiss update").click();
  await button("Play").click();
  await page.waitForFunction(() => document.querySelector("video")?.currentTime > 1.25);
  await button("Pause").click();
  const drivingData = page.waitForResponse((response) => new URL(response.url()).pathname.endsWith("/telemetry"));
  await button("Driving data").click();
  await page.getByText("Showing the current recorded frame.").waitFor();
  const observed = await drivingData;
  assert(!observed.headers()["server-timing"].includes("movie-read"), "Reuse the actual playback stream");
  const expected = await observed.json();
  assert.equal(expected.frames[0].raw.brakeApplied, false);
  const verified = await page.request.get(observed.url() + "&refresh=1");
  assert(verified.headers()["server-timing"].includes("movie-read"), "Check the original movie independently");
  assert.deepEqual(await verified.json(), expected);
  await button("Driving data").click();
  await page.unroute(recent);
  await button("Back to browse").click();
  await button("Saved").click();
  await button(/^Archive date,/).click();
  await page.getByLabel("Archive month").selectOption("2026-10");
  const lastPreview = "**/2026-10-01_09-00-00/thumbnail*";
  await button(/October 1, 2026/).click();
  const images = page.locator(".browse-card-img");
  await page.waitForFunction(() => document.querySelectorAll(".browse-card-img").length === 24);
  await page.locator(".browse-card-img.loaded").first().waitFor();
  assert.equal(await images.last().getAttribute("src"), null, "Leave distant Drive images unloaded");
  await page.route(lastPreview, (route) => route.fulfill({ status: 503 }), { times: 1 });
  await images.last().scrollIntoViewIfNeeded();
  await button(/^Retry Saved preview/).click();
  await page.waitForFunction(() => document.querySelector(".browse-card:last-child img")?.naturalWidth > 0);
  await button("Sentry").click();
  await button("Saved").click();
  await page.locator(".browse-card-img.loaded").first().waitFor();
  // A new profile has no browser history for July. Keep its live check
  // blocked until the old recording is actually playing, then fail it.
  const savedDay = "/api/archive/SavedClips/2026-07-01";
  const confirmed = await page.request.get(origin + savedDay);
  assert.equal(confirmed.status(), 200);
  const other = await browser.newPage({ viewport: { width: 390, height: 844 }, locale: "en-US" });
  other.setDefaultTimeout(15_000);
  other.on("pageerror", (error) => errors.push(error.message));
  const otherButton = (name) => other.getByRole("button", { name, exact: true });
  let releaseCheck, validator;
  const held = new Promise((resolve) => { releaseCheck = resolve; });
  await other.route((url) => url.pathname === savedDay, async (route) => {
    if (new URL(route.request().url()).searchParams.has("preview")) return route.continue();
    validator = route.request().headers()["if-none-match"];
    await held;
    await route.fulfill({ status: 503, body: "" });
  });
  try {
    await other.goto(origin);
    await otherButton("Saved").click();
    await otherButton(/^Archive date,/).click();
    await other.getByLabel("Archive month").selectOption("2026-07");
    await otherButton(/July 1, 2026/).click();
    const image = other.locator(".browse-card-img.loaded").first();
    await image.waitFor();
    const thumbnail = await image.getAttribute("src");
    let extra = 0, resume;
    other.on("request", (request) => {
      if (request.url() === new URL(thumbnail, origin).href) extra++;
    });
    const blocked = new Promise((resolve) => { resume = resolve; });
    await other.route("**/stream.m3u8*", async (route) => {
      await blocked;
      await route.continue();
    }, { times: 1 });
    try {
      await otherButton(/Open Saved recording .*Oakland/).click();
      await other.getByText("Recording preview", { exact: true }).waitFor();
      assert.equal(await other.locator(".player-opening-image canvas").evaluate((node) => node.width), 1);
      assert.equal(await other.getByRole("slider", { name: "Recording position" }).getAttribute("aria-busy"), "true");
      assert.equal(await other.getByText("Front", { exact: true }).and(other.locator(".player-cam-label")).isVisible(), false);
      // Remember Play even if the playlist hasn't arrived yet.
      await otherButton("Play").click();
      await otherButton("Pause").waitFor();
    } finally {
      resume();
    }
    await other.locator(".player-opening-image").waitFor({ state: "detached" });
    assert.equal(extra, 0, "Reuse the card thumbnail during playback startup");
    await other.waitForFunction(() => document.querySelector("video")?.currentTime > 0.5);
    assert(validator && validator === confirmed.headers().etag, "Validate the exact preview while playing");
  } finally {
    releaseCheck();
  }
  await other.getByText("Couldn’t check for changes").waitFor();
  await otherButton("Pause").click();
  await otherButton("Refresh").click();
  await other.getByText("Couldn’t check for changes").waitFor({ state: "hidden" });
  assert(await other.locator("video").first().evaluate((video) => video.currentTime >= 0.5));
  await other.close();
  // A saved day skips the inline preview, even when startup is slow.
  // Losing the hint alone must not keep an existing cache from restoring it.
  const returning = await browser.newPage();
  try {
    returning.on("pageerror", error => errors.push(error.message));
    await returning.goto(origin);
    const waitForDay = () => returning.waitForFunction(() => localStorage.getItem("replay:cached-days") === "1");
    await waitForDay();
    let resume;
    const held = new Promise(resolve => { resume = resolve; });
    await returning.route(startupScript, async route => {
      await held;
      await route.continue();
    }, { times: 1 });
    await returning.route(dateLists, () => {});
    try {
      await Promise.all([returning.waitForRequest(startupScript), returning.reload({ waitUntil: "commit" })]);
      await returning.locator(".app-starting").waitFor();
      assert(await returning.evaluate(() => !("replayPreview" in window)), "Skip the early preview on return");
    } finally {
      resume();
    }
    await returning.locator(".browse-card-open").first().waitFor();
    await returning.evaluate(() => localStorage.removeItem("replay:cached-days"));
    await Promise.all([returning.waitForRequest(origin + "/api/archive"), returning.reload()]);
    await waitForDay();
  } finally {
    await returning.close();
  }
  // A stale hint or blocked storage should still allow one server preview.
  for (const stale of [false, true]) {
    const blocked = await browser.newPage();
    try {
      blocked.on("pageerror", error => errors.push(error.message));
      await blocked.addInitScript((stale) => {
        const denied = { get() { throw new DOMException("Blocked", "SecurityError"); } };
        Object.defineProperty(window, "indexedDB", denied);
        if (stale) localStorage.setItem("replay:cached-days", "1");
        else Object.defineProperty(window, "localStorage", denied);
      }, stale);
      let previews = 0;
      blocked.on("request", request => { if (request.url() === origin + "/api/archive") previews++; });
      await blocked.route(dateLists, () => {});
      await blocked.goto(origin);
      await blocked.getByRole("button", { name: /^Open Saved recording/ }).first().waitFor();
      assert.equal(previews, 1, "Preview should work with IndexedDB disabled");
    } finally {
      await blocked.close();
    }
  }
  await checkViewerUpdate(browser, origin);
  assert.deepEqual(errors, []);
  console.log(`Passed ${engine} playback, date navigation, focus restoration, responsive layout and accessibility checks.`);
} finally {
  await browser?.close();
  server?.close();
  drive?.close();
  await rm(cache, { recursive: true, force: true });
}
