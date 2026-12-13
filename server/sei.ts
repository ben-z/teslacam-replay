import { Mp4Parser, type VideoSample } from "./mp4-samples.js";
import { readFile } from "fs/promises";
import path from "path";
import protobuf from "protobufjs";
import type { TelemetryFrame, TelemetryValues } from "../src/types.js";

export type SeiFrame = TelemetryFrame;

export interface TelemetryData {
  frameTimesMs: number[]; // precomputed start time for each telemetry frame
  frames: SeiFrame[];
}

// Load proto once
let seiMetadataType: protobuf.Type | null = null;
async function getProtoType(): Promise<protobuf.Type> {
  if (seiMetadataType) return seiMetadataType;
  const schema = await readFile(path.join(import.meta.dirname, "dashcam.proto"), "utf8");
  const root = protobuf.parse(schema).root;
  seiMetadataType = root.lookupType("SeiMetadata");
  // Preserve explicitly encoded zero/false values in the raw view. Proto3's
  // implicit presence otherwise drops them during decoding in protobufjs.
  for (const field of seiMetadataType.fieldsArray) {
    field.setOption("features", { field_presence: "EXPLICIT" });
  }
  return seiMetadataType;
}

/** Strip H.264 emulation prevention bytes (0x00 0x00 0x03 -> 0x00 0x00) */
function stripEmulationBytes(data: Uint8Array): Uint8Array {
  const out = new Uint8Array(data.byteLength);
  let length = 0;
  let zeros = 0;
  for (const byte of data) {
    if (zeros >= 2 && byte === 0x03) {
      zeros = 0;
      continue;
    }
    out[length++] = byte;
    zeros = byte === 0 ? zeros + 1 : 0;
  }
  return out.subarray(0, length);
}

// An H.264 SEI NAL can contain several messages, including buffering
// information before the Tesla metadata. Both type and length are
// sums of zero or more 0xff bytes and the terminating byte.
function userData(nal: Buffer): Uint8Array[] {
  const bytes = stripEmulationBytes(nal.subarray(1, -1));
  const messages: Uint8Array[] = [];
  let position = 0;
  function field() {
    let value = 0;
    while (bytes[position] === 0xff) {
      position++;
      value += 255;
    }
    return value + bytes[position++];
  }
  while (position < bytes.length) {
    const type = field();
    const size = field();
    if (!Number.isFinite(size) || position + size > bytes.length) {
      // Some single-message recordings use a fixed user-data length.
      // Keep the original decoder's whole-message interpretation there.
      return bytes[0] === 5 ? [bytes.subarray(2)] : [];
    }
    if (type === 5 && bytes[position] === 0x42) messages.push(bytes.subarray(position, position + size));
    position += size;
  }
  return messages;
}

function decodeSei(payload: Uint8Array, SeiMetadata: protobuf.Type): SeiFrame {
  let msg: Record<string, unknown>;
  let raw: Partial<TelemetryValues>;
  try {
    const decoded = SeiMetadata.decode(payload);
    msg = SeiMetadata.toObject(decoded, { defaults: true, longs: Number });
    raw = SeiMetadata.toObject(decoded, { defaults: false, longs: Number });
  } catch (error) {
    throw new Error("Cannot decode Tesla vehicle data", { cause: error });
  }
  const frame: SeiFrame = {
    version: msg.version as number,
    frameSeqNo: msg.frameSeqNo as number,
    vehicleSpeedMps: msg.vehicleSpeedMps as number,
    acceleratorPedalPosition: msg.acceleratorPedalPosition as number,
    steeringWheelAngle: msg.steeringWheelAngle as number,
    gearState: msg.gearState as number,
    autopilotState: msg.autopilotState as number,
    brakeApplied: msg.brakeApplied as boolean,
    blinkerOnLeft: msg.blinkerOnLeft as boolean,
    blinkerOnRight: msg.blinkerOnRight as boolean,
    latitudeDeg: msg.latitudeDeg as number,
    longitudeDeg: msg.longitudeDeg as number,
    headingDeg: msg.headingDeg as number,
    linearAccelerationMps2X: msg.linearAccelerationMps2X as number,
    linearAccelerationMps2Y: msg.linearAccelerationMps2Y as number,
    linearAccelerationMps2Z: msg.linearAccelerationMps2Z as number,
    raw,
  };
  if (!Number.isSafeInteger(frame.frameSeqNo)) throw new Error("Vehicle data frame sequence is not a safe integer");
  for (const [field, value] of Object.entries(frame)) {
    if (typeof value === "number" && !Number.isFinite(value)) throw new Error(`Vehicle data ${field} must be finite`);
  }
  return frame;
}

/** The normal full-file parser and the playback path must agree on every
 * frame. Copy only matching messages so retaining them never pins a movie.
 * Defer protobuf decoding until someone actually opens Driving data. */
export class TelemetryPackets {
  private readonly records: { payload: Uint8Array; timeMs: number }[] = [];
  private bytes = 0;

  get count() {
    return this.records.length;
  }

  add(data: Buffer, { nalLengthSize, timeMs }: VideoSample) {
    let cursor = 0;
    while (cursor < data.length) {
      if (nalLengthSize > data.length - cursor) throw new Error("Truncated H.264 video data length");
      const size = data.readUIntBE(cursor, nalLengthSize);
      cursor += nalLengthSize;
      if (!size || size > data.length - cursor) throw new Error("Invalid H.264 video data length");
      const start = cursor;
      cursor += size;
      if ((data[start] & 0x1f) !== 6) continue;
      if (size < 2) throw new Error("Truncated H.264 SEI header");
      const nal = data.subarray(start, cursor);
      if (!nal.includes(0x42)) continue;
      for (const message of userData(nal)) {
        // Tesla user data starts with consecutive 0x42 bytes followed by 0x69.
        let i = 0;
        while (message[i] === 0x42) i++;
        if (!i || message[i] !== 0x69) continue;
        this.bytes += message.length - i - 1;
        if (this.bytes > 4 * 1024 * 1024 || this.records.length >= 65_536) throw new Error("Too much driving data");
        this.records.push({ payload: message.slice(i + 1), timeMs });
      }
    }
  }

  async decode(): Promise<TelemetryData | null> {
    if (!this.records.length) return null;
    const type = await getProtoType();
    // Stable ordering preserves multiple messages inside the same sample.
    this.records.sort((a, b) => a.timeMs - b.timeMs);
    return {
      frames: this.records.map(({ payload }) => decodeSei(payload, type)),
      frameTimesMs: this.records.map(({ timeMs }) => timeMs),
    };
  }
}

/**
 * Extract telemetry from a Tesla dashcam MP4 file.
 * Returns null if the file has no SEI telemetry data.
 */
export async function extractTelemetry(
  filePath: string
): Promise<TelemetryData | null> {
  const buf = await readFile(filePath);
  return extractTelemetryFromBuffer(buf);
}

export async function extractTelemetryFromBuffer(
  buf: Buffer
): Promise<TelemetryData | null> {
  const packets = new TelemetryPackets();
  for (const sample of new Mp4Parser(buf).videoSamples()) {
    packets.add(buf.subarray(sample.offset, sample.offset + sample.size), sample);
  }
  return packets.decode();
}
