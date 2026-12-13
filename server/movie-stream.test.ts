import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openMovieStream } from "./movie-stream";

// Distinct offsets make gaps and duplicated bytes visible. Keep this
// fixture deterministic and free of accidental fast-start markers.
const movie = Buffer.alloc(2 * 1024 * 1024);
for (let i = 0; i < movie.length; i += 4) movie.writeUInt32BE(i, i);
const tail = movie.length - 65536;
let requests: number[];
let responder: (start: number, res: ServerResponse) => void;
let stream: Awaited<ReturnType<typeof openMovieStream>>;
let drive: ReturnType<typeof createServer>;
let url: string;

function reply(start: number, res: ServerResponse, data = movie.subarray(start)) {
  res.writeHead(206, {
    "Content-Range": `bytes ${start}-${movie.length - 1}/${movie.length}`,
    "Content-Length": movie.length - start,
  });
  res.end(data);
}

function get(start: number) {
  return fetch(stream.url, { headers: { Range: `bytes=${start}-` }, signal: AbortSignal.timeout(3000) });
}

async function expectRange(start: number) {
  const res = await get(start);
  expect(res.status).toBe(206);
  expect(res.headers.get("content-range")).toBe(`bytes ${start}-${movie.length - 1}/${movie.length}`);
  expect(Buffer.from(await res.arrayBuffer()).equals(movie.subarray(start))).toBe(true);
}

beforeEach(async () => {
  requests = [];
  responder = reply;
  drive = createServer((req, res) => {
    const match = /^bytes=(\d+)-$/.exec(req.headers.range ?? "");
    if (req.url !== "/source" || req.headers.authorization !== "test" || !match) {
      res.writeHead(400).end();
      return;
    }
    const start = Number(match[1]);
    requests.push(start);
    responder(start, res);
  });
  drive.listen(0, "127.0.0.1");
  await once(drive, "listening");
  const address = drive.address();
  if (!address || typeof address === "string") throw new Error("No local test server");
  url = `http://127.0.0.1:${address.port}/source`;
  stream = await openMovieStream({ url, sizeBytes: movie.length, headers: { Authorization: "test" } });
});

afterEach(() => {
  stream.close();
  drive.close();
  drive.closeAllConnections();
});

describe("FFmpeg movie input", () => {
  it("serves the probe, tail seek and rewind from two concurrent reads, preserving every byte", async () => {
    const seen: Buffer[] = [];
    stream.close();
    stream = await openMovieStream({
      url, sizeBytes: movie.length, headers: { Authorization: "test" },
      observe: (prefix, trailer) => {
        expect(trailer.equals(movie.subarray(tail))).toBe(true);
        seen.push(Buffer.from(prefix));
        return (chunk) => seen.push(Buffer.from(chunk));
      },
    });
    let first: ServerResponse | undefined;
    let last: ServerResponse | undefined;
    responder = (start, response) => {
      if (start === 0) first = response;
      else if (start === tail) last = response;
      else throw new Error("Unexpected additional Drive read");
      if (!first || !last) return;
      first.writeHead(206, {
        "Content-Range": `bytes 0-${movie.length - 1}/${movie.length}`,
        "Content-Length": movie.length,
      });
      first.write(movie.subarray(0, 32768));
    };
    const probe = (await get(0)).body!.getReader();
    const { value } = await probe.read();
    expect(Buffer.from(value!).equals(movie.subarray(0, value!.length))).toBe(true);
    // FFmpeg waits for the seek's response headers before closing the
    // probe. The upstream tail can still be waiting for its first byte.
    const seek = await get(movie.length - 18000);
    expect(seek.status).toBe(206);
    await probe.cancel();
    reply(tail, last!);
    expect(Buffer.from(await seek.arrayBuffer()).equals(movie.subarray(-18000))).toBe(true);
    const playing = expectRange(48);
    first!.end(movie.subarray(32768));
    await playing;
    expect(Buffer.concat(seen).equals(movie)).toBe(true);
    expect(requests.sort((a, b) => a - b)).toEqual([0, tail]);
  });

  it("hands a fast source to the rewind even with a lingering probe and permits reopening byte zero", async () => {
    const seen: Buffer[] = [];
    stream.close();
    stream = await openMovieStream({
      url, sizeBytes: movie.length, headers: { Authorization: "test" },
      observe: (prefix) => {
        seen.push(Buffer.from(prefix));
        return (chunk) => seen.push(Buffer.from(chunk));
      },
    });
    const probe = (await get(0)).body!.getReader();
    let read = 0;
    while (read < 512 * 1024) {
      const { value, done } = await probe.read();
      expect(done).toBe(false);
      read += value!.length;
    }
    // Hold the initial socket open through both seeks. On a fast source
    // this used to issue another Drive read and lose part of the movie.
    await expectRange(tail + 20);
    await expectRange(48);
    expect(Buffer.concat(seen).equals(movie)).toBe(true);
    expect(requests.sort((a, b) => a - b)).toEqual([0, tail]);
    await probe.cancel().catch(() => {});
    await expectRange(0);
    expect(requests).toEqual([0, tail, 0]);
  });

  it("plays the entire movie when the optional observer fails", async () => {
    stream.close();
    let attempts = 0;
    stream = await openMovieStream({
      url, sizeBytes: movie.length, headers: { Authorization: "test" },
      observe: () => { attempts++; throw new Error("Unusual layout"); },
    });
    responder = (start, res) => {
      if (!start) setImmediate(() => reply(start, res));
      else reply(start, res);
    };
    await expectRange(0);
    expect(attempts).toBe(1);
    expect(requests).toHaveLength(2);
  });

  it("forwards seeks outside the speculative window and after the rewind buffer is released", async () => {
    await expectRange(0);
    await expectRange(42);
    await expectRange(tail - 1);
    expect(requests).toContain(42);
    expect(requests).toContain(tail - 1);
  });

  it("discards an invalid speculative range and reads the actual movie offset", async () => {
    responder = (start, response) => {
      if (start === tail) {
        response.writeHead(206, { "Content-Range": "bytes 0-12/13" }).end("incorrect");
      } else reply(start, response);
    };
    await expectRange(0);
    await expectRange(movie.length - 50);
    expect(requests).toContain(movie.length - 50);
  });

  it("rejects invalid ranges and unexpected paths before touching Drive", async () => {
    expect((await fetch(new URL("/other", stream.url))).status).toBe(404);
    expect((await fetch(stream.url, { method: "POST" })).status).toBe(404);
    expect((await get(movie.length)).status).toBe(416);
    expect((await fetch(stream.url, { headers: { Range: "bytes=0-100,343-454" } })).status).toBe(416);
    expect(requests).toHaveLength(0);
  });

  it("never passes a mismatched or redirected source to the decoder", async () => {
    responder = (_start, response) => response.writeHead(302, { Location: "/other" }).end();
    await expect(get(0).then((res) => res.arrayBuffer())).rejects.toThrow();
  });

  it("cancels the upstream when a conversion is abandoned", async () => {
    const disconnected = new Promise<void>((resolve) => {
      responder = (offset, response) => {
        if (offset !== 0) { reply(offset, response); return; }
        response.on("close", () => resolve());
        response.writeHead(206, {
          "Content-Range": `bytes 0-${movie.length - 1}/${movie.length}`,
          "Content-Length": movie.length,
        });
        response.write(movie.subarray(0, 128));
      };
    });
    const probe = await get(0);
    stream.close();
    await disconnected;
    await expect(probe.arrayBuffer()).rejects.toThrow();
  });
});
