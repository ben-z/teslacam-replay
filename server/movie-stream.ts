import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer } from "node:http";
import { pipeline } from "node:stream/promises";
import { setImmediate, setTimeout } from "node:timers/promises";
import { recordGateway, timeDrive } from "./server-timing.js";

// Tesla MP4s normally end with a small 'moov' box. FFmpeg opens byte 0,
// seeks to that box, then reopens near byte 0 for the video. Overlap the
// first two reads and replay the probe bytes from RAM on the rewind.
// Serve the original bytes, including for fast-start and unusual layouts.
const TAIL = 64 * 1024;
const REWIND = 1024 * 1024;
const PROBE_PAUSE_AT = REWIND / 2;
const PROBE_GRACE_MS = 125;

export interface Movie {
  url: string;
  headers: Record<string, string>;
  sizeBytes: number;
  // An optional observer sees the original sequential input, never
  // FFmpeg's rewind or seek requests. Failure cannot interrupt playback.
  observe?: (prefix: Buffer, trailer: Buffer, closed: AbortSignal) => (chunk: Uint8Array) => void;
}

export async function openMovieStream({ url, headers, sizeBytes: size, observe }: Movie) {
  if (!Number.isSafeInteger(size) || size <= 0) throw new Error("Invalid movie size");
  const stop = new AbortController();
  const key = `/${randomUUID()}.mp4`;
  const tailStart = Math.max(0, size - TAIL);
  async function range(start: number) {
    const endOpen = timeDrive("movie");
    const response = await fetch(url, {
      headers: { ...headers, Range: `bytes=${start}-`, "Accept-Encoding": "identity" },
      redirect: "error", signal: stop.signal,
    }).finally(endOpen);
    recordGateway("media", response);
    if (response.status !== 206 || !response.body ||
        response.headers.get("Content-Range") !== `bytes ${start}-${size - 1}/${size}` ||
        (response.headers.has("content-length") && Number(response.headers.get("content-length")) !== size - start)) {
      await response.body?.cancel();
      throw new Error(`Invalid movie range response (HTTP ${response.status})`);
    }
    return response.body;
  }

  async function readTail() {
    const stream = await range(tailStart);
    const bytes = Buffer.alloc(size - tailStart);
    let offset = 0;
    const endRead = timeDrive("movie-read");
    try {
      for await (const chunk of stream) {
        bytes.set(chunk, offset);
        offset += chunk.length;
      }
    } finally {
      endRead?.();
    }
    if (offset !== bytes.length) throw new Error("Truncated movie tail");
    trailer = bytes;
    notify();
    return bytes;
  }

  let tail: Promise<Buffer | null> | undefined;
  let prefix: Buffer | undefined = Buffer.alloc(Math.min(REWIND, size));
  let position = 0;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  let pending: Promise<Uint8Array> | undefined;
  let trailer: Buffer | undefined;
  let consume: ((chunk: Uint8Array) => void) | undefined;

  // The prefix and tail can arrive in either order. Never wait for one
  // to inspect the other. A late trailer can simply miss the window.
  function notify(chunk?: Uint8Array) {
    try {
      if (chunk && consume) consume(chunk);
      if (observe && trailer && prefix && position >= 4096) {
        consume = observe(prefix.subarray(0, position), trailer, stop.signal);
        observe = undefined;
      }
    } catch {
      observe = consume = undefined;
    }
  }

  async function readNext() {
    reader ??= (await range(position)).getReader();
    const endRead = timeDrive("movie-read");
    const { done, value } = await reader.read().finally(endRead);
    if (done || position + value.length > size) throw new Error("Unexpected movie length");
    if (prefix && position + value.length <= prefix.length) prefix.set(value, position);
    else prefix = undefined;
    position += value.length;
    notify(value);
    return value;
  }

  let passes = 0;
  async function* read(start: number, signal?: AbortSignal) {
    // Speculation is optional. If it fails (or the tail is larger than our
    // window), the actual seek still goes to Drive for the exact offset.
    if (!start && size > TAIL) tail ??= readTail().catch(() => null);
    if (start >= tailStart && tail) {
      const bytes = await tail;
      if (bytes) { yield bytes.subarray(start - tailStart); return; }
    }
    passes++;
    const probe = passes === 1 && start === 0;
    while (start < size && !signal?.aborted) {
      // One decoder owns this URL. Once it has reopened the media, the
      // superseded probe must never start a new upstream range of its own.
      if (probe && passes > 1) return;
      if (start < position && prefix) {
        const replay = prefix.subarray(start, position);
        start = position;
        yield replay;
      } else if (start === position) {
        // The probe connection may close during a read. A new connection
        // must see either the buffered bytes or the very same pending read.
        const chunk = await (pending ??= readNext().catch((error) => {
          // Allow a reconnect at the last good byte if the upstream closes.
          void reader?.cancel().catch(() => {});
          reader = undefined;
          observe = consume = undefined;
          throw error;
        }).finally(() => { pending = undefined; }));
        start += chunk.length;
        yield chunk;
        // A fast provider can fill the OS send buffer before FFmpeg
        // closes its probe. Give the decoder one chance to request the
        // trailer before we discard the rewind buffer. Seeks and the
        // actual playback read run independently of this probe.
        if (probe && prefix) {
          // The marker only skips this pause for fast-start movies.
          // Every actual byte and requested range is validated as usual.
          if (size > REWIND && start >= PROBE_PAUSE_AT && start - chunk.length < PROBE_PAUSE_AT &&
              !prefix.subarray(0, start).includes("moov")) {
            await setTimeout(PROBE_GRACE_MS, undefined, { signal });
          } else await setImmediate();
        }
      } else {
        yield* await range(start);
        return;
      }
    }
  }

  // Only the child process needs this one file. No proxy credentials in the
  // FFmpeg argument list, and no forwarding of caller-controlled URLs.
  const server = createServer((req, res) => {
    if (req.url !== key || req.method !== "GET") { res.writeHead(404).end(); return; }
    const match = /^bytes=(\d+)-$/.exec(req.headers.range ?? "");
    const start = match ? Number(match[1]) : 0;
    if ((!match && req.headers.range) || !Number.isSafeInteger(start) || start >= size) {
      res.writeHead(416, { "Content-Range": `bytes */${size}` }).end();
      return;
    }
    res.writeHead(match ? 206 : 200, {
      "Accept-Ranges": "bytes",
      "Content-Length": size - start,
      "Content-Type": "video/mp4",
      ...(match ? { "Content-Range": `bytes ${start}-${size - 1}/${size}` } : {}),
    });
    // FFmpeg holds the old socket open until it receives the new range
    // headers. Release the old probe even if the tail is still in flight.
    if (start) res.flushHeaders();
    void pipeline((options) => read(start, options?.signal), res).catch(() => res.destroy());
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("Could not open movie stream");
  return {
    url: `http://127.0.0.1:${address.port}${key}`,
    close() {
      stop.abort();
      server.close();
      server.closeAllConnections();
    },
  };
}
