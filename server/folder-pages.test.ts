import { describe, expect, it, vi } from "vitest";
import type { DriveEntry, DriveList, DriveListPageOptions } from "./gdrive-lite";
import { recentPages } from "./folder-pages";

function fixture(count = 74, size = 10) {
  const files = Array.from({ length: count }, (_, i) => ({
    id: "camera-" + i, name: String(i).padStart(4, "0") + "-front.mp4", mimeType: "video/mp4",
  }));
  function read({ pageToken, orderBy }: DriveListPageOptions): DriveList {
    const down = orderBy === "name desc";
    const label = down ? "newer" : "older";
    const first = pageToken ? Number(pageToken.split("-").at(-1)) : 0;
    if (pageToken) expect(pageToken).toBe(label + "-" + first);
    const next = first + size;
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
    for await (const page of recentPages(calls, size, (n) => { merged = n; })) {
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
