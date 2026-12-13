// TeslaCam source files hold roughly a minute of video. Bound both known
// and chunked responses before handing them to the random-access SEI parser.
export const MAX_TELEMETRY_BYTES = Number(process.env.TELEMETRY_MAX_MIB || 256) * 1024 * 1024;
if (!Number.isSafeInteger(MAX_TELEMETRY_BYTES) || MAX_TELEMETRY_BYTES <= 0) {
  throw new Error("TELEMETRY_MAX_MIB must be a positive size");
}

export async function readVideo(response: Response, limit = MAX_TELEMETRY_BYTES): Promise<Buffer> {
  const length = response.headers.get("Content-Length");
  const size = length === null ? undefined : Number(length);
  if (response.status !== 200 || !response.body || (size !== undefined &&
    (!Number.isSafeInteger(size) || size <= 0 || size > limit))) {
    await response.body?.cancel();
    throw new Error("Invalid or oversized video response");
  }

  // Fill one buffer for normal Drive reads, avoiding a second movie-sized
  // allocation while concatenating the network chunks.
  const bytes = size === undefined ? null : Buffer.allocUnsafe(size);
  const chunks: Uint8Array[] = [];
  let offset = 0;
  for await (const chunk of response.body) {
    if (offset + chunk.length > (size ?? limit)) throw new Error("Oversized video response");
    if (bytes) bytes.set(chunk, offset);
    else chunks.push(chunk);
    offset += chunk.length;
  }
  if (!offset || (size !== undefined && offset !== size)) throw new Error("Incomplete video response");
  return bytes ?? Buffer.concat(chunks, offset);
}
