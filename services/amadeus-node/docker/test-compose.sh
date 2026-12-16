#!/usr/bin/env bash
# Disposable project and throwaway TLS endpoint. Never use subscription credentials in CI.
set -euo pipefail
cd "$(dirname "$0")"
[[ ! -e .env ]] || exit 1
export AMADEUS_AUTO_UPDATE=0
export AMADEUS_PKI=$(mktemp -d)
export COMPOSE_PROJECT_NAME="amadeus-test-${AMADEUS_PKI##*.}"
COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME,,}
export CORE_HOST=$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')
export COMPOSE_FILE="compose.yaml:$AMADEUS_PKI/test.yaml"
cleanup() {
  if [[ $? != 0 ]]; then docker compose logs --tail=30 || true; fi
  if [[ -n ${core:-} ]]; then kill "$core" 2>/dev/null || true; fi
  docker compose down -v --remove-orphans || true
  rm -rf "$AMADEUS_PKI"
}
trap cleanup EXIT
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$AMADEUS_PKI/core.key" -out "$AMADEUS_PKI/core.crt" \
  -subj /CN=core.test -addext "subjectAltName=IP:$CORE_HOST" -days 1 2>/dev/null
chmod 644 "$AMADEUS_PKI/core.crt"
cat > "$AMADEUS_PKI/test.yaml" <<EOF
services:
  link:
    environment:
      NODE_EXTRA_CA_CERTS: /core.crt
    volumes:
      - "$AMADEUS_PKI/core.crt:/core.crt:ro"
EOF
docker compose config --quiet
docker compose up -d --build --wait
docker compose exec -T engine sh -ec '
  test "$(id -u)" != 0
  test ! -e /identity/node.json
  test -w /repo && test -w "$HOME"
  test ! -e "$AMADEUS_AGY_BIN" && test ! -e "$AMADEUS_CODEX_BIN"
  bash /usr/local/bin/amadeus-login agy install
  test ! -e "$AMADEUS_CODEX_BIN"
  bash /usr/local/bin/amadeus-login codex install
  # Exercise registration with installed binaries without performing an OAuth login.
  touch "$HOME/.enabled-agy" "$HOME/.enabled-codex"
'
node test-core.mjs &
core=$!
for i in {1..50}; do [[ ! -s "$AMADEUS_PKI/invitation" ]] || break; sleep 0.2; done
printf '3\n%s\n0\n' "$(cat "$AMADEUS_PKI/invitation")" | bash amadeus > "$AMADEUS_PKI/menu"
if grep -q 'node_' "$AMADEUS_PKI/menu"; then echo "invitation was echoed"; exit 1; fi
cat "$AMADEUS_PKI/menu"
grep -q 'nd2 в сети' "$AMADEUS_PKI/menu"
docker compose exec -T engine test ! -e /identity/node.json
for i in {1..100}; do [[ ! -e "$AMADEUS_PKI/ready" ]] || break; sleep 0.2; done
test -f "$AMADEUS_PKI/ready"
old=$(docker compose ps -q engine)
docker compose exec -T engine mkdir /tmp/node-busy
bash update.sh --test
test "$(docker compose ps -q engine)" = "$old"
docker compose exec -T engine rmdir /tmp/node-busy
# Simulate a failed health check after replacing both containers.
previous=$(docker inspect -f '{{.Image}}' "$old")
(
  docker() {
    command docker "$@" || return 1
    if [[ "$1 $2" == "compose up" && ! -e "$AMADEUS_PKI/failed" ]]; then
      touch "$AMADEUS_PKI/failed"
      return 1
    fi
  }
  export -f docker
  if bash update.sh --test; then exit 1; fi
)
test -f "$AMADEUS_PKI/failed"
old=$(docker compose ps -q engine)
test "$(docker inspect -f '{{.Image}}' "$old")" = "$previous"
docker compose exec -T engine grep -q nd2 /tmp/registered
bash update.sh --test
new=$(docker compose ps -q engine)
test "$new" != "$old"
docker compose exec -T engine grep -q nd2 /tmp/registered
bash update.sh --test
test "$(docker compose ps -q engine)" = "$new"
touch "$AMADEUS_PKI/done"
wait "$core"
core=
