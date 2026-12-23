#!/usr/bin/env bash
# Show the local testbed's state: cluster, release, pods, published endpoints and .env.testbed.
# Prints no secret values. Exit status 0 when the Data Plane reports ready, 1 otherwise.
set -euo pipefail
# shellcheck source=common.sh source-path=SCRIPTDIR
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

load_env_local
apply_defaults

command -v kind >/dev/null 2>&1 || die "kind is not installed"
if ! cluster_exists; then
  log "No KinD cluster named $IRIS_KIND_CLUSTER; run testbed/local/up.sh"
  exit 1
fi
refresh_kubeconfig

log "Release"
helm --kubeconfig "$KUBECONFIG_FILE" --kube-context "$KUBE_CONTEXT" list -n "$IRIS_NAMESPACE" >&2 || true
log "Pods in $IRIS_NAMESPACE"
kn get pods -o wide >&2 || true
log "Testbed Services"
kn get svc -l app.kubernetes.io/managed-by=iris-testbed >&2 || true

ready=1
probe() { # probe <label> <url>
  local code
  code="$(curl --silent --max-time 3 -o /dev/null -w '%{http_code}' "$2" 2>/dev/null || true)"
  printf '  %-14s %-48s HTTP %s\n' "$1" "$2" "${code:-000}" >&2
}
log "Endpoints on 127.0.0.1"
probe "Data Plane" "http://127.0.0.1:$HOST_PORT_DP/health/readiness"
probe "Control Plane" "http://127.0.0.1:$HOST_PORT_CP/health/readiness"
probe "Console" "http://127.0.0.1:$HOST_PORT_UI/healthz"
dp_health="$(curl --silent --max-time 3 "http://127.0.0.1:$HOST_PORT_DP/health/readiness" 2>/dev/null || true)"
case "$dp_health" in *'"ready"'*) ready=0 ;; esac
if command -v redis-cli >/dev/null 2>&1; then
  printf '  %-14s redis://127.0.0.1:%s  %s\n' "Redis" "$HOST_PORT_REDIS" \
    "$(redis-cli -h 127.0.0.1 -p "$HOST_PORT_REDIS" ping 2>/dev/null || echo unreachable)" >&2
fi

if [ -f "$ENV_OUT" ]; then
  log ".env.testbed (values hidden)"
  sed -n 's/^\([A-Z_]*\)=.*/  \1 is set/p' "$ENV_OUT" >&2
else
  log "No .env.testbed; run testbed/local/up.sh"
fi
exit "$ready"
