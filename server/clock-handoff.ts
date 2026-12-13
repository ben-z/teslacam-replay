import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { LruCache } from "./lru-cache.js";
import { countClockHit } from "./server-timing.js";

export const CLOCK_PATH = "/api/clock-cache/v1";
export const CLOCK_LIMIT_HEADER = "X-Replay-Clock-Limit";
const LEGACY_CAPACITY = 16_384;
const CAPACITY = 65_536;
const ID = 16;
const NONCE = 12;
const TAG = 16;
const RECORD = ID + NONCE + 8 + TAG;

// A pod pulls this cache once from the existing service before becoming
// ready. No endpoint accepts uploads. Each record needs the exact private
// source revision from a fresh Drive listing to identify and open it.
// Never serialize the source, the revision itself or plaintext timestamps.
function lookup(revision: Buffer) {
  return createHash("sha256").update(revision).digest().subarray(0, ID);
}

interface Entry {
  record: Buffer;
  inherited: boolean;
}

export class ClockHandoff {
  private readonly entries = new LruCache<Entry>(CAPACITY);

  get(revision: Buffer): number | undefined {
    const id = lookup(revision).toString("hex");
    const entry = this.entries.get(id);
    if (!entry) return;
    const { record } = entry;
    try {
      const cipher = createDecipheriv("aes-256-gcm", revision, record.subarray(ID, ID + NONCE));
      cipher.setAuthTag(record.subarray(-TAG));
      const plain = cipher.update(record.subarray(ID + NONCE, -TAG));
      cipher.final();
      const time = plain.readDoubleBE();
      if (Number.isSafeInteger(time) && Number.isFinite(new Date(time).getTime())) {
        countClockHit(entry.inherited);
        return time;
      }
    } catch {
      // A damaged or unrecognized entry is an ordinary cache miss.
    }
    this.entries.delete(id);
  }

  set(revision: Buffer, time: number) {
    const id = lookup(revision);
    const nonce = randomBytes(NONCE);
    const cipher = createCipheriv("aes-256-gcm", revision, nonce);
    const plain = Buffer.alloc(8);
    plain.writeDoubleBE(time);
    const record = Buffer.concat([id, nonce, cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
    this.entries.set(id.toString("hex"), { record, inherited: false });
  }

  get size() {
    return this.entries.size;
  }

  snapshot(maxRecords?: string) {
    // A version that doesn't advertise the larger budget can only
    // restore the original 832 KiB response, including on rollback.
    const limit = maxRecords === String(CAPACITY) ? CAPACITY : LEGACY_CAPACITY;
    const records = Array.from(this.entries.completed(), (entry) => entry.record);
    const bytes = Buffer.concat(records.slice(-limit));
    return new Response(bytes, { headers: {
      "Content-Type": "application/octet-stream",
      "Content-Length": String(bytes.length),
      "Cache-Control": "private, no-store, no-transform",
    } });
  }

  async restore(origin: string) {
    const peer = new URL(origin);
    if (peer.origin !== origin || !["http:", "https:"].includes(peer.protocol)) {
      throw new Error("CLOCK_HANDOFF_ORIGIN must be an HTTP(S) origin without credentials, path, query or fragment.");
    }
    try {
      const res = await fetch(new URL(CLOCK_PATH, peer), {
        headers: { "Accept-Encoding": "identity", [CLOCK_LIMIT_HEADER]: String(CAPACITY) },
        redirect: "error", signal: AbortSignal.timeout(1500),
      });
      const size = Number(res.headers.get("Content-Length"));
      if (res.status !== 200 || res.headers.get("Content-Type") !== "application/octet-stream" ||
          res.headers.has("Content-Encoding") || !Number.isSafeInteger(size) ||
          size <= 0 || size > CAPACITY * RECORD || size % RECORD) {
        await res.body?.cancel();
        return;
      }
      const data = Buffer.from(await res.arrayBuffer());
      if (data.length !== size) return;
      for (let offset = 0; offset < size; offset += RECORD) {
        const record = data.subarray(offset, offset + RECORD);
        this.entries.set(record.subarray(0, ID).toString("hex"), { record, inherited: true });
      }
      return size / RECORD;
    } catch {
      // The first deployment, a timeout or an unavailable peer starts cold.
    }
  }
}
