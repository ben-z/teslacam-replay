import { afterAll, afterEach, describe, expect, it, vi } from "vitest";
import { rm } from "node:fs/promises";
import { GDriveLiteClient, type DriveEntry } from "./gdrive-lite";
import { RecentArchive } from "./recent-archive";
import { captureTimeFromFilename, timingMp4, timingRangeResponse } from "./test-mp4";

const { testCache } = vi.hoisted(() => ({ testCache: `/tmp/teslacam-recent-time-test-${process.pid}-${Math.random().toString(16).slice(2)}` }));
vi.mock("./paths.js", () => ({ CACHE_DIR: testCache }));

const FOLDER_MIME = "application/vnd.google-apps.folder";

function setup(paths: Record<string, boolean>, listedFiles: Record<string, string[]>, failures: Record<string, number>) {
  const videos = new Map<string, Buffer>();
  for (const [name, folder] of Object.entries(paths)) {
    if (!folder && /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}/.test(name.split("/").at(-1)!)) {
      const filename = name.split("/").at(-1)!;
      const timestamp = Date.parse(filename.slice(0, 19).replace("_", "T").replace(/-(\d{2})-(\d{2})$/, ":$1:$2") + "Z");
      videos.set(name, timingMp4(Number.isFinite(timestamp) ? timestamp : Date.UTC(2026, 9, 21)));
    }
  }
  const entries = new Map(Object.entries(paths).map(([name, folder]) => [name, {
    id: name,
    name: name.split("/").at(-1)!,
    mimeType: folder ? FOLDER_MIME : "video/mp4",
    size: folder ? undefined : String(videos.get(name)?.length ?? 1234),
    modifiedTime: "2026-11-03T00:00:00Z",
    hasThumbnail: false,
  } satisfies DriveEntry]));
  const requests: URL[] = [];
  vi.stubGlobal("fetch", vi.fn(async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(input instanceof Request ? input.url : input);
    requests.push(url);
    if (url.pathname.startsWith("/file/")) {
      const name = decodeURIComponent(url.pathname.split("/")[2]);
      const bytes = videos.get(name);
      if (!bytes) throw new Error(`Missing video timing fixture: ${name}`);
      return timingRangeResponse(bytes, input, init);
    }
    if (url.pathname === "/api/resolve") {
      const name = url.searchParams.get("path")!.replace(/^\//, "");
      if (failures[name]) return new Response("Provider failure", { status: failures[name] });
      const file = entries.get(name);
      return file ? Response.json({ file }) : new Response("Not found", { status: 404 });
    }
    if (url.pathname === "/api/list") {
      const folderId = url.searchParams.get("folderId")!;
      if (failures[folderId]) return new Response("Provider failure", { status: failures[folderId] });
      if (!(folderId in listedFiles)) throw new Error(`Unexpected folder listing: ${folderId}`);
      return Response.json({ folderId, files: listedFiles[folderId].map((name) => entries.get(name)!) });
    }
    throw new Error(`Unexpected provider request: ${url}`);
  }));
  const drive = new GDriveLiteClient({ baseUrl: "http://drive.test" });
  return { archive: new RecentArchive(drive), requests };
}

afterEach(() => vi.unstubAllGlobals());
afterAll(async () => { await rm(testCache, { recursive: true, force: true }); });

describe("Recent recording bookmarks", () => {
  it("shares one complete scan for a day and a concurrent bookmark, then refetches the listing", async () => {
    const folder = "RecentClips/2026-10-21";
    const id = "2026-10-21_12-00-00";
    const names = ["back", "front", "left_repeater"].map((camera) => `${folder}/${id}-${camera}.mp4`);
    const { archive, requests } = setup({ [folder]: true, ...Object.fromEntries(names.map((name) => [name, false])) }, { [folder]: names }, {});
    const [day, bookmark] = await Promise.all([archive.day("2026-10-21"), archive.findEvent(id)]);
    expect(day[0]).toEqual(bookmark);
    expect(requests.filter((url) => url.pathname === "/api/list")).toHaveLength(1);
    const headers = requests.filter((url) => url.pathname.startsWith("/file/"));
    expect(headers).toHaveLength(2);
    expect(headers.every((url) => url.pathname.endsWith("-front.mp4"))).toBe(true);
    await archive.day("2026-10-21");
    expect(requests.filter((url) => url.pathname === "/api/list")).toHaveLength(2);
    expect(requests.filter((url) => url.pathname.startsWith("/file/"))).toHaveLength(2);
  });

  it("restores the complete dated session from a middle-segment bookmark", async () => {
    const date = "RecentClips/2026-10-21";
    const timestamps = ["2026-10-21_20-34-58", "2026-10-21_20-35-58", "2026-10-21_20-36-58"];
    const names = timestamps.map((timestamp) => `${date}/${timestamp}-front.mp4`);
    const { archive, requests } = setup({ [date]: true, ...Object.fromEntries(names.map((name) => [name, false])) }, { [date]: names }, {});
    const event = await archive.findEvent(timestamps[1]);
    expect(event!.clips.map((clip) => clip.timestamp)).toEqual(timestamps);
    expect(event!.clips[0].sourceByCamera!.front.id).toBe(names[0]);
    expect(requests.filter((url) => url.pathname === "/api/list")).toHaveLength(1);
    expect(requests.filter((url) => url.pathname === "/api/resolve")).toHaveLength(1);
    expect(event!.clips.map((clip) => clip.captureTimeMs)).toEqual(timestamps.map(captureTimeFromFilename));
    expect(requests.filter((url) => url.pathname.startsWith("/file/")).length).toBeGreaterThan(0);
  });

  it("surfaces a provider failure rather than reporting missing footage", async () => {
    const date = "RecentClips/2026-10-21";
    const { archive } = setup({ [date]: true }, {}, { [date]: 503 });
    await expect(archive.findEvent("2026-10-21_12-00-00")).rejects.toThrow("503");
  });

  it("returns not-found when the date folder is missing without probing old layouts", async () => {
    const { archive, requests } = setup({}, {}, {});
    await expect(archive.findEvent("2026-09-30_12-00-00")).resolves.toBeNull();
    expect(requests).toHaveLength(1);
    expect(requests[0].searchParams.get("path")).toBe("/RecentClips/2026-09-30");
  });

  it("resolves a video directly from the canonical date path", async () => {
    const segment = "2026-09-30_12-00-00";
    const name = `RecentClips/2026-09-30/${segment}-back.mp4`;
    const { archive, requests } = setup({ [name]: false }, {}, {});
    await expect(archive.findClipSource(segment, "back")).resolves.toMatchObject({ id: name });
    expect(requests).toHaveLength(1);
  });

  it("propagates an ambiguous exact-path lookup without choosing another source", async () => {
    const segment = "2026-09-30_12-00-00";
    const name = `RecentClips/2026-09-30/${segment}-front.mp4`;
    const { archive, requests } = setup({}, {}, { [name]: 409 });
    await expect(archive.findClipSource(segment, "front")).rejects.toThrow("409");
    expect(requests.map((url) => url.searchParams.get("path"))).toEqual(["/" + name, "/RecentClips/2026-09-30"]);
  });

  it.each([
    ["2026-10-20_12-00-00-front.mp4", "wrong date folder"],
    ["2026-10-21_25-00-00-front.mp4", "Invalid recording timestamp"],
    ["partial.mp4", "Unsupported RecentClips file"],
  ])("rejects invalid dated content: %s", async (filename, message) => {
    const date = "RecentClips/2026-10-21";
    const name = `${date}/${filename}`;
    const { archive } = setup({ [date]: true, [name]: false }, { [date]: [name] }, {});
    await expect(archive.findEvent("2026-10-21_12-00-00")).rejects.toThrow(message);
  });
});
