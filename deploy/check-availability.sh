#!/usr/bin/env bash
# Standalone observation using the existing deployment role. Never print
# pod names, event messages, addresses, credentials or response bodies.
set -euo pipefail
source "$(dirname "${BASH_SOURCE[0]}")/private-probe.sh"

if [[ ! "${TESLACAM_URL:-}" =~ ^https://[a-zA-Z0-9.-]+$ ]]; then
  echo "Expected an HTTPS origin." >&2
  exit 1
fi
readonly app=teslacam-replay
readonly namespace=teslacam-replay
address="$(kubectl -n "$namespace" get "ingress/$app-private" -o json |
  private_ingress_ip "${TESLACAM_URL#https://}")"

private_readiness "$namespace" "$app"
# Report only whether the control plane includes stable native sidecars.
# This observation never changes the workload or the gateway.
if kubectl version -o json | jq -e '.serverVersion | [.major, .minor] | map(capture("^(?<n>[0-9]+)").n | tonumber) >= [1,33]' >/dev/null; then
  echo "Stable native sidecar API available."
fi
kubectl -n "$namespace" get pods -l "app=$app" -o json |
  jq -r '[.items[] | select(.metadata.deletionTimestamp == null)] |
    "Active pods=\(length) restarts=\([.[].status | (.containerStatuses[]?, .initContainerStatuses[]?) | .restartCount] | add // 0)"'
kubectl -n "$namespace" get events -o json |
  jq -r --arg prefix "$app-" -f "$(dirname "${BASH_SOURCE[0]}")/pod-events.jq"

ok=0
transport=0
missing=0
other=0
for sample in {1..30}; do
  case "$(private_status "$TESLACAM_URL" "$address")" in
    200) ok=$((ok + 1)) ;;
    000) transport=$((transport + 1)) ;;
    404) missing=$((missing + 1)) ;;
    *) other=$((other + 1)) ;;
  esac
  if ((sample < 30)); then sleep 1; fi
done
echo "Private HTTPS without rollout: ok=$ok transport=$transport missing=$missing other=$other"
private_readiness "$namespace" "$app"
((ok == 30))
