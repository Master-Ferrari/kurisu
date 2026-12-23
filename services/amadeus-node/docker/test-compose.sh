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
import {buildSandboxSpawn, PC_MCP_SCRIPT, USER_MCP_BRIDGE_SCRIPT} from "./amadeus-chat-api/sandbox.mjs";
import {spawn, spawnSync} from "node:child_process";
import fs from "node:fs";
import readline from "node:readline";
fs.writeFileSync("/repo/private-test", "owner");
for (const binPath of ["/bin/sh", process.env.AMADEUS_CODEX_BIN, process.env.AMADEUS_AGY_BIN]) {
  const binArgs = binPath === "/bin/sh"
    ? ["-ec", "test ! -e /repo/private-test && test ! -e /data && test ! -e /channel && test ! -e /identity && test -L /proc/self/exe && ! grep -qaE '[a]madeus-supervise|[b]ootstrap\\.mjs|[l]ink\\.mjs' /proc/[0-9]*/cmdline && echo guest > /repo/test"]
    : ["--version"];
  const spec = buildSandboxSpawn({owner:"22222", userBase:"/workspaces", binPath, binArgs});
  if (!spec.sandboxed || spawnSync(spec.command, spec.args, {stdio:"inherit",timeout:15000}).status !== 0) throw Error("guest probe failed " + binPath);
}
if (fs.readFileSync("/workspaces/22222/test","utf8").trim() !== "guest") throw Error("wrong workspace");

// Verify bundled MCP scripts start cleanly inside the guest bubblewrap sandbox.
for (const [script, extraEnv] of [
  [PC_MCP_SCRIPT, { AMADEUS_ONLY_LEGACY: "1" }],
  [USER_MCP_BRIDGE_SCRIPT, { AMADEUS_USER_MCP_NAME: "probe" }],
]) {
  const mcpSpec = buildSandboxSpawn({ owner: "22222", userBase: "/workspaces", binPath: process.execPath, binArgs: [script] });
  const r = spawnSync(mcpSpec.command, mcpSpec.args, {
    input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }) + "\n",
    env: { ...process.env, ...extraEnv },
    encoding: "utf8",
    timeout: 15000,
  });
  if (!mcpSpec.sandboxed || r.status !== 0 || !/"serverInfo"/.test(r.stdout || "")) {
    throw Error(`guest MCP probe failed (${script}): status=${r.status} stdout=${r.stdout} stderr=${r.stderr}`);
  }
}

// Verify Codex app-server actually initializes inside the guest bubblewrap sandbox (needs /proc/self/exe).
const codexSpec = buildSandboxSpawn({
  owner: "22222",
  userBase: "/workspaces",
  binPath: process.env.AMADEUS_CODEX_BIN,
  binArgs: ["-c", "features.default_mode_request_user_input=true", "app-server"],
  authHomeSubdirs: [".codex"],
});
if (!codexSpec.sandboxed) throw Error("codex guest spec not sandboxed");
await new Promise((resolve, reject) => {
  const proc = spawn(codexSpec.command, codexSpec.args, {
    stdio: ["pipe", "pipe", "pipe"],
    env: { ...process.env, NO_COLOR: "1" },
  });
  let stderr = "";
  let done = false;
  const finish = (err) => {
    if (done) return;
    done = true;
    clearTimeout(timer);
    try { proc.kill("SIGTERM"); } catch {}
    if (err) reject(err);
    else resolve();
  };
  const timer = setTimeout(() => finish(Error("codex app-server init timed out: " + stderr)), 20000);
  proc.stderr.setEncoding("utf8").on("data", (d) => { stderr += d; });
  proc.once("error", finish);
  proc.once("close", (code, sig) => finish(Error(`codex app-server exited (${code}/${sig}): ${stderr}`)));
  readline.createInterface({ input: proc.stdout }).on("line", (line) => {
    let msg;
    try { msg = JSON.parse(line); } catch { return; }
    if (msg.id === 1) {
      if (msg.error) return finish(Error("codex initialize error: " + JSON.stringify(msg.error)));
      if (/no \/proc\/self\/exe available/i.test(stderr)) return finish(Error("unexpected /proc warning: " + stderr));
      finish(null);
    }
  });
  proc.stdin.write(JSON.stringify({
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: "amadeus-ci", version: "1.0.0" }, capabilities: { experimentalApi: true } },
  }) + "\n");
});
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
touch "$AMADEUS_PKI/crashed"
wait "$core"
test "$(docker inspect -f '{{.RestartCount}}' "$engine")" -gt "$before"
core=
