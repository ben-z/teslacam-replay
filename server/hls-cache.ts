import { lstat, readdir, readFile, rmdir, unlink } from "node:fs/promises";
import path from "node:path";
import { ALL_CAMERAS } from "../src/types.js";

const stamp = /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}$/;
const layers = [/^(SavedClips|SentryClips|RecentClips)$/, stamp, stamp, new RegExp("^(" + ALL_CAMERAS.join("|") + ")$")];
const chunkName = /^chunk_[0-9a-f]{16}_\d{3,}\.ts$/;

function hasCode(error: unknown, code: string): boolean {
  return error instanceof Error && "code" in error && error.code === code;
}

async function* cameraDirs(dir: string, depth = 0): AsyncGenerator<string> {
  if (depth === layers.length) {
    yield dir;
    return;
  }
  try {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isDirectory() && layers[depth].test(entry.name)) {
        yield* cameraDirs(path.join(dir, entry.name), depth + 1);
      }
    }
  } catch (error) {
    if (!hasCode(error, "ENOENT")) throw error;
  }
}

async function removeOutput(dir: string) {
  // Never recursively remove a directory discovered during a restart.
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    if (entry.isFile() && (entry.name === "source.json" || entry.name === "stream.m3u8" || chunkName.test(entry.name))) {
      await unlink(path.join(dir, entry.name));
    }
  }
  try {
    await rmdir(dir);
  } catch (error) {
    if (!hasCode(error, "ENOTEMPTY")) throw error;
  }
}

/** LRU of completed, regenerable camera outputs. A directory is checked out
 * while being validated or written. A new writer waits for any prior deletion
 * of the same path, including when a client immediately reopens an old clip. */
export class HlsCache {
  private entries = new Map<string, number>();
  private removals = new Map<string, Promise<void>>();
  private reclaim = Promise.resolve();
  private inUseDuringRestore?: Set<string>;
  private bytes = 0;

  constructor(private readonly budget: number) {}

  // Rebuild the in-memory budget from receipts in the background. Receipts
  // only inform eviction; playback still verifies the actual manifest and chunks.
  async restore(root: string): Promise<void> {
    const touched = this.inUseDuringRestore = new Set<string>();
    const existing: { dir: string; size: number; time: number }[] = [];
    try {
      for await (const dir of cameraDirs(root)) {
        if (touched.has(dir)) continue;
        const receipt = path.join(dir, "source.json");
        try {
          const stats = await lstat(receipt);
          if (!stats.isFile() || stats.size > 1024 * 1024) continue;
          const source = JSON.parse(await readFile(receipt, "utf8"));
          if (!Array.isArray(source?.chunks) || !source.chunks.length) continue;
          let size = 0;
          for (const chunk of source.chunks) {
            if (!chunkName.test(chunk?.name) || !Number.isSafeInteger(chunk.size) || chunk.size <= 0) {
              size = 0;
              break;
            }
            size += chunk.size;
          }
          if (size > 0) existing.push({ dir, size, time: stats.mtimeMs });
        } catch (error) {
          if (!hasCode(error, "ENOENT") && !(error instanceof SyntaxError)) throw error;
        }
      }
      const recent = this.entries;
      this.entries = new Map();
      for (const { dir, size } of existing.sort((a, b) => a.time - b.time)) {
        if (touched.has(dir)) continue;
        this.entries.set(dir, size);
        this.bytes += size;
      }
      for (const [dir, size] of recent) this.entries.set(dir, size);
      this.trim();
    } finally {
      this.inUseDuringRestore = undefined;
    }
  }

  async checkout(dir: string): Promise<void> {
    this.inUseDuringRestore?.add(dir);
    this.bytes -= this.entries.get(dir) ?? 0;
    this.entries.delete(dir);
    await this.removals.get(dir);
  }

  touch(dir: string) {
    const bytes = this.entries.get(dir);
    if (!bytes) return;
    this.entries.delete(dir);
    this.entries.set(dir, bytes);
  }

  complete(dir: string, size: number) {
    this.inUseDuringRestore?.add(dir);
    this.bytes += size - (this.entries.get(dir) ?? 0);
    this.entries.delete(dir);
    this.entries.set(dir, size);
    this.trim();
  }

  private trim() {
    // Keep the newest output playable even if it exceeds a tiny custom budget.
    while (this.bytes > this.budget && this.entries.size > 1) {
      const [dir, size] = this.entries.entries().next().value!;
      this.entries.delete(dir);
      this.bytes -= size;
      // Reclaim in sequence so restoring an oversized directory does not
      // flood the filesystem with simultaneous directory reads and unlinks.
      const removal = this.reclaim = this.reclaim.then(() => removeOutput(dir)).catch((error: unknown) => {
        if (!hasCode(error, "ENOENT")) console.warn("Could not reclaim HLS cache space");
      }).finally(() => this.removals.delete(dir));
      this.removals.set(dir, removal);
    }
  }
}
