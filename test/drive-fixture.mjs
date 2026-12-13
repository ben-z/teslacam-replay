import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { once } from "node:events";
import { setTimeout as delay } from "node:timers/promises";

// Exercise the real Drive client, MP4 clock reader and FFmpeg paths without
// needing Drive credentials or shipping recordings with the test.
export async function startDrive(directory, { minutes = 0, latency = 0, previews = 0, videoSize = "320x180", telemetry = false, bFrames = false } = {}) {
  const movie = join(directory, "test.mp4");
  async function encode(output, fps, reorder) {
    execFileSync("ffmpeg", [
      "-loglevel", "error", "-f", "lavfi", "-i", `testsrc2=size=${videoSize}:rate=${fps}`,
      "-f", "lavfi", "-i", "anullsrc=cl=stereo:r=44100", "-t", "30",
      "-c:v", "libx264", "-preset", "veryfast", "-threads", "2", "-bf", String(reorder),
      "-g", String(fps), "-c:a", "aac", "-metadata", "creation_time=2026-11-15T10:00:00Z", output,
    ]);
    const bytes = await readFile(output);
    const header = bytes.indexOf("mvhd");
    assert(header > 0 && bytes[header + 4] === 0, "expected an MP4 version 0 movie header");
    return bytes;
  }
  const video = await encode(movie, 12, 0);
  // With B-frames, audio can start before the first picture of the fragment.
  const reordered = bFrames ? await encode(join(directory, "reordered.mp4"), 15, 3) : video;
  let recorded;
  if (telemetry) {
    // FFmpeg adds an unregistered H.264 message at each keyframe. Its UUID
    // is the Tesla marker. H and the terminating zero encode brake=false.
    const output = join(directory, "with-driving-data.mp4");
    execFileSync("ffmpeg", ["-loglevel", "error", "-i", movie, "-c", "copy",
      "-bsf:v", "h264_metadata=sei_user_data=42424242-4242-4242-4242-424242424269+H", output]);
    recorded = await readFile(output);
  }
  const byPath = new Map();
  const children = new Map();
  const files = new Map();

  function add(path, body, created) {
    const name = path.split("/").at(-1);
    const parent = path.split("/").slice(0, -1).join("/");
    const id = String(byPath.size + 1);
    const file = { name, id, modifiedTime: "2026-11-16T00:00:00Z" };
    if (body) {
      Object.assign(file, {
        url: "/file/" + id, mimeType: name.endsWith(".mp4") ? "video/mp4" : name === "thumb.png" ? "image/png" : "application/json",
        size: String(body.length), hasThumbnail: false,
      });
      files.set(file.url, { file, body, created });
    } else {
      file.mimeType = "application/vnd.google-apps.folder";
      children.set(id, []);
    }
    if (path) children.get(byPath.get(parent).id).push(file);
    byPath.set(path, file);
  }
  for (const path of ["", "SavedClips", "RecentClips", "SentryClips"]) add(path);
  const cameras = ["front", "back", "left_repeater", "right_repeater", "left_pillar", "right_pillar"];
  for (const date of ["2026-11-15", "2026-10-01", "2026-07-01"]) {
    const folder = "SavedClips/" + date + "_10-00-00";
    add(folder);
    add(folder + "/event.json", Buffer.from(JSON.stringify({
      city: date === "2026-07-01" ? "Oakland" : "San Jose",
      reason: "user_interaction_dashcam_honk", timestamp: date + "T10:00:15",
    })));
    for (const second of ["00", "30"]) {
      const time = Date.parse(date + "T10:00:" + second + "Z");
      const source = date === "2026-07-01" && second === "00" ? reordered : video;
      for (const angle of cameras) add(folder + "/" + date + "_10-00-" + second + "-" + angle + ".mp4", source, time);
    }
  }

  if (previews) {
    const pixel = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
    add("SavedClips/2026-07-01_10-00-00/thumb.png", pixel);
    for (let minute = 0; minute < previews; minute++) {
      const folder = "SavedClips/2026-10-01_09-" + String(minute).padStart(2, "0") + "-00";
      add(folder);
      add(folder + "/thumb.png", pixel);
    }
  }
  if (minutes) {
    const folder = "RecentClips/2026-11-15";
    add(folder);
    for (let i = 0; i < minutes; i++) {
      const time = Date.UTC(2026, 10, 15, 0, i);
      const stamp = new Date(time).toISOString().slice(0, 19).replace("T", "_").replaceAll(":", "-");
      for (const angle of cameras) {
        const source = i === 0 && angle === "front" && recorded ? recorded : video;
        add(folder + "/" + stamp + "-" + angle + ".mp4", source, time);
      }
    }
  }

  const headers = new Map([video, reordered, recorded].filter(Boolean).map(body => [body, body.indexOf("mvhd") + 8]));
  const server = createServer(async (request, response) => {
    if (latency) await delay(latency);
    const { pathname, searchParams } = new URL(request.url, "http://localhost");
    const json = (data) => response.writeHead(200, { "Content-Type": "application/json" }).end(JSON.stringify(data));
    if (pathname === "/healthz") return json({ status: "ok" });
    if (pathname === "/api/list") {
      const folderId = searchParams.get("folderId") || byPath.get("").id;
      if (children.has(folderId)) {
        const offset = Number(searchParams.get("pageToken"));
        const limit = Number(searchParams.get("limit")) || 1000;
        const order = searchParams.get("orderBy");
        let list = children.get(folderId);
        if (order === "name" || order === "name desc") {
          list = [...list].sort((a, b) => a.name.localeCompare(b.name));
          if (order === "name desc") list.reverse();
        }
        const nextPageToken = offset + limit < list.length ? String(offset + limit) : undefined;
        return json({ folderId, files: list.slice(offset, offset + limit), nextPageToken });
      }
    }
    if (pathname === "/api/resolve") {
      const file = byPath.get(searchParams.get("path").slice(1));
      if (file) return json({ file });
    }
    const entry = files.get(pathname);
    if (!entry) return response.writeHead(404).end();
    const { body, file } = entry;
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
    const start = Number(range?.[1] || 0);
    const end = Math.min(Number(range?.[2] || body.length - 1), body.length - 1);
    if (start > end) return response.writeHead(416).end();
    if (range) response.setHeader("Content-Range", "bytes " + start + "-" + end + "/" + body.length);
    // Reuse the encoded movies across angles and clips. Only the four creation
    // time bytes vary, even when a range intersects part of that field.
    let bytes = body.subarray(start, end + 1);
    const position = headers.get(body);
    if (entry.created && start < position + 4 && end >= position) {
      bytes = Buffer.from(bytes);
      const clock = Buffer.alloc(4);
      clock.writeUInt32BE(entry.created / 1000 + 2082844800);
      clock.copy(bytes, Math.max(0, position - start), Math.max(0, start - position));
    }
    response.writeHead(range ? 206 : 200, {
      "Content-Type": file.mimeType, "Content-Length": end - start + 1, "Accept-Ranges": "bytes",
    }).end(bytes);
  });
  // Replace one generated movie in place, just as a refresh can keep
  // the Drive ID and file size but receive a new capture time.
  server.replaceClock = (path, created) => {
    const file = byPath.get(path);
    const entry = files.get(file?.url);
    assert(entry?.created && created !== entry.created);
    file.modifiedTime = new Date(created).toISOString();
    entry.created = created;
  };
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server;
}

// Both checks bind only to loopback and ignore local credentials.
export async function startReplay(cache, drive) {
  for (const key of ["APP_ORIGIN", "CLOCK_HANDOFF_ORIGIN", "BASIC_AUTH_USER", "BASIC_AUTH_PASSWORD", "GDRIVE_USER", "GDRIVE_PASS", "HLS_BITRATE", "HLS_WIDTH"]) {
    delete process.env[key];
  }
  Object.assign(process.env, {
    CACHE_DIR: cache, GDRIVE_BASE_URL: "http://127.0.0.1:" + drive.address().port,
    SERVE_FRONTEND: "true", PORT: "0", BIND_HOST: "127.0.0.1",
  });
  const { server } = await import("../server/index.ts");
  if (!server.listening) await once(server, "listening");
  return server;
}
