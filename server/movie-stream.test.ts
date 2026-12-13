import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { openMovieStream } from "./movie-stream";

const movie = randomBytes(2 * 1024 * 1024);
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
  it.each(['"same"', '"changed"', 'W/"same"', undefined])(
    "reuses a timestamp trailer only if the stream confirms its strong validator (%s)", async (tag) => {
      stream.close();
      const revision = '"same"';
      const hit = tag === revision;
      const bytes = hit ? movie.subarray(-49152) : Buffer.alloc(49152);
      stream = await openMovieStream({ url, sizeBytes: movie.length, headers: { Authorization: "test" }, trailer: { revision, bytes } });
      responder = (start, response) => {
        if (tag) response.setHeader("ETag", tag);
        reply(start, response);
      };
      await expectRange(0);
      const seek = movie.length - 44000;
      await expectRange(seek);
      expect(requests).toEqual(hit ? [0] : [0, seek]);
      await expectRange(tail - 1);
      expect(requests.at(-1)).toBe(tail - 1);
    });

  it("serves the probe, tail seek and rewind from two concurrent reads, preserving every byte", async () => {
    let first: ServerResponse | undefined;
    let last: ServerResponse | undefined;
    responder = (start, response) => {
      if (start === 0) first = response;
      else if (start === tail) last = response;
      else throw new Error("Unexpected additional Drive read");
      if (!first || !last) return;
      reply(tail, last);
      first.writeHead(206, {
        "Content-Range": `bytes 0-${movie.length - 1}/${movie.length}`,
        "Content-Length": movie.length,
      });
      first.write(movie.subarray(0, 32768));
    };
    const probe = (await get(0)).body!.getReader();
    const { value } = await probe.read();
    expect(Buffer.from(value!).equals(movie.subarray(0, value!.length))).toBe(true);
    await probe.cancel();
    await expectRange(movie.length - 18000);
    const playing = expectRange(48);
    first!.end(movie.subarray(32768));
    await playing;
    expect(requests.sort((a, b) => a - b)).toEqual([0, tail]);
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
