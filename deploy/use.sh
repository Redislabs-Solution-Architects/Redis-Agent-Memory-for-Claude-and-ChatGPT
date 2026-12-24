#!/usr/bin/env bash
# Point this checkout at the deployment in .env.deploy for everyday use.
#
#   deploy/use.sh [--share]
#
# Copies every KEY=value line of .env.deploy into the project .env, replacing
# the same keys and keeping all other lines. An existing .env is first copied
# to .env.backup-<UTC time> (mode 600). After this, the bridge, capture hooks,
# plugins started from this project and the live e2e tests all use the
# deployment. --share also runs `npm run capture:share-settings` so projects
# without their own .env use it too. Values are never printed.
set -euo pipefail
root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
src="$root/.env.deploy"
dst="$root/.env"
share=0
for arg in "$@"; do
  case "$arg" in
    --share) share=1 ;;
    -h|--help) sed -n '2,12p' "$0" >&2; exit 0 ;;
    *) echo "deploy: unknown option $arg" >&2; exit 2 ;;
  esac
done
[[ -f "$src" ]] || { echo "deploy: $src not found; run deploy/kind/up.sh or deploy/cloud/up.sh first" >&2; exit 1; }

umask 077
tmp="$(mktemp "$root/.env.XXXXXX")"
trap 'rm -f "$tmp"' EXIT
keys="$(grep -E '^[A-Za-z_][A-Za-z0-9_]*=' "$src" | cut -d= -f1)"
if [[ -f "$dst" ]]; then
  backup="$dst.backup-$(date -u +%Y%m%dT%H%M%SZ)"
  cp -p "$dst" "$backup"
  chmod 600 "$backup"
  echo "deploy: saved the previous .env as $(basename "$backup")" >&2
  # Keep every line whose key the deployment does not set.
  awk -v keys="$keys" 'BEGIN { n = split(keys, k, "\n"); for (i = 1; i <= n; i++) drop[k[i]] = 1 }
    { line = $0; sub(/^export[ \t]+/, "", line); split(line, kv, "=") }
    !(kv[1] in drop) && $0 !~ /^# From \.env\.deploy via deploy\/use\.sh/' "$dst" >"$tmp"
fi
{
  echo "# From .env.deploy via deploy/use.sh on $(date -u +%Y-%m-%dT%H:%M:%SZ)"
  grep -E '^[A-Za-z_][A-Za-z0-9_]*=' "$src"
} >>"$tmp"
chmod 600 "$tmp"
mv -f "$tmp" "$dst"
trap - EXIT
echo "deploy: .env now points at the deployment ($(echo "$keys" | wc -l | tr -d ' ') keys)" >&2

if [[ "$share" -eq 1 ]]; then
  cd "$root"
  "$root/deploy/with-env.sh" npm run --silent capture:share-settings >&2
fi
