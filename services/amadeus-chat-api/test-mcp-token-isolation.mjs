import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import test from "node:test";
import tls from "node:tls";

import { createAgyEngine } from "./agy-engine.mjs";
import { buildCodexThreadConfig, createCodexEngine } from "./codex-engine.mjs";
import { createPcWorkspaceProxy } from "./pc-workspace-proxy.mjs";
import {
  BUILTIN_AMADEUS_BINDING_ID,
  MCP_AUTH_GUEST_DIR,
  MCP_AUTH_GUEST_FILE,
  MCP_SECRET_ENV_KEYS,
  PC_MCP_SCRIPT,
  USER_MCP_BRIDGE_SCRIPT,
  buildSandboxSpawn,
  createMcpAuthStore,
  extractMcpTokens,
  resolveExecutionWorkspace,
  sanitizeMcpEnv,
  willUseSandbox,
} from "./sandbox.mjs";
import { createChatApiServer } from "./server.mjs";
import { credentials } from "./node-wire.mjs";
import { serveNode } from "../amadeus-node/worker.mjs";

const OWNER = "1001001";
const OTHER_OWNER = "2002002";
const DEV_UUID = "11111111-2222-4333-8444-555555555555";
const BIND_UUID = "aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee";

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeExecutable(dir, name, code) {
  const binDir = path.join(dir, "bin");
  fs.mkdirSync(binDir, { recursive: true });
  const filePath = path.join(binDir, name);
  fs.writeFileSync(filePath, `#!${process.execPath}\n${code}\n`, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
  return filePath;
}

test("buildCodexThreadConfig & sanitizeMcpEnv strip all secret tokens and wire file auth", () => {
  const tmp = makeTempDir("amadeus-tok-unit-");
  try {
    const fakeProxy = {
      mintToken(opts) {
        return crypto.createHash("sha256").update(JSON.stringify(opts)).digest("hex");
      },
    };
    const env = resolveExecutionWorkspace({
      session: {
        key: "v3:codex:unit1",
        owner: OWNER,
        workspace: { mode: "pc", bindingId: BIND_UUID, deviceId: DEV_UUID, deviceLabel: "PC1", localPath: "C:/proj" },
        mcps: [
          { bindingId: BUILTIN_AMADEUS_BINDING_ID, name: "plugins" },
          { bindingId: BUILTIN_AMADEUS_BINDING_ID, name: "clients" },
          { bindingId: BUILTIN_AMADEUS_BINDING_ID, name: "pages" },
          { bindingId: BUILTIN_AMADEUS_BINDING_ID, name: "mcp" },
        ],
        readOnly: false,
      },
      userBase: tmp,
      pcWorkspaceProxy: fakeProxy,
      pcApiUrl: "http://127.0.0.1:24785/internal/pc-tools",
      sessionMcps: {
        active: [{ bindingId: BIND_UUID, deviceId: DEV_UUID, deviceLabel: "PC1", name: "blender", transport: "stdio" }],
        offline: [],
      },
    });

    const tokens = extractMcpTokens(env);
    assert.ok(tokens.amadeus?.AMADEUS_LEGACY_TOKEN);
    assert.ok(tokens.pc?.AMADEUS_PC_TOKEN);
    assert.ok(tokens.plugins?.AMADEUS_LEGACY_TOKEN);
    assert.ok(tokens.clients?.AMADEUS_LEGACY_TOKEN);
    assert.ok(tokens.pages?.AMADEUS_LEGACY_TOKEN);
    assert.ok(tokens.mcp?.AMADEUS_LEGACY_TOKEN);
    assert.ok(tokens.blender?.AMADEUS_USER_MCP_TOKEN);

    const cfg = buildCodexThreadConfig(env);
    const serialized = JSON.stringify(cfg);
    for (const secretKey of MCP_SECRET_ENV_KEYS) {
      assert.equal(serialized.includes(secretKey), false, `secret key ${secretKey} leaked into codex config`);
    }
    for (const group of Object.values(tokens)) {
      for (const secretVal of Object.values(group)) {
        assert.equal(serialized.includes(secretVal), false, "raw token value leaked into codex config");
      }
    }
    for (const name of ["amadeus", "pc", "plugins", "clients", "pages", "blender"]) {
      const serverEnv = cfg.mcp_servers[name]?.env;
      assert.ok(serverEnv, `missing mcp_servers.${name}`);
      assert.equal(serverEnv.AMADEUS_TOKEN_FILE, MCP_AUTH_GUEST_FILE);
      assert.equal(serverEnv.AMADEUS_TOKEN_KEY, name);
    }

    // Two distinct token sets must produce identical config JSON so Codex reuses its process
    const env2 = resolveExecutionWorkspace({
      session: {
        key: "v3:codex:unit1",
        owner: OWNER,
        workspace: { mode: "pc", bindingId: BIND_UUID, deviceId: DEV_UUID, deviceLabel: "PC1", localPath: "C:/proj" },
        mcps: [
          { bindingId: BUILTIN_AMADEUS_BINDING_ID, name: "plugins" },
          { bindingId: BUILTIN_AMADEUS_BINDING_ID, name: "clients" },
          { bindingId: BUILTIN_AMADEUS_BINDING_ID, name: "pages" },
          { bindingId: BUILTIN_AMADEUS_BINDING_ID, name: "mcp" },
        ],
        readOnly: false,
      },
      userBase: tmp,
      pcWorkspaceProxy: { mintToken: () => crypto.randomBytes(32).toString("hex") },
      pcApiUrl: "http://127.0.0.1:24785/internal/pc-tools",
      sessionMcps: {
        active: [{ bindingId: BIND_UUID, deviceId: DEV_UUID, deviceLabel: "PC1", name: "blender", transport: "stdio" }],
        offline: [],
      },
    });
    assert.deepEqual(buildCodexThreadConfig(env2), cfg);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("createMcpAuthStore writes 0600 tokens atomically and bwrap isolates per-process /tmp auth dir", () => {
  const storeA = createMcpAuthStore({ sandboxed: true });
  const storeB = createMcpAuthStore({ sandboxed: true });
  const userBase = makeTempDir("amadeus-bwrap-auth-");
  try {
    assert.equal(storeA.guestDir, MCP_AUTH_GUEST_DIR);
    assert.equal(storeA.guestFile, MCP_AUTH_GUEST_FILE);
    storeA.writeTokens({ pc: { AMADEUS_PC_TOKEN: "a".repeat(64) } });
    storeB.writeTokens({ pc: { AMADEUS_PC_TOKEN: "b".repeat(64) } });

    if (process.platform === "linux") {
      assert.equal(fs.statSync(storeA.hostDir).mode & 0o777, 0o700);
      assert.equal(fs.statSync(storeA.hostFile).mode & 0o777, 0o600);
    }

    if (willUseSandbox({ owner: OWNER })) {
      const spec = buildSandboxSpawn({
        owner: OWNER,
        binPath: process.execPath,
        binArgs: [
          "-e",
          `const fs = require("fs");
           const own = JSON.parse(fs.readFileSync(${JSON.stringify(storeA.guestFile)}, "utf8"));
           let canSeeOther = false;
           try { fs.readFileSync(${JSON.stringify(storeB.hostFile)}, "utf8"); canSeeOther = true; } catch {}
           let canWriteOwn = false;
           try { fs.writeFileSync(${JSON.stringify(storeA.guestFile)}, "x"); canWriteOwn = true; } catch {}
           console.log(JSON.stringify({ own, canSeeOther, canWriteOwn }));`,
        ],
        userBase,
        extraRoBinds: [{ host: storeA.hostDir, guest: storeA.guestDir }],
      });
      assert.equal(spec.sandboxed, true);
      const res = spawnSync(spec.command, spec.args, { encoding: "utf8", timeout: 10_000 });
      assert.equal(res.status, 0, `bwrap failed: ${res.stderr}`);
      const out = JSON.parse(res.stdout.trim());
      assert.equal(out.own.pc.AMADEUS_PC_TOKEN, "a".repeat(64));
      assert.equal(out.canSeeOther, false, "bwrap process must not see another process host auth file");
      assert.equal(out.canWriteOwn, false, "bwrap auth mount must be read-only");
    }

    storeA.clear();
    assert.deepEqual(JSON.parse(fs.readFileSync(storeA.hostFile, "utf8")), {});
    const hostDirA = storeA.hostDir;
    storeA.dispose();
    assert.equal(fs.existsSync(hostDirA), false);
  } finally {
    storeA.dispose();
    storeB.dispose();
    fs.rmSync(userBase, { recursive: true, force: true });
  }
});

test("amadeus-pc-mcp re-reads updated tokens from AMADEUS_TOKEN_FILE across turns", async () => {
  const store = createMcpAuthStore({ sandboxed: false });
  const seenAuth = [];
  const srv = http.createServer((req, res) => {
    seenAuth.push(req.headers.authorization || "");
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      res.writeHead(200, { "content-type": "application/json" });
      res.end(JSON.stringify({ ok: true, auth: req.headers.authorization || "" }));
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;
  const tok1 = "1".repeat(64);
  const tok2 = "2".repeat(64);
  store.writeTokens({ amadeus: { AMADEUS_LEGACY_TOKEN: tok1 } });

  const child = spawn(process.execPath, [PC_MCP_SCRIPT], {
    stdio: ["pipe", "pipe", "pipe"],
    env: {
      ...process.env,
      AMADEUS_ONLY_LEGACY: "1",
      AMADEUS_LEGACY_API_URL: `http://127.0.0.1:${port}/internal/legacy-chat`,
      AMADEUS_TOKEN_FILE: store.hostFile,
      AMADEUS_TOKEN_KEY: "amadeus",
      AMADEUS_OWNER: OWNER,
    },
  });
  const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const call = async (id, method, params = {}) => {
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    return JSON.parse((await lines.next()).value);
  };

  try {
    const r1 = await call(1, "tools/call", { name: "list_models", arguments: {} });
    assert.equal(JSON.parse(r1.result.content[0].text).auth, `Bearer ${tok1}`);

    // Between turns: file is cleared -> must not send stale token
    store.clear();
    const rCleared = await call(2, "tools/call", { name: "list_models", arguments: {} });
    assert.equal(JSON.parse(rCleared.result.content[0].text).ok, false);
    assert.equal(seenAuth.length, 1);

    // Next turn: file updated with new token -> same MCP process picks it up immediately
    store.writeTokens({ amadeus: { AMADEUS_LEGACY_TOKEN: tok2 } });
    const r2 = await call(3, "tools/call", { name: "list_models", arguments: {} });
    assert.equal(JSON.parse(r2.result.content[0].text).auth, `Bearer ${tok2}`);
    assert.deepEqual(seenAuth, [`Bearer ${tok1}`, `Bearer ${tok2}`]);
  } finally {
    child.stdin.end();
    child.kill();
    store.dispose();
    await new Promise((r) => srv.close(r));
  }
});

test("amadeus-mcp-bridge reads AMADEUS_USER_MCP_TOKEN from AMADEUS_TOKEN_FILE", async () => {
  const store = createMcpAuthStore({ sandboxed: false });
  const tok = "a".repeat(64);
  store.writeTokens({ demo: { AMADEUS_USER_MCP_TOKEN: tok } });
  let gotAuth = "";
  let srvSocket = null;
  const srv = http.createServer((_req, res) => res.writeHead(404).end());
  srv.on("upgrade", (req, socket) => {
    srvSocket = socket;
    gotAuth = req.headers.authorization || "";
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: amadeus-mcp\r\n\r\n");
    const rl = readline.createInterface({ input: socket });
    rl.on("line", (line) => {
      const msg = JSON.parse(line);
      socket.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { ok: true } }) + "\n");
    });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;

  try {
    const child = spawn(process.execPath, [USER_MCP_BRIDGE_SCRIPT], {
      stdio: ["pipe", "pipe", "pipe"],
      env: {
        ...process.env,
        AMADEUS_USER_MCP_URL: `http://127.0.0.1:${port}/internal/pc-mcp`,
        AMADEUS_USER_MCP_NAME: "demo",
        AMADEUS_TOKEN_FILE: store.hostFile,
        AMADEUS_TOKEN_KEY: "demo",
      },
    });
    const lines = readline.createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "ping" }) + "\n");
    const reply = JSON.parse((await lines.next()).value);
    assert.deepEqual(reply, { jsonrpc: "2.0", id: 1, result: { ok: true } });
    assert.equal(gotAuth, `Bearer ${tok}`);
    child.stdin.end();
    child.kill();
  } finally {
    srvSocket?.destroy();
    srv.closeAllConnections?.();
    store.dispose();
    await new Promise((r) => srv.close(r));
  }
});

test("agy-engine hides tokens from mcpServers.env, provides private token file, and supports schedule keepAlive cleanup", async () => {
  const tmp = makeTempDir("amadeus-agy-tok-");
  const userBase = path.join(tmp, "users");
  const ownerDir = path.join(userBase, OWNER);
  fs.mkdirSync(ownerDir, { recursive: true });
  const observedFile = path.join(ownerDir, "observed-agy.json");

  const fakeAgy = makeFakeExecutable(
    tmp,
    "fake-agy.cjs",
    `
    const fs = require("fs");
    const readline = require("readline");
    if (process.argv[2] === "models") {
      console.log("gemini-4-neon-high\\tGemini 4 Neon (High)");
      process.exit(0);
    }
    const rl = readline.createInterface({ input: process.stdin });
    let lastMcpServers = null;
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
      } else if (msg.method === "session/new" || msg.method === "session/load") {
        lastMcpServers = msg.params.mcpServers || [];
        const envObj = Object.fromEntries((lastMcpServers[0]?.env || []).map(e => [e.name, e.value]));
        let fileContents = null;
        if (envObj.AMADEUS_TOKEN_FILE) {
          fileContents = JSON.parse(fs.readFileSync(envObj.AMADEUS_TOKEN_FILE, "utf8"));
        }
        fs.writeFileSync("/repo/observed-agy.json", JSON.stringify({ mcpServers: lastMcpServers, fileContents }));
        const sid = msg.params.sessionId || "acp-sess-1";
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: sid } }));
      } else if (msg.method === "session/set_model") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      } else if (msg.method === "session/prompt") {
        const txt = msg.params.prompt?.[0]?.text || "";
        if (txt.includes("USE_SCHEDULE")) {
          console.log(JSON.stringify({
            jsonrpc: "2.0",
            method: "session/update",
            params: {
              sessionId: msg.params.sessionId,
              update: { sessionUpdate: "tool_call", name: "schedule", args: { DurationSeconds: 60 }, status: "completed" },
            },
          }));
        }
        console.log(JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: "ok" } },
        }));
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
      }
    });
    `
  );

  // Use host path fallback if not sandboxed
  const fakeAgyScript = fs.readFileSync(fakeAgy, "utf8").replace(
    '"/repo/observed-agy.json"',
    JSON.stringify(willUseSandbox({ owner: OWNER }) ? "/repo/observed-agy.json" : observedFile)
  );
  fs.writeFileSync(fakeAgy, fakeAgyScript, { mode: 0o755 });

  const engine = createAgyEngine({
    agyBin: fakeAgy,
    lockPath: path.join(tmp, "agy.lock"),
    userBase,
  });

  const tokAmadeus = "c".repeat(64);
  const tokPc = "d".repeat(64);
  const workspaceEnv = {
    cwd: willUseSandbox({ owner: OWNER }) ? "/repo" : ownerDir,
    ownerRoot: ownerDir,
    extraBindDirs: [],
    mounts: willUseSandbox({ owner: OWNER }) ? [{ host: ownerDir, guest: "/repo" }] : [],
    unsandboxed: false,
    mcpAmadeus: {
      name: "amadeus",
      command: process.execPath,
      args: [PC_MCP_SCRIPT],
      envMap: { AMADEUS_ONLY_LEGACY: "1", AMADEUS_LEGACY_API_URL: "http://127.0.0.1:1/internal/legacy-chat", AMADEUS_LEGACY_TOKEN: tokAmadeus },
      envList: [
        { name: "AMADEUS_ONLY_LEGACY", value: "1" },
        { name: "AMADEUS_LEGACY_API_URL", value: "http://127.0.0.1:1/internal/legacy-chat" },
        { name: "AMADEUS_LEGACY_TOKEN", value: tokAmadeus },
      ],
    },
    mcpPc: {
      name: "pc",
      command: process.execPath,
      args: [PC_MCP_SCRIPT],
      envMap: { AMADEUS_PC_API_URL: "http://127.0.0.1:1/internal/pc-tools", AMADEUS_PC_TOKEN: tokPc },
      envList: [
        { name: "AMADEUS_PC_API_URL", value: "http://127.0.0.1:1/internal/pc-tools" },
        { name: "AMADEUS_PC_TOKEN", value: tokPc },
      ],
    },
    mcpUser: [],
  };

  try {
    // 1. Normal turn without schedule
    const res1 = await engine.runTurn({
      session: { key: "v3:agy:t1", owner: OWNER, engine: "agy", model: "agy/gemini-4-neon", thinkingLevel: "high", workspace: { mode: "none" } },
      text: "hello",
      workspaceEnv,
    });
    assert.equal(res1.status, "complete");
    assert.equal(engine.hasActiveSession("v3:agy:t1"), false);
    assert.equal(engine.deferTurnCleanup("v3:agy:t1", () => {}), false);

    const observed = JSON.parse(fs.readFileSync(observedFile, "utf8"));
    const serializedServers = JSON.stringify(observed.mcpServers);
    assert.equal(serializedServers.includes(tokAmadeus), false, "amadeus token must not appear in ACP mcpServers");
    assert.equal(serializedServers.includes(tokPc), false, "pc token must not appear in ACP mcpServers");
    assert.equal(serializedServers.includes("AMADEUS_LEGACY_TOKEN"), false);
    assert.equal(serializedServers.includes("AMADEUS_PC_TOKEN"), false);
    assert.equal(observed.fileContents.amadeus.AMADEUS_LEGACY_TOKEN, tokAmadeus);
    assert.equal(observed.fileContents.pc.AMADEUS_PC_TOKEN, tokPc);

    // 2. Turn with schedule keeps session active until process closes and runs deferred cleanup
    const res2 = await engine.runTurn({
      session: { key: "v3:agy:t2", owner: OWNER, engine: "agy", model: "agy/gemini-4-neon", thinkingLevel: "high", workspace: { mode: "none" } },
      text: "USE_SCHEDULE",
      workspaceEnv,
    });
    assert.equal(res2.status, "complete");
    assert.equal(engine.hasActiveSession("v3:agy:t2"), true);
    let cleaned = false;
    assert.equal(engine.deferTurnCleanup("v3:agy:t2", () => { cleaned = true; }), true);
    assert.equal(cleaned, false);

    await engine.shutdownAll();
    assert.equal(cleaned, true, "deferred cleanup must run when keepAlive AGY process exits");
    assert.equal(engine.hasActiveSession("v3:agy:t2"), false);
  } finally {
    await engine.shutdownAll().catch(() => {});
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("codex-engine reuses app-server across turns while rotating and clearing token file", async () => {
  const tmp = makeTempDir("amadeus-codex-tok-");
  const userBase = path.join(tmp, "users");
  const ownerDir = path.join(userBase, OWNER);
  fs.mkdirSync(ownerDir, { recursive: true });
  const logPath = path.join(ownerDir, "codex-log.jsonl");
  const guestLogPath = willUseSandbox({ owner: OWNER }) ? "/repo/codex-log.jsonl" : logPath;

  const fakeCodex = makeFakeExecutable(
    tmp,
    "fake-codex.cjs",
    `
    const fs = require("fs");
    const readline = require("readline");
    const rl = readline.createInterface({ input: process.stdin });
    let tokenFile = "";
    rl.on("line", (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        console.log(JSON.stringify({ id: msg.id, result: { ok: true } }));
      } else if (msg.method === "thread/start") {
        const mcpServers = msg.params.config?.mcp_servers || {};
        tokenFile = mcpServers.amadeus?.env?.AMADEUS_TOKEN_FILE || "";
        fs.appendFileSync(${JSON.stringify(guestLogPath)}, JSON.stringify({
          event: "thread/start", pid: process.pid, mcpServers,
          tokens: tokenFile ? JSON.parse(fs.readFileSync(tokenFile, "utf8")) : null,
        }) + "\\n");
        console.log(JSON.stringify({ id: msg.id, result: { thread: { id: "thr_1" } } }));
      } else if (msg.method === "turn/start") {
        const tokens = tokenFile ? JSON.parse(fs.readFileSync(tokenFile, "utf8")) : null;
        fs.appendFileSync(${JSON.stringify(guestLogPath)}, JSON.stringify({
          event: "turn/start", pid: process.pid, tokens,
        }) + "\\n");
        console.log(JSON.stringify({ id: msg.id, result: { turn: { id: "turn_" + msg.id } } }));
        console.log(JSON.stringify({ method: "item/agentMessage/delta", params: { threadId: "thr_1", itemId: "m1", delta: "hi" } }));
        console.log(JSON.stringify({ method: "turn/completed", params: { threadId: "thr_1", turn: { id: "turn_" + msg.id, status: "completed" } } }));
      }
    });
    `
  );

  const engine = createCodexEngine({ codexBin: fakeCodex, userBase });
  const makeEnv = (tok) => ({
    cwd: willUseSandbox({ owner: OWNER }) ? "/repo" : ownerDir,
    ownerRoot: ownerDir,
    extraBindDirs: [],
    mounts: willUseSandbox({ owner: OWNER }) ? [{ host: ownerDir, guest: "/repo" }] : [],
    unsandboxed: false,
    mcpAmadeus: {
      name: "amadeus",
      command: process.execPath,
      args: [PC_MCP_SCRIPT],
      envMap: { AMADEUS_ONLY_LEGACY: "1", AMADEUS_LEGACY_API_URL: "http://127.0.0.1:1/internal/legacy-chat", AMADEUS_LEGACY_TOKEN: tok },
    },
    mcpPc: null,
    mcpUser: [],
  });

  const tok1 = "e".repeat(64);
  const tok2 = "f".repeat(64);

  try {
    const sess = { key: "v3:codex:reuse", owner: OWNER, engine: "codex", model: "openai/gpt-6.3-astra", thinkingLevel: "medium", readOnly: false, workspace: { mode: "none" } };
    const r1 = await engine.runTurn({ session: sess, text: "turn 1", workspaceEnv: makeEnv(tok1) });
    assert.equal(r1.status, "complete");

    // Second turn with a DIFFERENT token must reuse the same codex app-server PID!
    const r2 = await engine.runTurn({
      session: { ...sess, engineThreadId: r1.engineThreadId },
      text: "turn 2",
      workspaceEnv: makeEnv(tok2),
    });
    assert.equal(r2.status, "complete");

    const entries = fs.readFileSync(logPath, "utf8").trim().split("\n").map((l) => JSON.parse(l));
    const starts = entries.filter((e) => e.event === "thread/start");
    const turns = entries.filter((e) => e.event === "turn/start");
    assert.equal(starts.length, 1, "thread/start should happen once when app-server is reused");
    assert.equal(turns.length, 2);
    assert.equal(turns[0].pid, turns[1].pid, "codex app-server PID must be reused across turns");
    assert.equal(JSON.stringify(starts[0].mcpServers).includes(tok1), false);
    assert.equal(JSON.stringify(starts[0].mcpServers).includes("AMADEUS_LEGACY_TOKEN"), false);
    assert.equal(turns[0].tokens.amadeus.AMADEUS_LEGACY_TOKEN, tok1);
    assert.equal(turns[1].tokens.amadeus.AMADEUS_LEGACY_TOKEN, tok2);
  } finally {
    engine.shutdownAll();
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("Core revokes turn-scoped tokens immediately after turn ends and rejects inactive sessions with 403", async () => {
  const tmp = makeTempDir("amadeus-turn-revoke-");
  const hold = Promise.withResolvers();
  let capturedEnv = null;

  const mockCodex = {
    name: "codex",
    isAvailable: () => true,
    listModels: async () => [{ id: "openai/gpt-6.3-astra", name: "GPT", engine: "codex" }],
    abortTurn: async () => true,
    async runTurn({ workspaceEnv, onThreadReady }) {
      capturedEnv = workspaceEnv;
      onThreadReady?.({ engineThreadId: "thr_revoke", engineCwd: workspaceEnv.cwd });
      await hold.promise;
      return { status: "complete", text: "done", engineThreadId: "thr_revoke", tools: [], execs: [], diffs: [], generatedPaths: [] };
    },
    shutdownAll() {},
  };

  const api = createChatApiServer({
    dbPath: path.join(tmp, "chat.db"),
    userBase: path.join(tmp, "users"),
    internalKey: "k".repeat(48),
    codexEngine: mockCodex,
    agyEngine: { isAvailable: () => false },
    pilot: async () => ({
      ok: true,
      devices: [{ id: DEV_UUID, binding: BIND_UUID, label: "PC1", mcps: [{ name: "demo", transport: "stdio" }] }],
    }),
  });
  await new Promise((r) => api.server.listen(0, "127.0.0.1", r));
  const port = api.server.address().port;

  try {
    const sess = api.db.createSession(OWNER, {
      engine: "codex",
      workspace: { mode: "pc", bindingId: BIND_UUID, deviceId: DEV_UUID, deviceLabel: "PC1", localPath: "C:/proj" },
      mcps: [{ bindingId: BIND_UUID, deviceId: DEV_UUID, deviceLabel: "PC1", name: "demo" }],
    });

    const started = api.chatOrchestrator.startTurn({ sessionKey: sess.key, owner: OWNER, text: "test" });
    for (let i = 0; i < 100 && !capturedEnv; i++) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.ok(capturedEnv, "runTurn should have started");
    const legacyTok = capturedEnv.mcpAmadeus.envMap.AMADEUS_LEGACY_TOKEN;
    const pcTok = capturedEnv.mcpPc.envMap.AMADEUS_PC_TOKEN;
    const userMcpTok = capturedEnv.mcpUser[0].envMap.AMADEUS_USER_MCP_TOKEN;
    assert.ok(legacyTok && pcTok && userMcpTok);

    // During active turn: tokens validate and /internal/legacy-chat returns 200
    assert.ok(api.pcWorkspaceProxy.verifyAuthHeader(`Bearer ${legacyTok}`));
    assert.ok(api.pcWorkspaceProxy.verifyAuthHeader(`Bearer ${pcTok}`));
    assert.ok(api.pcWorkspaceProxy.verifyAuthHeader(`Bearer ${userMcpTok}`));
    const liveRes = await fetch(`http://127.0.0.1:${port}/internal/legacy-chat`, {
      method: "POST",
      headers: { authorization: `Bearer ${legacyTok}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "list_models" }),
    });
    assert.equal(liveRes.status, 200);

    // Finish the turn
    hold.resolve();
    await started.completionPromise;

    // Immediately after turn completion: all three tokens must be revoked and return 403!
    assert.equal(api.pcWorkspaceProxy.verifyAuthHeader(`Bearer ${legacyTok}`), null);
    assert.equal(api.pcWorkspaceProxy.verifyAuthHeader(`Bearer ${pcTok}`), null);
    assert.equal(api.pcWorkspaceProxy.verifyAuthHeader(`Bearer ${userMcpTok}`), null);

    const deadLegacy = await fetch(`http://127.0.0.1:${port}/internal/legacy-chat`, {
      method: "POST",
      headers: { authorization: `Bearer ${legacyTok}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "list_models" }),
    });
    assert.equal(deadLegacy.status, 403);

    const deadPc = await fetch(`http://127.0.0.1:${port}/internal/pc-tools`, {
      method: "POST",
      headers: { authorization: `Bearer ${pcTok}`, "content-type": "application/json" },
      body: JSON.stringify({ tool: "status", args: {} }),
    });
    assert.equal(deadPc.status, 403);

    const upgradeStatus = await new Promise((resolve) => {
      const req = http.request({
        hostname: "127.0.0.1",
        port,
        path: "/internal/pc-mcp",
        method: "GET",
        headers: { Connection: "Upgrade", Upgrade: "amadeus-mcp", Authorization: `Bearer ${userMcpTok}` },
      });
      req.on("response", (res) => { res.resume(); resolve(res.statusCode); });
      req.on("upgrade", (_r, s) => { s.destroy(); resolve(101); });
      req.end();
    });
    assert.equal(upgradeStatus, 403);

    // Even a manually minted requireActiveTurn token without an active turn must be rejected with 403
    const orphanTok = api.pcWorkspaceProxy.mintToken({
      owner: OWNER,
      sessionKey: sess.key,
      purpose: "legacy-chat",
      requireActiveTurn: true,
    });
    assert.equal(api.pcWorkspaceProxy.verifyAuthHeader(`Bearer ${orphanTok}`), null);
    const orphanRes = await fetch(`http://127.0.0.1:${port}/internal/legacy-chat`, {
      method: "POST",
      headers: { authorization: `Bearer ${orphanTok}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "list_models" }),
    });
    assert.equal(orphanRes.status, 403);
  } finally {
    api.shutdown();
    api.server.closeAllConnections();
    await new Promise((r) => api.server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("remote node worker + agy-engine keeps turn-scoped handles out of mcpServers.env and revokes after turn", async () => {
  const tmp = makeTempDir("amadeus-node-tok-");
  const nodeUserBase = path.join(tmp, "node-users");
  const ownerNodeDir = path.join(nodeUserBase, OWNER);
  fs.mkdirSync(ownerNodeDir, { recursive: true });
  const observedFile = path.join(ownerNodeDir, "observed-remote.json");
  const guestObservedFile = willUseSandbox({ owner: OWNER }) ? "/repo/observed-remote.json" : observedFile;

  // Generate self-signed certs for mTLS node link
  const certDir = path.join(tmp, "certs");
  fs.mkdirSync(certDir, { recursive: true });
  const runSsl = (args) => {
    const r = spawnSync("openssl", args, { cwd: certDir, encoding: "utf8" });
    if (r.status !== 0) throw new Error(`openssl failed: ${r.stderr}`);
  };
  runSsl(["req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", "ca.key", "-out", "ca.crt", "-days", "1", "-subj", "/CN=ca"]);
  const issueCert = (name) => {
    const key = path.join(certDir, `${name}.key`);
    const cert = path.join(certDir, `${name}.crt`);
    runSsl(["req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes", "-keyout", key, "-out", `${name}.csr`, "-subj", `/CN=${name}`]);
    runSsl(["x509", "-req", "-in", `${name}.csr`, "-CA", "ca.crt", "-CAkey", "ca.key", "-CAcreateserial", "-out", cert, "-days", "1"]);
    return { key, cert, ca: path.join(certDir, "ca.crt") };
  };
  const serverCert = issueCert("localhost");
  const clientCert = issueCert("node");
  const fp = new crypto.X509Certificate(fs.readFileSync(clientCert.cert)).fingerprint256;

  const fakeAgy = makeFakeExecutable(
    tmp,
    "fake-remote-agy.cjs",
    `
    const fs = require("fs");
    const readline = require("readline");
    if (process.argv[2] === "models") {
      console.log("gemini-4-neon-high\\tGemini 4 Neon (High)");
      process.exit(0);
    }
    const rl = readline.createInterface({ input: process.stdin });
    rl.on("line", async (line) => {
      if (!line.trim()) return;
      const msg = JSON.parse(line);
      if (msg.method === "initialize") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1 } }));
      } else if (msg.method === "session/new") {
        const mcpServers = msg.params.mcpServers || [];
        const am = mcpServers.find(s => s.name === "amadeus");
        const envObj = Object.fromEntries((am?.env || []).map(e => [e.name, e.value]));
        const tokens = JSON.parse(fs.readFileSync(envObj.AMADEUS_TOKEN_FILE, "utf8"));
        const handle = tokens.amadeus.AMADEUS_LEGACY_TOKEN;
        const r = await fetch(envObj.AMADEUS_LEGACY_API_URL, {
          method: "POST",
          headers: { authorization: "Bearer " + handle, "content-type": "application/json" },
          body: JSON.stringify({ action: "list_models" }),
        });
        const body = await r.json();
        fs.writeFileSync(${JSON.stringify(guestObservedFile)}, JSON.stringify({
          mcpServers,
          handle,
          url: envObj.AMADEUS_LEGACY_API_URL,
          toolStatus: r.status,
          toolOk: body.ok,
        }));
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "remote-acp-1" } }));
      } else if (msg.method === "session/set_model") {
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }));
      } else if (msg.method === "session/prompt") {
        console.log(JSON.stringify({
          jsonrpc: "2.0",
          method: "session/update",
          params: { sessionId: msg.params.sessionId, update: { sessionUpdate: "agent_message_chunk", content: "remote ok" } },
        }));
        console.log(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { stopReason: "end_turn" } }));
      }
    });
    `
  );

  const adminMetaPath = path.join(tmp, "meta.json");
  fs.writeFileSync(adminMetaPath, JSON.stringify({ [OWNER]: { agy: true } }));

  const api = createChatApiServer({
    dbPath: path.join(tmp, "core.db"),
    vmOpts: { userBase: path.join(tmp, "core-users") },
    openclawDir: tmp,
    openclawConfig: { channels: { telegram: { allowFrom: [OWNER] } } },
    enableTelegramPoller: false,
    adminMetaPath,
    internalKey: "r".repeat(48),
    codexEngine: { isAvailable: () => false },
    agyEngine: { isAvailable: () => false },
    nodeConfig: {
      ...serverCert,
      port: 0,
      nodes: [{ id: "nd2", fingerprint: fp, engines: ["agy"], owners: [OWNER] }],
    },
  });
  await new Promise((r) => api.server.listen(0, "127.0.0.1", r));

  const remoteAgy = createAgyEngine({
    agyBin: fakeAgy,
    lockPath: path.join(tmp, "remote-agy.lock"),
    userBase: nodeUserBase,
  });

  let socket;
  try {
    socket = tls.connect({
      ...credentials(clientCert),
      port: api.nodes.listener.address().port,
      host: "127.0.0.1",
      servername: "localhost",
    });
    await once(socket, "secureConnect");
    await serveNode(socket, { id: "nd2", titles: new Map(), userBase: nodeUserBase, engines: { agy: remoteAgy } });

    const sess = api.db.createSession(OWNER, { engine: "agy", nodeId: "nd2", model: "agy/gemini-4-neon" });
    const started = api.chatOrchestrator.startTurn({ sessionKey: sess.key, owner: OWNER, text: "ping remote" });
    await started.completionPromise;

    const obs = JSON.parse(fs.readFileSync(observedFile, "utf8"));
    assert.equal(obs.toolStatus, 200);
    assert.equal(obs.toolOk, true);
    assert.ok(obs.handle);
    assert.equal(JSON.stringify(obs.mcpServers).includes(obs.handle), false, "remote turn handle must not appear in mcpServers.env");
    assert.equal(JSON.stringify(obs.mcpServers).includes("AMADEUS_LEGACY_TOKEN"), false);

    // After turn ends, retrying the captured handle against the node proxy must fail (502 / revoked grant)
    const afterRes = await fetch(obs.url, {
      method: "POST",
      headers: { authorization: `Bearer ${obs.handle}`, "content-type": "application/json" },
      body: JSON.stringify({ action: "list_models" }),
    });
    assert.notEqual(afterRes.status, 200, "revoked remote handle must not succeed after turn");
  } finally {
    await remoteAgy.shutdownAll().catch(() => {});
    socket?.destroy();
    api.shutdown();
    api.server.closeAllConnections();
    await new Promise((r) => api.server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
