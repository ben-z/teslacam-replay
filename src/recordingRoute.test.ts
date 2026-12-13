import { afterEach, describe, expect, it, vi } from "vitest";
import { loadPlayer } from "./recordingRoute";

vi.mock("./components/Player", () => ({ Player: vi.fn() }));

afterEach(() => vi.unstubAllGlobals());

describe("player downloads", () => {
  it("leaves the engine out when only native playback can work", async () => {
    const { Player, engine } = await loadPlayer();
    expect(Player).toBeTypeOf("function");
    expect(engine).toBeUndefined();
  });

  it.each(["MediaSource", "ManagedMediaSource", "WebKitMediaSource"])("shares the engine with %s", async (api) => {
    vi.stubGlobal(api, class {});
    const [early, opened] = await Promise.all([loadPlayer(), loadPlayer()]);
    expect(early.engine).toBeTypeOf("function");
    expect(early.engine).toBe(opened.engine);
    expect(early.engine?.isSupported).toBeTypeOf("function");
  });
});
