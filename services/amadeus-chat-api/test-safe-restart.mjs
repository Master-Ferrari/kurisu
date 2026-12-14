import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import { createChatApiServer } from "./server.mjs";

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
  let nextGate = null;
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
    setNextGate(deferred) {
      nextGate = deferred;
    },
    started,
    async runTurn({ session, text, onDelta }) {
      const gate = nextGate;
      nextGate = null;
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

test("safe-restart drains active runs, persists new Codex+AGY turns to SQLite, triggers exit on idle, and resumes after restart", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-safe-restart-"));
  const dbPath = path.join(tmpDir, "amadeus.db");
  const userBase = path.join(tmpDir, "users");
  fs.mkdirSync(path.join(userBase, OWNER), { recursive: true });

  const codex1 = makeControlledEngine("codex", { withReserve: false });
  const agy1 = makeControlledEngine("agy", { withReserve: true });
  const restartSignal = Promise.withResolvers();
  let restartCalls = 0;

  const srv1 = createChatApiServer({
    openclawConfig: makeOpenClawConfig(),
    dbPath,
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
    codexEngine: codex1,
    agyEngine: agy1,
    enableTelegramPoller: false,
    safeRestartOpts: { defaultGraceMs: 40, defaultIdleDelayMs: 40 },
    onSafeRestart: (info) => {
      restartCalls += 1;
      restartSignal.resolve(info);
    },
  });

  await new Promise((resolve) => srv1.server.listen(0, "127.0.0.1", resolve));
  const port1 = srv1.server.address().port;

  try {
    // Grant AGY access to OWNER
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
    const activeGate = Promise.withResolvers();
    codex1.setNextGate(activeGate);
    const send1 = await apiCall(port1, "POST", "/app/api/sessions/send", {
      body: { sessionKey: codexKey1, message: "long task", clientMessageId: "cm_active_0001" },
    });
    assert.equal(send1.status, 200);
    assert.equal(send1.data.queued, false);

    // Wait until codex1.runTurn has entered the gate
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

    // 2. Request safe-restart via HTTP endpoint while active run is in flight
    const drainRes = await apiCall(port1, "POST", "/internal/safe-restart", {
      includeOwner: false,
      body: { reason: "test-deploy", graceMs: 40 },
    });
    assert.equal(drainRes.status, 200);
    assert.equal(drainRes.data.state, "draining");
    assert.equal(drainRes.data.totalActive, 1);
    assert.equal(restartCalls, 0);

    // 3. New Codex message arrives during drain -> MUST queue in SQLite and NOT start on srv1!
    const sendQueued = await apiCall(port1, "POST", "/app/api/sessions/send", {
      body: { sessionKey: codexKey2, message: "after restart task", clientMessageId: "cm_queued_0002" },
    });
    assert.equal(sendQueued.status, 200);
    assert.equal(sendQueued.data.queued, true);
    assert.equal(codex1.started.length, 1, "must not start new turn while draining");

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
    assert.equal(restartInfo.reason, "test-deploy");

    // 5. Simulate systemd restart: close srv1, boot srv2 against the SAME SQLite db
    await new Promise((resolve) => srv1.server.close(resolve));

    const codex2 = makeControlledEngine("codex", { withReserve: false });
    const agy2 = makeControlledEngine("agy", { withReserve: true });
    const srv2 = createChatApiServer({
      openclawConfig: makeOpenClawConfig(),
      dbPath,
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
      codexEngine: codex2,
      agyEngine: agy2,
      enableTelegramPoller: false,
    });
    await new Promise((resolve) => srv2.server.listen(0, "127.0.0.1", resolve));
    const port2 = srv2.server.address().port;

    try {
      // Wait for resumed queued Codex turn to execute on srv2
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
    try { activeGate?.resolve?.(); } catch {}
    try { srv1.server.close(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("safe-restart cancel unpauses queued turns and CLI safe-restart.mjs talks to server cleanly", async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-safe-restart-cli-"));
  const keyPath = path.join(tmpDir, "key.txt");
  fs.writeFileSync(keyPath, INTERNAL_KEY, "utf8");
  const userBase = path.join(tmpDir, "users");
  fs.mkdirSync(path.join(userBase, OWNER), { recursive: true });

  const codex = makeControlledEngine("codex", { withReserve: false });
  const agy = makeControlledEngine("agy", { withReserve: true });
  let restartCount = 0;

  const srv = createChatApiServer({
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
    codexEngine: codex,
    agyEngine: agy,
    enableTelegramPoller: false,
    safeRestartOpts: { defaultGraceMs: 500, defaultIdleDelayMs: 500 },
    onSafeRestart: () => {
      restartCount += 1;
    },
  });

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

    // CLI request with long delay so we can enqueue & cancel
    const req1 = await execFileAsync(
      process.execPath,
      [path.join(__dirname, "safe-restart.mjs"), "--reason", "cli-test", "--delay-ms", "5000"],
      { env }
    );
    const reqJson = JSON.parse(req1.stdout);
    assert.equal(reqJson.state, "draining");
    assert.equal(reqJson.reason, "cli-test");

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
  } finally {
    await new Promise((resolve) => srv.server.close(resolve));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
