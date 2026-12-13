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
[[ "$(private_baseline "$origin" "$ip")" == *"::warning::"*'0 transport failures and 60 HTTP errors.' ]]
exit_code=28
[[ "$(private_baseline "$origin" "$ip")" == *"::warning::"*'30 transport failures and 0 HTTP errors.' ]]
sleep() { response=200; }
exit_code=0
[[ "$(private_baseline "$origin" "$ip")" == *'HTTP 200 after 0 transport failures and 1 HTTP errors.' ]]

# Exercise the read-only workflow with stubbed cluster and network calls.
kubectl() {
  case "$*" in
    'version -o json') echo '{"serverVersion":{"major":"1","minor":"33+"}}' ;;
    *'get ingress/'*) echo "$ingress" ;;
    *'get deployment/'*) echo '{"spec":{"replicas":1},"status":{"readyReplicas":1}}' ;;
    *'get pods'*) echo '{"items":[{"status":{"containerStatuses":[{"restartCount":1}],"initContainerStatuses":[{"restartCount":2}]}},{"metadata":{"deletionTimestamp":"ignored"},"status":{"containerStatuses":[{"restartCount":5}]}}]}' ;;
    *'get events'*) echo '{"items":[{"involvedObject":{"kind":"Pod","name":"teslacam-replay-private"},"reason":"Evicted","count":2,"message":"private-payload"}]}' ;;
    *) return 1 ;;
  esac
}
sleep() { :; }
TESLACAM_URL="$origin"
response=200
result="$(source ./check-availability.sh)"
[[ "$result" == *"desired=1 ready=1"* && "$result" == *"evicted=2"* && "$result" == *"ok=30"* ]]
[[ "$result" != *"private-payload"* && "$result" != *"teslacam-replay-private"* ]]
[[ "$result" == *"Stable native sidecar API available."*"Active pods=1 restarts=3"* ]]
[[ "$result" == *"Retained probe groups=0"*'newestAgeSeconds=-1'* ]]

# A retained event group can summarize several failed probes. Count the
# group once by its latest timestamp, and keep the total failure count.
summary="$(jq -r --arg prefix 'teslacam-replay-' -f pod-events.jq <<'JSON'
{"items":[
  {"involvedObject":{"kind":"Pod","name":"teslacam-replay-private","uid":"one","fieldPath":"main"},"reason":"Started","lastTimestamp":"2026-06-07T10:00:00Z"},
  {"involvedObject":{"kind":"Pod","name":"teslacam-replay-private","uid":"one","fieldPath":"main"},"reason":"Unhealthy","count":4,"lastTimestamp":"2026-06-07T10:01:01Z","message":"Liveness probe failed private-path timed out"},
  {"involvedObject":{"kind":"Pod","name":"teslacam-replay-private","uid":"one","fieldPath":"main"},"reason":"Unhealthy","series":{"count":2,"lastObservedTime":"2026-06-07T10:00:08.050001Z"},"message":"Readiness probe failed private-url connection refused"},
  {"involvedObject":{"kind":"Pod","name":"teslacam-replay-private","uid":"two","fieldPath":"main"},"reason":"Unhealthy","eventTime":"2026-06-07T10:00:09Z"},
  {"involvedObject":{"kind":"Pod","name":"teslacam-replay-private","uid":"one","fieldPath":"sidecar"},"reason":"Unhealthy","lastTimestamp":"2026-06-07T10:00:11Z"},
  {"involvedObject":{"kind":"Pod","name":"teslacam-replay-private","uid":"one","fieldPath":"main"},"reason":"Killing","lastTimestamp":"2026-06-07T10:00:50Z"},
  {"involvedObject":{"kind":"Pod","name":"other-app"},"reason":"Unhealthy","count":20}
]}
JSON
)"
[[ "$summary" == *"unhealthy=8"*'groups=4 readiness=1 liveness=1 refused=1 timeout=1 within30s=1 later=1 unpaired=2 newestAgeSeconds='* ]]
[[ "$summary" == *"within 30s of shutdown=1 laterThanStartupWithoutShutdown=0"* ]]
[[ "$summary" != *private* && "$summary" != *'newestAgeSeconds=-1'* ]]
response=404
if result="$(source ./check-availability.sh)"; then exit 1; fi
[[ "$result" == *"missing=30"* ]]
# Server preflight can include the other manifest objects. A missing
# restart policy must block deployment even when image digests match.
deployment='{"kind":"Deployment","metadata":{"name":"teslacam-replay"},"spec":{"template":{"spec":{
  "containers":[{"name":"teslacam-replay","image":"example/app"}],
  "initContainers":[{"name":"gdrive-serve-lite","image":"example/drive","restartPolicy":"Always"}]
}}}}'
pod_matches() {
  jq -es --arg app example/app --arg gateway example/drive -f check-pod.jq >/dev/null
}
pod_matches <<<"$deployment"
printf '%s\n' "$deployment" '{"kind":"Service"}' | pod_matches
jq '{kind:"List",items:[{kind:"Service"},.]}' <<<"$deployment" | pod_matches
for filter in 'del(.spec.template.spec.initContainers[0].restartPolicy)' \
  '.spec.template.spec.initContainers[0].image = "old"' \
  '.spec.template.spec.containers[0].image = "old"' \
  '.metadata.name = "other"'; do
  if jq "$filter" <<<"$deployment" | pod_matches; then exit 1; fi
done
echo "Passed private endpoint checks."
