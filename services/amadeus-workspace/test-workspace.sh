#!/usr/bin/env bash
# End-to-end disposable container test for amadeus-workspace (Docker or Podman).
set -euo pipefail
cd "$(dirname "$0")"
[[ ! -e .env ]] || exit 1

engine=${ENGINE:-docker}
[[ "$engine" == docker || "$engine" == podman ]] || { echo "unsupported ENGINE: $engine" >&2; exit 2; }
export ENGINE="$engine"

export AMADEUS_PKI=$(mktemp -d)
suffix=${AMADEUS_PKI##*.}
suffix=${suffix,,}
export AMADEUS_WORKSPACE_NAME="amadeus-ws-test-${suffix}"
export AMADEUS_WORKSPACE_VOLUME="${AMADEUS_WORKSPACE_NAME}_data"
export AMADEUS_WORKSPACE_OVERRIDES="$AMADEUS_PKI/overrides.env"

if [[ -z "${CORE_HOST:-}" ]]; then
  if [[ "$engine" == podman ]]; then
    export CORE_HOST=$("$engine" network inspect podman --format '{{(index .Subnets 0).Gateway}}' 2>/dev/null || echo 10.88.0.1)
  else
    export CORE_HOST=$("$engine" network inspect bridge --format '{{(index .IPAM.Config 0).Gateway}}')
  fi
fi

cleanup() {
  if [[ $? != 0 ]]; then "$engine" logs --tail=60 "$AMADEUS_WORKSPACE_NAME" 2>/dev/null || true; fi
  if [[ -n ${core:-} ]]; then kill "$core" 2>/dev/null || true; fi
  "$engine" rm -f "$AMADEUS_WORKSPACE_NAME" >/dev/null 2>&1 || true
  "$engine" volume rm "$AMADEUS_WORKSPACE_VOLUME" >/dev/null 2>&1 || true
  rm -rf "$AMADEUS_PKI"
}
trap cleanup EXIT

openssl req -x509 -newkey rsa:2048 -nodes -keyout "$AMADEUS_PKI/core.key" -out "$AMADEUS_PKI/core.crt" \
  -subj /CN=core.test -addext "subjectAltName=DNS:core.test,DNS:host.docker.internal,IP:127.0.0.1,IP:$CORE_HOST" -days 1 2>/dev/null
chmod 644 "$AMADEUS_PKI/core.crt"
node test-pack.mjs

cat > "$AMADEUS_WORKSPACE_OVERRIDES" <<EOF
EXTRA_RUN_ARGS=(
  -e AMADEUS_REQUIRE_ISOLATION=1
  -e NODE_EXTRA_CA_CERTS=/core.crt
  -v "$AMADEUS_PKI/core.crt:/core.crt:ro"
  -v "$AMADEUS_PKI/fixtures/release.mjs:/opt/amadeus/amadeus-workspace/release.mjs:ro"
  ${AMADEUS_TEST_EXTRA_ARGS:-}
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
  if (( EUID == 0 )); then
    "$aa_parser" -r apparmor
  else
    sudo "$aa_parser" -r apparmor
  fi
  export AMADEUS_APPARMOR=1
else
  export AMADEUS_APPARMOR=0
fi

export AMADEUS_IMAGE=${AMADEUS_IMAGE:-amadeus-tested:workspace-local}
"$engine" build -f Dockerfile -t "$AMADEUS_IMAGE" ..

bash amadeus start
bash amadeus status | grep -q "running ($AMADEUS_WORKSPACE_NAME, $engine)"
bash amadeus logs --tail=5 >/dev/null

# Verify privilege separation inside container before pairing
"$engine" exec -u worker "$AMADEUS_WORKSPACE_NAME" sh -ec '
  test "$(id -u)" != 0
  test ! -r /identity && test ! -w /channel
  test -w /users
  ! command -v docker >/dev/null 2>&1
  ! command -v podman >/dev/null 2>&1
  command -v bwrap >/dev/null 2>&1
  command -v git >/dev/null 2>&1
  command -v python3 >/dev/null 2>&1
  command -v gcc >/dev/null 2>&1
  command -v rg >/dev/null 2>&1
  command -v jq >/dev/null 2>&1
'
"$engine" exec -u wslink "$AMADEUS_WORKSPACE_NAME" sh -ec '
  test "$(id -u)" != 0
  test -w /identity && test -w /channel
  test ! -r /users
'

node --input-type=module - <<'JS' &
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import https from "node:https";
import { Duplex } from "node:stream";
import { setTimeout as delay } from "node:timers/promises";
import { channel } from "../amadeus-chat-api/node-wire.mjs";
import { WORKSPACE_VERSION } from "./workspace-version.mjs";

const dir = process.env.AMADEUS_PKI;
const host = process.env.CORE_HOST;
const owner1 = "11111";
const owner2 = "22222";
const inviteToken = "ws_" + randomBytes(32).toString("base64url");
let pairedKeyHash = null;
let currentPeer = null;
const sessions = new Map();
const ptyEvents = [];

const hash = (v) => createHash("sha256").update(v).digest("hex");

function readJson(req) {
  return new Promise((resolve, reject) => {
    let body = "";
    req.setEncoding("utf8");
    req.on("data", (c) => { body += c; if (body.length > 65536) reject(new Error("oversize")); });
    req.on("end", () => { try { resolve(JSON.parse(body)); } catch (e) { reject(e); } });
    req.on("error", reject);
  });
}

const server = https.createServer({
  key: fs.readFileSync(dir + "/core.key"),
  cert: fs.readFileSync(dir + "/core.crt"),
}, async (req, res) => {
  try {
    if (req.method === "POST" && req.url === "/app/workspace/v1/pair") {
      const { token, key } = await readJson(req);
      if (token !== inviteToken || !/^[\w-]{43}$/.test(String(key || ""))) {
        res.writeHead(403).end();
        return;
      }
      pairedKeyHash = hash(key);
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "ws1", owner: owner1 }));
      return;
    }

    const bearer = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization || "")?.[1];
    if (!bearer) {
      res.writeHead(403).end();
      return;
    }

    if (req.method === "POST" && req.url === "/app/workspace/v1/connect") {
      if (!pairedKeyHash || hash(bearer) !== pairedKeyHash) {
        res.writeHead(403).end();
        return;
      }
      if (currentPeer?.socket && !currentPeer.socket.destroyed) {
        currentPeer.socket.destroy();
      }
      const sid = randomBytes(32).toString("base64url");
      let timer;
      const sock = new Duplex({
        read() {},
        write(bytes, _enc, cb) { res.write(bytes, cb); },
        destroy(err, cb) {
          sessions.delete(sid);
          clearTimeout(timer);
          res.end();
          cb(err);
        },
      });
      sock.setTimeout = (ms, close) => { timer = setTimeout(close, ms); };
      sessions.set(sid, { socket: sock, touch: () => timer?.refresh(), seq: 0 });
      res.on("close", () => sock.destroy());
      res.on("error", () => sock.destroy());
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store, no-transform",
        "X-Workspace-Session": sid,
      });
      res.write("\n");

      const peer = { socket: sock, wire: null, hello: null };
      const wire = channel(sock, (method, args) => {
        if (method === "hello" && !peer.hello) {
          peer.hello = args;
          currentPeer = peer;
          return true;
        }
        if (method === "ptyEvent") {
          ptyEvents.push(args);
          return { ok: true };
        }
        throw new Error("unexpected method: " + method);
      }, () => {
        if (currentPeer === peer) currentPeer = null;
      });
      peer.wire = wire;
      return;
    }

    if (req.method === "POST" && req.url === "/app/workspace/v1/data") {
      const s = sessions.get(bearer);
      if (!s || s.socket.destroyed || String(s.seq) !== req.headers["x-workspace-sequence"]) {
        res.writeHead(409).end();
        return;
      }
      const chunks = [];
      for await (const c of req) chunks.push(c);
      s.seq++;
      s.touch();
      s.socket.push(Buffer.concat(chunks));
      res.writeHead(204).end();
      return;
    }

    res.writeHead(404).end();
  } catch (err) {
    console.error("mock core error", err);
    if (!res.headersSent) res.writeHead(500).end();
    else res.destroy();
  }
});

try {
  server.listen(0, "0.0.0.0");
  await once(server, "listening");
  const invitation = `https://${host}:${server.address().port}/#${inviteToken}`;
  fs.writeFileSync(dir + "/invitation", invitation, { mode: 0o600 });

  for (let i = 0; i < 300 && !currentPeer?.hello; i++) await delay(100);
  assert.ok(currentPeer?.hello, "workspace failed to connect");
  assert.deepEqual(currentPeer.hello, { id: "ws1", version: WORKSPACE_VERSION, shared: true });

  const wire = currentPeer.wire;

  // 1. Projects + FS across two owners and two projects
  await wire.call("projects", { owner: owner1, action: "mkdir", name: "proj-a" });
  await wire.call("projects", { owner: owner1, action: "mkdir", name: "proj-b" });
  await wire.call("projects", { owner: owner2, action: "mkdir", name: "proj-guest" });

  await wire.call("fs", { owner: owner1, project: "proj-a", op: "write", path: "a.txt", content: "alpha-secret\n" });
  await wire.call("fs", { owner: owner1, project: "proj-b", op: "write", path: "b.txt", content: "bravo-secret\n" });
  await wire.call("fs", { owner: owner2, project: "proj-guest", op: "write", path: "g.txt", content: "guest-secret\n" });

  // 2. bwrap exec isolation between projects, owners, and outer container
  const ex1 = await wire.call("exec", {
    owner: owner1,
    project: "proj-a",
    command: [
      "test -f /workspace/a.txt",
      "test ! -e /workspace/b.txt",
      "test ! -e /identity",
      "test ! -e /channel",
      "test ! -e /users",
      "test ! -e /data",
      "test ! -e /opt/amadeus",
      "test -L /proc/self/exe",
      "! grep -qaE '[a]madeus-supervise|[b]ootstrap\\.mjs|[l]ink\\.mjs|[w]orker\\.mjs' /proc/[0-9]*/cmdline",
      "echo 'from-home-1' > ~/.home-marker",
      "python3 -c 'import sys; print(\"py-ok\", sys.version_info.major)'",
    ].join(" && "),
  });
  assert.equal(ex1.ok, true, "exec 1 failed: " + ex1.stderr);
  assert.match(ex1.stdout, /py-ok 3/);

  // Owner 2 must NOT see owner 1's $HOME marker or project files
  const ex2 = await wire.call("exec", {
    owner: owner2,
    project: "proj-guest",
    command: "test ! -e ~/.home-marker && test -f /workspace/g.txt && test ! -e /workspace/a.txt && echo isolated-guest",
  });
  assert.equal(ex2.ok, true, "exec 2 failed: " + ex2.stderr);
  assert.match(ex2.stdout, /isolated-guest/);

  // Owner 1 in proj-b sees owner 1's persistent $HOME, and ONLY proj-b in /workspace
  const ex3 = await wire.call("exec", {
    owner: owner1,
    project: "proj-b",
    command: "grep -q 'from-home-1' ~/.home-marker && test -f /workspace/b.txt && test ! -e /workspace/a.txt && echo shared-home-isolated-proj",
  });
  assert.equal(ex3.ok, true, "exec 3 failed: " + ex3.stderr);
  assert.match(ex3.stdout, /shared-home-isolated-proj/);

  // readOnly exec must block writes to both /workspace and /home/user
  const exRo = await wire.call("exec", {
    owner: owner1,
    project: "proj-a",
    readOnly: true,
    command: "touch /workspace/nope 2>/dev/null || touch ~/.nope 2>/dev/null",
  });
  assert.equal(exRo.ok, false);

  // execAbort kills running process immediately
  const abortPromise = wire.call("exec", {
    owner: owner1,
    project: "proj-a",
    execId: "abort-test-1",
    command: "sleep 30",
    timeoutMs: 30000,
  });
  await delay(400);
  const abRes = await wire.call("execAbort", { execId: "abort-test-1" });
  assert.equal(abRes.aborted, true);
  const abortedExec = await abortPromise;
  assert.equal(abortedExec.ok, false);

  // 3. Interactive PTY: open (project target isolates sibling projects!), resize, write, close
  await wire.call("pty", {
    action: "open",
    owner: owner1,
    sessionId: "pty1",
    target: "project",
    project: "proj-a",
    cols: 90,
    rows: 28,
  });
  await wire.call("pty", {
    action: "resize",
    owner: owner1,
    sessionId: "pty1",
    cols: 132,
    rows: 43,
  });
  await delay(250);
  const cmdStr = "echo SIZE=$(stty size) PWD=$PWD PROJS=$(ls ~/projects | tr '\\n' ',') && exit 0\n";
  await wire.call("pty", {
    action: "write",
    owner: owner1,
    sessionId: "pty1",
    data: Buffer.from(cmdStr, "utf8").toString("base64"),
  });

  for (let i = 0; i < 100 && !ptyEvents.some((e) => e.sessionId === "pty1" && e.closed); i++) {
    await delay(100);
  }
  const closedEvt = ptyEvents.find((e) => e.sessionId === "pty1" && e.closed);
  assert.ok(closedEvt, "PTY did not emit closed event");
  const fullPtyOut = Buffer.concat(
    ptyEvents.filter((e) => e.sessionId === "pty1" && e.data).map((e) => Buffer.from(e.data, "base64"))
  ).toString("utf8");
  assert.match(fullPtyOut, /SIZE=43 132/, "unexpected PTY stty size: " + fullPtyOut);
  assert.match(fullPtyOut, /PWD=\/home\/user\/projects\/proj-a/, "unexpected PTY cwd: " + fullPtyOut);
  assert.match(fullPtyOut, /PROJS=proj-a,/, "sibling project leaked into project PTY: " + fullPtyOut);
  assert.doesNotMatch(fullPtyOut, /proj-b/);

  for (let i = 0; i < 150 && !fs.existsSync(dir + "/paired"); i++) await delay(100);
  assert.ok(fs.existsSync(dir + "/paired"));

  // 4. Signed self-update: v2 succeeds, v3 broken trial rolls back to v2, v4 force-updates
  for (const [ver, expectVer] of [
    [WORKSPACE_VERSION + 1, WORKSPACE_VERSION + 1],
    [WORKSPACE_VERSION + 2, WORKSPACE_VERSION + 1],
    [WORKSPACE_VERSION + 3, WORKSPACE_VERSION + 3],
  ]) {
    const prevPeer = currentPeer;
    const bundle = fs.readFileSync(`${dir}/fixtures/${ver}`).toString("base64");
    const staged = await prevPeer.wire.call("update", { action: "stage", target: ver, bundle, forceStage: true });
    assert.equal(staged, ver);
    const applied = await prevPeer.wire.call("update", { action: "apply", target: ver, force: true });
    assert.equal(applied, "switching");
    for (let i = 0; i < 300 && (!currentPeer || currentPeer === prevPeer || !currentPeer.hello); i++) {
      await delay(200);
    }
    assert.ok(currentPeer && currentPeer !== prevPeer, `workspace did not reconnect after update ${ver}`);
    assert.equal(currentPeer.hello.version, expectVer);
  }

  fs.writeFileSync(dir + "/done", "1");
} finally {
  server.close();
  server.closeAllConnections();
}
JS
core=$!

for i in {1..100}; do [[ ! -s "$AMADEUS_PKI/invitation" ]] || break; sleep 0.1; done
test -s "$AMADEUS_PKI/invitation"

printf '1\n%s\n0\n' "$(cat "$AMADEUS_PKI/invitation")" | bash amadeus > "$AMADEUS_PKI/menu"
if grep -q 'ws_' "$AMADEUS_PKI/menu"; then
  echo "invitation secret was echoed to terminal" >&2
  exit 1
fi
cat "$AMADEUS_PKI/menu"
grep -q 'ws1 в сети' "$AMADEUS_PKI/menu"

"$engine" exec -u worker "$AMADEUS_WORKSPACE_NAME" test ! -r /identity/workspace.json
"$engine" exec -u wslink "$AMADEUS_WORKSPACE_NAME" test -s /identity/workspace.json
"$engine" exec -u worker "$AMADEUS_WORKSPACE_NAME" test -f /users/.isolated
touch "$AMADEUS_PKI/paired"

for i in {1..600}; do [[ ! -e "$AMADEUS_PKI/done" ]] || break; kill -0 "$core"; sleep 0.2; done
test -f "$AMADEUS_PKI/done"
wait "$core"
core=

bash amadeus restart
bash amadeus stop
test "$("$engine" inspect -f '{{.State.Status}}' "$AMADEUS_WORKSPACE_NAME")" != running
