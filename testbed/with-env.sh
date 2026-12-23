#!/usr/bin/env bash
# Run a command with the variables from .env.testbed exported.
# Usage: testbed/with-env.sh npm run test:e2e:sessions
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
env_file="$root/.env.testbed"
if [[ ! -f "$env_file" ]]; then
  echo "testbed: $env_file not found; run testbed/local/up.sh or testbed/cloud/up.sh first" >&2
  exit 1
fi
if [[ $# -eq 0 ]]; then
  echo "usage: testbed/with-env.sh <command> [args...]" >&2
  exit 2
fi
set -a
# shellcheck disable=SC1090
. "$env_file"
set +a
cd "$root"
exec "$@"
