#!/usr/bin/env bash
# Only in a disposable checkout, never use production credentials.
set -euo pipefail
cd "$(dirname "$0")"
[[ ! -e .env && ! -e certs/node.crt && ! -e certs/ca.crt ]] || exit 1
export AMADEUS_PKI=$(mktemp -d)
export COMPOSE_PROJECT_NAME="amadeus-test-${AMADEUS_PKI##*.}"
COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME,,}
export NODE_ID=nd2 ENGINES=agy,codex OWNER_ID=11111 CORE_SERVERNAME=core.test CORE_PORT=24786
export CORE_HOST=$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')
cleanup() {
  if [[ $? != 0 ]]; then docker compose logs --tail=30 || true; fi
  docker compose down -v --remove-orphans || true
  rm -rf "$AMADEUS_PKI"
  rm -f certs/node.crt certs/ca.crt
}
trap cleanup EXIT
docker compose config --quiet
docker compose build
docker compose run --rm --no-deps -T engine sh -ec '
  test "$(id -u)" != 0
  test ! -e /identity/node.key
  test -w /repo && test -w "$HOME"
  agy --version
  codex --version
'
bash core-cert.sh init "$CORE_SERVERNAME"
docker compose run --rm --no-deps -T link request > "$AMADEUS_PKI/nd2.csr"
out=$(bash core-cert.sh sign nd2 "$AMADEUS_PKI/nd2.csr")
cp "$out/"*.crt certs/
chmod 644 certs/*.crt
node test-core.mjs &
core=$!
docker compose up -d
wait "$core"
