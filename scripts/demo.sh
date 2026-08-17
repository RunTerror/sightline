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
# Defaults to the committed fixture so a fresh clone runs the full demo with no setup.
# Point DEMO_REPO at any TypeScript project with a package-lock.json to analyse your own.
DEMO_REPO="${DEMO_REPO:-fixtures/demo-app}"
DEMO_SLUG="${DEMO_SLUG:-demo/app}"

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
  echo "   Expected a TypeScript project with a package-lock.json."
  echo "   Blast radius works from the directus data alone; reachability needs a target."
  exit 0
fi

echo
echo "==> [3/4] advisories and maintainers"
"$NODE_BIN" --no-warnings packages/ingest-npm/src/enrich-cli.ts

# Resolution needs the target's dependencies on disk: the compiler follows imports into
# node_modules to learn that `better-auth/node` is the `better-auth` package. Without
# them, call resolution collapses from 96% to 30% and the join mostly disappears. This is
# true of any static analyser, not a quirk of ours.
if [[ ! -d "$DEMO_REPO/node_modules" ]]; then
  echo
  echo "==> installing the demo app's dependencies (needed for import resolution)"
  echo "    319 packages from its committed lockfile — about 30s, once."
  (cd "$DEMO_REPO" && npm ci --ignore-scripts --no-audit --no-fund >/dev/null 2>&1) || {
    echo "    npm ci failed; falling back to npm install"
    (cd "$DEMO_REPO" && npm install --ignore-scripts --no-audit --no-fund >/dev/null 2>&1) || true
  }
fi

echo
echo "==> [4/4] code graph and the join: $DEMO_SLUG"
"$NODE_BIN" --no-warnings packages/ingest-code/src/cli.ts \
  "$DEMO_REPO" "$DEMO_SLUG" "$DEMO_REPO/package-lock.json"

echo
echo "done. now run:"
echo "   pnpm api     # http://127.0.0.1:3001"
echo "   pnpm web     # http://127.0.0.1:5173"
