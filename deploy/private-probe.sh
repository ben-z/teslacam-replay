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

private_readiness() {
  kubectl -n "$1" get "deployment/$2" --ignore-not-found -o json |
    jq -r '"Kubernetes replicas: desired=\(.spec.replicas // 0) ready=\(.status.readyReplicas // 0) available=\(.status.availableReplicas // 0) updated=\(.status.updatedReplicas // 0)"'
}

private_baseline() {
  local origin="$1" address="$2" status misses=0 errors=0
  for _ in {1..60}; do
    status="$(private_status "$origin" "$address")"
    if [[ "$status" == 200 ]]; then
      echo "Private HTTPS before rollout: HTTP 200 after $misses transport failures and $errors HTTP errors."
      return
    fi
    if ((misses + errors == 0)); then echo "Initial private HTTPS status: $status."; fi
    if [[ "$status" == 000 ]]; then
      misses=$((misses + 1))
      if ((misses >= 30)); then break; fi
    else
      errors=$((errors + 1))
    fi
    sleep 1
  done
  # An unhealthy release may need to be replaced. Final verification
  # remains mandatory even without a healthy baseline.
  echo "::warning::No healthy baseline after $misses transport failures and $errors HTTP errors."
}
