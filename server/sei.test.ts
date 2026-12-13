import { beforeAll, describe, expect, it, vi } from "vitest";
import path from "node:path";
import protobuf from "protobufjs";
import { extractTelemetryFromBuffer, type TelemetryPackets } from "./sei";
import { collectTelemetry } from "./playback-telemetry";
import { DrivingData } from "./driving-data";

let metadata: protobuf.Type;

beforeAll(async () => {
  const schema = await protobuf.load(path.join(import.meta.dirname, "dashcam.proto"));
  metadata = schema.lookupType("SeiMetadata");
});

function uint32(value: number): Buffer {
  const bytes = Buffer.alloc(4);
  bytes.writeUInt32BE(value);
  return bytes;
}

function box(name: string, ...contents: Buffer[]): Buffer {
  const body = Buffer.concat(contents);
  return Buffer.concat([uint32(body.length + 8), Buffer.from(name), body]);
}

function nal(payload: Buffer): Buffer {
  return Buffer.concat([uint32(payload.length), payload]);
}

function escapeEmulationBytes(bytes: Uint8Array): Buffer {
  const escaped: number[] = [];
  let zeros = 0;
  for (const byte of bytes) {
    if (zeros >= 2 && byte <= 3) {
      escaped.push(3);
      zeros = 0;
    }
    escaped.push(byte);
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return Buffer.from(escaped);
}

function teslaPayload(payload: Buffer): Buffer {
  return nal(Buffer.concat([Buffer.from([6, 5, 16, 0x42, 0x69]), payload, Buffer.from([0x80])]));
}

function teslaFrame(sequence: number, speed: number): Buffer {
  return teslaPayload(escapeEmulationBytes(metadata.encode(metadata.create({ frameSeqNo: sequence, vehicleSpeedMps: speed })).finish()));
}

interface MovieOptions {
  timescale?: number;
  composition?: number[];
  chunkSamples?: number[];
  co64?: boolean;
  fixedSize?: boolean;
  nalLengthSize?: number;
  edits?: boolean;
  editVersion?: number;
  movieTimescale?: number;
  duplicateComposition?: boolean;
}

/** A nonfragmented AVC track whose sample addresses point into its mdat. */
function movie(samples: Buffer[], durations: number[], options: MovieOptions): Buffer {
  const ftyp = box("ftyp", Buffer.from("isom"), uint32(0), Buffer.from("isomavc1"));
  const clock = Buffer.alloc(24);
  clock.writeUInt32BE(options.timescale ?? 1000, 12);
  clock.writeUInt32BE(durations.reduce((sum, duration) => sum + duration, 0), 16);
  const handler = Buffer.alloc(12);
  handler.write("vide", 8);
  const visual = Buffer.alloc(78);
  visual.writeUInt16BE(1, 6);
  visual.writeUInt16BE(640, 24);
  visual.writeUInt16BE(480, 26);
  const avcC = box("avcC", Buffer.from([1, 66, 0, 30, 0xfc | ((options.nalLengthSize ?? 4) - 1), 0xe0, 0]));
  const stsd = box("stsd", uint32(0), uint32(1), box("avc1", visual, avcC));
  const stts = box("stts", uint32(0), uint32(durations.length), ...durations.map((duration) => Buffer.concat([uint32(1), uint32(duration)])));
  const ctts = options.composition ? box("ctts", uint32(0x01000000), uint32(options.composition.length), ...options.composition.map((offset) => {
    const signed = Buffer.alloc(4);
    signed.writeInt32BE(offset);
    return Buffer.concat([uint32(1), signed]);
  })) : null;
  const stsz = box("stsz", uint32(0), uint32(options.fixedSize ? samples[0].length : 0), uint32(samples.length),
    ...(options.fixedSize ? [] : samples.map((sample) => uint32(sample.length))));
  const chunkSamples = options.chunkSamples ?? [samples.length];
  const stsc = box("stsc", uint32(0), uint32(chunkSamples.length), ...chunkSamples.map((count, i) => Buffer.concat([uint32(i + 1), uint32(count), uint32(1)])));
  let offset = ftyp.length + 8;
  let sample = 0;
  const chunks = chunkSamples.map((count) => {
    const bytes = Buffer.alloc(options.co64 ? 8 : 4);
    if (options.co64) bytes.writeBigUInt64BE(BigInt(offset));
    else bytes.writeUInt32BE(offset);
    for (let i = 0; i < count; i++) offset += samples[sample++].length;
    return bytes;
  });
  const offsets = box(options.co64 ? "co64" : "stco", uint32(0), uint32(chunks.length), ...chunks);
  const stbl = box("stbl", stsd, stts, ...(ctts ? [ctts, ...(options.duplicateComposition ? [ctts] : [])] : []), stsz, stsc, offsets);
  const movieScale = options.movieTimescale ?? options.timescale ?? 1000;
  const movieClock = Buffer.alloc(100);
  movieClock.writeUInt32BE(movieScale, 12);
  const editDuration = durations.reduce((sum, duration) => sum + duration, 0) * movieScale / (options.timescale ?? 1000);
  const editEntry = Buffer.alloc(options.editVersion === 1 ? 20 : 12);
  if (options.editVersion === 1) {
    editEntry.writeBigUInt64BE(BigInt(editDuration));
    editEntry.writeInt16BE(1, 16);
  } else {
    editEntry.writeUInt32BE(editDuration);
    editEntry.writeInt16BE(1, 8);
  }
  const edits = options.edits ? [box("edts", box("elst", uint32((options.editVersion ?? 0) << 24), uint32(1), editEntry))] : [];
  return Buffer.concat([ftyp, box("mdat", ...samples), box("moov", box("mvhd", movieClock), box("trak", ...edits,
    box("mdia", box("mdhd", clock), box("hdlr", handler), box("minf", stbl))))]);
}

function writeTableValue(source: Buffer, name: string, offset: number, value: number): void {
  source.writeUInt32BE(value, source.indexOf(name) + 4 + offset);
}

const slice = () => nal(Buffer.from([0x65, 0x88]));

describe("Tesla vehicle data integrity", () => {
  it("preserves all sixteen recorded fields in the normalized and raw frame", async () => {
    const recorded = {
      version: 1,
      frameSeqNo: 100,
      gearState: 1,
      vehicleSpeedMps: 12.5,
      acceleratorPedalPosition: 17.5,
      steeringWheelAngle: -3.25,
      blinkerOnLeft: true,
      blinkerOnRight: true,
      brakeApplied: true,
      autopilotState: 1,
      latitudeDeg: 37.4141,
      longitudeDeg: -122.13,
      headingDeg: 73.5,
      linearAccelerationMps2X: -1.25,
      linearAccelerationMps2Y: 2.5,
      linearAccelerationMps2Z: 9.75,
    };
    const payload = teslaPayload(escapeEmulationBytes(metadata.encode(metadata.create(recorded)).finish()));
    const data = await extractTelemetryFromBuffer(movie([Buffer.concat([payload, slice()])], [40], {}));
    expect(data?.frames).toEqual([{ ...recorded, raw: recorded }]);
    expect(data?.frameTimesMs).toEqual([0]);
  });

  it("keeps omitted pedal fields distinct from explicitly recorded zero and false", async () => {
    const omitted = { frameSeqNo: 100 };
    const explicit = { frameSeqNo: 101, acceleratorPedalPosition: 0, brakeApplied: false };
    const explicitPayload = protobuf.Writer.create()
      .uint32(24).uint64(101)
      .uint32(45).float(0)
      .uint32(72).bool(false)
      .finish();
    const samples = [
      metadata.encode(metadata.create(omitted)).finish(), explicitPayload,
    ].map((payload) => Buffer.concat([teslaPayload(escapeEmulationBytes(payload)), slice()]));
    const data = await extractTelemetryFromBuffer(movie(samples, [40, 40], {}));
    expect(data?.frames.map((frame) => frame.raw)).toEqual([omitted, explicit]);
    expect(data?.frames.map((frame) => [frame.acceleratorPedalPosition, frame.brakeApplied]))
      .toEqual([[0, false], [0, false]]);
    expect(data?.frames[0].raw).not.toHaveProperty("version");
    expect(data?.frames[0].raw).not.toHaveProperty("linearAccelerationMps2X");
  });

  it.each([
    ["linearAccelerationMps2X", NaN],
    ["linearAccelerationMps2Y", Infinity],
    ["linearAccelerationMps2Z", -Infinity],
  ])("rejects non-finite recorded %s", async (field, value) => {
    const payload = teslaPayload(escapeEmulationBytes(metadata.encode(metadata.create({
      frameSeqNo: 100, [field]: value,
    })).finish()));
    await expect(extractTelemetryFromBuffer(movie([Buffer.concat([payload, slice()])], [40], {})))
      .rejects.toThrow(`Vehicle data ${field} must be finite`);
  });

  it("preserves the recorded accelerator percentage without normalization", async () => {
    const payload = teslaPayload(escapeEmulationBytes(metadata.encode(metadata.create({
      frameSeqNo: 100,
      acceleratorPedalPosition: 17.6,
    })).finish()));
    const data = await extractTelemetryFromBuffer(movie([Buffer.concat([payload, slice()])], [40], {}));
    expect(data?.frames[0].acceleratorPedalPosition).toBe(17.600000381469727);
  });

  it("uses variable sample timing and preserves two messages in one sample", async () => {
    const source = movie([
      Buffer.concat([teslaFrame(100, 1), slice()]),
      Buffer.concat([teslaFrame(101, 2), teslaFrame(102, 3), slice()]),
      Buffer.concat([teslaFrame(103, 4), slice()]),
    ], [40, 60, 20], {});
    const data = await extractTelemetryFromBuffer(source);
    expect(data?.frameTimesMs).toEqual([0, 40, 40, 100]);
    expect(data?.frames.map((frame) => frame.vehicleSpeedMps)).toEqual([1, 2, 3, 4]);
    expect(data?.frames.map((frame) => frame.frameSeqNo)).toEqual([100, 101, 102, 103]);
    expect(data?.frames[0].gearState).toBe(0);
  });

  it("uses samples without requiring contiguous or increasing capture counters", async () => {
    const source = movie([
      Buffer.concat([teslaFrame(100, 1), slice()]),
      slice(),
      Buffer.concat([teslaFrame(500, 2), slice()]),
      Buffer.concat([teslaFrame(0, 3), slice()]),
    ], [40, 60, 20, 30], {});
    const data = await extractTelemetryFromBuffer(source);
    expect(data?.frameTimesMs).toEqual([0, 100, 120]);
    expect(data?.frames.map((frame) => frame.frameSeqNo)).toEqual([100, 500, 0]);
  });

  it("uses signed composition offsets and sorts presentation times stably", async () => {
    const source = movie([
      Buffer.concat([teslaFrame(100, 1), slice()]),
      Buffer.concat([teslaFrame(101, 2), teslaFrame(102, 3), slice()]),
      Buffer.concat([teslaFrame(103, 4), slice()]),
    ], [40, 40, 40], { composition: [80, 0, -80] });
    const data = await extractTelemetryFromBuffer(source);
    expect(data?.frameTimesMs).toEqual([0, 40, 40, 80]);
    expect(data?.frames.map((frame) => frame.frameSeqNo)).toEqual([103, 101, 102, 100]);
  });

  it("uses unsigned version-zero composition offsets", async () => {
    const source = movie([teslaFrame(1, 1), teslaFrame(2, 2)], [40, 40], { composition: [0, 100] });
    writeTableValue(source, "ctts", 0, 0);
    const data = await extractTelemetryFromBuffer(source);
    expect(data?.frameTimesMs).toEqual([0, 140]);
  });

  it("walks multiple chunks, changing samples-per-chunk, and co64 addresses", async () => {
    const source = movie([teslaFrame(10, 1), teslaFrame(20, 2), teslaFrame(30, 3)], [40, 60, 20], { chunkSamples: [2, 1], co64: true });
    expect((await extractTelemetryFromBuffer(source))?.frameTimesMs).toEqual([0, 40, 100]);
  });

  it("supports fixed sample sizes and configured two-byte NAL lengths", async () => {
    const samples = [teslaFrame(1, 1), teslaFrame(2, 1)].map((sample) => {
      const length = Buffer.alloc(2);
      length.writeUInt16BE(sample.length - 4);
      return Buffer.concat([length, sample.subarray(4)]);
    });
    expect(samples[0].length).toBe(samples[1].length);
    const source = movie(samples, [40, 60], { fixedSize: true, nalLengthSize: 2 });
    expect((await extractTelemetryFromBuffer(source))?.frameTimesMs).toEqual([0, 40]);
  });

  it("preserves a valid final zero-duration sample", async () => {
    const source = movie([teslaFrame(100, 1), teslaFrame(101, 2), teslaFrame(102, 3)], [232, 299, 0], { timescale: 10000 });
    const data = await extractTelemetryFromBuffer(source);
    expect(data?.frameTimesMs).toEqual([0, 23.2, 53.1]);
  });

  it.each([
    { durations: [232, 0, 299], count: 1 },
    { durations: [232, 299, 0], count: 2 },
  ])("rejects invalid zero-duration runs: $durations/$count", async ({ durations, count }) => {
    const source = movie([teslaFrame(100, 1), teslaFrame(101, 2), teslaFrame(102, 3)], durations, {});
    if (count === 2) writeTableValue(source, "stts", 8 + 2 * 8, count);
    await expect(extractTelemetryFromBuffer(source)).rejects.toThrow("zero duration only for the final sample");
  });

  it.each([
    { table: "stsz", offset: 8, value: 100, error: "Truncated MP4 stsz" },
    { table: "stsz", offset: 12, value: 0, error: "positive sizes" },
    { table: "stts", offset: 4, value: 100, error: "Truncated MP4 stts" },
    { table: "stts", offset: 8, value: 0, error: "positive sample counts" },
    { table: "stts", offset: 8, value: 2, error: "stts count" },
    { table: "stco", offset: 4, value: 2, error: "Truncated MP4 stco" },
    { table: "stco", offset: 8, value: 0, error: "outside media data" },
    { table: "stsc", offset: 4, value: 2, error: "Truncated MP4 stsc" },
    { table: "stsc", offset: 8, value: 2, error: "sample-to-chunk" },
    { table: "stsc", offset: 12, value: 0, error: "sample-to-chunk" },
    { table: "stsc", offset: 12, value: 2, error: "chunk sample count" },
    { table: "stsc", offset: 16, value: 2, error: "sample-to-chunk" },
    { table: "stsd", offset: 4, value: 2, error: "stsd count" },
  ])("rejects inconsistent $table sample tables at $offset", async ({ table, offset, value, error }) => {
    const source = movie([teslaFrame(100, 1)], [40], {});
    writeTableValue(source, table, offset, value);
    await expect(extractTelemetryFromBuffer(source)).rejects.toThrow(error);
  });

  it.each(["stsz", "stts", "stco", "stsc", "stsd"])("rejects missing %s tables", async (table) => {
    const source = movie([teslaFrame(100, 1)], [40], {});
    source.write("free", source.indexOf(table));
    await expect(extractTelemetryFromBuffer(source)).rejects.toThrow(table === "stco" ? "chunk offset table" : `${table} box`);
  });

  it("rejects a missing movie clock", async () => {
    await expect(extractTelemetryFromBuffer(box("mdat", teslaFrame(100, 1)))).rejects.toThrow("moov box");
  });

  it("rejects a zero-timescale media clock", async () => {
    const source = movie([teslaFrame(100, 1)], [40], { timescale: 0 });
    await expect(extractTelemetryFromBuffer(source)).rejects.toThrow("zero timescale");
  });

  it.each([0, 1])("accepts checked full-length identity edits version%s with a different movie clock", async (editVersion) => {
    const source = movie([teslaFrame(1, 1), teslaFrame(2, 2)], [40, 60], { edits: true, editVersion, movieTimescale: 10000 });
    expect((await extractTelemetryFromBuffer(source))?.frameTimesMs).toEqual([0, 40]);
  });

  it.each([0, 1])("corrects a full-length encoder delay on reordered frames for edit version %s", async (editVersion) => {
    const source = movie([teslaFrame(1, 1), teslaFrame(3, 3), teslaFrame(2, 2)], [1024, 1024, 1024],
      { edits: true, editVersion, composition: [2048, 3072, 1024], timescale: 15360, movieTimescale: 1000 });
    writeTableValue(source, "elst", editVersion === 1 ? 20 : 12, 2048);
    const result = await extractTelemetryFromBuffer(source);
    expect(result?.frameTimesMs).toEqual([0, 1000 / 15, 2000 / 15]);
    expect(result?.frames.map((frame) => frame.frameSeqNo)).toEqual([1, 2, 3]);
  });

  it("allows one partial movie tick of upward rounding without accepting a shorter presentation", async () => {
    const source = movie([teslaFrame(1, 1)], [1024], { edits: true, timescale: 15360, movieTimescale: 1000 });
    // A 66⅔ ms frame needs 67 whole ticks in a 1 kHz movie clock.
    await expect(extractTelemetryFromBuffer(source)).rejects.toThrow("full-length identity edit");
    writeTableValue(source, "elst", 8, 67);
    expect((await extractTelemetryFromBuffer(source))?.frameTimesMs).toEqual([0]);
    writeTableValue(source, "elst", 8, 68);
    await expect(extractTelemetryFromBuffer(source)).rejects.toThrow("full-length identity edit");
  });

  it("refuses an edit that would trim the last presented frame", async () => {
    const source = movie([teslaFrame(1, 1), teslaFrame(2, 2)], [40, 40], { edits: true, composition: [40, 60] });
    writeTableValue(source, "elst", 12, 40);
    await expect(extractTelemetryFromBuffer(source)).rejects.toThrow("full-length identity edit");
  });

  it.each([
    { offset: 8, value: 20 },
    { offset: 12, value: 1 },
    { offset: 16, value: 0x00020000 },
  ])("rejects edit trims/origin/rate changes at $offset", async ({ offset, value }) => {
    const source = movie([teslaFrame(1, 1)], [40], { edits: true });
    writeTableValue(source, "elst", offset, value);
    await expect(extractTelemetryFromBuffer(source)).rejects.toThrow("full-length identity edit");
  });

  it("rejects composition counts that do not match sample counts", async () => {
    const source = movie([teslaFrame(1, 1), teslaFrame(2, 2)], [40, 40], { composition: [0] });
    await expect(extractTelemetryFromBuffer(source)).rejects.toThrow("ctts count");
  });

  it("rejects duplicate composition tables", async () => {
    const source = movie([teslaFrame(1, 1)], [40], { composition: [0], duplicateComposition: true });
    await expect(extractTelemetryFromBuffer(source)).rejects.toThrow("duplicate ctts");
  });

  it("rejects truncated composition tables", async () => {
    const source = movie([teslaFrame(1, 1)], [40], { composition: [0] });
    writeTableValue(source, "ctts", 4, 2);
    await expect(extractTelemetryFromBuffer(source)).rejects.toThrow("Truncated MP4 ctts");
  });

  it("rejects unsafe co64 offsets", async () => {
    const source = movie([teslaFrame(1, 1)], [40], { co64: true });
    source.writeBigUInt64BE(2n ** 60n, source.indexOf("co64") + 12);
    await expect(extractTelemetryFromBuffer(source)).rejects.toThrow("safe integer");
  });

  it("rejects overlapping addressed samples", async () => {
    const source = movie([teslaFrame(1, 1), teslaFrame(2, 2)], [40, 40], { chunkSamples: [1, 1] });
    const firstOffset = source.readUInt32BE(source.indexOf("stco") + 12);
    writeTableValue(source, "stco", 12, firstOffset);
    await expect(extractTelemetryFromBuffer(source)).rejects.toThrow("samples overlap");
  });

  it("rejects a sample extending beyond mdat even when it fits in the file", async () => {
    const source = movie([teslaFrame(1, 1)], [40], {});
    writeTableValue(source, "stsz", 12, source.length - 40);
    await expect(extractTelemetryFromBuffer(source)).rejects.toThrow("outside media data");
  });

  it("returns null for a valid AVC track without Tesla telemetry", async () => {
    expect(await extractTelemetryFromBuffer(movie([slice()], [40], {}))).toBeNull();
  });

  it("reads multiple SEI messages after timing data and an extended field length", async () => {
    const uuid = Buffer.concat([Buffer.alloc(15, 0x42), Buffer.from([0x69])]);
    function message(frame: number) {
      const payload = metadata.encode(metadata.create({ frameSeqNo: frame })).finish();
      return Buffer.concat([Buffer.from([5, uuid.length + payload.length]), uuid, payload]);
    }
    const messages = Buffer.concat([
      // Picture timing, then 256 bytes of unrelated extended-type data.
      Buffer.from([1, 2, 0, 0, 0xff, 1, 0xff, 1]), Buffer.alloc(256, 0x41), message(3), message(4),
    ]);
    const sample = nal(Buffer.concat([Buffer.from([6]), escapeEmulationBytes(messages), Buffer.from([0x80])]));
    const result = await extractTelemetryFromBuffer(movie([sample], [40], {}));
    expect(result?.frames.map(({ frameSeqNo }) => frameSeqNo)).toEqual([3, 4]);
    expect(result?.frameTimesMs).toEqual([0, 0]);
  });

  it("distinguishes unrelated SEI from malformed Tesla telemetry", async () => {
    const unrelated = nal(Buffer.from([6, 5, 16, 0x41, 0x69, 0x80]));
    expect(await extractTelemetryFromBuffer(movie([unrelated], [40], {}))).toBeNull();
    await expect(extractTelemetryFromBuffer(movie([teslaPayload(Buffer.from([0xff]))], [40], {}))).rejects.toThrow("Cannot decode Tesla vehicle data");
  });

  it("rejects non-finite measurements and unsafe sequence values", async () => {
    await expect(extractTelemetryFromBuffer(movie([teslaFrame(100, NaN)], [40], {}))).rejects.toThrow("vehicleSpeedMps must be finite");
    await expect(extractTelemetryFromBuffer(movie([teslaFrame(2 ** 54, 1)], [40], {}))).rejects.toThrow("not a safe integer");
  });

  it.each(["stts", "stsc", "stco", "stsz", "stsd"])("rejects unsupported %s versions", async (table) => {
    const source = movie([teslaFrame(1, 1)], [40], {});
    writeTableValue(source, table, 0, 0x01000000);
    await expect(extractTelemetryFromBuffer(source)).rejects.toThrow("Unsupported MP4");
  });

  it("rejects trailing table entries instead of ignoring them", async () => {
    const source = movie([teslaFrame(1, 1)], [40], {});
    writeTableValue(source, "stco", 4, 0);
    await expect(extractTelemetryFromBuffer(source)).rejects.toThrow("table size does not match entry count");
  });

  it("rejects a truncated one-byte SEI header", async () => {
    await expect(extractTelemetryFromBuffer(movie([nal(Buffer.from([6]))], [40], {}))).rejects.toThrow("Truncated H.264 SEI header");
  });

  it("rejects NAL lengths crossing a sample boundary", async () => {
    const source = movie([Buffer.concat([uint32(10), Buffer.from([6, 5])]), slice()], [40, 40], {});
    await expect(extractTelemetryFromBuffer(source)).rejects.toThrow("Invalid H.264 video data length");
  });

  it("rejects truncated NAL lengths and container boxes", async () => {
    await expect(extractTelemetryFromBuffer(movie([Buffer.from([0, 0])], [40], {}))).rejects.toThrow("Truncated H.264 video data length");
    const source = movie([teslaFrame(1, 1)], [40], {});
    await expect(extractTelemetryFromBuffer(source.subarray(0, source.length - 1))).rejects.toThrow("Invalid MP4 moov box size");
  });
});

describe("collecting driving data while the camera streams", () => {
  function source() {
    const picture = nal(Buffer.concat([Buffer.from([0x65]), Buffer.alloc(5000)]));
    return movie([
      Buffer.concat([teslaFrame(1, 0), picture]),
      Buffer.concat([teslaFrame(3, 3), teslaFrame(4, 4), picture]),
      Buffer.concat([picture, teslaFrame(2, 2)]),
    ], [40, 40, 40], { composition: [80, 120, 40], co64: true });
  }

  it.each([1, 17, 8192, 16000])("agrees with the full file across %d-byte network chunks", async (step) => {
    const input = source();
    const expected = await extractTelemetryFromBuffer(input);
    expect(expected?.frames.map((f) => f.frameSeqNo)).toEqual([1, 2, 3, 4]);
    const captured: TelemetryPackets[] = [];
    const feed = collectTelemetry(input.length, (packets) => captured.push(packets))(input.subarray(0, 4096), input.subarray(-2048));
    for (let at = 4096; at < input.length; at += step) feed(input.subarray(at, at + step));
    expect(captured).toHaveLength(1);
    input.fill(0);
    expect(await captured[0].decode()).toEqual(expected);
  });

  it("never publishes a partial stream or a different trailer", () => {
    const input = source();
    const captured: TelemetryPackets[] = [];
    const feed = collectTelemetry(input.length, (packets) => captured.push(packets))(input.subarray(0, 4096), Buffer.from(input.subarray(-2048)));
    feed(input.subarray(4096, -1));
    expect(captured).toHaveLength(0);
    expect(() => feed(Buffer.from([input.at(-1)! ^ 1]))).toThrow("trailer changed");
    expect(captured).toHaveLength(0);
  });

  function readerFor(input: Buffer) {
    const file = { id: "movie", name: "front.mp4", url: "https://example.org/movie", modifiedTime: "2026-01-01T00:00:00Z" };
    const fetchSource = vi.fn(async () => new Response(new Uint8Array(input)));
    const reader = new DrivingData({
      streamSource: (file) => ({ identity: file.id, headers: {}, url: file.url }), fetchSource,
    });
    return { file, fetchSource, reader };
  }

  it("does not reuse a result without a source revision", async () => {
    const { file, fetchSource, reader } = readerFor(source());
    const unknown = { ...file, modifiedTime: undefined };
    const signal = new AbortController().signal;
    await reader.read(unknown, signal);
    await reader.read(unknown, signal);
    expect(fetchSource).toHaveBeenCalledTimes(2);
  });

  it("shares one budget for pending packets and decoded results, and lets a source refresh win", async () => {
    const input = source();
    const replacement = movie([teslaFrame(50, 0)], [40], {});
    const { file, fetchSource, reader } = readerFor(replacement);
    const signal = new AbortController().signal;
    const start = (key: string) => reader.observe(key, input.length)!(input.subarray(0, 4096), input.subarray(-2048), signal);
    const first = start(file.id);
    const late = start(file.id);
    first(input.subarray(4096));
    const result = await reader.read(file, signal);
    expect(result).toEqual({ hasSei: true, ...await extractTelemetryFromBuffer(input) });
    expect(reader.observe(file.id, input.length)).toBeUndefined();
    expect(fetchSource).not.toHaveBeenCalled();
    const fresh = await reader.read(file, signal, true);
    expect(fresh).toEqual({ hasSei: true, ...await extractTelemetryFromBuffer(replacement) });
    late(input.subarray(4096));
    expect(await reader.read(file, signal)).toEqual(fresh);
    expect(fetchSource).toHaveBeenCalledOnce();
    for (let i = 0; i < 24; i++) start(String(i))(input.subarray(4096));
    await reader.read(file, signal);
    expect(fetchSource).toHaveBeenCalledTimes(2);
  });

  it("uses a finishing movie and releases cancelled viewers without a second read", async () => {
    const input = source();
    const { file, fetchSource, reader } = readerFor(input);
    const controller = new AbortController();
    const feed = reader.observe(file.id, input.length)!(input.subarray(0, 4096), input.subarray(-2048), controller.signal);
    const viewer = new AbortController();
    const stopped = reader.read(file, viewer.signal);
    const playing = reader.read(file, new AbortController().signal);
    viewer.abort();
    await expect(stopped).rejects.toMatchObject({ name: "AbortError" });
    expect(fetchSource).not.toHaveBeenCalled();
    feed(input.subarray(4096));
    expect(await playing).toEqual({ hasSei: true, ...await extractTelemetryFromBuffer(input) });
    expect(fetchSource).not.toHaveBeenCalled();
  });

  it.each(["close", "changed trailer"])("falls back immediately on %s during a pending read", async (reason) => {
    const input = source();
    const { file, fetchSource, reader } = readerFor(input);
    const controller = new AbortController();
    const feed = reader.observe(file.id, input.length)!(input.subarray(0, 4096), input.subarray(-2048), controller.signal);
    const pending = reader.read(file, new AbortController().signal);
    if (reason === "close") controller.abort();
    else {
      const bytes = Buffer.from(input.subarray(4096));
      bytes[bytes.length - 1] ^= 1;
      expect(() => feed(bytes)).toThrow("trailer changed");
    }
    await vi.waitFor(() => expect(fetchSource).toHaveBeenCalledOnce());
    expect(await pending).toEqual({ hasSei: true, ...await extractTelemetryFromBuffer(input) });
  });

  it("requires a complete trailing movie index and checks declared sample counts", async () => {
    const input = source();
    const start = collectTelemetry(input.length, () => { throw new Error("Unexpected publish"); });
    expect(() => start(input.subarray(0, 4096), input.subarray(-16))).toThrow("outside");
    writeTableValue(input, "stsz", 8, 0xffffffff);
    await expect(extractTelemetryFromBuffer(input)).rejects.toThrow("sample count");
  });
});
