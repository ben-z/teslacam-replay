// Run after a production build. All fixtures and cached media are temporary.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chromium } from "playwright-core";
import { startDrive, startReplay } from "./drive-fixture.mjs";

const chrome = process.env.CHROME_PATH || ["/usr/bin/google-chrome", "/usr/bin/chromium"].find(existsSync);
assert(chrome && existsSync("dist/index.html"), "Run npm run build and set CHROME_PATH first.");
const cache = await mkdtemp(join(tmpdir(), "replay-load-"));
// Suppress per-page server timing logs in this standalone process.
console.info = () => {};
const minutes = 1241;
const latency = 40;
let drive, server, browser;
try {
  drive = await startDrive(cache, { minutes, latency });
  server = await startReplay(cache, drive);
  const origin = "http://127.0.0.1:" + server.address().port;
  let lists = 0, reads = 0, bytes = 0, wholeMovies = 0;
  const pageRequests = [];
  drive.on("request", (request) => {
    if (request.url.startsWith("/api/list?")) {
      lists++;
      pageRequests.push(request.url);
    }
    if (!request.url.startsWith("/file/")) return;
    const range = /^bytes=(\d+)-(\d+)$/.exec(request.headers.range ?? "");
    if (!range) { wholeMovies++; return; }
    reads++;
    bytes += Number(range[2]) - Number(range[1]) + 1;
  });
  const timings = [];
  let etag, coldPages;
  for (const stage of ["cold", "repeat", "validated", "changed"]) {
    if (stage === "changed") {
      drive.replaceClock("RecentClips/2026-11-15/2026-11-15_00-00-00-front.mp4", Date.UTC(2026, 10, 15, 0, 0, 1));
    }
    lists = reads = bytes = wholeMovies = 0;
    pageRequests.length = 0;
    const start = performance.now();
    const catalog = await fetch(origin + "/api/archive/RecentClips");
    assert.equal(catalog.status, 200);
    const { dates } = await catalog.json();
    const hint = catalog.headers.get("X-Archive-Catalog");
    const route = origin + "/api/archive/RecentClips/" + dates[0] + "?catalog=" + hint;
    const conditional = stage === "validated" || stage === "changed";
    const response = await fetch(route, { headers: conditional ? { "If-None-Match": etag } : {} });
    const body = await response.text();
    const joined = Number(/joined;desc="files=(\d+)"/.exec(response.headers.get("Server-Timing"))?.[1] ?? 0);
    timings.push({ stage, elapsedMs: Math.round(performance.now() - start), lists, joined, reads, bytes, responseBytes: Buffer.byteLength(body) });
    // Within the list cache lifetime, changing from five newest pages
    // to four would force a fresh request for the fourth oldest page.
    assert.equal(joined, minutes * 6 - 5000);
    if (stage === "cold") coldPages = [...pageRequests].sort();
    else assert.deepEqual([...pageRequests].sort(), coldPages, "Reuse the exact gateway page queries");
    assert.equal(wholeMovies, 0, "Browsing must never read a complete movie");
    assert.equal(lists, 1 + Math.ceil(minutes * 6 / 1000), "Expected one catalog listing and one pass over the day");
    if (stage === "repeat" || stage === "validated") assert.equal(reads, 0);
    if (stage === "changed") {
      assert.notEqual(response.headers.get("ETag"), etag);
      assert(reads > 0 && reads <= 2, "Only the changed clock should need a header probe");
    }
    if (stage === "validated") {
      assert.equal(response.status, 304);
      assert.equal(body, "");
      assert.equal(response.headers.get("ETag"), etag);
      continue;
    }
    assert.equal(response.status, 200);
    etag = response.headers.get("ETag");
    assert(etag);
    const clips = JSON.parse(body).events.flatMap((event) => event.clips);
    assert.equal(clips.length, minutes);
    for (const [i, clip] of clips.entries()) {
      const seconds = stage === "changed" && i === 0 ? 1 : 0;
      assert.equal(clip.captureTimeMs, Date.UTC(2026, 10, 15, 0, i, seconds));
      assert.equal(clip.cameras.length, 6);
    }
  }
  console.log("Synthetic archive with " + latency + " ms per Drive request");
  console.table(timings);

  // Compare the same complete folder under each provider sort order.
  // Do not reuse application snapshots or trigger any camera reads.
  const listings = [];
  for (const order of ["default", "recent"]) {
    lists = reads = wholeMovies = 0;
    const start = performance.now();
    const res = await fetch(origin + "/api/archive/RecentClips/2026-11-15/listing?order=" + order);
    assert.equal(res.status, 200);
    const { files, joined } = await res.json();
    assert.equal(res.headers.get("ETag"), etag);
    assert.equal(files, minutes * 6);
    assert.equal(wholeMovies + reads, 0);
    assert.equal(lists, 8);
    assert.equal(joined, order === "recent" ? files - 5000 : 0);
    listings.push({ order, elapsedMs: Math.round(performance.now() - start), lists, files, joined });
  }
  console.table(listings);

  browser = await chromium.launch({ executablePath: chrome });
  const page = await browser.newPage({ viewport: { width: 390, height: 844 } });
  // Keep all live catalog and date checks pending. A new browser should
  // be able to start with the existing server index without touching Drive.
  let previews = 0;
  page.on("request", (request) => { if (request.url() === origin + "/api/archive") previews++; });
  await page.route("**/api/archive/**", () => {});
  lists = reads = bytes = wholeMovies = 0;
  await page.addInitScript(() => {
    const observer = new MutationObserver(() => {
      if (!performance.getEntriesByName("first-recording").length && document.querySelector(".browse-card-open:enabled")) {
        performance.mark("first-recording");
      }
      if (document.querySelector(".browse-scope")?.textContent.includes("4800 recordings loaded")) {
        performance.mark("full-history");
        observer.disconnect();
      }
    });
    observer.observe(document, { childList: true, subtree: true });
  });
  await page.goto(origin, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => performance.getEntriesByName("first-recording").length);
  const previewMs = await page.evaluate(() => Math.round(performance.getEntriesByName("first-recording")[0].startTime));
  assert.equal(previews, 1);
  assert.equal(lists + reads + wholeMovies, 0);
  console.log("Fresh browser, existing server index, live catalogs held: " + previewMs + " ms");
  // Also hold the fallback so a slow IndexedDB open cannot inadvertently
  // turn the restore measurement into a server preview measurement.
  await page.route(origin + "/api/archive", () => {});
  await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => {
      const request = indexedDB.open("teslacam-replay-recordings", 2);
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    const tx = db.transaction(["catalogs", "days"], "readwrite");
    const dates = Array.from({ length: 120 }, (_, i) => new Date(Date.UTC(2026, 11, 1 - i)).toISOString().slice(0, 10));
    const type = "RecentClips";
    const angles = ["front", "left_repeater", "right_repeater", "back", "left_pillar", "right_pillar"];
    for (const source of [type, "SavedClips", "SentryClips"]) {
      tx.objectStore("catalogs").put({ type: source, dates: source === type ? dates : [] });
    }
    for (const date of dates) {
      const events = Array.from({ length: 40 }, (_, row) => {
        const start = Date.parse(date) + row * 30 * 60_000;
        const clips = Array.from({ length: 30 }, (_, minute) => {
          const captureTimeMs = start + minute * 60_000;
          const timestamp = new Date(captureTimeMs).toISOString().slice(0, 19).replace("T", "_").replaceAll(":", "-");
          return { timestamp, captureTimeMs, durationSec: 60, cameras: [...angles] };
        });
        return {
          type, id: clips[0].timestamp, timestamp: new Date(start).toISOString().slice(0, 19),
          hasThumbnail: false, totalDurationSec: 1800, cameraCount: 6, clips,
        };
      });
      tx.objectStore("days").put({ type, date, events });
    }
    await new Promise((resolve, reject) => {
      tx.oncomplete = resolve;
      tx.onabort = () => reject(tx.error);
    });
    db.close();
    // This fixture wrote the days directly. Match a completed viewer
    // save so the first reload measures the normal returning path.
    localStorage.setItem("replay:cached-days", "1");
  });
  const runs = [];
  for (let run = 1; run <= 3; run++) {
    const before = previews;
    await page.reload({ waitUntil: "domcontentloaded" });
    await page.waitForFunction(() => performance.getEntriesByName("full-history").length);
    runs.push(await page.evaluate(async (run) => {
      const restoreMs = Math.round(performance.getEntriesByName("full-history")[0].startTime);
      const firstCardMs = Math.round(performance.getEntriesByName("first-recording")[0].startTime);
      const toggle = [...document.querySelectorAll("button")].find((button) => button.textContent === "Timeline");
      const started = performance.now();
      toggle.click();
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return { run, firstCardMs, restoreMs, timelineMs: Math.round(performance.now() - started) };
    }, run));
    assert.equal(await page.locator(".timeline-day").count(), 7);

    // The full local history contains 40 recordings per date. An exact
    // search must work without reading any more archive data.
    await page.getByRole("button", { name: /^Recordings \(/ }).click();
    await page.keyboard.press("/");
    const search = page.getByRole("textbox", { name: /Search loaded recordings/ });
    const summary = page.locator(".browse-scope");
    const started = await page.evaluate(() => performance.now());
    await search.fill("September 10");
    await summary.getByText(/^40 matches in 4800 loaded recordings/).waitFor();
    runs.at(-1).searchMs = Math.round(await page.evaluate((start) => performance.now() - start, started));
    assert.equal(await page.locator(".browse-card-open").count(), 40);
    await search.press("Escape");
    await page.waitForFunction(() => document.querySelector(".browse-scope")?.textContent.includes("4800 recordings loaded"));
    assert.equal(await page.locator(".browse-card-open").count(), 48);

    const { firstCardMs } = runs.at(-1);
    assert(previews - before <= 1, "Never request multiple previews on a visit");
    if (firstCardMs < 100) assert.equal(previews, before, "Fast local history should skip the server preview");
  }
  console.log("Chromium restore of 120 days and 144,000 clips, with live catalogs held");
  console.table(runs);
} finally {
  await browser?.close();
  server?.close();
  drive?.close();
  await rm(cache, { recursive: true, force: true });
}
