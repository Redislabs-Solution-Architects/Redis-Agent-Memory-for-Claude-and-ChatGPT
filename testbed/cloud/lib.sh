# shellcheck shell=bash
# Shared helpers for testbed/cloud/up.sh and down.sh. Sourced, not executed.
#
# Rules kept by every helper:
# - Diagnostics go to stderr. Nothing here prints a secret.
# - Secrets travel through environment variables or 0600 files in a private
#   temporary directory, never through command-line arguments.

CLOUD_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$CLOUD_DIR/../.." && pwd)"
STATE_FILE="$CLOUD_DIR/.state.json"
INPUT_FILE="${TESTBED_CLOUD_ENV:-$CLOUD_DIR/.env.cloud}"
OUTPUT_FILE="${TESTBED_ENV_OUT:-$REPO_ROOT/.env.testbed}"

# Versions these scripts were checked against (see README.md in this folder).
REDISCTL_MIN_VERSION="0.14.0"
IRIS_MIN_VERSION="1.3.0"

REDISCTL="${REDISCTL:-redisctl}"
IRIS="${IRIS:-iris}"

log() { printf '[testbed/cloud] %s\n' "$*" >&2; }
die() { printf '[testbed/cloud] error: %s\n' "$*" >&2; exit 1; }

# version_ge A B: true when version A >= version B.
version_ge() {
  [ "$(printf '%s\n%s\n' "$2" "$1" | sort -V | head -n1)" = "$2" ]
}

require_cmd() {
  command -v "$1" >/dev/null 2>&1 || die "$1 is not installed. $2"
}

# load_inputs: read testbed/cloud/.env.cloud without echoing it.
load_inputs() {
  if [ -f "$INPUT_FILE" ]; then
    local mode
    mode="$(stat -c '%a' "$INPUT_FILE" 2>/dev/null || stat -f '%Lp' "$INPUT_FILE")"
    case "$mode" in
      600|400) ;;
      *) log "warning: $INPUT_FILE has mode $mode; run: chmod 600 $INPUT_FILE" ;;
    esac
    set -a
    # shellcheck disable=SC1090
    . "$INPUT_FILE"
    set +a
  else
    log "no $INPUT_FILE; using the current environment only"
  fi
  # redisctl reads REDIS_CLOUD_SECRET_KEY or REDIS_CLOUD_API_SECRET; iris reads
  # only REDIS_CLOUD_API_SECRET. Accept either spelling and export both.
  if [ -z "${REDIS_CLOUD_API_SECRET:-}" ] && [ -n "${REDIS_CLOUD_SECRET_KEY:-}" ]; then
    REDIS_CLOUD_API_SECRET="$REDIS_CLOUD_SECRET_KEY"
  fi
  if [ -n "${REDIS_CLOUD_API_SECRET:-}" ] && [ -z "${REDIS_CLOUD_SECRET_KEY:-}" ]; then
    REDIS_CLOUD_SECRET_KEY="$REDIS_CLOUD_API_SECRET"
  fi
  export REDIS_CLOUD_API_SECRET REDIS_CLOUD_SECRET_KEY
  # iris needs a profile of kind "cloud"; the file holds no secrets.
  export IRIS_CONFIG="${IRIS_CONFIG:-$CLOUD_DIR/iris.toml}"
  export IRIS_PROFILE="${IRIS_PROFILE:-cloud}"
}

require_cloud_keys() {
  [ -n "${REDIS_CLOUD_API_KEY:-}" ] || die "REDIS_CLOUD_API_KEY is not set (see testbed/cloud/env.cloud.example)"
  [ -n "${REDIS_CLOUD_API_SECRET:-}" ] || die "REDIS_CLOUD_API_SECRET is not set (see testbed/cloud/env.cloud.example)"
}

check_redisctl() {
  require_cmd "$REDISCTL" "Install it: brew install redis/homebrew-tap/redisctl, cargo install redisctl, or a release binary from https://github.com/redis/redisctl/releases"
  local v
  v="$("$REDISCTL" --version 2>/dev/null | awk '{print $2}')"
  [ -n "$v" ] || die "could not read the redisctl version"
  version_ge "$v" "$REDISCTL_MIN_VERSION" || die "redisctl $v is older than $REDISCTL_MIN_VERSION"
  log "redisctl $v"
}

check_iris() {
  require_cmd "$IRIS" "Install it: pip install 'redis-iris>=$IRIS_MIN_VERSION' (or pipx install redis-iris)"
  local v
  v="$("$IRIS" --version 2>/dev/null | awk '{print $NF}')"
  [ -n "$v" ] || die "could not read the iris version"
  version_ge "$v" "$IRIS_MIN_VERSION" || die "redis-iris $v is older than $IRIS_MIN_VERSION"
  log "redis-iris $v"
}

# make_private_dir: a 0700 directory outside the repository, so tools that
# append credential files to the nearest .gitignore never touch this checkout.
make_private_dir() {
  local dir
  dir="$(umask 077 && mktemp -d "${TMPDIR:-/tmp}/ram-testbed.XXXXXXXX")"
  chmod 700 "$dir"
  printf '%s' "$dir"
}

# dotenv_get FILE KEY: value of KEY in a dotenv file (last assignment wins),
# without sourcing the file. Strips one level of matching quotes.
dotenv_get() {
  local file="$1" key="$2" line value=""
  while IFS= read -r line || [ -n "$line" ]; do
    case "$line" in
      "$key="*) value="${line#"$key="}" ;;
      "export $key="*) value="${line#"export $key="}" ;;
    esac
  done <"$file"
  case "$value" in
    \"*\") value="${value#\"}"; value="${value%\"}" ;;
    \'*\') value="${value#\'}"; value="${value%\'}" ;;
  esac
  printf '%s' "$value"
}

state_get() {
  [ -f "$STATE_FILE" ] || { printf ''; return; }
  jq -r "$1 // empty" "$STATE_FILE"
}

# state_set JQ_FILTER [--arg name value ...]: update the state file atomically.
state_set() {
  local filter="$1"; shift
  local tmp
  [ -f "$STATE_FILE" ] || printf '{}\n' >"$STATE_FILE"
  tmp="$(mktemp "$STATE_FILE.XXXXXX")"
  jq "$@" "$filter" "$STATE_FILE" >"$tmp"
  mv "$tmp" "$STATE_FILE"
  chmod 600 "$STATE_FILE"
}
