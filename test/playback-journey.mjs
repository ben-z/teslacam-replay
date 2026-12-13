// Optional extension to the private benchmark. Report elapsed times and counts
// only. All recording identifiers, wall times and URLs stay on the runner.
export async function measureJourney(page, begin, report) {
  const button = (name) => page.getByRole("button", { name, exact: true });
  const now = () => page.evaluate(() => performance.now());
  const slider = page.getByRole("slider", { name: "Recording position" });
  const playable = () => page.waitForFunction(() => [...document.querySelectorAll("video")].some((v) =>
    v.currentSrc && !v.seeking && v.readyState >= 3 && v.videoWidth > 0));

  begin("search");
  report(await measureSearch(page));

  begin("reopen");
  await button("Saved").click();
  const card = page.locator(".browse-card-open:enabled").first();
  if (!await card.count()) return report({ empty: 1 });
  await card.click();
  await playable();

  begin("jump");
  await page.getByLabel("Timeline window").selectOption("all");
  const boundary = await slider.evaluate((node) => {
    const marker = node.querySelector(".player-timeline-marker");
    return marker ? parseFloat(marker.style.left) * Number(node.getAttribute("aria-valuemax")) / 100 : 0;
  });
  if (boundary > 15 && boundary < 90) {
    // Use the clock in the viewer to seek ten seconds before the first file change.
    const seek = Math.floor(boundary - 10);
    await button("Jump to time").click();
    const field = page.getByLabel("Recorded local time");
    const target = await field.evaluate((input, seconds) =>
      new Date(Date.parse(input.value + "Z") + seconds * 1000).toISOString().slice(0, 19), seek);
    await field.fill(target);
    const start = await now();
    await button("Go").click();
    const choices = page.locator(".recording-jump-choices button");
    if (await choices.count()) await choices.first().click();
    await page.waitForFunction((time) => [...document.querySelectorAll("video")].some((v) =>
      v.currentSrc && !v.seeking && v.readyState >= 3 && Math.abs(v.currentTime - time) < 0.3), seek);
    report({ ms: (await now()) - start });

    begin("boundary");
    await page.evaluate(observeBoundary);
    await button("Play").click();
    await page.waitForFunction(() => window.transition.after >= 15, undefined, { timeout: 45_000 });
    await button("Pause").click();
    const result = await page.evaluate(() => {
      const { start, gap, before, after, longest, waiting } = window.transition;
      const chunks = performance.getEntriesByType("resource").filter((entry) =>
        entry.startTime >= start && new URL(entry.name).pathname.endsWith("_000.ts"));
      const bytes = chunks.reduce((sum, entry) => sum + entry.transferSize, 0);
      const cached = chunks.filter((entry) => !entry.transferSize && entry.decodedBodySize).length;
      return { gap, before, after, longest, waiting, chunks: chunks.length, bytes, cached };
    });
    report(result);
    if (!result.before || !result.gap) throw new Error();

    begin("refresh");
    const position = Number(await slider.getAttribute("aria-valuenow"));
    await page.evaluate(() => {
      window.originalCamera = [...document.querySelectorAll("video")].find((v) => v.currentSrc);
      window.originalSource = window.originalCamera.currentSrc;
    });
    const check = page.waitForResponse((res) => new URL(res.url()).searchParams.get("refresh") === "1");
    const refresh = await now();
    await button("Refresh recording").click();
    if (!(await check).ok()) throw new Error();
    await page.locator('.player-refresh-btn[aria-busy="false"]').waitFor();
    await playable();
    const shift = Math.abs(Number(await slider.getAttribute("aria-valuenow")) - position);
    const metrics = await page.evaluate((start) => {
      const retained = Number(window.originalCamera.isConnected && window.originalCamera.currentSrc === window.originalSource);
      delete window.originalCamera;
      delete window.originalSource;
      const playlists = performance.getEntriesByType("resource").filter((entry) =>
        entry.startTime >= start && new URL(entry.name).pathname.endsWith("/stream.m3u8")).length;
      return { retained, playlists };
    }, refresh);
    report({ ms: (await now()) - refresh, shift: shift * 1000, ...metrics });
    if (shift > 0.3 || !await button("Play").isVisible()) throw new Error();
  } else {
    report({ skipped: 1 });
  }
  begin("telemetry");
  const opened = await now();
  const panel = page.waitForResponse((res) => new URL(res.url()).pathname.endsWith("/telemetry"));
  await button("Driving data").click();
  const displayed = await panel;
  await page.waitForFunction(() => {
    const state = document.querySelector(".driving-data-status");
    return state && !state.textContent.startsWith("Loading");
  });
  // Never export a location, vehicle value, error text or recording ID.
  const telemetry = await page.evaluate((start) => {
    const state = document.querySelector(".driving-data-status");
    const responses = performance.getEntriesByType("resource").filter((entry) =>
      entry.startTime >= start && new URL(entry.name).pathname.endsWith("/telemetry"));
    const entry = responses.at(-1);
    const timing = (name) => entry?.serverTiming.find((metric) => metric.name === name)?.duration ?? 0;
    return {
      ms: performance.now() - start, requests: responses.length, bytes: entry?.transferSize ?? 0,
      encoded: entry?.encodedBodySize ?? 0, decoded: entry?.decodedBodySize ?? 0,
      status: entry?.responseStatus ?? 0, app: timing("app"), drive: timing("drive"),
      movie: timing("movie-read"), frame: Number(state.textContent.startsWith("Showing")),
      failed: Number(state.getAttribute("role") === "alert" || !entry),
    };
  }, opened);
  report(telemetry);
  if (!telemetry.failed && telemetry.movie === 0) {
    // Compare every frame and time on the private runner. Use the same
    // browser and origin, never a request to an address from a recording.
    begin("verify");
    const target = new URL(displayed.url());
    if (target.origin !== new URL(page.url()).origin || !target.pathname.startsWith("/api/video/")) throw new Error();
    target.searchParams.set("refresh", "1");
    const original = page.waitForResponse((res) => res.url() === target.href);
    const check = await page.evaluate(async (url) => {
      const start = performance.now();
      const res = await fetch(url, { redirect: "error", mode: "same-origin", cache: "no-store" });
      await res.arrayBuffer();
      const timing = performance.getEntriesByName(url).at(-1);
      const movie = timing?.serverTiming.find((metric) => metric.name === "movie-read")?.duration ?? 0;
      return { ms: performance.now() - start, movie, status: res.status };
    }, target.href);
    const match = Number((await displayed.body()).equals(await (await original).body()));
    report({ ...check, match, failed: Number(!match || check.status !== 200 || !check.movie) });
  }
  await button("Driving data").click();
  await button("Back to browse").click();
  await card.waitFor();

  begin("date");
  await page.setViewportSize({ width: 390, height: 844 });
  const selected = await selectPreviousDate(page);
  report(selected);
  if (selected.empty || selected.skipped) return;

  begin("portrait");
  await card.click();
  await page.waitForFunction(() => window.bench.frame);
  await playable();
  report(await page.evaluate(() => ({ ms: window.bench.frame - window.bench.click })));

  begin("direct");
  await page.setViewportSize({ width: 844, height: 390 });
  await page.reload({ waitUntil: "domcontentloaded" });
  await playable();
  const direct = await page.evaluate(() => ({
    ms: performance.now(),
    archive: performance.getEntriesByType("resource").filter((e) => new URL(e.name).pathname.startsWith("/api/archive")).length,
    overflow: [...document.querySelectorAll("main button, main select")].filter((node) => {
      const r = node.getBoundingClientRect();
      return r.width && r.height && (r.left < -1 || r.top < -1 || r.right > innerWidth + 1 || r.bottom > innerHeight + 1);
    }).length,
  }));
  report(direct);
  if (direct.archive || direct.overflow) throw new Error();

  // Seek within the first file, then verify both the playhead and media
  // after a real browser reload. Keep the link and capture clock private.
  begin("resume");
  const eligibility = await waitForResumeWindow(page);
  if (eligibility.skipped) return report(eligibility);
  const link = page.url();
  await button("Forward 5 seconds").click();
  await page.waitForFunction(() => [...document.querySelectorAll("video")].some((v) =>
    v.currentSrc && !v.seeking && v.readyState >= 3 && Math.abs(v.currentTime - 5) < 0.2));
  const position = Number(await slider.getAttribute("aria-valuenow"));
  // Reopen in Focus with the same saved preference as the boundary test.
  await page.evaluate(() => sessionStorage.setItem("teslacam-grid-quality", "preview"));
  await page.reload({ waitUntil: "domcontentloaded" });
  await playable();
  const resumed = await page.evaluate((position) => {
    const video = [...document.querySelectorAll("video")].find((v) => v.currentSrc && v.readyState >= 3);
    const value = document.querySelector('[aria-label="Recording position"]').getAttribute("aria-valuenow");
    return { ms: performance.now(), shift: Math.abs(Number(value) - position) * 1000,
      media: Math.abs(video.currentTime - position) * 1000, paused: Number(video.paused) };
  }, position);
  report({ ...eligibility, ...resumed, failed: Number(resumed.shift > 20 || resumed.media > 200 || !resumed.paused || page.url() !== link) });

  if (await button("Grid").isVisible() && await button("Grid").isEnabled()) {
    begin("paused");
    const result = await measurePausedGrid(page, position);
    report({ ...result, failed: Number(result.shift > 50 || result.chunks < result.cameras) });
    await button("Focus").click();
    await playable();
  }

  begin("backstep");
  const startStep = await now();
  await button("Back 5 seconds").click();
  await page.waitForFunction(() => [...document.querySelectorAll("video")].some((v) =>
    v.currentSrc && v.paused && !v.seeking && v.readyState >= 2 && v.currentTime < 0.2));
  const atStart = Number(await slider.getAttribute("aria-valuenow")) === 0 && await button("Back 5 seconds").isDisabled();
  report({ ms: await now() - startStep, failed: Number(!atStart || page.url() !== link) });
}

// A playable HLS EVENT can initially report just one second of a minute
// of footage. Allow playlist updates before skipping a genuinely short file.
// Keep this wait separate from the reload and first-frame measurements.
export async function waitForResumeWindow(page) {
  const start = await page.evaluate(() => performance.now());
  const result = await page.waitForFunction((start) => {
    const enough = [...document.querySelectorAll("video")].some((v) =>
      v.currentSrc && !v.seeking && v.readyState >= 3 && v.duration > 8);
    const wait = performance.now() - start;
    if (enough || wait >= 10_000) return { wait, skipped: Number(!enough) };
  }, start, { polling: 100 });
  return result.jsonValue();
}

// Check the actual decoders. The position slider and quality selector
// can both be correct while a paused camera is waiting indefinitely.
export async function measurePausedGrid(page, position) {
  const start = await page.evaluate(() => performance.now());
  await page.getByRole("button", { name: "Grid", exact: true }).click();
  if (await page.getByLabel("Grid quality").inputValue() !== "preview") throw new Error();
  const ready = await page.waitForFunction(({ start, position }) => {
    const active = [...document.querySelectorAll(".player-focus-cell")].map((node) => node.parentElement.querySelector("video"));
    if (!active.length || !active.every((v) => v?.currentSrc && v.paused && v.readyState >= 2 &&
        !v.seeking && v.videoWidth > 0 && v.videoWidth <= 512)) return false;
    const requests = performance.getEntriesByType("resource").filter((r) => r.startTime >= start && r.name.includes("/grid-v"));
    return {
      ms: performance.now() - start, cameras: active.length,
      shift: Math.max(...active.map((v) => Math.abs(v.currentTime - position))) * 1000,
      chunks: requests.filter((r) => new URL(r.name).pathname.endsWith(".ts")).length,
      playlists: requests.filter((r) => new URL(r.name).pathname.endsWith(".m3u8")).length,
    };
  }, { start, position });
  return ready.jsonValue();
}

export async function measureSearch(page) {
  const now = () => page.evaluate(() => performance.now());
  // Search for the clock already shown on a real card. Even if another
  // day has the same time, the library must keep its first result.
  const first = page.locator(".browse-card-date").first();
  if (await first.count()) {
    const clock = (await first.innerText()).trim();
    await page.keyboard.press("/");
    const field = page.getByRole("textbox", { name: /Search loaded recordings/ });
    const start = await now();
    await field.fill(clock);
    const summary = page.locator(".browse-scope").getByText(/matches in/);
    await summary.waitFor();
    const ms = (await now()) - start;
    const match = await first.count() && (await first.innerText()).trim() === clock;
    const clearAt = await now();
    await field.press("Escape");
    await summary.waitFor({ state: "hidden" });
    return { ms, clear: (await now()) - clearAt, failed: Number(!match || Boolean(await field.inputValue())) };
  }
  return { skipped: 1 };
}

// Exercise the same keyboard path on a phone-sized library. Wait for
// React to commit the selected date before looking for an enabled card.
export async function selectPreviousDate(page, weeksBack = 0) {
  await page.getByRole("button", { name: /^Archive date,/ }).click();
  const day = page.locator('.archive-picker-month button[tabindex="0"]');
  for (let i = 0; i < (weeksBack || 1); i++) {
    const current = await day.getAttribute("aria-label");
    await day.press(weeksBack ? "ArrowUp" : "ArrowLeft");
    if (current === await day.getAttribute("aria-label")) {
      await day.press("Escape");
      return { skipped: 1 };
    }
  }
  const start = await page.evaluate(() => performance.now());
  await day.press("Enter");
  await day.waitFor({ state: "hidden" });
  await page.waitForFunction(() => document.querySelector(".browse-card-open:enabled, .browse-error") ||
    (!document.querySelector(".browse-progress") && document.querySelector(".browse-empty")));
  if (await page.locator(".browse-error").count()) throw new Error();
  if (!await page.locator(".browse-card-open:enabled").count()) return { empty: 1 };
  return { ms: await page.evaluate((since) => performance.now() - since, start) };
}

// Check the candidate on a previous date to avoid concurrent live uploads.
// The application returns only counts and the same validator used by a
// complete day. Neither the date nor either validator leaves this browser.
export async function measureRecentListing(page) {
  return page.evaluate(async () => {
    const options = { mode: "same-origin", redirect: "error", cache: "no-store" };
    const catalog = await fetch("/api/archive/RecentClips", options);
    if (!catalog.ok) throw new Error();
    const date = (await catalog.json()).dates[1];
    if (!date) return { skipped: 1 };
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date)) throw new Error();
    const check = async (order) => {
      const start = performance.now();
      const response = await fetch("/api/archive/RecentClips/" + date + "/listing?order=" + order, options);
      if (!response.ok) throw new Error();
      const { files, joined } = await response.json();
      const ms = performance.now() - start;
      const metrics = performance.getEntriesByName(response.url).at(-1)?.serverTiming ?? [];
      const field = (name) => metrics.find((row) => row.name === name);
      const calls = Number(/count=(\d+)/.exec(field("list-page")?.description)?.[1] ?? 0);
      const local = Number(/local=(\d+)/.exec(field("up-list")?.description)?.[1] ?? 0);
      const firstByte = field("up-list")?.duration ?? 0;
      return { files, joined, ms, calls, local, firstByte, tag: response.headers.get("ETag") };
    };
    const [serial, paired] = await Promise.all([check("default"), check("recent")]);
    const match = Number(Boolean(serial.tag) && serial.tag === paired.tag && serial.files === paired.files);
    return {
      serial: serial.ms, paired: paired.ms, files: serial.files, joined: paired.joined,
      serialCalls: serial.calls, pairedCalls: paired.calls, serialLocal: serial.local, pairedLocal: paired.local,
      serialFirstByte: serial.firstByte, pairedFirstByte: paired.firstByte,
      match, failed: 1 - match,
    };
  });
}

export async function measureBookmark(page, bookmark, origin, source) {
  const target = new URL(bookmark);
  const type = source + "Clips";
  if (target.origin !== origin || !target.hash.startsWith(`#/event/${type}/`)) throw new Error();
  await page.goto("about:blank");
  await page.setViewportSize({ width: 390, height: 844 });
  const check = page.waitForResponse((response) => {
    const path = new URL(response.url()).pathname;
    return path.startsWith(`/api/archive/${type}/`) || path.startsWith(`/api/events/${type}/`);
  });
  await page.goto(bookmark, { waitUntil: "domcontentloaded" });
  await page.waitForFunction(() => window.bench.frame);
  const response = await check;
  if (response.status() !== 304 && !response.ok()) throw new Error();
  const counters = await page.evaluate((type) => {
    const rows = performance.getEntriesByType("resource");
    const key = (r) => new URL(r.name).pathname;
    const requests = rows.filter((r) => key(r).startsWith(`/api/events/${type}/`));
    return {
      ms: window.bench.frame,
      catalogs: rows.filter((r) => /^\/api\/archive(?:\/\w+)?$/.test(key(r))).length,
      events: requests.length, lookup: requests[0]?.startTime ?? 0,
      player: rows.find((r) => /^\/assets\/Player-.*\.js$/.test(key(r)))?.startTime ?? 0,
      libraryEnd: rows.find((r) => /^\/assets\/index-.*\.js$/.test(key(r)))?.responseEnd ?? 0,
    };
  }, type);
  if (counters.catalogs || counters.events > 1) throw new Error();
  return { ...counters, checked: Number(new URL(response.url()).pathname.startsWith("/api/archive/")), status: response.status() };
}

// The main visit opens a player immediately and can interrupt image loads.
// Give each phone visit its own empty browser cache and keep the server warm.
export async function measurePreviews(browser, origin, address, observe, mode) {
  const context = await browser.newContext({
    viewport: { width: 390, height: 844 }, locale: "en-US", serviceWorkers: "block", acceptDownloads: false,
  });
  try {
    const page = await context.newPage();
    let exceptions = 0;
    page.on("pageerror", () => { exceptions++; });
    await page.addInitScript(observe);
    if (mode === "native") {
      // Exercise the app's fallback to loading="lazy" on the same data.
      await page.addInitScript(() => { window.IntersectionObserver = undefined; });
    }
    const response = await page.goto(origin + "/", { waitUntil: "domcontentloaded" });
    if (!response?.ok() || new URL(page.url()).origin !== origin || (await response.serverAddr())?.ipAddress !== address) throw new Error();
    await page.locator(".browse-card-open").first().waitFor();
    await page.locator(".browse-progress").waitFor({ state: "hidden", timeout: 150_000 });
    // Wait for off-screen requests too. Network idle isn't included in the
    // card and preview marks, which come from DOM events during navigation.
    await page.waitForLoadState("networkidle");
    return await page.evaluate((exceptions) => {
      const top = document.querySelector(".browse-content").getBoundingClientRect().top;
      const visible = [...document.querySelectorAll(".browse-card-img")].filter((img) => {
        const rect = img.getBoundingClientRect();
        return rect.top < innerHeight && rect.bottom > top;
      });
      const requests = performance.getEntriesByType("resource").filter((entry) =>
        new URL(entry.name).pathname.endsWith("/thumbnail"));
      return {
        card: window.bench.card, preview: window.bench.preview ?? 0,
        cards: document.querySelectorAll(".browse-card-open").length,
        visible: visible.length, ready: visible.filter((image) => image.complete && image.naturalWidth).length,
        transfers: requests.filter((entry) => entry.transferSize > 0).length,
        bytes: requests.reduce((sum, entry) => sum + entry.transferSize, 0),
        errors: exceptions + document.querySelectorAll(".browse-error, .browse-card-preview-retry").length,
      };
    }, exceptions);
  } finally {
    await context.close();
  }
}

function observeBoundary() {
  const video = [...document.querySelectorAll("video")].find((v) => v.currentSrc && v.paused && v.readyState >= 3);
  const stats = window.transition = { start: performance.now(), before: 0, after: 0, longest: 0, gap: 0, waiting: 0 };
  let last;
  function frame(_, { presentationTime, mediaTime }) {
    const next = document.querySelector(".player-segment")?.textContent.startsWith("2/") && mediaTime < 5;
    if (!video.paused) {
      if (next && !stats.after && last !== undefined) stats.gap = presentationTime - last;
      if (last !== undefined) stats.longest = Math.max(stats.longest, presentationTime - last);
      last = presentationTime;
      if (next) stats.after++;
      else stats.before++;
    }
    if (stats.after < 20) video.requestVideoFrameCallback(frame);
  }
  video.addEventListener("waiting", () => { stats.waiting++; });
  video.requestVideoFrameCallback(frame);
}
