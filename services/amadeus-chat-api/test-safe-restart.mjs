import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import tls from "node:tls";
import { fileURLToPath } from "node:url";

import { credentials } from "./node-wire.mjs";
import { createChatApiServer } from "./server.mjs";
import { createTurnPool } from "./turn-pool.mjs";
import { serveNode } from "../amadeus-node/worker.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OWNER = "364441410";
const INTERNAL_KEY = "s".repeat(48);

function makeOpenClawConfig() {
  return {
    channels: { telegram: { accounts: { default: { botToken: "" } } } },
    agents: { defaults: { model: { primary: "openai/gpt-6.2-astra" } } },
  };
}

function apiCall(port, method, reqPath, { owner = OWNER, body = null, includeOwner = true } = {}) {
  return new Promise((resolve, reject) => {
    const payload = body !== null ? JSON.stringify(body) : null;
    const req = http.request(
      {
        hostname: "127.0.0.1",
        port,
        path: reqPath,
        method,
        headers: {
          "x-amadeus-internal-key": INTERNAL_KEY,
          ...(includeOwner ? { "x-amadeus-owner": owner } : {}),
          ...(payload !== null
            ? {
                "content-type": "application/json",
                "content-length": Buffer.byteLength(payload),
              }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          try {
            resolve({ status: res.statusCode, data: JSON.parse(text || "{}") });
          } catch {
            resolve({ status: res.statusCode, data: text });
          }
        });
      }
    );
    req.on("error", reject);
    if (payload !== null) req.write(payload);
    req.end();
  });
}

function makeControlledEngine(name, { withReserve = false } = {}) {
  const started = [];
  const aborted = [];
  const gates = [];
  const modelId = name === "agy" ? "agy/gemini-3-pro" : "openai/gpt-6.2-astra";
  const engine = {
    name,
    isAvailable: () => true,
    listModels: async () => [
      {
        id: modelId,
        shortId: modelId.split("/")[1],
        name,
        provider: modelId.split("/")[0],
        engine: name,
        reasoning: true,
        thinkingOptions: ["medium"],
        isDefault: true,
      },
    ],
    getRateLimits: async () => ({ ok: true, providers: [] }),
    defaultModel: () => modelId,
    onSubagentEvent: () => () => {},
    shutdownAll: () => {},
    abortTurn: async (sessionKey) => {
      aborted.push(sessionKey);
      return true;
    },
    setNextGate(deferred) {
      gates.push(deferred);
    },
    started,
    aborted,
    async runTurn({ session, text, onDelta }) {
      const gate = gates.shift() || null;
      started.push({ sessionKey: session?.key, text });
      onDelta?.(`[${name}] working on ${text}`);
      if (gate) {
        await gate.promise;
      }
      return {
        status: "complete",
        text: `[${name}] done: ${text}`,
        threadId: `${name}_thread_${started.length}`,
      };
    },
  };
  if (withReserve) {
    engine.reserveTurn = async (controller, fn) => {
      if (controller?.signal?.aborted) throw new Error("aborted");
      const done = await fn({});
      if (done) await done;
    };
  }
  return engine;
}

function execFileAsync(cmd, args, opts) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, opts, (err, stdout, stderr) => {
      if (err) {
        err.stdout = stdout;
        err.stderr = stderr;
        reject(err);
      } else {
        resolve({ stdout, stderr });
      }
    });
  });
}

function makeServerConfig(tmpDir, userBase, extra = {}) {
  return {
    openclawConfig: makeOpenClawConfig(),
    dbPath: path.join(tmpDir, "amadeus.db"),
    legacyArchiveDbPath: path.join(tmpDir, "legacy.db"),
    adminMetaPath: path.join(tmpDir, "admin-users.json"),
    adminTokensPath: path.join(tmpDir, "admin-tokens.json"),
    loginCodesPath: path.join(tmpDir, "login-codes.json"),
    accessRequestsPath: path.join(tmpDir, "access-requests.json"),
    selfChatPath: path.join(tmpDir, "self-chat.json"),
    projectsPath: path.join(tmpDir, "projects.json"),
    pluginsDir: path.join(tmpDir, "plugins"),
    artifactsPath: path.join(tmpDir, "artifacts.json"),
    internalKey: INTERNAL_KEY,
    vmOpts: { userBase },
    enableTelegramPoller: false,
    ...extra,
  };
}

test("safe-restart fast mode drains active runs, persists new turns to SQLite, triggers exit on idle, and resumes after restart", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-safe-restart-"));
  const userBase = path.join(tmpDir, "users");
  fs.mkdirSync(path.join(userBase, OWNER), { recursive: true });

  const codex1 = makeControlledEngine("codex", { withReserve: false });
  const agy1 = makeControlledEngine("agy", { withReserve: true });
  const restartSignal = Promise.withResolvers();
  let restartCalls = 0;

  const srv1 = createChatApiServer(makeServerConfig(tmpDir, userBase, {
    codexEngine: codex1,
    agyEngine: agy1,
    safeRestartOpts: { defaultGraceMs: 40, defaultIdleDelayMs: 40 },
    onSafeRestart: (info) => {
      restartCalls += 1;
      restartSignal.resolve(info);
    },
  }));

  await new Promise((resolve) => srv1.server.listen(0, "127.0.0.1", resolve));
  const port1 = srv1.server.address().port;

  const activeGate = Promise.withResolvers();
  try {
    srv1.db.rawDb.exec("SELECT 1");
    const c1 = await apiCall(port1, "POST", "/app/api/sessions", {
      body: { engine: "codex", title: "codex active" },
    });
    assert.equal(c1.status, 200);
    const codexKey1 = c1.data.session.key;

    const c2 = await apiCall(port1, "POST", "/app/api/sessions", {
      body: { engine: "codex", title: "codex incoming" },
    });
    assert.equal(c2.status, 200);
    const codexKey2 = c2.data.session.key;

    // 1. Start a blocked Codex turn
    codex1.setNextGate(activeGate);
    const send1 = await apiCall(port1, "POST", "/app/api/sessions/send", {
      body: { sessionKey: codexKey1, message: "long task", clientMessageId: "cm_active_0001" },
    });
    assert.equal(send1.status, 200);
    assert.equal(send1.data.queued, false);

    const startWait = Date.now() + 2000;
    while (Date.now() < startWait && codex1.started.length === 0) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(codex1.started.length, 1);

    // Verify clientMessageId idempotency returns same runId without starting a duplicate turn
    const send1Dup = await apiCall(port1, "POST", "/app/api/sessions/send", {
      body: { sessionKey: codexKey1, message: "long task", clientMessageId: "cm_active_0001" },
    });
    assert.equal(send1Dup.status, 200);
    assert.equal(send1Dup.data.deduped, true);
    assert.equal(send1Dup.data.runId, send1.data.runId);
    assert.equal(codex1.started.length, 1);

    // 2. Request fast (accelerated) safe-restart via HTTP endpoint while active run is in flight
    const drainRes = await apiCall(port1, "POST", "/internal/safe-restart", {
      includeOwner: false,
      body: { mode: "fast", reason: "test-deploy", graceMs: 40 },
    });
    assert.equal(drainRes.status, 200);
    assert.equal(drainRes.data.state, "draining");
    assert.equal(drainRes.data.mode, "fast");
    assert.equal(drainRes.data.draining, true);
    assert.equal(drainRes.data.totalActive, 1);
    assert.equal(restartCalls, 0);

    // 3. New Codex message arrives during drain -> MUST queue in SQLite and NOT start on srv1!
    const sendQueued = await apiCall(port1, "POST", "/app/api/sessions/send", {
      body: { sessionKey: codexKey2, message: "after restart task", clientMessageId: "cm_queued_0002" },
    });
    assert.equal(sendQueued.status, 200);
    assert.equal(sendQueued.data.queued, true);
    assert.equal(codex1.started.length, 1, "must not start new turn while draining");

    const histQueued = await apiCall(port1, "GET", `/app/api/sessions/history?key=${encodeURIComponent(codexKey2)}`);
    assert.equal(histQueued.status, 200);
    assert.equal(histQueued.data.queued.length, 1);
    assert.equal(histQueued.data.queued[0].reason, "server_restarting");

    // Duplicate retry of queued message with same clientMessageId -> deduplicated
    const sendQueuedDup = await apiCall(port1, "POST", "/app/api/sessions/send", {
      body: { sessionKey: codexKey2, message: "after restart task", clientMessageId: "cm_queued_0002" },
    });
    assert.equal(sendQueuedDup.status, 200);
    assert.equal(sendQueuedDup.data.deduped, true);
    assert.equal(sendQueuedDup.data.runId, sendQueued.data.runId);

    // Active run still hasn't finished -> onSafeRestart must NOT have fired yet
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(restartCalls, 0);

    // 4. Finish the active run -> onSafeRestart MUST fire automatically!
    activeGate.resolve();
    const restartInfo = await Promise.race([
      restartSignal.promise,
      new Promise((_, rej) => setTimeout(() => rej(new Error("timed out waiting for safe restart")), 3000)),
    ]);
    assert.equal(restartCalls, 1);
    assert.equal(restartInfo.mode, "fast");
    assert.equal(restartInfo.reason, "test-deploy");

    // 5. Simulate systemd restart: close srv1, boot srv2 against the SAME SQLite db
    await new Promise((resolve) => srv1.server.close(resolve));

    const codex2 = makeControlledEngine("codex", { withReserve: false });
    const agy2 = makeControlledEngine("agy", { withReserve: true });
    const srv2 = createChatApiServer(makeServerConfig(tmpDir, userBase, {
      codexEngine: codex2,
      agyEngine: agy2,
    }));
    await new Promise((resolve) => srv2.server.listen(0, "127.0.0.1", resolve));
    const port2 = srv2.server.address().port;

    try {
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline) {
        const hist = await apiCall(port2, "GET", `/app/api/sessions/history?key=${encodeURIComponent(codexKey2)}`);
        const msgs = hist.data?.messages || [];
        if (msgs.some((m) => m.role === "assistant" && String(m.text || "").includes("[codex] done: after restart task"))) {
          break;
        }
        await new Promise((r) => setTimeout(r, 30));
      }
      assert.equal(codex2.started.length, 1);
      assert.match(codex2.started[0].text, /after restart task/);
    } finally {
      await new Promise((resolve) => srv2.server.close(resolve));
    }
  } finally {
    try { activeGate.resolve(); } catch {}
    try { srv1.server.close(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("safe-restart normal mode (default) does not block new turns and waits until all dialogs naturally go quiet", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-safe-restart-normal-"));
  const userBase = path.join(tmpDir, "users");
  fs.mkdirSync(path.join(userBase, OWNER), { recursive: true });

  const codex = makeControlledEngine("codex", { withReserve: false });
  const agy = makeControlledEngine("agy", { withReserve: true });
  const restartSignal = Promise.withResolvers();
  let restartCalls = 0;

  const srv = createChatApiServer(makeServerConfig(tmpDir, userBase, {
    codexEngine: codex,
    agyEngine: agy,
    safeRestartOpts: { defaultGraceMs: 80, defaultIdleDelayMs: 80 },
    onSafeRestart: (info) => {
      restartCalls += 1;
      restartSignal.resolve(info);
    },
  }));

  await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
  const port = srv.server.address().port;

  const gate1 = Promise.withResolvers();
  const gate2 = Promise.withResolvers();
  const gate3 = Promise.withResolvers();
  try {
    const c1 = await apiCall(port, "POST", "/app/api/sessions", { body: { engine: "codex", title: "chat 1" } });
    const c2 = await apiCall(port, "POST", "/app/api/sessions", { body: { engine: "codex", title: "chat 2" } });
    const c3 = await apiCall(port, "POST", "/app/api/sessions", { body: { engine: "codex", title: "chat 3" } });
    const key1 = c1.data.session.key;
    const key2 = c2.data.session.key;
    const key3 = c3.data.session.key;

    // 1. Start first active turn
    codex.setNextGate(gate1);
    const s1 = await apiCall(port, "POST", "/app/api/sessions/send", {
      body: { sessionKey: key1, message: "turn 1" },
    });
    assert.equal(s1.status, 200);
    assert.equal(s1.data.queued, false);
    while (codex.started.length < 1) await new Promise((r) => setTimeout(r, 10));

    // 2. Request safe-restart WITHOUT mode -> defaults to normal!
    const reqRes = await apiCall(port, "POST", "/internal/safe-restart", {
      includeOwner: false,
      body: { reason: "gentle-deploy", graceMs: 120 },
    });
    assert.equal(reqRes.status, 200);
    assert.equal(reqRes.data.state, "waiting");
    assert.equal(reqRes.data.mode, "normal");
    assert.equal(reqRes.data.draining, false);
    assert.equal(reqRes.data.totalActive, 1);

    // 3. New turn arrives in another chat -> MUST run immediately (NOT queued!)
    codex.setNextGate(gate2);
    const s2 = await apiCall(port, "POST", "/app/api/sessions/send", {
      body: { sessionKey: key2, message: "turn 2 during normal wait" },
    });
    assert.equal(s2.status, 200);
    assert.equal(s2.data.queued, false);
    while (codex.started.length < 2) await new Promise((r) => setTimeout(r, 10));

    // 4. Finish turn 1 while turn 2 is still running -> must NOT restart
    gate1.resolve();
    await new Promise((r) => setTimeout(r, 160));
    assert.equal(restartCalls, 0);

    // 5. Finish turn 2 -> grace timer (120ms) starts, then turn 3 arrives within grace -> cancels timer!
    gate2.resolve();
    await new Promise((r) => setTimeout(r, 35));
    codex.setNextGate(gate3);
    const s3 = await apiCall(port, "POST", "/app/api/sessions/send", {
      body: { sessionKey: key3, message: "turn 3 during grace" },
    });
    assert.equal(s3.status, 200);
    assert.equal(s3.data.queued, false);
    while (codex.started.length < 3) await new Promise((r) => setTimeout(r, 10));

    // Wait longer than original grace -> still must NOT restart while turn 3 runs
    await new Promise((r) => setTimeout(r, 180));
    assert.equal(restartCalls, 0);

    // 6. Finish turn 3 -> server stays quiet for graceMs -> restarts!
    gate3.resolve();
    const info = await Promise.race([
      restartSignal.promise,
      new Promise((_, rej) => setTimeout(() => rej(new Error("timed out waiting for normal restart")), 3000)),
    ]);
    assert.equal(restartCalls, 1);
    assert.equal(info.mode, "normal");
    assert.equal(info.reason, "gentle-deploy");
    assert.equal(srv.chatOrchestrator.isDraining(), true, "should flip draining on at restarting transition");
  } finally {
    try { gate1.resolve(); } catch {}
    try { gate2.resolve(); } catch {}
    try { gate3.resolve(); } catch {}
    await new Promise((resolve) => srv.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("safe-restart hard mode aborts active runs immediately and supports escalation normal -> fast -> hard", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-safe-restart-hard-"));
  const userBase = path.join(tmpDir, "users");
  fs.mkdirSync(path.join(userBase, OWNER), { recursive: true });

  const codex = makeControlledEngine("codex", { withReserve: false });
  const agy = makeControlledEngine("agy", { withReserve: true });
  const restartSignal = Promise.withResolvers();
  let restartCalls = 0;

  const srv = createChatApiServer(makeServerConfig(tmpDir, userBase, {
    codexEngine: codex,
    agyEngine: agy,
    safeRestartOpts: { defaultGraceMs: 500, defaultIdleDelayMs: 500, defaultHardDelayMs: 30 },
    onSafeRestart: (info) => {
      restartCalls += 1;
      restartSignal.resolve(info);
    },
  }));

  await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
  const port = srv.server.address().port;

  const gate1 = Promise.withResolvers();
  try {
    const c1 = await apiCall(port, "POST", "/app/api/sessions", { body: { engine: "codex", title: "blocked chat" } });
    const c2 = await apiCall(port, "POST", "/app/api/sessions", { body: { engine: "codex", title: "second chat" } });
    const key1 = c1.data.session.key;
    const key2 = c2.data.session.key;

    // Invalid mode rejected with 400
    const bad = await apiCall(port, "POST", "/internal/safe-restart", {
      includeOwner: false,
      body: { mode: "bogus" },
    });
    assert.equal(bad.status, 400);
    assert.equal(bad.data.ok, false);

    // Start blocked turn
    codex.setNextGate(gate1);
    await apiCall(port, "POST", "/app/api/sessions/send", {
      body: { sessionKey: key1, message: "stuck task" },
    });
    while (codex.started.length < 1) await new Promise((r) => setTimeout(r, 10));

    // 1. Start in normal mode
    const rNormal = await apiCall(port, "POST", "/internal/safe-restart", {
      includeOwner: false,
      body: { mode: "normal", reason: "initial-normal" },
    });
    assert.equal(rNormal.status, 200);
    assert.equal(rNormal.data.state, "waiting");
    assert.equal(rNormal.data.mode, "normal");
    assert.equal(rNormal.data.draining, false);

    // 2. Escalate normal -> fast
    const rFast = await apiCall(port, "POST", "/internal/safe-restart", {
      includeOwner: false,
      body: { mode: "fast" },
    });
    assert.equal(rFast.status, 200);
    assert.equal(rFast.data.state, "draining");
    assert.equal(rFast.data.mode, "fast");
    assert.equal(rFast.data.draining, true);
    assert.equal(rFast.data.escalated, true);
    assert.equal(rFast.data.previousMode, "normal");
    assert.equal(rFast.data.reason, "initial-normal");

    // Attempting downgrade fast -> normal does not downgrade
    const rDowngrade = await apiCall(port, "POST", "/internal/safe-restart", {
      includeOwner: false,
      body: { mode: "normal" },
    });
    assert.equal(rDowngrade.status, 200);
    assert.equal(rDowngrade.data.alreadyScheduled, true);
    assert.equal(rDowngrade.data.mode, "fast");
    assert.equal(rDowngrade.data.state, "draining");

    // 3. Escalate fast -> hard (while gate1 is STILL blocked!)
    const rHard = await apiCall(port, "POST", "/internal/safe-restart", {
      includeOwner: false,
      body: { mode: "hard", reason: "emergency" },
    });
    assert.equal(rHard.status, 200);
    assert.equal(rHard.data.state, "restarting");
    assert.equal(rHard.data.mode, "hard");
    assert.equal(rHard.data.draining, true);
    assert.equal(rHard.data.escalated, true);
    assert.equal(rHard.data.previousMode, "fast");
    assert.equal(rHard.data.abortedCount, 1);
    assert.deepEqual(codex.aborted, [key1]);

    // Cancel must fail with 409 once restarting
    const canc = await apiCall(port, "POST", "/internal/safe-restart/cancel", { includeOwner: false, body: {} });
    assert.equal(canc.status, 409);

    // Request arriving in flush window is persisted to SQLite (queued) instead of started
    const queuedInHard = await apiCall(port, "POST", "/app/api/sessions/send", {
      body: { sessionKey: key2, message: "saved during hard flush" },
    });
    assert.equal(queuedInHard.status, 200);
    assert.equal(queuedInHard.data.queued, true);
    assert.equal(codex.started.length, 1);

    // onSafeRestart fires immediately without waiting for gate1!
    const info = await Promise.race([
      restartSignal.promise,
      new Promise((_, rej) => setTimeout(() => rej(new Error("timed out waiting for hard restart")), 2000)),
    ]);
    assert.equal(restartCalls, 1);
    assert.equal(info.mode, "hard");
    assert.equal(info.reason, "emergency");
    assert.equal(info.abortedCount, 1);
  } finally {
    try { gate1.resolve(); } catch {}
    await new Promise((resolve) => srv.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("safe-restart cancel unpauses queued turns and CLI safe-restart.mjs supports normal/fast/hard flags", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-safe-restart-cli-"));
  const keyPath = path.join(tmpDir, "key.txt");
  fs.writeFileSync(keyPath, INTERNAL_KEY, "utf8");
  const userBase = path.join(tmpDir, "users");
  fs.mkdirSync(path.join(userBase, OWNER), { recursive: true });

  const codex = makeControlledEngine("codex", { withReserve: false });
  const agy = makeControlledEngine("agy", { withReserve: true });
  const hardSignal = Promise.withResolvers();
  let restartCount = 0;

  const srv = createChatApiServer(makeServerConfig(tmpDir, userBase, {
    codexEngine: codex,
    agyEngine: agy,
    safeRestartOpts: { defaultGraceMs: 500, defaultIdleDelayMs: 500, defaultHardDelayMs: 30 },
    onSafeRestart: (info) => {
      restartCount += 1;
      hardSignal.resolve(info);
    },
  }));

  await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
  const port = srv.server.address().port;
  const env = {
    ...process.env,
    AMADEUS_CHAT_KEY_PATH: keyPath,
    AMADEUS_CHAT_URL: `http://127.0.0.1:${port}`,
  };

  try {
    const c = await apiCall(port, "POST", "/app/api/sessions", {
      body: { engine: "codex", title: "cancel test" },
    });
    const sessionKey = c.data.session.key;

    // CLI --status
    const st1 = await execFileAsync(process.execPath, [path.join(__dirname, "safe-restart.mjs"), "--status"], { env });
    assert.equal(JSON.parse(st1.stdout).state, "idle");
    assert.equal(JSON.parse(st1.stdout).mode, null);

    // CLI default (no mode flag) -> normal mode (state: waiting, draining: false)
    const reqNormal = await execFileAsync(
      process.execPath,
      [path.join(__dirname, "safe-restart.mjs"), "--reason", "cli-normal", "--delay-ms", "5000"],
      { env }
    );
    const reqNormalJson = JSON.parse(reqNormal.stdout);
    assert.equal(reqNormalJson.state, "waiting");
    assert.equal(reqNormalJson.mode, "normal");
    assert.equal(reqNormalJson.draining, false);

    // CLI --cancel works for normal mode
    const cancNormal = await execFileAsync(process.execPath, [path.join(__dirname, "safe-restart.mjs"), "--cancel"], { env });
    assert.equal(JSON.parse(cancNormal.stdout).cancelled, true);
    assert.equal(JSON.parse(cancNormal.stdout).state, "idle");

    // CLI --fast with long delay so we can enqueue & cancel
    const reqFast = await execFileAsync(
      process.execPath,
      [path.join(__dirname, "safe-restart.mjs"), "--fast", "--reason", "cli-fast", "--delay-ms", "5000"],
      { env }
    );
    const reqFastJson = JSON.parse(reqFast.stdout);
    assert.equal(reqFastJson.state, "draining");
    assert.equal(reqFastJson.mode, "fast");
    assert.equal(reqFastJson.reason, "cli-fast");

    // Enqueue while draining
    const sent = await apiCall(port, "POST", "/app/api/sessions/send", {
      body: { sessionKey, message: "queued before cancel" },
    });
    assert.equal(sent.data.queued, true);
    assert.equal(codex.started.length, 0);

    // CLI --cancel should unpause and run the queued turn immediately without restarting!
    const canc = await execFileAsync(process.execPath, [path.join(__dirname, "safe-restart.mjs"), "--cancel"], { env });
    const cancJson = JSON.parse(canc.stdout);
    assert.equal(cancJson.cancelled, true);
    assert.equal(cancJson.state, "idle");

    const deadline = Date.now() + 2000;
    while (Date.now() < deadline) {
      const hist = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(sessionKey)}`);
      const msgs = hist.data?.messages || [];
      if (msgs.some((m) => m.role === "assistant" && String(m.text || "").includes("queued before cancel"))) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(codex.started.length, 1);
    assert.match(codex.started[0].text, /queued before cancel/);
    assert.equal(restartCount, 0);

    // Invalid --mode fails cleanly
    await assert.rejects(
      execFileAsync(process.execPath, [path.join(__dirname, "safe-restart.mjs"), "--mode", "nope"], { env })
    );

    // CLI --hard triggers immediate restart
    const reqHard = await execFileAsync(
      process.execPath,
      [path.join(__dirname, "safe-restart.mjs"), "--hard", "--reason", "cli-hard", "--delay-ms", "20"],
      { env }
    );
    const reqHardJson = JSON.parse(reqHard.stdout);
    assert.equal(reqHardJson.state, "restarting");
    assert.equal(reqHardJson.mode, "hard");

    const hardInfo = await Promise.race([
      hardSignal.promise,
      new Promise((_, rej) => setTimeout(() => rej(new Error("timed out waiting for CLI hard restart")), 2000)),
    ]);
    assert.equal(restartCount, 1);
    assert.equal(hardInfo.mode, "hard");
    assert.equal(hardInfo.reason, "cli-hard");
  } finally {
    await new Promise((resolve) => srv.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("safe-restart --hold drains cleanly for container stop/update without exiting, supports cancel and hold timeout", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-safe-hold-"));
  const keyPath = path.join(tmpDir, "key.txt");
  fs.writeFileSync(keyPath, INTERNAL_KEY, "utf8");
  const userBase = path.join(tmpDir, "users");
  fs.mkdirSync(path.join(userBase, OWNER), { recursive: true });

  const codex = makeControlledEngine("codex", { withReserve: false });
  const agy = makeControlledEngine("agy", { withReserve: true });
  let restartCount = 0;
  const cancelledReasons = [];

  const srv = createChatApiServer(makeServerConfig(tmpDir, userBase, {
    codexEngine: codex,
    agyEngine: agy,
    safeRestartOpts: { defaultGraceMs: 40, defaultIdleDelayMs: 40, defaultHoldTimeoutMs: 1200 },
    onSafeRestart: () => { restartCount += 1; },
    onSafeRestartCancel: (info) => { cancelledReasons.push(info); },
  }));

  await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
  const port = srv.server.address().port;
  const env = {
    ...process.env,
    AMADEUS_CHAT_KEY_PATH: keyPath,
    AMADEUS_CHAT_URL: `http://127.0.0.1:${port}`,
  };

  const gate = Promise.withResolvers();
  try {
    const c = await apiCall(port, "POST", "/app/api/sessions", {
      body: { engine: "codex", title: "hold test" },
    });
    const sessionKey = c.data.session.key;

    // Start an active turn
    codex.setNextGate(gate);
    const send1 = await apiCall(port, "POST", "/app/api/sessions/send", {
      body: { sessionKey, message: "active before hold" },
    });
    assert.equal(send1.status, 200);
    const startWait = Date.now() + 2000;
    while (Date.now() < startWait && codex.started.length === 0) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(codex.started.length, 1);

    // Run CLI --hold --fast --wait in background; it should wait for gate, then exit 0 once drained!
    const holdProc = execFileAsync(
      process.execPath,
      [path.join(__dirname, "safe-restart.mjs"), "--hold", "--fast", "--reason", "cli-update", "--hold-timeout-ms", "1500", "--wait"],
      { env }
    );

    const drainWait = Date.now() + 2000;
    while (Date.now() < drainWait) {
      const st = await apiCall(port, "GET", "/internal/safe-restart");
      if (st.data.state === "draining" && st.data.action === "hold") break;
      await new Promise((r) => setTimeout(r, 20));
    }
    const stDraining = await apiCall(port, "GET", "/internal/safe-restart");
    assert.equal(stDraining.data.state, "draining");
    assert.equal(stDraining.data.action, "hold");

    // Release active turn -> enters drained state, CLI exits 0, onSafeRestart is NOT called
    gate.resolve();
    const holdOut = await holdProc;
    assert.match(holdOut.stdout, /"drained":\s*true/);
    assert.equal(restartCount, 0);

    const stDrained = await apiCall(port, "GET", "/internal/safe-restart");
    assert.equal(stDrained.data.state, "drained");
    assert.equal(stDrained.data.draining, true);

    // Cancel from drained releases draining and fires onCancel
    const canc = await apiCall(port, "POST", "/internal/safe-restart/cancel", { includeOwner: false, body: {} });
    assert.equal(canc.status, 200);
    assert.equal(canc.data.cancelled, true);
    assert.equal(canc.data.state, "idle");
    assert.equal(canc.data.draining, false);
    assert.equal(cancelledReasons.length, 1);
    assert.equal(cancelledReasons[0].reason, "cli-update");

    // Hold when already idle transitions to drained immediately and auto-releases on holdTimeoutMs
    const immHold = await apiCall(port, "POST", "/internal/safe-restart", {
      includeOwner: false,
      body: { mode: "normal", action: "hold", reason: "timeout-test", holdTimeoutMs: 1000 },
    });
    assert.equal(immHold.status, 200);
    assert.equal(immHold.data.state, "drained");
    assert.equal(restartCount, 0);

    const timeoutWait = Date.now() + 2500;
    while (Date.now() < timeoutWait) {
      const st = await apiCall(port, "GET", "/internal/safe-restart");
      if (st.data.state === "idle") break;
      await new Promise((r) => setTimeout(r, 50));
    }
    const afterTimeout = await apiCall(port, "GET", "/internal/safe-restart");
    assert.equal(afterTimeout.data.state, "idle");
    assert.equal(afterTimeout.data.draining, false);
  } finally {
    try { gate.resolve(); } catch {}
    await new Promise((resolve) => srv.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("safe-restart fast mode holds queued turns for offline remote node after restart and auto-dispatches on reconnect", { timeout: 20_000 }, async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-safe-restart-node-"));
  const userBase = path.join(tmpDir, "users");
  fs.mkdirSync(path.join(userBase, OWNER), { recursive: true });

  const openssl = (...args) => execFileSync("openssl", args, { cwd: tmpDir, stdio: "pipe" });
  const issue = (name) => {
    const key = path.join(tmpDir, `${name}.key`);
    const cert = path.join(tmpDir, `${name}.crt`);
    openssl(
      "req", "-new", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
      "-keyout", key, "-subj", `/CN=${name}`, "-out", `${name}.csr`,
    );
    openssl(
      "x509", "-req", "-in", `${name}.csr`, "-CA", "ca.crt", "-CAkey", "ca.key",
      "-CAcreateserial", "-out", cert,
    );
    return { key, cert, ca: path.join(tmpDir, "ca.crt") };
  };
  openssl(
    "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:P-256", "-nodes",
    "-keyout", "ca.key", "-subj", "/CN=test", "-out", "ca.crt",
  );
  const serverCert = issue("localhost");
  const nodeCert = issue("nd2");
  const fingerprint = new X509Certificate(fs.readFileSync(nodeCert.cert)).fingerprint256;

  const makeNodeConfig = () => ({
    ...serverCert,
    port: 0,
    nodes: [{ id: "nd2", engines: ["codex"], owners: [OWNER], fingerprint }],
  });

  const remoteStarted = [];
  const makeRemoteCodex = () => ({
    listModels: async () => [{ id: "openai/gpt-6.2-astra", name: "remote", isDefault: true }],
    getRateLimits: async () => ({ ok: true }),
    async runTurn({ session, text, onThreadReady }) {
      remoteStarted.push({ sessionKey: session.key, text });
      onThreadReady?.({ engineThreadId: `thr_${remoteStarted.length}`, engineCwd: "/repo" });
      return { status: "complete", text: `[remote] done: ${text}` };
    },
  });

  const connectNode = async (srv, codex) => {
    const socket = tls.connect({
      ...credentials(nodeCert),
      port: srv.nodes.listener.address().port,
      host: "127.0.0.1",
      servername: "localhost",
    });
    await once(socket, "secureConnect");
    const link = await serveNode(socket, {
      id: "nd2",
      shared: true,
      titles: new Map(),
      userBase: path.join(tmpDir, "node"),
      engines: { codex },
    });
    return { socket, link };
  };

  let srv1 = null;
  let srv2 = null;
  let conn1 = null;
  let conn2 = null;
  try {
    srv1 = createChatApiServer(makeServerConfig(tmpDir, userBase, {
      codexEngine: makeControlledEngine("codex"),
      agyEngine: makeControlledEngine("agy", { withReserve: true }),
      nodeConfig: makeNodeConfig(),
      safeRestartOpts: { defaultGraceMs: 5000, defaultIdleDelayMs: 5000 },
    }));
    await new Promise((resolve) => srv1.server.listen(0, "127.0.0.1", resolve));
    const port1 = srv1.server.address().port;

    conn1 = await connectNode(srv1, makeRemoteCodex());
    const created = await apiCall(port1, "POST", "/app/api/sessions", {
      body: { nodeId: "nd2", engine: "codex", title: "remote audit", mirrorTelegram: false },
    });
    assert.equal(created.status, 200);
    const sessionKey = created.data.session.key;

    // Enter fast drain and enqueue a message destined for remote node nd2.
    const drainRes = await apiCall(port1, "POST", "/internal/safe-restart", {
      includeOwner: false,
      body: { mode: "fast", reason: "core-update", graceMs: 5000 },
    });
    assert.equal(drainRes.status, 200);
    assert.equal(drainRes.data.state, "draining");

    const queuedSend = await apiCall(port1, "POST", "/app/api/sessions/send", {
      body: { sessionKey, message: "audit security" },
    });
    assert.equal(queuedSend.status, 200);
    assert.equal(queuedSend.data.queued, true);
    assert.equal(remoteStarted.length, 0);

    const histBeforeRestart = await apiCall(port1, "GET", `/app/api/sessions/history?key=${encodeURIComponent(sessionKey)}`);
    assert.equal(histBeforeRestart.data.queued.length, 1);
    assert.equal(histBeforeRestart.data.queued[0].reason, "server_restarting");

    // Simulate Core restart: stop srv1 & drop node connection, then start srv2 BEFORE nd2 reconnects.
    try { conn1.link.close(); } catch {}
    try { conn1.socket.destroy(); } catch {}
    conn1 = null;
    await new Promise((resolve) => srv1.server.close(resolve));
    srv1 = null;

    srv2 = createChatApiServer(makeServerConfig(tmpDir, userBase, {
      codexEngine: makeControlledEngine("codex"),
      agyEngine: makeControlledEngine("agy", { withReserve: true }),
      nodeConfig: makeNodeConfig(),
    }));
    await new Promise((resolve) => srv2.server.listen(0, "127.0.0.1", resolve));
    const port2 = srv2.server.address().port;

    // Give resume() a moment to run while nd2 is still offline: item must stay pending without error!
    await new Promise((r) => setTimeout(r, 120));
    const histOffline = await apiCall(port2, "GET", `/app/api/sessions/history?key=${encodeURIComponent(sessionKey)}`);
    assert.equal(histOffline.status, 200);
    assert.equal(histOffline.data.messages.length, 0);
    assert.equal(histOffline.data.queued.length, 1);
    assert.equal(histOffline.data.queued[0].error, "", "must not fail queued turn while node is reconnecting");
    assert.equal(histOffline.data.queued[0].reason, "node_offline");

    // Now nd2 reconnects -> Core must automatically dispatch the waiting turn!
    conn2 = await connectNode(srv2, makeRemoteCodex());

    const deadline = Date.now() + 4000;
    let finalHist = null;
    while (Date.now() < deadline) {
      finalHist = await apiCall(port2, "GET", `/app/api/sessions/history?key=${encodeURIComponent(sessionKey)}`);
      const msgs = finalHist.data?.messages || [];
      if (msgs.some((m) => m.role === "assistant" && String(m.text || "").includes("[remote] done: audit security"))) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(finalHist.data.queued.length, 0);
    assert.equal(remoteStarted.length, 1);
    assert.match(remoteStarted[0].text, /audit security/);
    assert.ok(
      finalHist.data.messages.some((m) => m.role === "assistant" && String(m.text || "").includes("[remote] done: audit security")),
    );
  } finally {
    try { conn1?.link?.close(); } catch {}
    try { conn1?.socket?.destroy(); } catch {}
    try { conn2?.link?.close(); } catch {}
    try { conn2?.socket?.destroy(); } catch {}
    if (srv1) await new Promise((resolve) => srv1.server.close(resolve));
    if (srv2) await new Promise((resolve) => srv2.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("turn-pool claim and startTurn preserve FIFO order when a chat already has pending queued turns", async () => {
  // 1. Direct turn-pool check: claim() must never jump ahead of a pending turn for the same session.
  let open = false;
  const order = [];
  const pool = createTurnPool(() => open);
  const sess = { key: "chat-1", owner: OWNER, nodeId: "nd1", engine: "codex" };
  const ac = new AbortController();
  const reserved = pool.reserve(sess, ac.signal, () => {
    order.push("first");
  });
  open = true;
  assert.equal(pool.claim(sess), null, "claim() must not bypass a pending job in the same session");
  pool.dispatch();
  await reserved;
  assert.deepEqual(order, ["first"]);

  // 2. End-to-end check: a new send in a chat with a queued turn waits behind it instead of jumping ahead.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-fifo-queue-"));
  const userBase = path.join(tmpDir, "users");
  fs.mkdirSync(path.join(userBase, OWNER), { recursive: true });

  const codex = makeControlledEngine("codex", { withReserve: false });
  const agy = makeControlledEngine("agy", { withReserve: true });
  const srv = createChatApiServer(makeServerConfig(tmpDir, userBase, {
    codexEngine: codex,
    agyEngine: agy,
    safeRestartOpts: { defaultGraceMs: 5000, defaultIdleDelayMs: 5000 },
  }));
  await new Promise((resolve) => srv.server.listen(0, "127.0.0.1", resolve));
  const port = srv.server.address().port;

  const gate1 = Promise.withResolvers();
  try {
    const created = await apiCall(port, "POST", "/app/api/sessions", {
      body: { engine: "codex", title: "fifo chat" },
    });
    assert.equal(created.status, 200);
    const sessionKey = created.data.session.key;

    // Enqueue M1 during fast drain.
    const drainRes = await apiCall(port, "POST", "/internal/safe-restart", {
      includeOwner: false,
      body: { mode: "fast", reason: "fifo-test", graceMs: 5000 },
    });
    assert.equal(drainRes.status, 200);

    const s1 = await apiCall(port, "POST", "/app/api/sessions/send", {
      body: { sessionKey, message: "first queued" },
    });
    assert.equal(s1.status, 200);
    assert.equal(s1.data.queued, true);

    // Block M1 once it begins, unpause drain, and immediately enqueue M2 in the same tick before M1 claims activeRuns.
    codex.setNextGate(gate1);
    srv.chatOrchestrator.setDraining(false);

    const s2 = srv.chatOrchestrator.startTurn({
      sessionKey,
      owner: OWNER,
      text: "second follow-up",
      origin: { source: "web" },
    });
    assert.equal(s2.queued, true, "second message must queue behind first instead of bypassing it");

    const waitFirst = Date.now() + 2000;
    while (Date.now() < waitFirst && codex.started.length < 1) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(codex.started.length, 1);
    assert.match(codex.started[0].text, /first queued/);

    const midHist = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(sessionKey)}`);
    assert.equal(midHist.data.queued.length, 1);
    assert.equal(midHist.data.queued[0].text, "second follow-up");

    gate1.resolve();
    const waitSecond = Date.now() + 3000;
    while (Date.now() < waitSecond) {
      const hist = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(sessionKey)}`);
      const msgs = hist.data?.messages || [];
      if (msgs.some((m) => m.role === "assistant" && String(m.text || "").includes("done: second follow-up"))) {
        break;
      }
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(codex.started.length, 2);
    assert.match(codex.started[0].text, /first queued/);
    assert.match(codex.started[1].text, /second follow-up/);
  } finally {
    try { gate1.resolve(); } catch {}
    await new Promise((resolve) => srv.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

