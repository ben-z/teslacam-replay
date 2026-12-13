function network() {
  return (navigator as Navigator & { connection?: { saveData?: boolean; effectiveType?: string } }).connection;
}

/** Respect the same network preferences before preparing code or video. */
export function canPrefetch(): boolean {
  const connection = network();
  return !connection?.saveData && !connection?.effectiveType?.endsWith("2g");
}

export function fastConnection(): boolean {
  const connection = network();
  return !connection?.saveData && connection?.effectiveType === "4g";
}
