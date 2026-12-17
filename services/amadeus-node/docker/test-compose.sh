#!/usr/bin/env bash
# Disposable project and throwaway TLS endpoint. Never use subscription credentials in CI.
set -euo pipefail
cd "$(dirname "$0")"
[[ ! -e .env ]] || exit 1
export AMADEUS_PKI=$(mktemp -d)
export COMPOSE_PROJECT_NAME="amadeus-test-${AMADEUS_PKI##*.}"
COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME,,}
export CORE_HOST=$(docker network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')
export COMPOSE_FILE="compose.yaml:$AMADEUS_PKI/test.yaml"
cleanup() {
  if [[ $? != 0 ]]; then docker compose logs --tail=30 || true; fi
  if [[ -n ${core:-} ]]; then kill "$core" 2>/dev/null || true; fi
  docker compose down -v --remove-orphans || true
  for name in identity profile workspace guests; do docker volume rm "${COMPOSE_PROJECT_NAME}_$name" || true; done
  rm -rf "$AMADEUS_PKI"
}
trap cleanup EXIT
openssl req -x509 -newkey rsa:2048 -nodes -keyout "$AMADEUS_PKI/core.key" -out "$AMADEUS_PKI/core.crt" \
  -subj /CN=core.test -addext "subjectAltName=IP:$CORE_HOST" -days 1 2>/dev/null
chmod 644 "$AMADEUS_PKI/core.crt"
node test-pack.mjs
cat > "$AMADEUS_PKI/test.yaml" <<EOF
services:
  node:
    environment:
      AMADEUS_REQUIRE_GUESTS: "1"
      NODE_EXTRA_CA_CERTS: /core.crt
    volumes:
      - "$AMADEUS_PKI/core.crt:/core.crt:ro"
      - "$AMADEUS_PKI/fixtures:/fixtures:ro"
      - "$AMADEUS_PKI/fixtures/release.mjs:/opt/amadeus/amadeus-node/docker/release.mjs:ro"

EOF
if docker info --format '{{json .SecurityOptions}}' | grep -q apparmor; then
  sudo apparmor_parser -r apparmor
  export COMPOSE_FILE="$COMPOSE_FILE:compose.apparmor.yaml"
fi
docker compose config --quiet
export AMADEUS_IMAGE=amadeus-tested:local
docker build -f Dockerfile -t "$AMADEUS_IMAGE" ../..
# Simulate the old four persistent volumes; never use customer credentials.
old=()
for name in identity profile workspace guests; do
  old+=(-v "${COMPOSE_PROJECT_NAME}_$name:/old/$name")
done
docker run --rm --network none "${old[@]}" --entrypoint bash "$AMADEUS_IMAGE" -ec '
  for d in /old/*; do echo migrated > "$d/marker"; chmod 700 "$d"; chown -R node:node "$d"; done'
bash migrate.sh "$AMADEUS_IMAGE"
docker compose up -d --wait
docker compose exec -T -u link node grep -q migrated /identity/marker
docker compose exec -T -u node node sh -ec 'for d in /repo /home/node /workspaces; do grep -q migrated "$d/marker"; done'
docker compose exec -T -u node node /usr/local/bin/amadeus-bwrap --unshare-pid --ro-bind / / --proc /proc -- /bin/true
docker compose exec -T -u node node sh -ec '
  test "$(id -u)" != 0
  test ! -r /identity && test ! -w /channel
  test -w /repo && test -w "$HOME"
  test ! -e "$AMADEUS_AGY_BIN" && test ! -e "$AMADEUS_CODEX_BIN"
  bash /usr/local/bin/amadeus-login agy install
  test ! -e "$AMADEUS_CODEX_BIN"
  bash /usr/local/bin/amadeus-login codex install
  # Exercise registration with installed binaries without performing an OAuth login.
  touch "$HOME/.enabled-agy" "$HOME/.enabled-codex"
'
docker compose exec -T -u node node node --input-type=module <<'JS'
import {buildSandboxSpawn} from "./amadeus-chat-api/sandbox.mjs";
import {spawnSync} from "node:child_process";
import fs from "node:fs";
fs.writeFileSync("/repo/private-test", "owner");
for (const binPath of ["/bin/sh", process.env.AMADEUS_CODEX_BIN, process.env.AMADEUS_AGY_BIN]) {
  const binArgs = binPath === "/bin/sh" ? ["-ec", "test ! -e /repo/private-test && test ! -e /data && test ! -e /channel && test ! -e /identity && test ! -e /proc/1/root && echo guest > /repo/test"] : ["--version"];
  const spec = buildSandboxSpawn({owner:"22222", userBase:"/workspaces", binPath, binArgs});
  if (!spec.sandboxed || spawnSync(spec.command, spec.args, {stdio:"inherit",timeout:15000}).status !== 0) throw Error("guest probe failed " + binPath);
}
if (fs.readFileSync("/workspaces/22222/test","utf8").trim() !== "guest") throw Error("wrong workspace");
JS
node test-core.mjs &
core=$!
for i in {1..50}; do [[ ! -s "$AMADEUS_PKI/invitation" ]] || break; sleep 0.2; done
printf '3\n%s\n0\n' "$(cat "$AMADEUS_PKI/invitation")" | bash amadeus > "$AMADEUS_PKI/menu"
if grep -q 'node_' "$AMADEUS_PKI/menu"; then echo "invitation was echoed"; exit 1; fi
cat "$AMADEUS_PKI/menu"
grep -q 'nd2 в сети' "$AMADEUS_PKI/menu"
docker compose exec -T -u node node test ! -r /identity/node.json
docker compose exec -T -u link node test -s /identity/node.json
docker compose exec -T -u node node test -f /workspaces/.isolated
touch "$AMADEUS_PKI/paired"
for i in {1..1200}; do [[ ! -e "$AMADEUS_PKI/ready" ]] || break; kill -0 "$core"; sleep 0.2; done
test -f "$AMADEUS_PKI/ready"
engine=$(docker compose ps -q node)
before=$(docker inspect -f '{{.RestartCount}}' "$engine")
docker compose exec -T -u node node node -e '
  const fs = require("node:fs");
  for (const p of fs.readdirSync("/proc")) {
    if (!(+p > 1) || +p === process.pid) continue;
    const argv = fs.readFileSync("/proc/" + p + "/cmdline", "utf8").split("\0");
    if (argv[1] === "/opt/amadeus/amadeus-node/docker/bootstrap.mjs" && argv[2] === "engine") {
      console.log("crashing engine", p);
      process.kill(+p, "SIGKILL");
      process.exit(0);
    }
  }
  throw Error("engine process not found");
' || test "$?" = 137
wait "$core"
test "$(docker inspect -f '{{.RestartCount}}' "$engine")" -gt "$before"
core=
