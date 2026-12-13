import { describe, it, expect } from "vitest";
import { recordingWallTimeMs } from "../src/playback";
import {
  scanEventFolder,
  scanRecentClips,
  getClipSource,
  getEventThumbnail,
  type TeslacamDrive,
} from "./scan";
import {
  GDriveLiteClient,
  type DriveEntry,
  type DriveFileSource,
  type DriveFolderRef,
  type DriveList,
} from "./gdrive-lite";

type MockFiles = Record<string, string | null>;

const FOLDER_MIME = "application/vnd.google-apps.folder";

function createMockDrive(files: MockFiles): TeslacamDrive & {
  entry: (path: string, isFolder?: boolean) => DriveEntry;
  listCalls: string[];
  thumbnails: Map<string, { thumbnailVersion: string; thumbnailUrl: string }>;
} {
  const listCalls: string[] = [];
  const thumbnails = new Map<string, { thumbnailVersion: string; thumbnailUrl: string }>();
  const client = new GDriveLiteClient({ baseUrl: "http://gdrive.test" });

  function entry(path: string, isFolder = false): DriveEntry {
    const name = path.split("/").pop() || "";
    return {
      id: path || "root",
      name,
      mimeType: isFolder ? FOLDER_MIME : mimeTypeFor(name),
      size: isFolder ? undefined : String(files[path]?.length ?? 0),
      url: isFolder ? undefined : `/file/${encodeURIComponent(path)}/${encodeURIComponent(name)}`,
      hasThumbnail: thumbnails.has(path),
      ...thumbnails.get(path),
    };
  }

  function listPath(dirPath: string): DriveList {
    listCalls.push(dirPath);
    const prefix = dirPath ? `${dirPath}/` : "";
    const entries = new Set<string>();

    for (const key of Object.keys(files)) {
      if (!key.startsWith(prefix)) continue;
      const rest = key.slice(prefix.length);
      const name = rest.split("/")[0];
      if (name) entries.add(name);
    }

    if (entries.size === 0 && dirPath && !(dirPath in files)) {
      throw new Error(`ENOENT: ${dirPath}`);
    }

    return {
      folderId: dirPath || "root",
      files: Array.from(entries).map((name) => {
        const fullPath = prefix + name;
        const isFolder = files[fullPath] === null ||
          Object.keys(files).some((key) => key.startsWith(`${fullPath}/`));
        return entry(fullPath, isFolder);
      }),
    };
  }

  return {
    entry,
    listCalls,
    thumbnails,
    thumbnailSource: (file) => client.thumbnailSource(file),
    async listFolder(folder: DriveFolderRef): Promise<DriveList> {
      return listPath(folder.id === "root" ? "" : folder.id);
    },
    async captureTime(file: DriveEntry): Promise<number> {
      return recordingWallTimeMs(file.name.slice(0, 19));
    },
    async readText(file: DriveEntry): Promise<string> {
      const content = files[file.id];
      if (typeof content !== "string") throw new Error(`ENOENT: ${file.id}`);
      return content;
    },
    fileSource(file: DriveEntry): DriveFileSource {
      return {
        id: file.id,
        name: file.name,
        url: `http://gdrive.test${file.url || `/file/${encodeURIComponent(file.id)}/${encodeURIComponent(file.name)}`}`,
        mimeType: file.mimeType,
        sizeBytes: file.size ? Number(file.size) : undefined,
      };
    },
    folderRef(file: DriveEntry): DriveFolderRef {
      return { id: file.id };
    },
    isFolder(file: DriveEntry): boolean {
      return file.mimeType === FOLDER_MIME;
    },
  };
}

function mimeTypeFor(name: string): string {
  if (name.endsWith(".mp4")) return "video/mp4";
  if (name.endsWith(".png")) return "image/png";
  if (name.endsWith(".json")) return "application/json";
  return "application/octet-stream";
}

function fixture(): MockFiles {
  const files: MockFiles = {
    "SavedClips/2025-06-01_18-17-49/event.json": JSON.stringify({
      timestamp: "2025-06-01T18:17:49",
      city: "San Francisco",
      est_lat: "37.7749",
      est_lon: "-122.4194",
      reason: "user_interaction_dashcam_icon_tapped",
      camera: "front",
    }),
    "SavedClips/2025-06-01_18-17-49/thumb.png": "fake-png-data",
    "SavedClips/2025-01-01_00-00-00": null,
    "SavedClips/2026-06-14_19-05-54/event.json": JSON.stringify({
      timestamp: "2026-06-14T19:05:54",
      city: "Redwood City",
      reason: "user_interaction_dashcam_icon_tapped",
    }),
    "SavedClips/2026-06-14_19-05-54/thumb.png": "pending-video-thumb",
    "SentryClips/2025-11-08_16-41-34/event.json": JSON.stringify({
      timestamp: "2025-11-08T16:41:34",
      city: "Oakland",
      reason: "sentry_aware_object_detection",
    }),
  };

  for (const ts of [
    "2025-06-01_18-07-09",
    "2025-06-01_18-08-09",
    "2025-06-01_18-09-09",
  ]) {
    for (const cam of ["front", "back", "left_repeater", "right_repeater"]) {
      files[`SavedClips/2025-06-01_18-17-49/${ts}-${cam}.mp4`] = "";
    }
  }

  for (const cam of [
    "front",
    "back",
    "left_repeater",
    "right_repeater",
    "left_pillar",
    "right_pillar",
  ]) {
    files[`SentryClips/2025-11-08_16-41-34/2025-11-08_16-31-34-${cam}.mp4`] = "";
  }

  for (const ts of [
    "2026-02-01_10-00-00",
    "2026-02-01_10-01-00",
    "2026-02-01_10-02-00",
    "2026-02-01_10-12-00",
    "2026-02-01_10-13-00",
  ]) {
    for (const cam of ["front", "back", "left_repeater", "right_repeater"]) {
      files[`RecentClips/2026-02-01/${ts}-${cam}.mp4`] = "";
    }
  }

  return files;
}

describe("scanEventFolder", () => {
  it("parses metadata, thumbnails, clips, durations, and file sources", async () => {
    const drive = createMockDrive(fixture());
    const event = await scanEventFolder(
      drive,
      "SavedClips",
      drive.entry("SavedClips/2025-06-01_18-17-49", true)
    );

    expect(event?.city).toBe("San Francisco");
    expect(event?.lat).toBeCloseTo(37.7749);
    expect(event?.lon).toBeCloseTo(-122.4194);
    expect(event?.reason).toBe("user_interaction_dashcam_icon_tapped");
    expect(event?.timestamp).toBe("2025-06-01T18:17:49");
    expect(event?.thumbnailSource?.url).toContain("thumb.png");
    expect(event?.clips).toHaveLength(3);
    expect(event?.clips[0].cameras).toEqual([
      "front",
      "left_repeater",
      "right_repeater",
      "back",
    ]);
    expect(event?.clips.map((clip) => clip.durationSec)).toEqual([60, 60, 60]);
    expect(event?.totalDurationSec).toBe(180);
    expect(getClipSource(event!, "2025-06-01_18-07-09", "front")?.url).toContain("front.mp4");
  });

  it("returns null for an empty folder and rejects a missing folder", async () => {
    const drive = createMockDrive(fixture());

    await expect(scanEventFolder(
      drive,
      "SavedClips",
      drive.entry("SavedClips/2025-01-01_00-00-00", true)
    )).resolves.toBeNull();
    await expect(scanEventFolder(
      drive,
      "SavedClips",
      drive.entry("SavedClips/does-not-exist", true)
    )).rejects.toThrow("ENOENT: SavedClips/does-not-exist");
  });

  it.each(["null", "[]", "42", '"metadata"', "{"])("rejects malformed metadata %s", async (raw) => {
    const path = "SavedClips/2025-06-01_18-17-49";
    const drive = createMockDrive({ [`${path}/event.json`]: raw });
    await expect(scanEventFolder(drive, "SavedClips", drive.entry(path, true)))
      .rejects.toThrow(`Cannot read metadata for ${path}:`);
  });

  it.each(["timestamp", "city", "est_lat", "est_lon", "reason", "camera"])(
    "rejects a non-string %s metadata field",
    async (field) => {
      const path = "SavedClips/2025-06-01_18-17-49";
      const drive = createMockDrive({ [`${path}/event.json`]: JSON.stringify({ [field]: 17 }) });
      await expect(scanEventFolder(drive, "SavedClips", drive.entry(path, true)))
        .rejects.toThrow(`${field} must be a string`);
    },
  );

  it.each(["not-a-date", "2025-02-30T12:00:00", "2025-06-01T24:00:00"])(
    "rejects an invalid event timestamp %s",
    async (timestamp) => {
      const path = "SavedClips/2025-06-01_18-17-49";
      const drive = createMockDrive({ [`${path}/event.json`]: JSON.stringify({ timestamp }) });
      await expect(scanEventFolder(drive, "SavedClips", drive.entry(path, true)))
        .rejects.toThrow(`Invalid recording timestamp: ${timestamp}`);
    },
  );

  it.each([
    ["est_lat", "91"], ["est_lat", "-91"], ["est_lon", "181"], ["est_lon", "-181"],
    ["est_lat", "NaN"], ["est_lon", "Infinity"], ["est_lat", "37.2degrees"], ["est_lat", " "],
  ])("rejects invalid coordinate %s=%s", async (field, value) => {
    const path = "SavedClips/2025-06-01_18-17-49";
    const drive = createMockDrive({ [`${path}/event.json`]: JSON.stringify({ [field]: value }) });
    await expect(scanEventFolder(drive, "SavedClips", drive.entry(path, true)))
      .rejects.toThrow(`${field} is not a valid coordinate`);
  });

  it("keeps zero and exponential coordinates consistent with validation", async () => {
    const path = "SavedClips/2025-06-01_18-17-49";
    const drive = createMockDrive({ [`${path}/event.json`]: JSON.stringify({ est_lat: "0", est_lon: "1e1" }) });
    const event = await scanEventFolder(drive, "SavedClips", drive.entry(path, true));
    expect(event?.lat).toBe(0);
    expect(event?.lon).toBe(10);
  });

  it("propagates folder discovery failures instead of returning an empty event", async () => {
    const drive = createMockDrive(fixture());
    const error = new Error("Drive listing timed out");
    drive.listFolder = async () => { throw error; };
    await expect(scanEventFolder(drive, "SavedClips", drive.entry("SavedClips/2025-06-01_18-17-49", true)))
      .rejects.toBe(error);
  });

  it("reports metadata read failures with their recording and original cause", async () => {
    const drive = createMockDrive(fixture());
    const cause = new Error("Drive metadata read failed");
    drive.readText = async () => { throw cause; };
    await expect(scanEventFolder(drive, "SavedClips", drive.entry("SavedClips/2025-06-01_18-17-49", true)))
      .rejects.toMatchObject({ message: "Cannot read metadata for SavedClips/2025-06-01_18-17-49: Drive metadata read failed", cause });
  });

  it("does not inflate segment estimates to fill missing recording time", async () => {
    const path = "SavedClips/2025-06-01_18-17-49";
    const drive = createMockDrive(Object.fromEntries([
      "2025-06-01_18-00-00", "2025-06-01_18-00-30", "2025-06-01_18-02-30",
    ].map((timestamp) => [`${path}/${timestamp}-front.mp4`, ""])));
    const event = await scanEventFolder(drive, "SavedClips", drive.entry(path, true));
    expect(event?.clips.map((clip) => clip.durationSec)).toEqual([30, 60, 60]);
    expect(event?.totalDurationSec).toBe(150);
  });

  it("rejects an impossible date in a thumbnail-only event folder", async () => {
    const path = "SavedClips/2025-02-30_12-00-00";
    const drive = createMockDrive({ [`${path}/thumb.png`]: "thumbnail" });
    await expect(scanEventFolder(drive, "SavedClips", drive.entry(path, true)))
      .rejects.toThrow("Invalid recording timestamp");
  });

  it("rejects an invalid timestamp even when it is the only Saved segment", async () => {
    const path = "SavedClips/2025-06-01_18-17-49";
    const drive = createMockDrive({ [`${path}/2025-02-30_12-00-00-front.mp4`]: "" });
    await expect(scanEventFolder(drive, "SavedClips", drive.entry(path, true)))
      .rejects.toThrow("Invalid recording timestamp");
  });

  it("keeps metadata-only event folders visible while video files are pending", async () => {
    const drive = createMockDrive(fixture());
    const event = await scanEventFolder(
      drive,
      "SavedClips",
      drive.entry("SavedClips/2026-06-14_19-05-54", true)
    );

    expect(event?.id).toBe("2026-06-14_19-05-54");
    expect(event?.timestamp).toBe("2026-06-14T19:05:54");
    expect(event?.city).toBe("Redwood City");
    expect(event?.reason).toBe("user_interaction_dashcam_icon_tapped");
    expect(getEventThumbnail(event!)?.url).toContain("thumb.png");
    expect(event?.clips).toEqual([]);
    expect(event?.totalDurationSec).toBe(0);
    expect(event?.cameraCount).toBe(0);
  });

  it("ignores unrelated exports without breaking a Saved day or requesting their media", async () => {
    const path = "SavedClips/2025-06-01_18-17-49";
    const drive = createMockDrive({
      [path + "/2025-06-01_18-07-09-front.mp4"]: "",
      [path + "/2025-06-01_18-07-09-composite.mp4"]: "",
      [path + "/2025-06-01_18-08-09-annotated.mp4"]: "",
    });
    const event = await scanEventFolder(drive, "SavedClips", drive.entry(path, true));
    expect(event?.clips).toHaveLength(1);
    expect(event?.clips[0].cameras).toEqual(["front"]);
  });

  it("rejects duplicate camera files in Saved/Sentry event folders", async () => {
    const path = "SavedClips/2025-06-01_18-17-49";
    const filename = "2025-06-01_18-07-09-front.mp4";
    const drive = createMockDrive({ [`${path}/${filename}`]: "" });
    const first = drive.entry(`${path}/${filename}`);
    drive.listFolder = async () => ({ folderId: path, files: [first, { ...first, id: "another-file-object" }] });
    await expect(scanEventFolder(drive, "SavedClips", drive.entry(path, true)))
      .rejects.toThrow(`Duplicate recording file: ${filename}`);
  });

  it("handles six-camera Sentry events", async () => {
    const drive = createMockDrive(fixture());
    const event = await scanEventFolder(
      drive,
      "SentryClips",
      drive.entry("SentryClips/2025-11-08_16-41-34", true)
    );

    expect(event?.clips).toHaveLength(1);
    expect(event?.clips[0].cameras).toEqual([
      "front",
      "left_repeater",
      "right_repeater",
      "back",
      "left_pillar",
      "right_pillar",
    ]);
    expect(event?.cameraCount).toBe(6);
    expect(getEventThumbnail(event!)).toBeUndefined();
  });
});

describe("scanRecentClips", () => {
  it.each([
    ["rollback", ["2026-11-01_01-59-00", "2026-11-01_01-00-00", "2026-11-01_01-01-00"], "2026-11-01T08:59:00Z"],
    ["forward", ["2026-03-08_01-59-00", "2026-03-08_03-00-00", "2026-03-08_03-01-00"], "2026-03-08T09:59:00Z"],
  ])("uses capture order and complete minutes across a clock %s", async (_name, timestamps, firstCapture) => {
    const files = Object.fromEntries(timestamps.map((timestamp) => [`RecentClips/${timestamp.slice(0, 10)}/${timestamp}-front.mp4`, ""]));
    const drive = createMockDrive(files);
    drive.captureTime = async (file) => Date.parse(firstCapture) + timestamps.indexOf(file.name.slice(0, 19)) * 60_000;
    const events = await scanRecentClips(drive, Object.keys(files).reverse().map((path) => drive.entry(path)));
    expect(events).toHaveLength(1);
    expect(events[0].clips.map((clip) => clip.timestamp)).toEqual(timestamps);
    expect(events[0].clips.map((clip) => clip.durationSec)).toEqual([60, 60, 60]);
    expect(events[0].totalDurationSec).toBe(180);
  });

  it("reports missing capture metadata instead of presenting filename order as capture order", async () => {
    const path = "RecentClips/2026-11-01/2026-11-01_01-30-00-front.mp4";
    const drive = createMockDrive({ [path]: "" });
    drive.captureTime = async () => { throw new Error("MP4 has no mvhd creation time"); };
    await expect(scanRecentClips(drive, [drive.entry(path)])).rejects.toThrow("MP4 has no mvhd creation time");
  });

  it("rejects a movie creation date that cannot match the recording's local date", async () => {
    const path = "RecentClips/2026-11-01/2026-11-01_01-30-00-front.mp4";
    const drive = createMockDrive({ [path]: "" });
    drive.captureTime = async () => Date.parse("1970-01-01T01:30:00Z");
    await expect(scanRecentClips(drive, [drive.entry(path)])).rejects.toThrow("Invalid recording UTC offset: 2026-11-01_01-30-00");
  });

  it("keeps a real missing interval visible even when local clock labels overlap", async () => {
    const timestamps = ["2026-11-01_01-59-33", "2026-11-01_01-01-34"];
    const files = Object.fromEntries(timestamps.map((timestamp) => [`RecentClips/2026-11-01/${timestamp}-front.mp4`, ""]));
    const drive = createMockDrive(files);
    drive.captureTime = async (file) => Date.parse(file.name.includes("01-59-33") ? "2026-11-01T08:59:33Z" : "2026-11-01T09:01:34Z");
    const events = await scanRecentClips(drive, Object.keys(files).map((path) => drive.entry(path)));
    expect(events).toHaveLength(2);
    expect(events.flatMap((event) => event.clips.map((clip) => clip.durationSec))).toEqual([60, 60]);
  });

  it("groups a date folder using capture times without another folder listing", async () => {
    const drive = createMockDrive(fixture());
    const files = (await drive.listFolder(drive.folderRef(drive.entry("RecentClips/2026-02-01", true)))).files;
    drive.listCalls.length = 0;
    const events = await scanRecentClips({ fileSource: drive.fileSource, thumbnailSource: drive.thumbnailSource, captureTime: drive.captureTime }, files);

    expect(events.map((event) => event.id)).toEqual([
      "2026-02-01_10-00-00",
      "2026-02-01_10-12-00",
    ]);
    expect(events[0].clips).toHaveLength(3);
    expect(events[1].clips).toHaveLength(2);
    expect(events[0].clips[0].cameras).toEqual(["front", "left_repeater", "right_repeater", "back"]);
    expect(events[0].clips[0]).not.toHaveProperty("subfolder");
    expect(drive.listCalls).toEqual([]);
  });

  it("returns an empty page when no clips are present", async () => {
    const drive = createMockDrive({});
    await expect(scanRecentClips(drive, [])).resolves.toEqual([]);
  });

  it("keeps a missing minute unrecorded within a Recent driving session", async () => {
    const files = Object.fromEntries(["2026-02-01_10-00-00", "2026-02-01_10-02-00"]
      .map((timestamp) => [`RecentClips/2026-02-01/${timestamp}-front.mp4`, ""]));
    const drive = createMockDrive(files);
    const events = await scanRecentClips(drive, Object.keys(files).map((path) => drive.entry(path)));
    expect(events).toHaveLength(1);
    expect(events[0].clips.map((clip) => clip.durationSec)).toEqual([60, 60]);
    expect(events[0].totalDurationSec).toBe(120);
  });

  it("rejects an invalid timestamp even when it is the only Recent segment", async () => {
    const path = "RecentClips/2025-02-28/2025-02-30_12-00-00-front.mp4";
    const drive = createMockDrive({ [path]: "" });
    await expect(scanRecentClips(drive, [drive.entry(path)]))
      .rejects.toThrow("Invalid recording timestamp");
  });

  it("rejects duplicate camera files instead of silently choosing one Drive object", async () => {
    const path = "RecentClips/2026-02-01/2026-02-01_10-00-00-front.mp4";
    const drive = createMockDrive({ [path]: "" });
    const first = drive.entry(path);
    const second = { ...first, id: "another-file-object" };
    await expect(scanRecentClips(drive, [first, second]))
      .rejects.toThrow("Duplicate recording file: 2026-02-01_10-00-00-front.mp4");
  });
});

describe("GDriveLiteClient", () => {
  it("synthesizes file URLs from an unprefixed base URL", () => {
    const drive = new GDriveLiteClient({ baseUrl: "http://127.0.0.1:8765" });

    expect(drive.fileSource({
      id: "file-id",
      name: "clip.mp4",
      mimeType: "video/mp4",
    }).url).toBe("http://127.0.0.1:8765/file/file-id/clip.mp4");
  });

  it("keeps synthesized file URLs under the configured base path", () => {
    const drive = new GDriveLiteClient({ baseUrl: "http://127.0.0.1:8765/gdrive" });

    expect(drive.fileSource({
      id: "file-id",
      name: "clip.mp4",
      mimeType: "video/mp4",
    }).url).toBe("http://127.0.0.1:8765/gdrive/file/file-id/clip.mp4");

    expect(drive.fileSource({
      id: "file-id",
      name: "clip.mp4",
      mimeType: "video/mp4",
      url: "/gdrive/file/file-id/clip.mp4",
    }).url).toBe("http://127.0.0.1:8765/gdrive/file/file-id/clip.mp4");
  });
});
