#!/usr/bin/env bash
# Tear down the local testbed: delete the KinD cluster (Redis data, Secrets and tokens go with it),
# <repo>/.env.testbed, and testbed/local/.work. testbed/local/.env.local (your inputs) is kept.
set -euo pipefail
# shellcheck source=common.sh source-path=SCRIPTDIR
. "$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)/common.sh"

load_env_local
apply_defaults

if command -v kind >/dev/null 2>&1 && cluster_exists; then
  log "Deleting KinD cluster $IRIS_KIND_CLUSTER"
  kind delete cluster --name "$IRIS_KIND_CLUSTER" >&2
else
  log "No KinD cluster named $IRIS_KIND_CLUSTER"
fi
if [ -f "$ENV_OUT" ]; then
  rm -f "$ENV_OUT"
  log "Removed $ENV_OUT"
fi
rm -rf "$WORK_DIR"
log "Done. Your inputs in $ENV_LOCAL are untouched."
