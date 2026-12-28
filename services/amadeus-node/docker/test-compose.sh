#!/usr/bin/env bash
# Disposable container and throwaway TLS endpoint. Never use subscription credentials in CI.
set -euo pipefail
cd "$(dirname "$0")"
[[ ! -e .env ]] || exit 1

engine=${ENGINE:-docker}
[[ "$engine" == docker || "$engine" == podman ]] || { echo "unsupported ENGINE: $engine" >&2; exit 2; }
export ENGINE="$engine"

export AMADEUS_PKI=$(mktemp -d)
export COMPOSE_PROJECT_NAME="amadeus-test-${AMADEUS_PKI##*.}"
COMPOSE_PROJECT_NAME=${COMPOSE_PROJECT_NAME,,}
export AMADEUS_NODE_NAME="$COMPOSE_PROJECT_NAME"
export AMADEUS_NODE_VOLUME="${COMPOSE_PROJECT_NAME}_data"
export AMADEUS_NODE_OVERRIDES="$AMADEUS_PKI/overrides.env"

if [[ "$engine" == podman ]]; then
  export CORE_HOST=$("$engine" network inspect podman --format '{{(index .Subnets 0).Gateway}}' 2>/dev/null || echo 10.88.0.1)
else
  export CORE_HOST=$("$engine" network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')
fi

cleanup() {
  if [[ $? != 0 ]]; then "$engine" logs --tail=30 "$AMADEUS_NODE_NAME" 2>/dev/null || true; fi
  if [[ -n ${core:-} ]]; then kill "$core" 2>/dev/null || true; fi
  "$engine" rm -f "$AMADEUS_NODE_NAME" >/dev/null 2>&1 || true
  "$engine" volume rm "$AMADEUS_NODE_VOLUME" >/dev/null 2>&1 || true
  for name in identity profile workspace guests; do "$engine" volume rm "${COMPOSE_PROJECT_NAME}_$name" >/dev/null 2>&1 || true; done
  rm -rf "$AMADEUS_PKI"
}
trap cleanup EXIT

openssl req -x509 -newkey rsa:2048 -nodes -keyout "$AMADEUS_PKI/core.key" -out "$AMADEUS_PKI/core.crt" \
  -subj /CN=core.test -addext "subjectAltName=IP:$CORE_HOST" -days 1 2>/dev/null
chmod 644 "$AMADEUS_PKI/core.crt"
node test-pack.mjs

cat > "$AMADEUS_NODE_OVERRIDES" <<EOF
EXTRA_RUN_ARGS=(
  -e AMADEUS_REQUIRE_GUESTS=1
  -e NODE_EXTRA_CA_CERTS=/core.crt
  -v "$AMADEUS_PKI/core.crt:/core.crt:ro"
  -v "$AMADEUS_PKI/fixtures:/fixtures:ro"
  -v "$AMADEUS_PKI/fixtures/release.mjs:/opt/amadeus/amadeus-node/docker/release.mjs:ro"
)
EOF

apparmor_enabled=0
if [[ "$engine" == podman ]]; then
  if "$engine" info --format '{{json .Host.Security.AppArmorEnabled}}' 2>/dev/null | grep -qi true; then
    apparmor_enabled=1
  fi
else
  if "$engine" info --format '{{json .SecurityOptions}}' 2>/dev/null | grep -qi apparmor; then
    apparmor_enabled=1
  fi
fi

if [[ "$apparmor_enabled" == 1 ]]; then
  aa_parser=$(command -v apparmor_parser || printf '/usr/sbin/apparmor_parser')
  sudo "$aa_parser" -r apparmor
  export AMADEUS_APPARMOR=1
else
  export AMADEUS_APPARMOR=0
fi

# Validate legacy compose files when Docker Compose is present.
if [[ "$engine" == docker ]] && docker compose version >/dev/null 2>&1; then
  compose_files="compose.yaml"
  if [[ "$AMADEUS_APPARMOR" == 1 ]]; then compose_files="$compose_files:compose.apparmor.yaml"; fi
  COMPOSE_FILE="$compose_files" docker compose config --quiet
fi

export AMADEUS_IMAGE=amadeus-tested:local
"$engine" build -f Dockerfile -t "$AMADEUS_IMAGE" ../..

# Simulate the old four persistent volumes; never use customer credentials.
old=()
for name in identity profile workspace guests; do
  old+=(-v "${COMPOSE_PROJECT_NAME}_$name:/old/$name")
done
"$engine" run --rm --network none "${old[@]}" --entrypoint bash "$AMADEUS_IMAGE" -ec '
  for d in /old/*; do echo migrated > "$d/marker"; chmod 700 "$d"; chown -R node:node "$d"; done'
bash migrate.sh "$AMADEUS_IMAGE"

bash amadeus start
bash amadeus status | grep -q "running ($AMADEUS_NODE_NAME, $engine)"
bash amadeus logs --tail=5 >/dev/null

"$engine" exec -u link "$AMADEUS_NODE_NAME" grep -q migrated /identity/marker
"$engine" exec -u node "$AMADEUS_NODE_NAME" sh -ec 'for d in /repo /home/node /workspaces; do grep -q migrated "$d/marker"; done'
"$engine" exec -u node "$AMADEUS_NODE_NAME" /usr/local/bin/amadeus-bwrap --unshare-pid --ro-bind / / --proc /proc -- /bin/true
"$engine" exec -u node "$AMADEUS_NODE_NAME" sh -ec '
  test "$(id -u)" != 0
  test ! -r /identity && test ! -w /channel
  test -w /repo && test -w "$HOME"
  test ! -e "$AMADEUS_AGY_BIN" && test ! -e "$AMADEUS_CODEX_BIN"
  bash /usr/local/bin/amadeus-login agy install
  test ! -e "$AMADEUS_CODEX_BIN"
  bash /usr/local/bin/amadeus-login codex install
  # Exercise registration with installed binaries without performing an OAuth login.
  mkdir -p "$HOME/.codex"
  touch "$HOME/.enabled-agy" "$HOME/.enabled-codex"
'

"$engine" exec -i -u node "$AMADEUS_NODE_NAME" node --input-type=module <<'JS'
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

// Verify Codex's nested Linux bwrap sandbox runs inside amadeus-bwrap under our seccomp profile
// for both read-only and workspace-write modes while keeping ~/.codex read-only to agent commands.
for (const [label, extraArgs, script] of [
  [
    "read-only",
    [],
    "echo OK_RO && ! touch /repo/ro-denied 2>/dev/null",
  ],
  [
    "workspace-write",
    ["-c", "sandbox_mode=workspace-write"],
    "echo nested-ok > /repo/codex-sandbox-ok && ! touch \"$HOME/.codex/pwn\" 2>/dev/null",
  ],
]) {
  const nestedSpec = buildSandboxSpawn({
    owner: "22222",
    userBase: "/workspaces",
    binPath: process.env.AMADEUS_CODEX_BIN,
    binArgs: ["sandbox", ...extraArgs, "--", "/bin/sh", "-c", script],
    authHomeSubdirs: [".codex"],
  });
  const nr = spawnSync(nestedSpec.command, nestedSpec.args, {
    encoding: "utf8",
    timeout: 20000,
    env: { ...process.env, NO_COLOR: "1" },
  });
  if (!nestedSpec.sandboxed || nr.status !== 0) {
    throw Error(`codex nested sandbox (${label}) failed: status=${nr.status} stdout=${nr.stdout} stderr=${nr.stderr}`);
  }
}
if (fs.readFileSync("/workspaces/22222/codex-sandbox-ok", "utf8").trim() !== "nested-ok") {
  throw Error("codex nested sandbox did not write to /repo");
}
JS

node test-core.mjs &
core=$!
for i in {1..50}; do [[ ! -s "$AMADEUS_PKI/invitation" ]] || break; sleep 0.2; done
printf '4\n%s\n0\n' "$(cat "$AMADEUS_PKI/invitation")" | bash amadeus > "$AMADEUS_PKI/menu"
if grep -q 'node_' "$AMADEUS_PKI/menu"; then echo "invitation was echoed"; exit 1; fi
cat "$AMADEUS_PKI/menu"
grep -q 'nd2 в сети' "$AMADEUS_PKI/menu"

"$engine" exec -u node "$AMADEUS_NODE_NAME" test ! -r /identity/node.json
"$engine" exec -u link "$AMADEUS_NODE_NAME" test -s /identity/node.json
"$engine" exec -u node "$AMADEUS_NODE_NAME" test -f /workspaces/.isolated
touch "$AMADEUS_PKI/paired"

for i in {1..1200}; do [[ ! -e "$AMADEUS_PKI/ready" ]] || break; kill -0 "$core"; sleep 0.2; done
test -f "$AMADEUS_PKI/ready"

before=$("$engine" inspect -f '{{.RestartCount}}' "$AMADEUS_NODE_NAME")
"$engine" exec -u node "$AMADEUS_NODE_NAME" node -e '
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
test "$("$engine" inspect -f '{{.RestartCount}}' "$AMADEUS_NODE_NAME")" -gt "$before"
core=

bash amadeus restart
bash amadeus stop
test "$("$engine" inspect -f '{{.State.Status}}' "$AMADEUS_NODE_NAME")" != running
