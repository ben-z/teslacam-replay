import { describe, expect, it } from "vitest";
import type { DriveEntry } from "./gdrive-lite.js";
import { matchingCopy } from "./recording-copies.js";
import { RequestTiming } from "./server-timing.js";

const original: DriveEntry = {
  id: "b", name: "2026-10-20_10-00-00-front.mp4", size: "414813",
  md5Checksum: "f".repeat(32), modifiedTime: "2026-10-24T00:00:00Z", mimeType: "video/mp4",
};

describe("camera copies", () => {
  it("keeps a stable source across pages and records only aggregate counts", () => {
    const copy = { ...original, id: "a", modifiedTime: "2026-10-29T00:00:00Z" };
    const timing = new RequestTiming();
    timing.run(() => {
      expect(matchingCopy(copy, original)).toBe(copy);
      expect(matchingCopy(original, copy)).toBe(copy);
      expect(matchingCopy(original, { ...original })).toBe(original);
    });
    expect(timing.header()).toContain('copies;desc="matched=2 repeated=1"');
    expect(timing.header()).not.toContain(original.name);
    expect(timing.header()).not.toContain(original.md5Checksum);
  });

  it.each([
    { md5Checksum: undefined }, { md5Checksum: "bad" }, { md5Checksum: "d".repeat(32) },
    { size: "414812" }, { id: "" }, { name: "other.mp4" }, { shortcutDetails: { targetId: original.id } },
    { id: original.id, modifiedTime: "2026-11-03T00:00:00Z" }, { id: original.id, url: "/different" },
  ])("rejects ambiguous matches %j", (change) => {
    const candidate = { ...original, id: "a", ...change };
    expect(() => matchingCopy(original, candidate)).toThrow("Duplicate recording file");
    expect(() => matchingCopy(candidate, original)).toThrow("Duplicate recording file");
  });
});
