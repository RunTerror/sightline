#!/usr/bin/env bash
# Start a local HydraDB node for development.
#
#   bash scripts/hydra-up.sh           start (keeps existing graph)
#   bash scripts/hydra-up.sh --reset   wipe the graph first
#
# Uses the published open-source image rather than a source build: it needs no Rust
# toolchain, no SuiteSparse GraphBLAS, and no libcypher-parser, and it keeps our use of
# HydraDB to the network boundary (see ATTRIBUTION.md on the AGPL/Apache split).
set -euo pipefail
cd "$(dirname "$0")/.."

IMAGE="ghcr.io/hydra-db/hydradb:latest"
NAME="hydradb"
TOKEN="local-development-token-32-bytes"

if [[ "${1:-}" == "--reset" ]]; then
  echo "resetting graph state"
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  rm -rf hydradb-data/store hydradb-data/cache
fi

mkdir -p hydradb-data/store hydradb-data/cache
[[ -f hydradb-data/auth-token ]] || printf '%s\n' "$TOKEN" > hydradb-data/auth-token

if [[ -n "$(docker ps -q -f name="^${NAME}$")" ]]; then
  echo "already running"
else
  docker rm -f "$NAME" >/dev/null 2>&1 || true
  # --user is required: the image runs as UID 10001 but the bind mount is owned by the
  # host user, so without it the node cannot write its store and fails on first use.
  # RUST_MIN_STACK is required: without it the node serves /readyz then aborts with a
  # stack overflow on the very first query.
  docker run -d --name "$NAME" --user "$(id -u):$(id -g)" \
    -p 7687:7687 -p 8443:8443 -p 9090:9090 \
    -v "$PWD/hydradb-data:/data" \
    -e CLOUD_PROVIDER=local -e LOCAL_PATH=/data/store \
    -e GRAPH_NAMESPACE=default -e GRAPH_ID=default \
    -e GRAPH_CELL_ID=cell-0 -e GRAPH_CELLS=cell-0 -e GRAPH_NODE_ID=node-0 \
    -e GRAPH_BOLT_NODE_ADDRESSES=node-0=127.0.0.1:7687 \
    -e GRAPH_ADVERTISED_BOLT_ADDR=127.0.0.1:7687 \
    -e GRAPH_DATA_CACHE_DIR=/data/cache \
    -e GRAPH_AUTH_TOKEN_FILE=/data/auth-token \
    -e GRAPH_ALLOW_PLAINTEXT=true \
    -e RUST_MIN_STACK=33554432 \
    "$IMAGE" >/dev/null
fi

printf 'waiting for readiness'
for _ in $(seq 1 90); do
  if curl -fsS http://127.0.0.1:9090/readyz >/dev/null 2>&1; then
    echo " — ready"
    echo "  bolt  127.0.0.1:7687"
    echo "  http  127.0.0.1:8443"
    echo "  admin 127.0.0.1:9090"
    exit 0
  fi
  printf '.'
  sleep 1
done

echo " — FAILED"
docker logs "$NAME" 2>&1 | tail -30
exit 1
