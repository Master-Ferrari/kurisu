import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

import { PALETTE } from "./public/modules/constants.js";
import { formatCountdownCompact, sessionIndicator } from "./public/modules/formatters.js";
import { createChatApiServer } from "./server.mjs";

const ADMIN_OWNER = "332387588";
const USER_OWNER = "999888777";
const INTERNAL_KEY = "w".repeat(48);

function makeOpenClawConfig() {
  return {
    channels: { telegram: { accounts: { default: { botToken: "" } } } },
    agents: { defaults: { model: { primary: "openai/gpt-6.2-astra" } } },
  };
}

function apiCall(port, method, reqPath, { owner = ADMIN_OWNER, body = null } = {}) {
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
          "x-amadeus-owner": owner,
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

function makeMcpClient(spec) {
  const proc = spawn(spec.command, spec.args, {
    env: { ...process.env, ...spec.envMap },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let outBuf = "";
  let nextId = 1;
  const pending = new Map();
  proc.stdout.setEncoding("utf8");
  proc.stdout.on("data", (chunk) => {
    outBuf += chunk;
    let nl;
    while ((nl = outBuf.indexOf("\n")) !== -1) {
      const line = outBuf.slice(0, nl).trim();
      outBuf = outBuf.slice(nl + 1);
      if (!line) continue;
      const msg = JSON.parse(line);
      if (msg.id !== undefined && msg.id !== null && pending.has(msg.id)) {
        const { resolve } = pending.get(msg.id);
        pending.delete(msg.id);
        resolve(msg);
      }
    }
  });
  return {
    proc,
    request(method, params = {}) {
      const id = nextId++;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });
    },
    async tool(name, args = {}) {
      const res = await this.request("tools/call", { name, arguments: args });
      return JSON.parse(res.result.content[0].text);
    },
    close() {
      proc.stdin.end();
      return new Promise((resolve) => proc.once("close", resolve));
    },
  };
}

function createSlotQueue(capacity) {
  let active = 0;
  const queue = [];
  function pump() {
    while (active < capacity && queue.length > 0) {
      const job = queue.shift();
      if (job.controller.signal.aborted) {
        job.reject(new Error("aborted"));
        continue;
      }
      active++;
      Promise.resolve()
        .then(() => job.work({ controller: job.controller }))
        .then(
          (val) => {
            active--;
            pump();
            job.resolve(val);
          },
          (err) => {
            active--;
            pump();
            job.reject(err);
          }
        );
    }
  }
  return {
    capacity,
    reserveTurn(controller, work) {
      return new Promise((resolve, reject) => {
        const job = { controller, work, resolve, reject };
        const onAbort = () => {
          const idx = queue.indexOf(job);
          if (idx >= 0) {
            queue.splice(idx, 1);
            reject(new Error("aborted"));
          }
        };
        controller.signal.addEventListener("abort", onAbort, { once: true });
        queue.push(job);
        pump();
      });
    },
  };
}

async function until(predicate, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    assert.ok(Date.now() < deadline, "timed out waiting for expected state");
    await new Promise((r) => setTimeout(r, 15));
  }
}

test("event-driven wait_for_chat: idle fast-path, live progress, user chat during wait, wakeup, and UI removal", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-wait-chat-"));
  const userBase = path.join(tmp, "user-repos");
  fs.writeFileSync(path.join(tmp, "admin-users.json"), JSON.stringify({ [ADMIN_OWNER]: { agy: true } }));

  const turnGates = new Map();
  const mcpSpecs = new Map();
  const receivedPrompts = new Map();

  const fakeCodex = {
    name: "codex",
    isAvailable: () => true,
    listModels: async () => [
      { id: "openai/gpt-6.2-astra", shortId: "gpt-6.2-astra", name: "GPT-6.2 Astra", provider: "openai", engine: "codex", reasoning: true, thinkingOptions: ["medium"], isDefault: true },
    ],
    getRateLimits: async () => ({ ok: true, providers: [] }),
    runTurn: async ({ session, text, workspaceEnv }) => {
      if (workspaceEnv?.mcpAmadeus) mcpSpecs.set(session.key, workspaceEnv.mcpAmadeus);
      if (!receivedPrompts.has(session.key)) receivedPrompts.set(session.key, []);
      receivedPrompts.get(session.key).push(text);
      if (text.includes("RETURN_ERROR")) {
        return { status: "error", text: "", errorMessage: "engine failed cleanly", engineThreadId: "thr_err", engineTurnId: "t1", tools: [], execs: [], diffs: [], generatedPaths: [] };
      }
      if (text.includes("WAIT_GATE:")) {
        const gateKey = text.match(/WAIT_GATE:([a-z0-9_-]+)/i)[1];
        const gate = Promise.withResolvers();
        turnGates.set(gateKey, gate);
        const decision = await gate.promise;
        if (decision === "abort") {
          return { status: "aborted", text: "", engineThreadId: "thr_ab", engineTurnId: "t2", tools: [], execs: [], diffs: [], generatedPaths: [] };
        }
        return { status: "complete", text: `готово:${gateKey}`, engineThreadId: "thr_ok", engineTurnId: "t3", tools: ["read_file"], execs: [], diffs: [], generatedPaths: [] };
      }
      if (text.includes("[Событие Amadeus: завершено ожидание чатов")) {
        return { status: "complete", text: `проснулась:${text}`, engineThreadId: "thr_wake", engineTurnId: "t4", tools: [], execs: [], diffs: [], generatedPaths: [] };
      }
      return { status: "complete", text: `ответ:${text}`, engineThreadId: "thr_fast", engineTurnId: "t0", tools: [], execs: [], diffs: [], generatedPaths: [] };
    },
    abortTurn: async (sk) => {
      for (const [, gate] of turnGates.entries()) gate.resolve("abort");
      turnGates.clear();
      return Boolean(sk);
    },
    answerQuestion: async () => ({ ok: false }),
    forkSession: async () => ({ engineThreadId: "" }),
    rewindSession: async () => ({ ok: true }),
    shutdownAll: () => {},
  };

  const fakeAgy = {
    name: "agy",
    maxConcurrency: 3,
    isAvailable: () => true,
    listModels: async () => [
      { id: "agy/gemini-4-neon", shortId: "agy:gemini-4-neon", name: "AGY · Gemini 4 Neon", provider: "agy", engine: "agy", reasoning: true, thinkingOptions: ["high"] },
    ],
    getRateLimits: async () => ({ ok: true, items: [] }),
    runTurn: async () => ({ status: "complete", text: "agy ok", engineThreadId: "acp_1", engineTurnId: "", tools: [], execs: [], diffs: [], generatedPaths: [] }),
    abortTurn: async () => false,
    answerQuestion: async () => ({ ok: false }),
    shutdownAll: () => {},
  };

  const { server, chatOrchestrator, pcWorkspaceProxy, shutdown } = createChatApiServer({
    openclawConfig: makeOpenClawConfig(),
    openclawDir: tmp,
    dbPath: path.join(tmp, "amadeus.db"),
    adminMetaPath: path.join(tmp, "admin-users.json"),
    projectsPath: path.join(tmp, "projects.json"),
    internalKey: INTERNAL_KEY,
    vmOpts: { userBase },
    pilot: async () => ({ devices: [], bindings: [] }),
    codexEngine: fakeCodex,
    agyEngine: fakeAgy,
    enableTelegramPoller: false,
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  try {
    const sA = (await apiCall(port, "POST", "/app/api/sessions", {
      owner: ADMIN_OWNER,
      body: { title: "Чат А", engine: "codex", mirrorTelegram: false },
    })).data.session;
    const sB = (await apiCall(port, "POST", "/app/api/sessions", {
      owner: ADMIN_OWNER,
      body: { title: "Чат Б", engine: "codex", mirrorTelegram: false },
    })).data.session;
    const sEmpty = (await apiCall(port, "POST", "/app/api/sessions", {
      owner: ADMIN_OWNER,
      body: { title: "Пустой", engine: "codex", mirrorTelegram: false },
    })).data.session;
    const sForeign = (await apiCall(port, "POST", "/app/api/sessions", {
      owner: USER_OWNER,
      body: { title: "Чужой", engine: "codex", mirrorTelegram: false },
    })).data.session;

    await apiCall(port, "POST", "/app/api/sessions/send", {
      owner: ADMIN_OWNER,
      body: { sessionKey: sA.key, message: "seed" },
    });
    await until(() => mcpSpecs.has(sA.key) && !chatOrchestrator.getActiveRun(sA.key));
    const seedSpecA = mcpSpecs.get(sA.key);
    assert.equal(pcWorkspaceProxy.verifyAuthHeader(`Bearer ${seedSpecA.envMap.AMADEUS_LEGACY_TOKEN}`), null);
    const mcp = makeMcpClient({
      ...seedSpecA,
      envMap: {
        ...seedSpecA.envMap,
        AMADEUS_LEGACY_TOKEN: pcWorkspaceProxy.mintToken({ owner: ADMIN_OWNER, sessionKey: sA.key, purpose: "legacy-chat" }),
      },
    });

    try {
      // 1. Validation: self-wait, legacy ref, foreign owner, invalid inputs
      assert.equal((await mcp.tool("wait_for_chat", { ref: sA.chatRef })).ok, false);
      assert.equal((await mcp.tool("wait_for_chat", { ref: "amadeus://legacy/leg_1234567890" })).ok, false);
      assert.equal((await mcp.tool("wait_for_chat", { ref: sForeign.chatRef })).ok, false);
      for (const invalid of [{}, { refs: [] }, { refs: [" "] }, { refs: [sB.chatRef, sB.chatRef] }, { ref: sB.chatRef, refs: [sB.chatRef] }]) {
        assert.equal((await mcp.tool("wait_for_chat", invalid)).ok, false);
      }

      // 2. Empty idle dialog returns immediately
      const emptyWait = await mcp.tool("wait_for_chat", { ref: sEmpty.chatRef });
      assert.equal(emptyWait.ok, true);
      assert.equal(emptyWait.waiting, false);
      assert.equal(emptyWait.completed, true);
      assert.equal(emptyWait.reply, null);

      // 3. Already-finished turn -> wait_for_chat returns immediately and advances cursor
      const bgFast = await mcp.tool("send_to_chat", { ref: sB.chatRef, message: "быстрый вопрос" });
      assert.equal(bgFast.ok, true);
      assert.equal(bgFast.waiting, false);
      await until(() => !chatOrchestrator.getActiveRun(sB.key));
      const idleHit = await mcp.tool("wait_for_chat", { ref: sB.chatRef });
      assert.equal(idleHit.ok, true);
      assert.equal(idleHit.waiting, false);
      assert.equal(idleHit.completed, true);
      assert.equal(idleHit.alreadyRead, undefined);
      assert.match(idleHit.reply.text, /быстрый вопрос/);

      const idleAgain = await mcp.tool("wait_for_chat", { ref: sB.chatRef });
      assert.equal(idleAgain.alreadyRead, true);

      // 4. Multi-chat event wait: returns immediately, exposes waits in API, allows user chat during wait, updates progress, wakes up and removes wait
      const c1 = await mcp.tool("create_chat", { title: "Субагент 1", message: "WAIT_GATE:m1" });
      const c2 = await mcp.tool("create_chat", { title: "Субагент 2", message: "WAIT_GATE:m2" });
      await until(() => turnGates.has("m1") && turnGates.has("m2"));

      const waitSub = await mcp.tool("wait_for_chat", {
        refs: [c1.chat.ref, c2.chat.ref],
        reason: "сбор данных",
      });
      assert.equal(waitSub.ok, true);
      assert.equal(waitSub.waiting, true);
      assert.equal(waitSub.completed, false);
      assert.ok(waitSub.waitId);
      assert.equal(waitSub.targets.length, 2);

      // Check sessions API and history API show active wait, NOT active run!
      const sessionsRes = await apiCall(port, "GET", "/app/api/sessions", { owner: ADMIN_OWNER });
      const sessAState = sessionsRes.data.sessions.find((s) => s.key === sA.key);
      assert.equal(sessAState.hasActiveRun, false);
      assert.equal(sessAState.activeWaitsCount, 1);

      const histDuring = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(sA.key)}`, { owner: ADMIN_OWNER });
      assert.equal(histDuring.data.waits.length, 1);
      assert.equal(histDuring.data.waits[0].id, waitSub.waitId);
      assert.equal(histDuring.data.waits[0].targets.every((t) => !t.done), true);

      // User can freely send a message to Chat A while it is waiting!
      const midSend = await apiCall(port, "POST", "/app/api/sessions/send", {
        owner: ADMIN_OWNER,
        body: { sessionKey: sA.key, message: "привет пока ждём" },
      });
      assert.equal(midSend.status, 200);
      assert.equal(midSend.data.queued, false);
      await until(() => !chatOrchestrator.getActiveRun(sA.key) && receivedPrompts.get(sA.key).some((p) => p.includes("привет пока ждём")));
      const midPrompt = receivedPrompts.get(sA.key).find((p) => p.includes("привет пока ждём"));
      assert.match(midPrompt, /Активные фоновые ожидания/);
      assert.match(midPrompt, new RegExp(waitSub.waitId));

      // First child completes -> wait updates to 1/2 done, still active
      turnGates.get("m1").resolve("done");
      await until(async () => false, 1).catch(() => {});
      await until(() => chatOrchestrator.chatWaits.list(sA.key, ADMIN_OWNER)[0]?.targets.some((t) => t.done));
      const midWaits = chatOrchestrator.chatWaits.list(sA.key, ADMIN_OWNER);
      assert.equal(midWaits.length, 1);
      assert.equal(midWaits[0].targets.filter((t) => t.done).length, 1);

      // Second child aborts -> wait completes, disappears from waits, wakes up Chat A without fake user message!
      const histBeforeWake = (await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(sA.key)}`, { owner: ADMIN_OWNER })).data.messages;
      const userCountBeforeWake = histBeforeWake.filter((m) => m.role === "user").length;

      turnGates.get("m2").resolve("abort");
      await until(() =>
        chatOrchestrator.chatWaits.list(sA.key, ADMIN_OWNER).length === 0 &&
        !chatOrchestrator.getActiveRun(sA.key) &&
        receivedPrompts.get(sA.key).some((p) => p.includes("завершено ожидание чатов"))
      );

      const histAfterWake = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(sA.key)}`, { owner: ADMIN_OWNER });
      assert.equal(histAfterWake.data.waits.length, 0);
      const userCountAfterWake = histAfterWake.data.messages.filter((m) => m.role === "user").length;
      assert.equal(userCountAfterWake, userCountBeforeWake, "Wakeup must not append a synthetic user message to chat history");
      const lastMsg = histAfterWake.data.messages.at(-1);
      assert.equal(lastMsg.role, "assistant");
      assert.match(lastMsg.text, /готово:m1/);
      assert.match(lastMsg.text, /aborted/);

      // Cursors were advanced
      assert.equal((await mcp.tool("read_chat", { ref: c1.chat.ref })).newMessagesCount, 0);
    } finally {
      await mcp.close();
    }
  } finally {
    shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AGY single-slot create_chat(waitForReply=true) succeeds without deadlock and rejects wait cycles", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-agy-event-wait-"));
  const userBase = path.join(tmp, "user-repos");
  fs.writeFileSync(path.join(tmp, "admin-users.json"), JSON.stringify({ [ADMIN_OWNER]: { agy: true } }));

  const slotQueue = createSlotQueue(1);
  const handlers = new Map();
  let childCreateRes = null;
  let cycleRejectRes = null;
  let parentWakeupText = "";

  const fakeAgy = {
    name: "agy",
    maxConcurrency: 1,
    reserveTurn: (controller, work) => slotQueue.reserveTurn(controller, work),
    isAvailable: () => true,
    listModels: async () => [
      { id: "agy/gemini-4-neon", shortId: "agy:gemini-4-neon", name: "AGY · Gemini 4 Neon", provider: "agy", engine: "agy", reasoning: true, thinkingOptions: ["high"] },
    ],
    getRateLimits: async () => ({ ok: true, items: [] }),
    runTurn: async (opts) => (handlers.get(opts.session.key) || handlers.get("*"))(opts),
    abortTurn: async () => false,
    answerQuestion: async () => ({ ok: false }),
    shutdownAll: () => {},
  };

  const fakeCodex = {
    name: "codex",
    isAvailable: () => false,
    listModels: async () => [],
    getRateLimits: async () => ({ ok: false, providers: [] }),
    runTurn: async () => ({ status: "complete", text: "", engineThreadId: "", engineTurnId: "", tools: [], execs: [], diffs: [], generatedPaths: [] }),
    abortTurn: async () => false,
    answerQuestion: async () => ({ ok: false }),
    forkSession: async () => ({ engineThreadId: "" }),
    rewindSession: async () => ({ ok: true }),
    shutdownAll: () => {},
  };

  const { server, chatOrchestrator, pcWorkspaceProxy, shutdown } = createChatApiServer({
    openclawConfig: makeOpenClawConfig(),
    openclawDir: tmp,
    dbPath: path.join(tmp, "amadeus.db"),
    adminMetaPath: path.join(tmp, "admin-users.json"),
    projectsPath: path.join(tmp, "projects.json"),
    internalKey: INTERNAL_KEY,
    vmOpts: { userBase },
    pilot: async () => ({ devices: [], bindings: [] }),
    codexEngine: fakeCodex,
    agyEngine: fakeAgy,
    enableTelegramPoller: false,
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  try {
    const parent = (await apiCall(port, "POST", "/app/api/sessions", {
      owner: ADMIN_OWNER,
      body: { title: "AGY Родитель", engine: "agy", mirrorTelegram: false },
    })).data.session;

    handlers.set("*", async ({ session, text, workspaceEnv }) => {
      if (session.key === parent.key) {
        if (text.includes("завершено ожидание чатов")) {
          parentWakeupText = text;
          return { status: "complete", text: "итог: четыре", engineThreadId: "acp_parent", engineTurnId: "", tools: [], execs: [], diffs: [], generatedPaths: [] };
        }
        const mcp = makeMcpClient(workspaceEnv.mcpAmadeus);
        try {
          childCreateRes = await mcp.tool("create_chat", {
            title: "AGY Ребёнок",
            message: "дважды два?",
            waitForReply: true,
          });
        } finally {
          await mcp.close();
        }
        // Return empty text after registering wait -> must NOT save "_(пустой ответ)_"!
        return { status: "complete", text: "", engineThreadId: "acp_parent", engineTurnId: "", tools: [], execs: [], diffs: [], generatedPaths: [] };
      }
      // Inside child (which now owns the single AGY slot because parent finished!)
      const childMcp = makeMcpClient(workspaceEnv.mcpAmadeus);
      try {
        // Parent is idle right now, so let's also verify cycle check when child registers wait on parent while parent watches child
        // (start a dummy check via chatWaits.hasCycle)
        cycleRejectRes = chatOrchestrator.chatWaits.hasCycle(session.key, [parent.key]);
      } finally {
        await childMcp.close();
      }
      return { status: "complete", text: "четыре", engineThreadId: "acp_child", engineTurnId: "", tools: [], execs: [], diffs: [], generatedPaths: [] };
    });

    await apiCall(port, "POST", "/app/api/sessions/send", {
      owner: ADMIN_OWNER,
      body: { sessionKey: parent.key, message: "запусти тест" },
    });

    await until(() => Boolean(parentWakeupText) && !chatOrchestrator.getActiveRun(parent.key));
    assert.equal(childCreateRes.ok, true);
    assert.equal(childCreateRes.waiting, true);
    assert.equal(cycleRejectRes, true, "Child waiting on parent watching child must be detected as cycle");
    assert.match(parentWakeupText, /четыре/);

    const hist = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(parent.key)}`, { owner: ADMIN_OWNER });
    assert.equal(hist.data.waits.length, 0);
    // Only 1 user message + 1 final assistant message (empty wait-registration turn was cleanly omitted!)
    assert.equal(hist.data.messages.length, 2);
    assert.equal(hist.data.messages[1].text, "итог: четыре");
  } finally {
    shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("unified Amadeus timers: fire, cancel via MCP/UI, and persist across server restart", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-timers-"));
  const userBase = path.join(tmp, "user-repos");
  const dbPath = path.join(tmp, "amadeus.db");
  fs.writeFileSync(path.join(tmp, "admin-users.json"), JSON.stringify({ [ADMIN_OWNER]: { agy: true } }));

  const wakeups = [];
  const mcpSpecs = new Map();

  function makeFakeCodex() {
    return {
      name: "codex",
      isAvailable: () => true,
      listModels: async () => [
        { id: "openai/gpt-6.2-astra", shortId: "gpt-6.2-astra", name: "GPT-6.2 Astra", provider: "openai", engine: "codex", reasoning: true, thinkingOptions: ["medium"], isDefault: true },
      ],
      getRateLimits: async () => ({ ok: true, providers: [] }),
      runTurn: async ({ session, text, workspaceEnv }) => {
        if (workspaceEnv?.mcpAmadeus) mcpSpecs.set(session.key, workspaceEnv.mcpAmadeus);
        if (text.includes("сработал таймер")) wakeups.push(text);
        return { status: "complete", text: `ok:${text.slice(0, 40)}`, engineThreadId: "thr_t", engineTurnId: "t", tools: [], execs: [], diffs: [], generatedPaths: [] };
      },
      abortTurn: async () => false,
      answerQuestion: async () => ({ ok: false }),
      forkSession: async () => ({ engineThreadId: "" }),
      rewindSession: async () => ({ ok: true }),
      shutdownAll: () => {},
    };
  }

  function startTestServer() {
    return createChatApiServer({
      openclawConfig: makeOpenClawConfig(),
      openclawDir: tmp,
      dbPath,
      adminMetaPath: path.join(tmp, "admin-users.json"),
      projectsPath: path.join(tmp, "projects.json"),
      internalKey: INTERNAL_KEY,
      vmOpts: { userBase },
      pilot: async () => ({ devices: [], bindings: [] }),
      codexEngine: makeFakeCodex(),
      agyEngine: {
        name: "agy",
        isAvailable: () => false,
        listModels: async () => [],
        getRateLimits: async () => ({ ok: false, items: [] }),
        runTurn: async () => ({ status: "complete", text: "", engineThreadId: "", engineTurnId: "", tools: [], execs: [], diffs: [], generatedPaths: [] }),
        abortTurn: async () => false,
        answerQuestion: async () => ({ ok: false }),
        shutdownAll: () => {},
      },
      enableTelegramPoller: false,
    });
  }

  // Server #1: test set_timer, cancel_wait, UI cancel, and schedule a timer to survive restart
  const srv1 = startTestServer();
  await new Promise((r) => srv1.server.listen(0, "127.0.0.1", r));
  const port1 = srv1.server.address().port;
  let sessionKey = "";

  try {
    const sess = (await apiCall(port1, "POST", "/app/api/sessions", {
      owner: ADMIN_OWNER,
      body: { title: "Таймеры", engine: "codex", mirrorTelegram: false },
    })).data.session;
    sessionKey = sess.key;

    await apiCall(port1, "POST", "/app/api/sessions/send", {
      owner: ADMIN_OWNER,
      body: { sessionKey, message: "seed" },
    });
    await until(() => mcpSpecs.has(sessionKey) && !srv1.chatOrchestrator.getActiveRun(sessionKey));

    const seedTimerSpec = mcpSpecs.get(sessionKey);
    assert.equal(srv1.pcWorkspaceProxy.verifyAuthHeader(`Bearer ${seedTimerSpec.envMap.AMADEUS_LEGACY_TOKEN}`), null);
    const mcp = makeMcpClient({
      ...seedTimerSpec,
      envMap: {
        ...seedTimerSpec.envMap,
        AMADEUS_LEGACY_TOKEN: srv1.pcWorkspaceProxy.mintToken({ owner: ADMIN_OWNER, sessionKey, purpose: "legacy-chat" }),
      },
    });
    try {
      // 1. Fire short timer (1s)
      const t1 = await mcp.tool("set_timer", { delaySeconds: 1, prompt: "проверить деплой", label: "деплой" });
      assert.equal(t1.ok, true);
      assert.equal(t1.waiting, true);
      assert.ok(t1.waitId);

      const info = await mcp.tool("get_chat_info", {});
      assert.equal(info.chat.waits.length, 1);
      assert.equal(info.chat.waits[0].label, "деплой");

      await until(() => wakeups.length === 1 && srv1.chatOrchestrator.chatWaits.list(sessionKey, ADMIN_OWNER).length === 0, 4000);
      assert.match(wakeups[0], /проверить деплой/);

      // 2. Cancel via MCP cancel_wait and via UI endpoint
      const t2 = await mcp.tool("set_timer", { delaySeconds: 300, prompt: "отменить через mcp" });
      const t3 = await mcp.tool("set_timer", { delaySeconds: 300, prompt: "отменить через ui" });
      assert.equal(srv1.chatOrchestrator.chatWaits.list(sessionKey, ADMIN_OWNER).length, 2);

      const cMcp = await mcp.tool("cancel_wait", { waitId: t2.waitId });
      assert.equal(cMcp.ok, true);
      assert.equal(cMcp.cancelled, 1);
      assert.equal(cMcp.waits.length, 1);

      const cUi = await apiCall(port1, "POST", "/app/api/sessions/waits/cancel", {
        owner: ADMIN_OWNER,
        body: { sessionKey, waitId: t3.waitId },
      });
      assert.equal(cUi.status, 200);
      assert.equal(cUi.data.ok, true);
      assert.equal(cUi.data.waits.length, 0);

      // 3. Schedule a timer right before server restart
      const tRestart = await mcp.tool("set_timer", { delaySeconds: 1, prompt: "после рестарта" });
      assert.equal(tRestart.ok, true);
    } finally {
      await mcp.close();
    }
  } finally {
    srv1.shutdown();
    await new Promise((r) => srv1.server.close(r));
  }

  // Server #2 on the same SQLite DB: timer survives restart and wakes up the dialog!
  const srv2 = startTestServer();
  await new Promise((r) => srv2.server.listen(0, "127.0.0.1", r));
  try {
    await until(() => wakeups.some((w) => w.includes("после рестарта")), 4000);
    assert.equal(srv2.chatOrchestrator.chatWaits.list(sessionKey, ADMIN_OWNER).length, 0);
  } finally {
    srv2.shutdown();
    await new Promise((r) => srv2.server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("nested subagents (parent -> child -> grandchild): parent waits until child finishes its own nested wait and exposes messageRef + liveStatus", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-nested-wait-"));
  const userBase = path.join(tmp, "user-repos");
  fs.writeFileSync(path.join(tmp, "admin-users.json"), JSON.stringify({ [ADMIN_OWNER]: { agy: true } }));

  const grandGate = Promise.withResolvers();
  let parentWakeCount = 0;
  let parentFinalWakePrompt = "";
  let childRef = "";

  const fakeCodex = {
    name: "codex",
    isAvailable: () => true,
    listModels: async () => [
      { id: "openai/gpt-6.2-astra", shortId: "gpt-6.2-astra", name: "GPT-6.2 Astra", provider: "openai", engine: "codex", reasoning: true, thinkingOptions: ["medium"], isDefault: true },
    ],
    getRateLimits: async () => ({ ok: true, providers: [] }),
    runTurn: async ({ session, text, workspaceEnv, onStatus }) => {
      if (session.title === "Родитель") {
        if (text.includes("завершено ожидание чатов")) {
          parentWakeCount += 1;
          parentFinalWakePrompt = text;
          return { status: "complete", text: "родитель получил финал", engineThreadId: "thr_p", engineTurnId: "t", tools: [], execs: [], diffs: [], generatedPaths: [] };
        }
        const mcp = makeMcpClient(workspaceEnv.mcpAmadeus);
        try {
          const created = await mcp.tool("create_chat", {
            title: "Базовый свет",
            message: "сделай шаг 1",
            waitForReply: true,
          });
          childRef = created.chat.ref;
        } finally {
          await mcp.close();
        }
        return { status: "complete", text: "", engineThreadId: "thr_p", engineTurnId: "t", tools: [], execs: [], diffs: [], generatedPaths: [] };
      }

      if (session.title === "Базовый свет") {
        if (text.includes("завершено ожидание чатов")) {
          onStatus?.("инструмент: pc:exec");
          return { status: "complete", text: "ФИНАЛЬНЫЙ ОТЧЁТ БАЗОВОГО СВЕТА", engineThreadId: "thr_c", engineTurnId: "t", tools: [], execs: [], diffs: [], generatedPaths: [] };
        }
        const mcp = makeMcpClient(workspaceEnv.mcpAmadeus);
        try {
          await mcp.tool("create_chat", {
            title: "Солнце и небо",
            message: "настрой солнце",
            waitForReply: true,
          });
        } finally {
          await mcp.close();
        }
        // Child finishes turn #1 while waiting on grandchild -> parent MUST NOT wake up yet!
        return { status: "complete", text: "передала задачу внуку и жду", engineThreadId: "thr_c", engineTurnId: "t", tools: [], execs: [], diffs: [], generatedPaths: [] };
      }

      if (session.title === "Солнце и небо") {
        onStatus?.("инструмент: pc:edit");
        await grandGate.promise;
        return { status: "complete", text: "солнце готово", engineThreadId: "thr_g", engineTurnId: "t", tools: [], execs: [], diffs: [], generatedPaths: [] };
      }

      return { status: "complete", text: "ok", engineThreadId: "thr_x", engineTurnId: "t", tools: [], execs: [], diffs: [], generatedPaths: [] };
    },
    abortTurn: async () => false,
    answerQuestion: async () => ({ ok: false }),
    forkSession: async () => ({ engineThreadId: "" }),
    rewindSession: async () => ({ ok: true }),
    shutdownAll: () => {},
  };

  const { server, chatOrchestrator, pcWorkspaceProxy, shutdown } = createChatApiServer({
    openclawConfig: makeOpenClawConfig(),
    openclawDir: tmp,
    dbPath: path.join(tmp, "amadeus.db"),
    adminMetaPath: path.join(tmp, "admin-users.json"),
    projectsPath: path.join(tmp, "projects.json"),
    internalKey: INTERNAL_KEY,
    vmOpts: { userBase },
    pilot: async () => ({ devices: [], bindings: [] }),
    codexEngine: fakeCodex,
    agyEngine: {
      name: "agy",
      isAvailable: () => false,
      listModels: async () => [],
      getRateLimits: async () => ({ ok: false, items: [] }),
      runTurn: async () => ({ status: "complete", text: "", engineThreadId: "", engineTurnId: "", tools: [], execs: [], diffs: [], generatedPaths: [] }),
      abortTurn: async () => false,
      answerQuestion: async () => ({ ok: false }),
      shutdownAll: () => {},
    },
    enableTelegramPoller: false,
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address();

  try {
    const parent = (await apiCall(port, "POST", "/app/api/sessions", {
      owner: ADMIN_OWNER,
      body: { title: "Родитель", engine: "codex", mirrorTelegram: false },
    })).data.session;

    await apiCall(port, "POST", "/app/api/sessions/send", {
      owner: ADMIN_OWNER,
      body: { sessionKey: parent.key, message: "стартуй" },
    });

    // Wait until child has finished turn #1 and is now passively waiting on grandchild
    await until(() => {
      const pWaits = chatOrchestrator.chatWaits.list(parent.key, ADMIN_OWNER);
      const t = pWaits[0]?.targets?.[0];
      return Boolean(t && !t.done && t.liveStatus?.includes("Солнце и небо"));
    });

    // Give extra time to ensure parent does NOT wake prematurely!
    await new Promise((r) => setTimeout(r, 120));
    assert.equal(parentWakeCount, 0, "Parent must NOT wake while child is still waiting on grandchild");

    const histWhileWaiting = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(parent.key)}`, { owner: ADMIN_OWNER });
    assert.equal(histWhileWaiting.data.waits.length, 1);
    const targetInfo = histWhileWaiting.data.waits[0].targets[0];
    assert.equal(targetInfo.messageRef, `${childRef}/1`);
    assert.match(targetInfo.liveStatus, /ожидает: Солнце и небо/);

    // Release grandchild -> child wakes up -> finishes final turn -> parent wakes up ONCE with final report!
    grandGate.resolve();
    await until(() => parentWakeCount === 1 && !chatOrchestrator.getActiveRun(parent.key));
    assert.equal(parentWakeCount, 1);
    assert.match(parentFinalWakePrompt, /ФИНАЛЬНЫЙ ОТЧЁТ БАЗОВОГО СВЕТА/);
    assert.equal(chatOrchestrator.chatWaits.list(parent.key, ADMIN_OWNER).length, 0);
  } finally {
    shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("UI wait helpers: countdown formatting and blinking amber sidebar indicator while waiting", () => {
  const idle = sessionIndicator({ pinned: false, unread: false }, { isWorking: false, blinkOn: true });
  assert.equal(idle.text, "○");
  assert.equal(idle.color, PALETTE.dim);

  const working = sessionIndicator({ pinned: false, unread: false }, { isWorking: true, blinkOn: true });
  assert.equal(working.text, "●");
  assert.equal(working.color, PALETTE.amber);

  // Waiting for subchats overrides green unread dot and blinks amber like working
  const waitingOn = sessionIndicator(
    { pinned: false, unread: true, lastTurnStatus: "complete", activeWaitsCount: 1 },
    { isWorking: false, blinkOn: true }
  );
  assert.equal(waitingOn.text, "●");
  assert.equal(waitingOn.color, PALETTE.amber);

  const waitingOff = sessionIndicator(
    { pinned: false, unread: true, lastTurnStatus: "complete", activeWaitsCount: 1 },
    { isWorking: false, blinkOn: false }
  );
  assert.equal(waitingOff.text, "○");
  assert.equal(waitingOff.color, PALETTE.amberDim);

  const waitingPinnedOff = sessionIndicator(
    { pinned: true, unread: true, lastTurnStatus: "complete", activeWaitsCount: 1 },
    { isWorking: false, blinkOn: false }
  );
  assert.equal(waitingPinnedOff.text, "☆");
  assert.equal(waitingPinnedOff.color, PALETTE.amberDim);

  const waitingMutedOn = sessionIndicator(
    { parentKey: "root1", muted: true, unread: true, lastTurnStatus: "complete", activeWaitsCount: 1 },
    { isWorking: false, blinkOn: true }
  );
  assert.equal(waitingMutedOn.text, "∙");
  assert.equal(waitingMutedOn.color, PALETTE.amber);

  const waitingQuestion = sessionIndicator(
    { pinned: false, unread: true, lastTurnStatus: "complete", activeWaitsCount: 1 },
    { hasQuestion: true, isWorking: false, blinkOn: true }
  );
  assert.equal(waitingQuestion.text, "?");
  assert.equal(waitingQuestion.color, PALETTE.amber);

  const now = 1_700_000_000_000;
  assert.equal(formatCountdownCompact(now - 500, now), "скоро");
  assert.equal(formatCountdownCompact(now + 12_000, now), "12с");
  assert.equal(formatCountdownCompact(now + 252_000, now), "4м12с");
  assert.equal(formatCountdownCompact(now + 3900_000, now), "1ч05м");
});
