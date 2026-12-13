// Tailscale's status --active --json lists peers with recent traffic.
// For a service VIP, the gateway may own an exact host route instead of
// the address itself. Never attribute traffic to a subnet or default route.
export function privateLink(status, address) {
  const peers = Object.values(status?.Peer ?? {});
  const host = address + "/32";
  const has = (list, value) => Array.isArray(list) && list.includes(value);
  const matches = peers.filter((peer) =>
    has(peer?.TailscaleIPs, address) || has(peer?.PrimaryRoutes, host) || has(peer?.AllowedIPs, host));
  const app = matches.length === 1 ? matches[0] : undefined;
  // Match the CLI's precedence. Relay is also set on direct connections.
  return {
    statusAvailable: Number(Boolean(status?.Peer)),
    matched: Number(Boolean(app)),
    direct: Number(Boolean(app?.CurAddr)),
    peerRelay: Number(!app?.CurAddr && Boolean(app?.PeerRelay)),
    derp: Number(!app?.CurAddr && !app?.PeerRelay && Boolean(app?.Relay)),
  };
}
