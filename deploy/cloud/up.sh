#!/usr/bin/env bash
# Provision a Redis Cloud deployment for this bridge and write .env.deploy.
#
#   deploy/cloud/up.sh [--yes]
#
# 1. A Redis Cloud Essentials database (free by default) through redisctl.
# 2. A Redis Agent Memory store in that database, plus its agent key, through
#    the iris CLI (or console-made values in manual mode).
# 3. The bridge owner's personal namespace in the store.
# 4. .env.deploy at the repository root (mode 0600).
#
# Created resource IDs go to deploy/cloud/.state.json; down.sh deletes only
# those. Paid mode creates billed resources: see deploy/cloud/README.md.
# shellcheck disable=SC2016 # jq programs passed to state_set use $variables on purpose
set -euo pipefail

# shellcheck source-path=SCRIPTDIR source=lib.sh
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/lib.sh"

ASSUME_YES=0
usage() {
  sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//' >&2
}
while [ $# -gt 0 ]; do
  case "$1" in
    -y|--yes) ASSUME_YES=1 ;;
    -h|--help) usage; exit 0 ;;
    *) usage; die "unknown argument: $1" ;;
  esac
  shift
done

confirm() {
  [ "$ASSUME_YES" -eq 1 ] && return 0
  [ -t 0 ] || die "$1 Re-run with --yes to confirm without a terminal."
  local answer
  printf '[deploy/cloud] %s Continue? [y/N] ' "$1" >&2
  read -r answer
  case "$answer" in y|Y|yes|YES) ;; *) die "cancelled" ;; esac
}

# ---------------------------------------------------------------------------
# Preflight
# ---------------------------------------------------------------------------
load_inputs
require_cmd jq "Install jq (https://jqlang.org)."
require_cloud_keys

NAME="${DEPLOY_NAME:-ram-bridge}"
DB_MODE="${CLOUD_DB_MODE:-free}"
STORE_MODE="${CLOUD_STORE_MODE:-iris}"
OWNER_ID="${DEPLOY_OWNER_ID:-$NAME-user}"
NAMESPACE_LABEL="${DEPLOY_NAMESPACE:-project-memory}"
KEY_EXPIRES="${AGENT_KEY_EXPIRES:-30d}"

# redisctl quick-database's rule for names; reused for the store name.
[[ "$NAME" =~ ^[a-z][a-z0-9-]{1,38}[a-z0-9]$ && "$NAME" != *--* ]] \
  || die "DEPLOY_NAME must match ^[a-z][a-z0-9-]{1,38}[a-z0-9]\$ with no double hyphen"
case "$DB_MODE" in free|paid|existing) ;; *) die "CLOUD_DB_MODE must be free, paid or existing" ;; esac
case "$STORE_MODE" in iris|manual) ;; *) die "CLOUD_STORE_MODE must be iris or manual" ;; esac

check_redisctl
[ "$STORE_MODE" = iris ] && check_iris

STATE_NAME="$(state_get '.name')"
if [ -n "$STATE_NAME" ] && [ "$STATE_NAME" != "$NAME" ]; then
  die "$STATE_FILE belongs to deployment '$STATE_NAME'; run down.sh first or set DEPLOY_NAME=$STATE_NAME"
fi
state_set '.name = $n | .version = 1 | .created_at = (.created_at // (now | todate))' --arg n "$NAME"

PRIV="$(make_private_dir)"
trap 'rm -rf "$PRIV"' EXIT

# Run redisctl with JSON on stdout; its spinners and errors stay on stderr.
rc() { "$REDISCTL" "$@" -o json; }

fixed_sub_id_by_name() {
  rc cloud fixed-subscription list | jq -r --arg n "$1" \
    '[(.subscriptions // [])[] | select(.name == $n) | .id] | first // empty'
}

# ---------------------------------------------------------------------------
# 1. Database
# ---------------------------------------------------------------------------
DB_ENV="$PRIV/db.env"
SUB_ID="$(state_get '.database.subscription_id')"
DB_ID="$(state_get '.database.database_id')"

write_db_credentials() {
  # Connection string goes to a 0600 file in $PRIV, never to stdout.
  rc cloud workflow database-credentials --subscription-id "$SUB_ID" --database-id "$DB_ID" \
    --output-credentials "$DB_ENV" --variable REDIS_URL >/dev/null
}

if [ -n "$DB_ID" ]; then
  log "reusing database $SUB_ID:$DB_ID from $STATE_FILE"
  write_db_credentials
elif [ "$DB_MODE" = free ]; then
  SUB_NAME="redisctl-$NAME"   # quick-database names its subscription this way
  PRE_SUB="$(fixed_sub_id_by_name "$SUB_NAME")"
  log "creating or reusing the free Essentials database '$NAME' (subscription $SUB_NAME)"
  REPORT="$(rc cloud workflow quick-database --name "$NAME" \
    --output-credentials "$DB_ENV" --variable REDIS_URL)"
  DB_ID="$(jq -r '.database.id' <<<"$REPORT")"
  DB_STATUS="$(jq -r '.status' <<<"$REPORT")"
  SUB_ID="$(fixed_sub_id_by_name "$SUB_NAME")"
  [ -n "$SUB_ID" ] && [ -n "$DB_ID" ] || die "quick-database finished but the subscription or database id is missing"
  DB_CREATED=true; [ "$DB_STATUS" = reused ] && DB_CREATED=false
  SUB_CREATED=true; [ -n "$PRE_SUB" ] && SUB_CREATED=false
  state_set '.database = {mode: "free", subscription_id: $s, database_id: $d,
      subscription_created: $sc, database_created: $dc, region: $r}' \
    --arg s "$SUB_ID" --arg d "$DB_ID" --argjson sc "$SUB_CREATED" --argjson dc "$DB_CREATED" \
    --arg r "$(jq -r '.database.region // ""' <<<"$REPORT")"
  log "database $SUB_ID:$DB_ID ($DB_STATUS)"
elif [ "$DB_MODE" = existing ]; then
  SUB_ID="${CLOUD_SUBSCRIPTION_ID:?CLOUD_SUBSCRIPTION_ID is required in existing mode}"
  DB_ID="${CLOUD_DATABASE_ID:?CLOUD_DATABASE_ID is required in existing mode}"
  state_set '.database = {mode: "existing", subscription_id: $s, database_id: $d,
      subscription_created: false, database_created: false}' --arg s "$SUB_ID" --arg d "$DB_ID"
  write_db_credentials
  log "using existing database $SUB_ID:$DB_ID (down.sh will not delete it)"
else
  # Paid Essentials: subscription on a priced plan, then a database on the newest Redis.
  PAYMENT_ID="${CLOUD_PAYMENT_METHOD_ID:?CLOUD_PAYMENT_METHOD_ID is required in paid mode (redisctl cloud payment-method list)}"
  PLANS="$(rc cloud fixed-subscription list-plans)"
  if [ -n "${CLOUD_PLAN_ID:-}" ]; then
    PLAN="$(jq -c --argjson id "$CLOUD_PLAN_ID" '[(.plans // .)[] | select(.id == $id)] | first // empty' <<<"$PLANS")"
  else
    PLAN="$(jq -c --arg p "${CLOUD_PROVIDER:-AWS}" --arg r "${CLOUD_REGION:-us-east-1}" '
      [(.plans // .)[] | select((.provider // "" | ascii_upcase) == ($p | ascii_upcase)
        and .region == $r and (.price // 0) > 0 and (.redisFlex // false) == false)]
      | sort_by(.price) | first // empty' <<<"$PLANS")"
  fi
  [ -n "$PLAN" ] || die "no matching Essentials plan; list them with: $REDISCTL cloud fixed-subscription list-plans -o json"
  PLAN_ID="$(jq -r '.id' <<<"$PLAN")"
  PLAN_DESC="$(jq -r '"\(.name // "plan") \(.id): \(.provider) \(.region), \(.price) \(.priceCurrency // "") per \(.pricePeriod // "period")"' <<<"$PLAN")"
  confirm "Paid mode creates a BILLED Essentials subscription ($PLAN_DESC) until down.sh deletes it."

  SUB_NAME="$NAME"
  [ -z "$(fixed_sub_id_by_name "$SUB_NAME")" ] \
    || die "an Essentials subscription named '$SUB_NAME' already exists; choose another DEPLOY_NAME"
  log "creating Essentials subscription '$SUB_NAME' on plan $PLAN_ID"
  set +e
  rc cloud fixed-subscription create --name "$SUB_NAME" --plan-id "$PLAN_ID" \
    --payment-method credit-card --payment-method-id "$PAYMENT_ID" \
    --wait --wait-timeout 1200 >"$PRIV/sub.json"
  CREATE_RC=$?
  set -e
  # Record the subscription even when waiting failed, so down.sh can remove it.
  SUB_ID="$(jq -r '.response.resourceId // empty' "$PRIV/sub.json" 2>/dev/null || true)"
  [ -n "$SUB_ID" ] || SUB_ID="$(fixed_sub_id_by_name "$SUB_NAME")"
  if [ -n "$SUB_ID" ]; then
    state_set '.database = {mode: "paid", subscription_id: $s, subscription_created: true,
        database_created: false, plan_id: $p}' --arg s "$SUB_ID" --arg p "$PLAN_ID"
  fi
  [ "$CREATE_RC" -eq 0 ] && [ -n "$SUB_ID" ] || die "subscription create failed (recorded id: ${SUB_ID:-none})"

  VERSION="${CLOUD_REDIS_VERSION:-}"
  if [ -z "$VERSION" ]; then
    VERSION="$(rc cloud fixed-subscription redis-versions --subscription "$SUB_ID" \
      | jq -r '(.redisVersions // [])[] | select((.isPreview // false) == false) | .version' \
      | sort -V | awk -v max="${CLOUD_REDIS_VERSION_MAX:-8.8}" '
          { split($0, a, "."); split(max, m, ".");
            if (a[1] + 0 < m[1] + 0 || (a[1] + 0 == m[1] + 0 && a[2] + 0 <= m[2] + 0)) keep = $0 }
          END { print keep }')"
  fi
  [ -n "$VERSION" ] || die "could not choose a Redis version; set CLOUD_REDIS_VERSION"
  jq -n --arg n "$NAME" --arg v "$VERSION" '{name: $n, redisVersion: $v}' >"$PRIV/db-request.json"
  log "creating database '$NAME' (Redis $VERSION) in subscription $SUB_ID"
  set +e
  rc cloud fixed-database create "$SUB_ID" --data "@$PRIV/db-request.json" \
    --wait --wait-timeout 900 >"$PRIV/db.json"
  CREATE_RC=$?
  set -e
  DB_ID="$(jq -r '.response.resourceId // empty' "$PRIV/db.json" 2>/dev/null || true)"
  if [ -z "$DB_ID" ]; then
    DB_ID="$(rc cloud fixed-database list "$SUB_ID" | jq -r --arg n "$NAME" '
      [(.subscription.databases // .databases // .)[]? | select(.name == $n) | .databaseId] | first // empty')"
  fi
  [ -n "$DB_ID" ] && state_set '.database.database_id = $d | .database.database_created = true | .database.redis_version = $v' \
    --arg d "$DB_ID" --arg v "$VERSION"
  [ "$CREATE_RC" -eq 0 ] && [ -n "$DB_ID" ] || die "database create failed (recorded id: ${DB_ID:-none})"
  write_db_credentials
  log "database $SUB_ID:$DB_ID ready"
fi

REDIS_URL="$(dotenv_get "$DB_ENV" REDIS_URL)"
[ -n "$REDIS_URL" ] || log "warning: no REDIS_URL was written for the database; AGENT_MEMORY_REDIS_URL stays empty"

# ---------------------------------------------------------------------------
# 2. Agent Memory store and agent key
# ---------------------------------------------------------------------------
STORE_ENV="$PRIV/store.env"
STORE_ID="$(state_get '.store.store_id')"

if [ "$STORE_MODE" = manual ]; then
  BASE_URL="${AGENT_MEMORY_BASE_URL:?AGENT_MEMORY_BASE_URL is required in manual store mode}"
  STORE_ID="${AGENT_MEMORY_STORE_ID:?AGENT_MEMORY_STORE_ID is required in manual store mode}"
  API_KEY="${AGENT_MEMORY_API_KEY:?AGENT_MEMORY_API_KEY is required in manual store mode}"
  state_set '.store = {mode: "manual", store_id: $s, store_created: false}' --arg s "$STORE_ID"
  log "using console-created store $STORE_ID (down.sh will not delete it)"
else
  if [ -z "$STORE_ID" ]; then
    # Wait until Agent Memory lists the database as ready and eligible. Assumes
    # the iris databaseId equals the Redis Cloud database id (TODO: verify live).
    log "waiting for Agent Memory to accept database $DB_ID"
    deadline=$((SECONDS + 300))
    while :; do
      ROW="$("$IRIS" --json --no-input agent-memory databases list \
        | jq -c --arg d "$DB_ID" '[(.items // [])[] | select((.databaseId | tostring) == $d)] | first // empty')"
      if [ -n "$ROW" ] && [ "$(jq -r '.ready' <<<"$ROW")" = true ]; then
        [ "$(jq -r '.eligible' <<<"$ROW")" = true ] \
          || die "database $DB_ID cannot hold a store; unmet: $(jq -r '(.unmetRequirements // []) | join(", ")' <<<"$ROW")"
        break
      fi
      [ "$SECONDS" -lt "$deadline" ] || die "database $DB_ID was not listed as ready by '$IRIS agent-memory databases list' after 300s"
      sleep 10
    done
    log "creating Agent Memory store '$NAME' and minting its agent key (expires $KEY_EXPIRES)"
    # --write-env puts the key in a 0600 file; with it, --json reports the key as null.
    CREATED="$("$IRIS" --json --no-input agent-memory service create --name "$NAME" \
      --database-id "$DB_ID" --write-env "$STORE_ENV" --expires "$KEY_EXPIRES")"
    STORE_ID="$(jq -r '.storeId // empty' <<<"$CREATED")"
    [ -n "$STORE_ID" ] || die "iris returned no store id"
    state_set '.store = {mode: "iris", store_id: $s, store_created: true, key_id: $k, key_owner_id: $o}' \
      --arg s "$STORE_ID" --arg k "$(jq -r '.keyId // ""' <<<"$CREATED")" \
      --arg o "$(jq -r '.ownerId // ""' <<<"$CREATED")"
  else
    log "store $STORE_ID already exists (from $STATE_FILE); minting a new agent key"
    MINTED="$("$IRIS" --json --no-input agent-memory service key "$STORE_ID" \
      --name "$NAME-agent-$(date +%Y%m%d%H%M%S)" --write "$STORE_ENV" --expires "$KEY_EXPIRES")"
    state_set '.store.extra_key_ids = ((.store.extra_key_ids // []) + [$k])' \
      --arg k "$(jq -r '.keyId // ""' <<<"$MINTED")"
  fi
  BASE_URL="$(dotenv_get "$STORE_ENV" IRIS_AGENT_MEMORY_URL)"
  API_KEY="$(dotenv_get "$STORE_ENV" IRIS_AGENT_MEMORY_API_KEY)"
  [ -n "$BASE_URL" ] && [ -n "$API_KEY" ] || die "iris did not write IRIS_AGENT_MEMORY_URL and IRIS_AGENT_MEMORY_API_KEY"
fi
BASE_URL="${BASE_URL%/}"

KEY_OWNER="$(state_get '.store.key_owner_id')"
if [ -n "$KEY_OWNER" ] && [ -z "${DEPLOY_OWNER_ID:-}" ]; then
  OWNER_ID="$KEY_OWNER"   # a key bound to an owner only acts as that owner
fi

if [ "$STORE_MODE" = iris ] || command -v "$IRIS" >/dev/null 2>&1; then
  log "checking the store with the agent key"
  IRIS_AGENT_MEMORY_URL="$BASE_URL" IRIS_AGENT_MEMORY_STORE_ID="$STORE_ID" IRIS_AGENT_MEMORY_API_KEY="$API_KEY" \
    "$IRIS" --no-input agent-memory health >&2 \
    || log "warning: the store is not HEALTHY yet; re-check later with: iris agent-memory health"
fi

# ---------------------------------------------------------------------------
# 3. Namespace (the bridge's personal namespace for OWNER_ID)
# ---------------------------------------------------------------------------
NAMESPACE_ID="$(state_get '.namespace.namespace_id')"
if [ -z "$NAMESPACE_ID" ]; then
  if command -v node >/dev/null 2>&1 && [ -d "$REPO_ROOT/node_modules/@redis-iris/agent-memory" ]; then
    if NS_OUT="$(RAM_TB_URL="$BASE_URL" RAM_TB_STORE_ID="$STORE_ID" RAM_TB_API_KEY="$API_KEY" \
        RAM_TB_OWNER_ID="$OWNER_ID" RAM_TB_NAMESPACE="$NAMESPACE_LABEL" \
        node "$CLOUD_DIR/namespace.mjs" ensure)"; then
      NAMESPACE_ID="${NS_OUT#* }"
      NS_CREATED=false; [ "${NS_OUT%% *}" = created ] && NS_CREATED=true
      state_set '.namespace = {namespace_id: $n, label: $l, owner_id: $o, created: $c}' \
        --arg n "$NAMESPACE_ID" --arg l "$NAMESPACE_LABEL" --arg o "$OWNER_ID" --argjson c "$NS_CREATED"
      log "namespace $NAMESPACE_LABEL: $NAMESPACE_ID"
    else
      log "warning: could not create the namespace; the bridge will resolve AGENT_MEMORY_NAMESPACE=$NAMESPACE_LABEL itself"
    fi
  else
    log "node_modules not installed (npm ci); the bridge will resolve AGENT_MEMORY_NAMESPACE=$NAMESPACE_LABEL itself"
  fi
fi

# ---------------------------------------------------------------------------
# 4. .env.deploy
# ---------------------------------------------------------------------------
for value in "$BASE_URL" "$STORE_ID" "$API_KEY" "$OWNER_ID" "$NAMESPACE_LABEL" "${NAMESPACE_ID:-}" "$REDIS_URL"; do
  case "$value" in
    *[[:space:]\"\'\\\$\`]*) die "a provisioned value contains a character .env.deploy cannot hold unquoted" ;;
  esac
done

TMP_OUT="$(umask 077 && mktemp "$OUTPUT_FILE.XXXXXX")"
{
  printf '# Generated by deploy/cloud/up.sh on %s. Secrets: never commit or share.\n' "$(date -u +%Y-%m-%dT%H:%M:%SZ)"
  printf '# Load with: set -a; . ./.env.deploy; set +a\n'
  printf 'AGENT_MEMORY_BASE_URL=%s\n' "$BASE_URL"
  printf 'AGENT_MEMORY_STORE_ID=%s\n' "$STORE_ID"
  printf 'AGENT_MEMORY_API_KEY=%s\n' "$API_KEY"
  printf 'AGENT_MEMORY_OWNER_ID=%s\n' "$OWNER_ID"
  if [ -n "${NAMESPACE_ID:-}" ]; then printf 'AGENT_MEMORY_NAMESPACE_ID=%s\n' "$NAMESPACE_ID"; fi
  printf 'AGENT_MEMORY_NAMESPACE=%s\n' "$NAMESPACE_LABEL"
  printf 'AGENT_MEMORY_AGENT_ID=shared-agent\n'
  printf '# Redis database behind the store, for the optional concept graph.\n'
  printf 'AGENT_MEMORY_REDIS_URL=%s\n' "$REDIS_URL"
  printf '# AGENT_MEMORY_GRAPH=on\n'
} >"$TMP_OUT"
chmod 600 "$TMP_OUT"
mv "$TMP_OUT" "$OUTPUT_FILE"
state_set '.env_file = $f | .updated_at = (now | todate)' --arg f "$OUTPUT_FILE"

log "wrote $OUTPUT_FILE (mode 600)"
log "next: deploy/use.sh (everyday use) or deploy/with-env.sh npm run test:e2e:sessions (live check)"
log "teardown: deploy/cloud/down.sh"
