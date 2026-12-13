import { createServer } from "node:http";
import { once } from "node:events";
import { execFileSync } from "node:child_process";
import assert from "node:assert/strict";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { brotliDecompressSync, gunzipSync } from "node:zlib";

const config = { port: 3001, requestTimeoutMs: 5_000 };
const folders = ["SavedClips", "SentryClips", "RecentClips"].map((name) => ({
  id: name, name, mimeType: "application/vnd.google-apps.folder",
}));
// Drive supplies a real H.264 file, complete with an MP4 capture clock.
// Keep the file in writable /tmp when running under the pod's restrictions.
const recording = "2026-10-22_12-00-00";
const created = "2026-10-22T12:00:00Z";
execFileSync("ffmpeg", [
  "-loglevel", "error", "-f", "lavfi", "-i", "testsrc2=size=640x360:rate=36",
  "-f", "lavfi", "-i", "sine=sample_rate=48000", "-c:a", "aac",
  "-t", "4", "-c:v", "libx264", "-preset", "veryfast", "-threads", "2", "-bf", "0", "-g", "36",
  "-metadata", "creation_time=" + created, "/tmp/smoke.mp4",
]);
const movie = await readFile("/tmp/smoke.mp4");
const eventFolder = { ...folders[0], id: "event", name: recording };
const file = {
  id: "video", name: recording + "-front.mp4", mimeType: "video/mp4", hasThumbnail: false,
  url: "/file/video", size: String(movie.length), modifiedTime: created,
};
const ranges = [];
const drive = createServer((request, response) => {
  const url = new URL(request.url, "http://localhost");
  response.setHeader("Content-Type", "application/json");
  if (url.pathname === "/healthz") response.end(JSON.stringify({ status: "ok" }));
  else if (url.pathname === "/api/resolve" && url.searchParams.get("path") === "/SavedClips") {
    response.end(JSON.stringify({ file: folders[0] }));
  } else if (url.pathname === "/api/list") {
    const folderId = url.searchParams.get("folderId") || "root";
    const files = { root: folders, SavedClips: [eventFolder], event: [file] }[folderId] ?? [];
    response.end(JSON.stringify({ folderId, files }));
  } else if (url.pathname === file.url) {
    const range = /^bytes=(\d+)-(\d*)$/.exec(request.headers.range ?? "");
    if (!range) return response.writeHead(416).end();
    const start = Number(range[1]);
    const end = Number(range[2] || movie.length - 1);
    if (start > end || end >= movie.length) return response.writeHead(416).end();
    ranges.push(request.headers.range);
    response.writeHead(206, {
      "Content-Type": file.mimeType, "Accept-Ranges": "bytes", "Content-Length": end - start + 1,
      "Content-Range": `bytes ${start}-${end}/${movie.length}`,
    }).end(movie.subarray(start, end + 1));
  } else {
    response.statusCode = 404;
    response.end(JSON.stringify({ error: `Unexpected Drive request: ${request.url}` }));
  }
});
drive.listen(0, "127.0.0.1");
await once(drive, "listening");
process.env.GDRIVE_BASE_URL = `http://127.0.0.1:${drive.address().port}`;
process.env.PORT = String(config.port);
process.env.APP_ORIGIN = `http://127.0.0.1:${config.port}`;
assert.equal(process.env.SERVE_FRONTEND, "true");
await import("/app/server/index.ts");

async function request(path, headers) {
  const response = await fetch(`${process.env.APP_ORIGIN}${path}`, {
    signal: AbortSignal.timeout(config.requestTimeoutMs),
    headers,
  });
  assert.equal(response.status, 200, `${path}: HTTP ${response.status}`);
  return response;
}
const version = await request("/api/version", { "Accept-Encoding": "br, gzip" });
assert.equal(version.headers.get("Content-Type"), "application/json");
assert.equal(version.headers.get("Content-Encoding"), null);
assert.equal((await version.json()).version, "image-smoke");
assert.equal((await (await request("/healthz")).json()).status, "ok");
const document = await request("/");
assert.equal(document.headers.get("Cache-Control"), "no-cache");
const html = await document.text();
assert.match(html, /<div id="root">/);
const assets = [...html.matchAll(/(?:src|href)="((?:\.\/|\/)assets\/[^"?#]+)"/g)].map((match) => new URL(match[1], process.env.APP_ORIGIN).pathname);
assert(assets.some((asset) => asset.endsWith(".js")), "Frontend JavaScript is absent");
assert(assets.some((asset) => asset.endsWith(".css")), "Frontend CSS is absent");
for (const asset of assets) {
  const original = await readFile(`/app/dist${asset}`);
  assert(original.length > 0, `${asset} is empty`);
  for (const [encoding, extension, decode] of asset.endsWith(".svg") ? [] : [
    ["br", "br", brotliDecompressSync],
    ["gzip", "gz", gunzipSync],
  ]) {
    const encoded = await readFile(`/app/dist${asset}.${extension}`);
    assert.deepEqual(decode(encoded), original, `${asset}.${extension} changed the asset`);
    const response = await request(asset, { "Accept-Encoding": encoding });
    assert.equal(response.headers.get("Cache-Control"), "private, max-age=31536000, immutable");
    assert.equal(response.headers.get("Content-Encoding"), encoding);
    assert.equal(response.headers.get("Content-Length"), String(encoded.length));
    assert.match(response.headers.get("Vary"), /(?:^|,)\s*Accept-Encoding\s*(?:,|$)/i);
    assert.equal(response.headers.get("Content-Type"), asset.endsWith(".js") ? "text/javascript; charset=utf-8" : "text/css; charset=utf-8");
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), original, `${asset} was changed or compressed twice`);
  }
  const uncompressed = await request(asset, { "Accept-Encoding": "identity" });
  if (asset.endsWith(".svg")) assert.match(uncompressed.headers.get("Content-Type"), /^image\/svg\+xml/);
  assert.equal(uncompressed.headers.get("Cache-Control"), "private, max-age=31536000, immutable");
  assert.equal(uncompressed.headers.get("Content-Encoding"), null);
  assert.equal(uncompressed.headers.get("Content-Length"), String(original.length));
  assert.deepEqual(Buffer.from(await uncompressed.arrayBuffer()), original);
}
const { hlsCacheDir } = await import("/app/server/hls.ts");
const day = await request("/api/archive/SavedClips/2026-10-22");
assert.equal((await day.json()).events[0].clips[0].captureTimeMs, Date.parse(created));
assert(ranges.length > 0);
const checked = await fetch(process.env.APP_ORIGIN + "/api/archive/SavedClips/2026-10-22", {
  headers: { "If-None-Match": day.headers.get("ETag") },
  signal: AbortSignal.timeout(config.requestTimeoutMs),
});
assert.equal(checked.status, 304);
const base = `/api/hls/SavedClips/${recording}/${recording}/front/`;
const manifest = await (await request(base + "stream.m3u8?start=10")).text();
assert.match(manifest, /#EXT-X-ENDLIST/);
assert.equal(manifest.match(/^#EXTINF:/gm)?.length, 4, "Expected one keyframe per second");
assert(ranges.includes("bytes=0-"), "video stream was not requested");
const chunk = manifest.match(/^chunk_[0-9a-f]{16}_000\.ts$/m)?.[0];
assert(chunk, "Expected FFmpeg to publish a media chunk");
const chunkPath = join(hlsCacheDir("SavedClips", recording, recording, "front"), chunk);
const transportBytes = await readFile(chunkPath);
assert.equal(transportBytes[0], 0x47);
assert.equal(transportBytes.length % 188, 0);
const media = await request(base + chunk, { "Accept-Encoding": "br, gzip" });
assert.equal(media.headers.get("Content-Encoding"), null);
assert.equal(media.headers.get("Content-Type"), "video/mp2t");
assert.equal(media.headers.get("Content-Length"), String(transportBytes.length));
assert.equal(media.headers.get("Cache-Control"), "private, max-age=86400, immutable");
assert.deepEqual(Buffer.from(await media.arrayBuffer()), transportBytes);
const reads = ranges.length;
assert.equal(await (await request(base + "stream.m3u8")).text(), manifest);
const { GRID_PREVIEW_PATH } = await import("/app/src/types.ts");
const preview = base + GRID_PREVIEW_PATH + "/";
assert.equal(await (await request(preview + "stream.m3u8")).text(), manifest);
const compact = await request(preview + chunk);
const reduced = Buffer.from(await compact.arrayBuffer());
assert(reduced.length < transportBytes.length, "Data saver enlarged the test fragment");
assert.equal(compact.headers.get("Content-Length"), String(reduced.length));
assert.equal(compact.headers.get("Cache-Control"), "private, max-age=86400, immutable");
function tracks(input) {
  const { streams } = JSON.parse(execFileSync("ffprobe", [
    "-loglevel", "error", "-f", "mpegts", "-count_frames",
    "-show_entries", "stream=codec_name,width,height,nb_read_frames,start_time", "-of", "json", "pipe:0",
  ], { input }));
  assert.deepEqual(streams.map((stream) => stream.codec_name), ["h264", "aac"]);
  return streams;
}
const [originalVideo, originalAudio] = tracks(transportBytes);
const [video, audio] = tracks(reduced);
assert.equal(originalVideo.width, process.env.HLS_BITRATE ? Number(process.env.HLS_WIDTH || 640) : 640);
assert.equal(originalVideo.nb_read_frames, "36");
assert.equal(video.width, 512);
assert.equal(video.height, 288);
assert.equal(video.nb_read_frames, "18");
assert.equal(video.start_time, originalVideo.start_time, "Keep the original first picture's timestamp");
assert(Number(audio.nb_read_frames) > 0);
assert.deepEqual(audio, originalAudio, "Data saver changed the audio timing or frame count");
assert.deepEqual(Buffer.from(await (await request(preview + chunk)).arrayBuffer()), reduced);
assert.deepEqual(Buffer.from(await (await request(base + chunk)).arrayBuffer()), transportBytes);
assert.equal(ranges.length, reads, "A cached playlist reread the movie");

// Keep the browser's original playlist but take away the server's
// cached output, as happens when a deployment replaces the pod.
const cameraDir = hlsCacheDir("SavedClips", recording, recording, "front");
await rename(cameraDir, cameraDir + "-removed");
const [recovered, smaller] = await Promise.all([request(base + chunk), request(preview + chunk)]);
assert.deepEqual(Buffer.from(await recovered.arrayBuffer()), transportBytes);
assert.deepEqual(Buffer.from(await smaller.arrayBuffer()), reduced);
assert.equal(ranges.filter((range) => range === "bytes=0-").length, 2, "Recovery must share the source");
assert.equal(await (await request(base + "stream.m3u8?start=10")).text(), manifest);
console.log("Packaged application, archive validation, frontend encodings and real FFmpeg playback and caching passed.");
process.exit(0);
