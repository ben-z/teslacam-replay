import { describe, expect, it, vi } from "vitest";
import type { DriveEntry, DriveList, DriveListPageOptions } from "./gdrive-lite";
import { recentPages } from "./folder-pages";

function fixture(count = 74, size = 10, previousSize = 0) {
  const files = Array.from({ length: count }, (_, i) => ({
    id: "camera-" + i, name: String(i).padStart(4, "0") + "-front.mp4", mimeType: "video/mp4",
  }));
  function read({ pageToken, orderBy, limit = size }: DriveListPageOptions): DriveList {
    const down = orderBy === "name desc";
    const label = down ? "newer" : "older";
    const first = pageToken ? Number(pageToken.split("-").at(-1)) : 0;
    if (pageToken) expect(pageToken).toBe(label + "-" + first);
    const next = first + limit;
    return {
      folderId: "folder",
      files: (down ? [...files].reverse() : files).slice(first, next),
      nextPageToken: next >= files.length ? undefined : label + "-" + next,
    };
  }
  async function run(get: (options: DriveListPageOptions) => Promise<DriveList> = async (options) => read(options)) {
    const visited: DriveEntry[] = [];
    const calls = vi.fn(get);
    let merged = 0;
    for await (const page of recentPages(calls, size, (n) => { merged = n; }, previousSize)) {
      expect(page.files.length).toBeLessThanOrEqual(size);
      visited.push(...page.files);
    }
    return { calls, merged, visited };
  }
  return { files, read, run };
}

describe("overlapping listings of large Recent folders", () => {
  it("reproduces a one-way scan at every page boundary, preserving opaque tokens", async () => {
    for (let count = 0; count <= 115; count++) {
      const { files, run } = fixture(count);
      const { visited, calls } = await run();
      expect(visited).toEqual([...files].reverse());
      if (count <= 20) expect(calls.mock.calls.every(([opts]) => opts.orderBy === "name desc")).toBe(true);
    }
  });

  it("starts both ends together on a known large date without trusting the old file count", async () => {
    for (const count of [0, 2, 10, 19, 50, 74, 75, 112]) {
      const { files, run } = fixture(count, 10, 74);
      const { visited, merged, calls } = await run();
      expect(calls.mock.calls.slice(0, 2).map(([opts]) => opts.orderBy)).toEqual(["name desc", "name"]);
      expect(visited).toEqual([...files].reverse());
      if (count === 74) {
        expect(merged).toBe(34);
        expect(calls).toHaveBeenCalledTimes(8);
      }
    }
  });

  it("uses a bounded second page on a known two-page listing and checks the real overlap", async () => {
    for (const count of [0, 999, 1000, 1001, 1304, 1366, 1367, 1368, 1580, 2100]) {
      const { files, run } = fixture(count, 1000, 1304);
      const { visited, merged, calls } = await run();
      expect(visited).toEqual([...files].reverse());
      expect(calls.mock.calls[1][0]).toMatchObject({ orderBy: "name", pageSize: 368, limit: 368 });
      if (count <= 1000) expect(merged).toBe(0);
      if (count > 1000 && count <= 1366) {
        expect(calls).toHaveBeenCalledTimes(2);
        expect(merged).toBe(count - 1000);
      }
      if (count >= 1367) expect(calls.mock.calls.some(([opts]) => opts.pageToken === "newer-1000")).toBe(true);
    }
  });

  it("keeps the original cursor when a two-page catalog reuses one folder ID under a new name", async () => {
    const { files, run } = fixture(14, 10, 14);
    files[1].id = files[13].id;
    const { visited, merged, calls } = await run();
    expect(merged).toBe(0);
    expect(visited).toEqual([...files].reverse());
    expect(calls).toHaveBeenCalledTimes(3);
  });

  it("delivers new files while a slow older page is still pending", async () => {
    const { read } = fixture();
    let finish!: () => void;
    const other = new Promise<void>((resolve) => { finish = resolve; });
    const pages = recentPages(async (options) => {
      if (options.orderBy === "name") await other;
      return read(options);
    }, 10, vi.fn(), 74);
    try {
      expect((await pages.next()).value?.files[0].id).toBe("camera-73");
    } finally {
      finish();
      await pages.return();
    }
  });

  it("advances both ends concurrently and checks the full overlap", async () => {
    const { files, read, run } = fixture();
    let inflight = 0, peak = 0;
    const { visited, merged, calls } = await run(async (options) => {
      peak = Math.max(++inflight, peak);
      await Promise.resolve();
      inflight--;
      return read(options);
    });
    expect(peak).toBe(2);
    expect(merged).toBe(24);
    expect(calls).toHaveBeenCalledTimes(8);
    expect(visited).toEqual([...files].reverse());
  });

  it.each(["missing", "renamed", "replaced", "wrong folder", "ignored order", "repeated token", "unavailable", "empty"])(
    "finishes the primary listing when the second direction is %s", async (reason) => {
      const { files, read, run } = fixture();
      const { visited, merged, calls } = await run(async (options) => {
        const page = read(options);
        if (options.orderBy === "name") {
          if (reason === "unavailable") throw new Error("secondary walk failed");
          if (reason === "empty") page.files = [];
          if (reason === "wrong folder") page.folderId = "different";
          if (reason === "ignored order") page.files.reverse();
          if (reason === "repeated token") page.nextPageToken = "older-10";
          if (reason === "renamed" && !options.pageToken) page.files[1] = { ...page.files[1], id: "camera-73" };
          if (options.pageToken === "older-20") {
            if (reason === "missing") page.files.splice(5, 1);
            if (reason === "replaced") page.files[6] = { ...page.files[6], md5Checksum: "changed" };
          }
        }
        return page;
      });
      expect(merged).toBe(0);
      expect(visited).toEqual([...files].reverse());
      expect(calls.mock.calls.filter(([opts]) => opts.orderBy === "name desc")).toHaveLength(8);
    });

  it("does not drop duplicate camera names straddling the join", async () => {
    const { files, run } = fixture();
    files[23].name = files[24].name;
    const { merged, visited } = await run();
    expect(merged).toBe(0);
    expect(visited).toEqual([...files].reverse());
  });

  it("propagates a repeated primary page token even while the other direction works", async () => {
    const { run, read } = fixture();
    await expect(run(async (options) => {
      const result = read(options);
      if (options.pageToken === "newer-30") result.nextPageToken = "newer-20";
      return result;
    })).rejects.toThrow("Repeated");
  });
});
