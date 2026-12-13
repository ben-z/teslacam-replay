#!/usr/bin/env bash
# Shared by the before-rollout baseline and the live availability samples.
# Only the configured Tailnet ingress can select a destination.
private_ingress_ip() {
  local hostname="$1"
  jq -er --arg host "$hostname" '
    select(.spec.ingressClassName == "tailnet" and [.spec.rules[].host] == [$host]) |
    [.status.loadBalancer.ingress[]?.ip | select(. != null)] |
    select(length == 1) | .[0]
  ' | python3 -c '
import ipaddress
import sys

try:
    address = ipaddress.ip_address(sys.stdin.read().strip())
except ValueError:
    sys.exit(1)
if address not in ipaddress.ip_network("100.64.0.0/10"):
    sys.exit(1)
print(address)
'
}

# A runner can have working DNS before it can reach the private gateway.
# Record transport failures separately from HTTP responses. Never follow
# a redirect or fetch a recording to establish connectivity.
private_status() {
  local origin="$1" address="$2" host="${1#https://}" code
  if code="$(curl --disable --silent --noproxy "$host" \
    --resolve "$host:443:$address" --max-time 3 --output /dev/null \
    --write-out '%{http_code}' "$origin/api/version")"; then
    printf '%s' "$code"
  else
    printf '000'
  fi
}

private_baseline() {
  local origin="$1" address="$2" status misses=0
  for _ in {1..30}; do
    status="$(private_status "$origin" "$address")"
    if [[ "$status" != 000 ]]; then
      echo "Private HTTPS before rollout: HTTP $status after $misses transport failures."
      return
    fi
    misses=$((misses + 1))
    sleep 1
  done
  # An old release may itself need replacement. Keep final verification
  # mandatory even when we could not establish an availability baseline.
  echo "::warning::No HTTPS response before rollout after $misses transport failures."
}
