import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";

// Simulate a deployment between requests without building another viewer.
// The retired entry can still run in an old tab, but its player has gone.
export async function checkViewerUpdate(browser, origin) {
  const latest = await readFile("dist/index.html", "utf8");
  const script = latest.match(/\.\/assets\/index-[\w-]+\.js/)[0];
  const old = latest.replace(script, "./assets/index-retired.js");
  const entry = await readFile("dist/" + script);
  for (const scenario of ["startup", "player", "unchanged", "back", "loop"]) {
    const tab = await browser.newPage({ viewport: { width: 390, height: 844 } });
    tab.setDefaultTimeout(10_000);
    let visits = 0, checks = 0, release;
    const held = new Promise(resolve => { release = resolve; });
    try {
      await tab.route(origin + "/", async route => {
        if (route.request().isNavigationRequest()) {
          visits++;
          const retired = visits === 1 || (scenario === "loop" && visits === 2);
          return route.fulfill({ contentType: "text/html", body: retired ? old : latest });
        }
        checks++;
        if (scenario === "back") await held;
        return route.fulfill({ contentType: "text/html", body: scenario === "unchanged" ? old : latest });
      });
      await tab.route("**/assets/index-retired.js", route => (scenario === "startup" || scenario === "loop")
        ? route.fulfill({ status: 404 }) : route.fulfill({ contentType: "text/javascript", body: entry }));
      await tab.route("**/assets/Player-*.js", route => visits === 1 ? route.fulfill({ status: 404 }) : route.continue());

      if (scenario === "loop") {
        // During a rolling update the next request can still reach an old pod.
        const failedAgain = tab.waitForRequest(request => visits === 2 && request.url().endsWith("index-retired.js"));
        await tab.goto(origin, { waitUntil: "commit" });
        await failedAgain;
        const manual = tab.getByRole("link", { name: "Reload viewer" });
        await manual.waitFor();
        assert.equal(checks, 1, "No automatic reload loop");
        assert.equal(visits, 2);
        await manual.click();
        await tab.getByRole("button", { name: /^Open Saved recording/ }).first().waitFor();
        assert.equal(visits, 3, "Manual reload still works");
        continue;
      }
      if (scenario === "startup") {
        const address = origin + "/#/event/SavedClips/2026-11-15_10-00-00";
        await tab.addInitScript(() => {
          if (!history.state) history.replaceState({
            recording: location.hash, captureTimeMs: Date.parse("2026-11-15T10:00:05Z")
          }, "");
        });
        await tab.goto(address, { waitUntil: "commit" });
        await tab.waitForFunction(() => {
          const video = document.querySelector("video");
          return video?.paused && video.readyState >= 2 && !video.seeking && Math.abs(video.currentTime - 5) < 0.2;
        });
        assert.equal(tab.url(), address);
      } else {
        // Firefox can fail a module request before emitting a response.
        // Wait for the actual import error in every engine.
        await tab.addInitScript(() => {
          window.addEventListener("vite:preloadError", () => { window.playerImportFailed = true; });
        });
        await tab.goto(origin);
        const card = tab.getByRole("button", { name: /^Open Saved recording/ }).first();
        await card.waitFor();
        await tab.getByRole("button", { name: "Saved", exact: true }).click();
        await tab.waitForFunction(() => window.playerImportFailed);
        assert.equal(checks, 0, "Preparing code must not navigate away from the library");

        const checking = tab.waitForRequest(request => request.url() === origin + "/" && !request.isNavigationRequest());
        await card.click();
        await checking;
        if (scenario === "player") {
          await tab.waitForFunction(() => document.querySelector("video")?.readyState >= 2);
          assert.match(tab.url(), /#\/event\/SavedClips\//);
        } else {
          await tab.getByText(/The player couldn’t load/).waitFor();
          assert.equal(await tab.getByRole("button", { name: "Retry recording" }).count(), 0);
          if (scenario === "back") {
            await tab.getByRole("button", { name: "Back to recordings" }).click();
            await card.waitFor();
            release();
          }
          // A late response must not follow someone back to the library.
          await tab.waitForLoadState("networkidle");
          if (scenario === "back") await card.waitFor();
          else await tab.getByRole("button", { name: "Reload app" }).waitFor();
        }
      }
      assert.equal(visits, ["player", "startup"].includes(scenario) ? 2 : 1, scenario);
      assert.equal(checks, 1, scenario);
    } finally {
      release();
      await tab.close();
    }
  }
}
