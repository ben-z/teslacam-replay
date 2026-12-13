#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")"
source ./private-probe.sh

origin=https://replay.test
host=replay.test
ip=100.64.8.9
ingress='{"spec":{"ingressClassName":"tailnet","rules":[{"host":"replay.test"}]},"status":{"loadBalancer":{"ingress":[{"ip":"100.64.8.9"}]}}}'
[[ "$(private_ingress_ip "$host" <<<"$ingress")" == "$ip" ]]
for invalid in "" "${ingress/tailnet/different}" "${ingress/replay.test/other.test}" \
  "${ingress/$ip/100.63.255.255}" "${ingress/$ip/100.128.0.0}" "${ingress/$ip/100.64.999.1}" \
  "${ingress/$ip/::1}" "$(jq '.status.loadBalancer.ingress += .status.loadBalancer.ingress' <<<"$ingress")"; do
  if private_ingress_ip "$host" <<<"$invalid" >/dev/null; then
    echo "Unexpected private address" >&2
    exit 1
  fi
done

# No network access. Check both the chosen target and how errors are
# classified even when curl prints an HTTP status before failing.
curl() {
  if [[ "$*" != "--disable --silent --noproxy $host --resolve $host:443:$ip --max-time 3 --output /dev/null --write-out %{http_code} $origin/api/version" ]]; then
    return 1
  fi
  printf '%s' "$response"
  return "$exit_code"
}
response=200
exit_code=28
[[ "$(private_status "$origin" "$ip")" == 000 ]]
exit_code=0
[[ "$(private_status "$origin" "$ip")" == 200 ]]
response=503
[[ "$(private_status "$origin" "$ip")" == 503 ]]
sleep() { :; }
[[ "$(private_baseline "$origin" "$ip")" == *"HTTP 503 after 0 transport failures." ]]
exit_code=28
[[ "$(private_baseline "$origin" "$ip")" == "::warning::"* ]]
echo "Passed private endpoint checks."
