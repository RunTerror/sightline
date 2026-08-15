#!/usr/bin/env bash
# Load the full demo dataset from scratch.
#
#   pnpm demo             ingest everything (uses cached HTTP responses if present)
#   pnpm demo --reset     wipe the graph and sidecar first
#
# Cold, this takes ~2 minutes and is dominated by network calls to deps.dev and the npm
# registry. Warm, it takes seconds — every response is cached to .cache/.
set -euo pipefail
cd "$(dirname "$0")/.."

NODE_BIN="${NODE_BIN:-node}"
DEMO_REPO="${DEMO_REPO:-$HOME/Desktop/cattery-server}"
DEMO_SLUG="${DEMO_SLUG:-cattery/server}"

if [[ "${1:-}" == "--reset" ]]; then
  echo "==> resetting graph and sidecar"
  bash scripts/hydra-up.sh --reset
  rm -rf .sightline
else
  bash scripts/hydra-up.sh
fi

# directus supplies blast-radius scale. Only its lockfile is used — no source is analysed.
if [[ ! -f fixtures/directus-pnpm-lock.yaml ]]; then
  echo "==> fetching directus lockfile"
  mkdir -p fixtures
  curl -sSL -o fixtures/directus-pnpm-lock.yaml \
    https://raw.githubusercontent.com/directus/directus/main/pnpm-lock.yaml
fi

echo
echo "==> [1/4] ecosystem graph: directus/directus"
"$NODE_BIN" --no-warnings packages/ingest-npm/src/cli.ts \
  fixtures/directus-pnpm-lock.yaml directus/directus

if [[ -f "$DEMO_REPO/package-lock.json" ]]; then
  echo
  echo "==> [2/4] ecosystem graph: $DEMO_SLUG"
  "$NODE_BIN" --no-warnings packages/ingest-npm/src/cli.ts \
    "$DEMO_REPO/package-lock.json" "$DEMO_SLUG"
else
  echo
  echo "!! demo repo not found at $DEMO_REPO"
  echo "   Set DEMO_REPO to a TypeScript project with a package-lock.json to run the"
  echo "   reachability half. Blast radius works from the directus data alone."
  exit 0
fi

echo
echo "==> [3/4] advisories and maintainers"
"$NODE_BIN" --no-warnings packages/ingest-npm/src/enrich-cli.ts

echo
echo "==> [4/4] code graph and the join: $DEMO_SLUG"
"$NODE_BIN" --no-warnings packages/ingest-code/src/cli.ts \
  "$DEMO_REPO" "$DEMO_SLUG" "$DEMO_REPO/package-lock.json"

echo
echo "done. now run:"
echo "   pnpm api     # http://127.0.0.1:3001"
echo "   pnpm web     # http://127.0.0.1:5173"
