import { Mp4Parser } from "./mp4-samples.js";
import { TelemetryPackets } from "./sei.js";

// A large, unusual keyframe should fall back to the normal reader instead
// of reserving a movie-sized buffer in the playback path.
const MAX_SAMPLE = 4 * 1024 * 1024;

/** Collect only driving data from a sequential MP4 read. The tail was a
 * separate range request. Publish nothing until we have checked it against
 * the actual end of this same download. */
export function collectTelemetry(size: number, save: (packets: TelemetryPackets) => void) {
  return (prefix: Buffer, trailer: Buffer) => {
    const samples = Mp4Parser.fromPlayback(prefix, trailer, size);
    const packets = new TelemetryPackets();
    const tailOffset = size - trailer.length;
    let index = 0;
    let consumed = 0;
    let partial: Buffer | undefined;

    function read(bytes: Uint8Array) {
      const chunk = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.length);
      const start = consumed;
      consumed += chunk.length;
      if (consumed > tailOffset) {
        const overlap = Math.max(start, tailOffset);
        if (!chunk.subarray(overlap - start).equals(trailer.subarray(overlap - tailOffset, consumed - tailOffset))) {
          throw new Error("Playback trailer changed");
        }
      }
      while (index < samples.length) {
        const sample = samples[index];
        if (sample.offset >= consumed) break;
        const end = sample.offset + sample.size;
        if (sample.offset >= start && end <= consumed) {
          packets.add(chunk.subarray(sample.offset - start, end - start), sample);
        } else {
          if (sample.size > MAX_SAMPLE) throw new Error("Oversized playback sample");
          if (sample.offset >= start) {
            // Reuse the same scratch space across network chunk boundaries.
            if (!partial || partial.length < sample.size) partial = Buffer.allocUnsafe(sample.size);
          }
          if (!partial || end <= start) throw new Error("Non-sequential playback samples");
          chunk.copy(partial, Math.max(0, start - sample.offset), Math.max(0, sample.offset - start), end - start);
          if (end > consumed) break;
          packets.add(partial.subarray(0, sample.size), sample);
        }
        index++;
      }
      if (consumed === size && index === samples.length) save(packets);
    }
    read(prefix);
    return read;
  };
}
