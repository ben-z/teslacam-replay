import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdir, mkdtemp, open, readFile, rm, symlink, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { HlsCache } from "./hls-cache.js";

let root: string;
const chunk = "chunk_0123456789abcdef_000.ts";
const stamp = "2026-10-21_20-00-00";

beforeEach(async () => { root = await mkdtemp(path.join(tmpdir(), "replay-cache-")); });
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function output(camera: string) {
  const dir = path.join(root, "SavedClips", stamp, stamp, camera);
  await mkdir(dir, { recursive: true });
  await writeFile(path.join(dir, "stream.m3u8"), "#EXTM3U");
  await writeFile(path.join(dir, chunk), "video");
  await writeFile(path.join(dir, "source.json"), JSON.stringify({
    sourceHash: "0123456789abcdef", chunks: [{ name: chunk, size: 5 }],
  }));
  return dir;
}

describe("HLS disk budget", () => {
  it("evicts least recently viewed output and permits an immediate rewrite without racing removal", async () => {
    const cache = new HlsCache(10);
    const first = await output("front");
    const second = await output("back");
    const third = await output("left_repeater");
    cache.complete(first, 5);
    cache.complete(second, 5);
    cache.touch(first);
    const alreadyOpen = await open(path.join(second, chunk));
    try {
      cache.complete(third, 5);
      await cache.checkout(second);
      await expect(readFile(path.join(second, chunk))).rejects.toMatchObject({ code: "ENOENT" });
      expect(await alreadyOpen.readFile("utf-8")).toBe("video");
      expect(await readFile(path.join(first, chunk), "utf-8")).toBe("video");
      expect(await readFile(path.join(third, chunk), "utf-8")).toBe("video");
      await output("back");
      expect(await readFile(path.join(second, chunk), "utf-8")).toBe("video");
    } finally {
      await alreadyOpen.close();
    }
  });

  it("keeps checked-out outputs out of eviction and counts replacements only once", async () => {
    const cache = new HlsCache(10);
    const first = await output("front");
    const second = await output("back");
    cache.complete(first, 5);
    await cache.checkout(first);
    cache.complete(second, 5);
    cache.complete(second, 5);
    cache.complete(await output("left_repeater"), 5);
    await cache.checkout(second);
    expect(await readFile(path.join(second, chunk), "utf-8")).toBe("video");
    expect(await readFile(path.join(first, chunk), "utf-8")).toBe("video");
  });

  it("recovers a restart budget without removing unrelated files or following directory links", async () => {
    const cache = new HlsCache(5);
    const first = await output("front");
    await utimes(path.join(first, "source.json"), 1, 1);
    await writeFile(path.join(first, "notes.txt"), "keep");
    const latest = await output("back");
    const unrelated = await output("unknown");
    await symlink(unrelated, path.join(first, "..", "left_repeater"));
    const partial = await output("right_repeater");
    await writeFile(path.join(partial, "source.json"), "{");
    await cache.restore(root);
    await cache.checkout(first);
    await expect(readFile(path.join(first, chunk))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(first, "notes.txt"), "utf8")).toBe("keep");
    for (const dir of [latest, partial, unrelated]) expect(await readFile(path.join(dir, chunk), "utf8")).toBe("video");
  });

  it("does not evict a camera being prepared during a background restore", async () => {
    const cache = new HlsCache(5);
    const first = await output("front");
    const second = await output("back");
    const restoring = cache.restore(root);
    await cache.checkout(first);
    await restoring;
    cache.complete(await output("left_repeater"), 5);
    await cache.checkout(second);
    await expect(readFile(path.join(second, chunk))).rejects.toMatchObject({ code: "ENOENT" });
    expect(await readFile(path.join(first, chunk), "utf-8")).toBe("video");
  });
});
