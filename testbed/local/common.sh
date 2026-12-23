#!/usr/bin/env bash
# Shared settings and helpers for up.sh, down.sh and status.sh. Source it; do not run it.
# Bash 3.2 compatible (macOS /bin/bash): no associative arrays, no mapfile, guarded empty arrays.
# Every diagnostic goes to stderr. Secrets never reach stdout, stderr, or a command line.
# The constants below are used by the scripts that source this file.
# shellcheck disable=SC2034

TESTBED_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$TESTBED_DIR/../.." && pwd)"
WORK_DIR="$TESTBED_DIR/.work"
ENV_LOCAL="$TESTBED_DIR/.env.local"
ENV_OUT="$REPO_ROOT/.env.testbed"
KUBECONFIG_FILE="$WORK_DIR/kubeconfig"

# Host ports published by kind-config.yaml (127.0.0.1 only) and the NodePorts behind them.
HOST_PORT_DP=19000
HOST_PORT_CP=19100
HOST_PORT_IDS=19200
HOST_PORT_REDIS=16379
HOST_PORT_UI=18080
NODE_PORT_DP=30900
NODE_PORT_CP=30910
NODE_PORT_IDS=30920
NODE_PORT_REDIS=30637
NODE_PORT_UI=30880

log() { printf '==> %s\n' "$*" >&2; }
warn() { printf 'warning: %s\n' "$*" >&2; }
die() { printf 'error: %s\n' "$*" >&2; exit 1; }

# load_env_local: read testbed/local/.env.local if present. Values already in the environment win.
load_env_local() {
  [ -f "$ENV_LOCAL" ] || return 0
  local line key value
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in ''|'#'*) continue ;; esac
    case "$line" in *=*) ;; *) continue ;; esac
    key="${line%%=*}"
    value="${line#*=}"
    key="${key#export }"
    case "$key" in *[!A-Za-z0-9_]*|'') continue ;; esac
    # Strip one pair of surrounding quotes.
    case "$value" in \"*\") value="${value#\"}"; value="${value%\"}" ;; \'*\') value="${value#\'}"; value="${value%\'}" ;; esac
    if [ -z "${!key+set}" ]; then
      printf -v "$key" '%s' "$value"
      export "${key?}"
    fi
  done <"$ENV_LOCAL"
}

apply_defaults() {
  IRIS_CHART_VERSION="${IRIS_CHART_VERSION:-1.1.2}"
  IRIS_KIND_CLUSTER="${IRIS_KIND_CLUSTER:-iris-testbed}"
  IRIS_NAMESPACE="${IRIS_NAMESPACE:-redis-ai}"
  IRIS_RELEASE="${IRIS_RELEASE:-iris}"
  IRIS_MEMORY_ONLY="${IRIS_MEMORY_ONLY:-0}"
  IRIS_HELM_TEST="${IRIS_HELM_TEST:-1}"
  IRIS_HELM_TIMEOUT="${IRIS_HELM_TIMEOUT:-20m}"
  TESTBED_STORE_NAME="${TESTBED_STORE_NAME:-bridge-testbed}"
  TESTBED_OWNER_ID="${TESTBED_OWNER_ID:-testbed-user}"
  TESTBED_NAMESPACE_NAME="${TESTBED_NAMESPACE_NAME:-project-memory}"
  TESTBED_AGENT_ID="${TESTBED_AGENT_ID:-shared-agent}"
  KUBE_CONTEXT="kind-$IRIS_KIND_CLUSTER"
}

# kc: kubectl pinned to the testbed's own kubeconfig and context, whatever the user's current one is.
kc() { command kubectl --kubeconfig "$KUBECONFIG_FILE" --context "$KUBE_CONTEXT" "$@"; }
kn() { kc -n "$IRIS_NAMESPACE" "$@"; }

cluster_exists() { kind get clusters 2>/dev/null | grep -qx "$IRIS_KIND_CLUSTER"; }

# refresh_kubeconfig: write the cluster's kubeconfig to .work (never to ~/.kube/config).
refresh_kubeconfig() {
  mkdir -p "$WORK_DIR"
  chmod 700 "$WORK_DIR"
  (umask 077 && kind get kubeconfig --name "$IRIS_KIND_CLUSTER" >"$KUBECONFIG_FILE")
}

# secret_value <secret> <key>: decoded value of a Secret key, on stdout for capture into a variable.
secret_value() {
  kn get secret "$1" -o "go-template={{index .data \"$2\" | base64decode}}"
}

# env_get <file> <KEY>: value of KEY=... in a dotenv file this testbed wrote (no sourcing).
env_get() {
  [ -f "$1" ] || return 0
  sed -n "s/^$2=//p" "$1" | tail -n 1
}

# curl_auth_config <token>: a curl config line carrying the bearer header, so the token never
# appears in a process argument list. Use as: curl --config <(curl_auth_config "$t") ...
curl_auth_config() {
  local t="$1"
  t="${t//\\/\\\\}"
  t="${t//\"/\\\"}"
  printf 'header = "Authorization: Bearer %s"\n' "$t"
}

# api <METHOD> <URL> <TOKEN> [JSON_BODY]: JSON response on stdout; non-zero on HTTP errors, with
# the (token-free) error body on stderr.
api() {
  local method="$1" url="$2" token="$3" body="${4-}" out status
  out="$(mktemp "$WORK_DIR/resp.XXXXXX")"
  if [ -n "$body" ]; then
    status="$(curl --silent --show-error --max-time 30 -o "$out" -w '%{http_code}' -X "$method" \
      -H 'Accept: application/json' -H 'Content-Type: application/json' \
      --config <(curl_auth_config "$token") --data-binary "$body" "$url")" || status=000
  else
    status="$(curl --silent --show-error --max-time 30 -o "$out" -w '%{http_code}' -X "$method" \
      -H 'Accept: application/json' --config <(curl_auth_config "$token") "$url")" || status=000
  fi
  case "$status" in
    2??) cat "$out"; rm -f "$out"; return 0 ;;
    *)
      printf '%s %s -> HTTP %s: %s\n' "$method" "${url%%\?*}" "$status" "$(head -c 400 "$out" 2>/dev/null)" >&2
      rm -f "$out"
      return 1
      ;;
  esac
}
