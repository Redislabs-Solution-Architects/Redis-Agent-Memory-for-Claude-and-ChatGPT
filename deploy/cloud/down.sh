#!/usr/bin/env bash
# Delete what deploy/cloud/up.sh created, and nothing else.
#
#   deploy/cloud/down.sh [--yes] [--keep-env]
#
# Reads deploy/cloud/.state.json. Resources up.sh only reused (an existing
# database, a console-made store, a namespace that was already there) are left
# in place. Deleting the store deletes every session and memory in it.
# --keep-env keeps .env.deploy; by default it is removed with the resources.
set -euo pipefail

# shellcheck source-path=SCRIPTDIR source=lib.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

ASSUME_YES=0
KEEP_ENV=0
usage() {
  sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2
}
while [ $# -gt 0 ]; do
  case "$1" in
    -y|--yes) ASSUME_YES=1 ;;
    --keep-env) KEEP_ENV=1 ;;
    -h|--help) usage; exit 0 ;;
    *) usage; die "unknown argument: $1" ;;
  esac
  shift
done

require_cmd jq "Install jq (https://jqlang.org)."
[ -f "$STATE_FILE" ] || die "no $STATE_FILE: nothing recorded to delete"
load_inputs

NAME="$(state_get '.name')"
STORE_ID="$(state_get '.store.store_id')"
STORE_CREATED="$(state_get '.store.store_created')"
KEY_IDS="$(jq -r '[.store.key_id, (.store.extra_key_ids // [])[]] | map(select(. != null and . != "")) | join(" ")' "$STATE_FILE")"
NS_ID="$(state_get '.namespace.namespace_id')"
NS_CREATED="$(state_get '.namespace.created')"
SUB_ID="$(state_get '.database.subscription_id')"
DB_ID="$(state_get '.database.database_id')"
SUB_CREATED="$(state_get '.database.subscription_created')"
DB_CREATED="$(state_get '.database.database_created')"

PLAN=()
[ "$NS_CREATED" = true ] && [ "$STORE_CREATED" != true ] && PLAN+=("namespace $NS_ID (delete, or archive if it holds memories)")
[ "$STORE_CREATED" = true ] && PLAN+=("Agent Memory store $STORE_ID with all its sessions and memories")
for key in $KEY_IDS; do PLAN+=("agent key $key"); done
[ "$DB_CREATED" = true ] && PLAN+=("Essentials database $SUB_ID:$DB_ID with all its data")
[ "$SUB_CREATED" = true ] && PLAN+=("Essentials subscription $SUB_ID")
[ "$KEEP_ENV" -eq 0 ] && [ -f "$OUTPUT_FILE" ] && PLAN+=("local file $OUTPUT_FILE")

if [ "${#PLAN[@]}" -eq 0 ]; then
  log "deployment '$NAME' recorded no resources that up.sh created"
  rm -f "$STATE_FILE"
  exit 0
fi

log "deployment '$NAME' will delete:"
for item in "${PLAN[@]}"; do log "  - $item"; done
if [ "$ASSUME_YES" -ne 1 ]; then
  [ -t 0 ] || die "no terminal to confirm on; re-run with --yes"
  printf '[deploy/cloud] This cannot be undone. Type the deployment name (%s) to confirm: ' "$NAME" >&2
  read -r answer
  [ "$answer" = "$NAME" ] || die "cancelled"
fi

FAILED=0
step() { "$@" || { FAILED=1; log "warning: step failed: $1 ${2:-} ${3:-}"; return 1; }; }

# Namespaces go with their store. Remove one separately only when up.sh created
# it in a store it did not create (manual mode); that needs the store key.
if [ "$NS_CREATED" = true ] && [ "$STORE_CREATED" != true ]; then
  if [ -f "$OUTPUT_FILE" ] && command -v node >/dev/null 2>&1; then
    if RAM_TB_URL="$(dotenv_get "$OUTPUT_FILE" AGENT_MEMORY_BASE_URL)" \
      RAM_TB_STORE_ID="$(dotenv_get "$OUTPUT_FILE" AGENT_MEMORY_STORE_ID)" \
      RAM_TB_API_KEY="$(dotenv_get "$OUTPUT_FILE" AGENT_MEMORY_API_KEY)" \
      RAM_TB_NAMESPACE_ID="$NS_ID" node "$CLOUD_DIR/namespace.mjs" remove; then
      state_set 'del(.namespace)'
    else
      FAILED=1
    fi
  else
    log "warning: namespace $NS_ID kept: removing it needs $OUTPUT_FILE and node"
    FAILED=1
  fi
fi

if [ "$STORE_CREATED" = true ] || [ -n "$KEY_IDS" ]; then
  check_iris
  require_cloud_keys
fi

if [ "$STORE_CREATED" = true ]; then
  log "deleting Agent Memory store $STORE_ID"
  if step "$IRIS" --no-input agent-memory service delete "$STORE_ID" --yes >&2; then
    state_set 'del(.store.store_id) | .store.store_created = false | del(.namespace)'
  fi
fi

# Deleting a store leaves its keys in the Identity Service; revoke ours.
if [ -n "$KEY_IDS" ]; then
  log "revoking agent key(s): $KEY_IDS"
  # shellcheck disable=SC2086 # KEY_IDS is a space-separated list of key ids
  if step "$IRIS" --no-input identity keys revoke $KEY_IDS --product agent-memory --yes >&2; then
    state_set 'del(.store.key_id) | del(.store.extra_key_ids)'
  fi
fi

if [ "$DB_CREATED" = true ] || [ "$SUB_CREATED" = true ]; then
  check_redisctl
  require_cloud_keys
fi

if [ "$DB_CREATED" = true ]; then
  log "deleting Essentials database $SUB_ID:$DB_ID"
  if step "$REDISCTL" cloud fixed-database delete "$SUB_ID:$DB_ID" --force --wait --wait-timeout 900 >&2; then
    state_set '.database.database_created = false'
  fi
fi

if [ "$SUB_CREATED" = true ]; then
  if [ "$FAILED" -eq 0 ]; then
    log "deleting Essentials subscription $SUB_ID"
    if step "$REDISCTL" cloud fixed-subscription delete "$SUB_ID" --force --wait --wait-timeout 900 >&2; then
      state_set '.database.subscription_created = false'
    fi
  else
    log "warning: subscription $SUB_ID kept because an earlier step failed; re-run down.sh"
  fi
fi

if [ "$FAILED" -ne 0 ]; then
  die "some resources remain; $STATE_FILE still lists them. Fix the error above and re-run down.sh"
fi

if [ "$KEEP_ENV" -eq 0 ] && [ -f "$OUTPUT_FILE" ]; then
  rm -f "$OUTPUT_FILE"
  log "removed $OUTPUT_FILE"
fi
rm -f "$STATE_FILE"
log "deployment '$NAME' is down"
