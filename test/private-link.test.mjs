import { describe, expect, it } from "vitest";
import { privateLink } from "./private-link.mjs";

const address = "100.90.80.70";
const host = address + "/32";
const unrelated = { TailscaleIPs: ["100.90.80.71"], AllowedIPs: ["100.90.80.0/24", "0.0.0.0/0"], Relay: "elsewhere" };

describe("benchmark route to the verified service", () => {
  it.each([
    [{ TailscaleIPs: [address], CurAddr: "direct", Relay: "region" }, "direct"],
    [{ PrimaryRoutes: [host], PeerRelay: "gateway", Relay: "region" }, "peerRelay"],
    [{ AllowedIPs: [host], Relay: "region" }, "derp"],
  ])("reports only the route flags for %j", (target, route) => {
    const status = { Peer: { unrelated, target } };
    expect(privateLink(status, address)).toEqual({
      statusAvailable: 1, matched: 1, direct: 0, derp: 0, peerRelay: 0, [route]: 1,
    });
  });

  it.each([
    undefined, { Peer: { unrelated } },
    { Peer: { a: null, b: { AllowedIPs: host, Relay: "region" } } },
    { Peer: { a: { AllowedIPs: [host], Relay: "region" }, b: { AllowedIPs: [host], CurAddr: "direct" } } },
  ])("leaves missing and ambiguous routes unknown (%j)", (status) => {
    expect(privateLink(status, address)).toEqual({
      statusAvailable: Number(!!status), matched: 0, direct: 0, peerRelay: 0, derp: 0,
    });
  });
});
