import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import test from "node:test";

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
  const notifications = [];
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
      } else {
        notifications.push(msg);
      }
    }
  });
  return {
    proc,
    notifications,
    sendRaw(obj) {
      proc.stdin.write(JSON.stringify(obj) + "\n");
    },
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

test("wait_for_chat passively waits for completion, errors, aborts, idle chats, ping bypass and cancellation", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-wait-chat-"));
  const userBase = path.join(tmp, "user-repos");
  fs.writeFileSync(path.join(tmp, "admin-users.json"), JSON.stringify({ [ADMIN_OWNER]: { agy: true } }));

  const turnGates = new Map();
  const mcpSpecs = new Map();
  const watchdogEvents = [];

  const fakeCodex = {
    name: "codex",
    isAvailable: () => true,
    listModels: async () => [
      { id: "openai/gpt-6.2-astra", shortId: "gpt-6.2-astra", name: "GPT-6.2 Astra", provider: "openai", engine: "codex", reasoning: true, thinkingOptions: ["medium"], isDefault: true },
    ],
    getRateLimits: async () => ({ ok: true, providers: [] }),
    pauseWatchdog(sk) { watchdogEvents.push(["pause", sk]); },
    resumeWatchdog(sk) { watchdogEvents.push(["resume", sk]); },
    runTurn: async ({ session, text, workspaceEnv }) => {
      if (workspaceEnv?.mcpAmadeus) mcpSpecs.set(session.key, workspaceEnv.mcpAmadeus);
      if (text.includes("THROW_UNEXPECTED")) {
        throw new Error("boom unexpected");
      }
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

  const { server, chatOrchestrator, shutdown } = createChatApiServer({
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

    // Seed spec for Chat A by running one quick turn
    await apiCall(port, "POST", "/app/api/sessions/send", {
      owner: ADMIN_OWNER,
      body: { sessionKey: sA.key, message: "seed" },
    });
    await new Promise((r) => setTimeout(r, 80));
    const specA = mcpSpecs.get(sA.key);
    assert.ok(specA);

    const mcp = makeMcpClient(specA);
    try {
      // 1. Validation: self-wait, legacy ref, foreign owner
      assert.equal((await mcp.tool("wait_for_chat", { ref: sA.chatRef })).ok, false);
      assert.equal((await mcp.tool("wait_for_chat", { ref: "amadeus://legacy/leg_1234567890" })).ok, false);
      assert.equal((await mcp.tool("wait_for_chat", { ref: sForeign.chatRef })).ok, false);

      // 2. Empty idle dialog returns immediately with reply=null
      const emptyWait = await mcp.tool("wait_for_chat", { ref: sEmpty.chatRef });
      assert.equal(emptyWait.ok, true);
      assert.equal(emptyWait.waited, false);
      assert.equal(emptyWait.completed, true);
      assert.equal(emptyWait.reply, null);

      // 3. Background create_chat -> wait_for_chat while running + ping bypasses queue!
      const bg = await mcp.tool("create_chat", { title: "Рабочий", message: "WAIT_GATE:g1" });
      assert.equal(bg.ok, true);
      assert.equal(bg.waited, false);
      while (!turnGates.has("g1")) await new Promise((r) => setTimeout(r, 10));

      // Ping bypasses the tool queue and can overtake the HTTP request.
      // Keep the fake turn alive until the orchestrator has attached its waiter.
      async function startWait(args) {
        let remaining = args.refs?.length ?? 1;
        const started = Promise.withResolvers();
        const original = chatOrchestrator.waitForSession;
        chatOrchestrator.waitForSession = function (...args) {
          const pending = original.apply(this, args);
          if (--remaining === 0) started.resolve();
          return pending;
        };
        const timeout = setTimeout(() => started.reject(new Error("wait_for_chat did not start")), 5000);
        try {
          const pending = mcp.tool("wait_for_chat", args);
          pending.catch(started.reject);
          await started.promise;
          return { pending };
        } finally {
          clearTimeout(timeout);
          chatOrchestrator.waitForSession = original;
        }
      }
      const { pending: waitPromise } = await startWait({ ref: bg.chat.ref });
      // Ping must answer immediately while wait_for_chat is blocked!
      const pingRes = await mcp.request("ping", {});
      assert.deepEqual(pingRes.result, {});

      turnGates.get("g1").resolve("done");
      const waited = await waitPromise;
      assert.equal(waited.ok, true);
      assert.equal(waited.waited, true);
      assert.equal(waited.completed, true);
      assert.equal(waited.reply.status, "complete");
      assert.equal(waited.reply.text, "готово:g1");
      assert.deepEqual(waited.reply.tools, ["read_file"]);

      // Cursor was advanced so read_chat sees 0 new messages
      const afterRead = await mcp.tool("read_chat", { ref: bg.chat.ref });
      assert.equal(afterRead.newMessagesCount, 0);

      // 4. Already-finished background turn -> wait_for_chat returns immediately with unread reply
      const bgFast = await mcp.tool("send_to_chat", { ref: sB.chatRef, message: "быстрый вопрос" });
      assert.equal(bgFast.ok, true);
      assert.equal(bgFast.waited, false);
      await new Promise((r) => setTimeout(r, 80));
      const idleHit = await mcp.tool("wait_for_chat", { ref: sB.chatRef });
      assert.equal(idleHit.ok, true);
      assert.equal(idleHit.waited, false);
      assert.equal(idleHit.completed, true);
      assert.equal(idleHit.alreadyRead, undefined);
      assert.match(idleHit.reply.text, /быстрый вопрос/);

      // Second wait_for_chat on same idle dialog marks alreadyRead=true
      const idleAgain = await mcp.tool("wait_for_chat", { ref: sB.chatRef });
      assert.equal(idleAgain.ok, true);
      assert.equal(idleAgain.waited, false);
      assert.equal(idleAgain.alreadyRead, true);
      assert.match(idleAgain.reply.text, /быстрый вопрос/);

      // Both waiters must be attached before either gated turn is released.
      const first = await mcp.tool("create_chat", { message: "WAIT_GATE:first" });
      const second = await mcp.tool("create_chat", { message: "WAIT_GATE:second" });
      const refs = [first.chat.ref, second.chat.ref];
      for (const invalid of [{}, { refs: [] }, { refs: [" "] }, { refs: [refs[0], refs[0]] }, { ref: refs[0], refs }]) {
        assert.equal((await mcp.tool("wait_for_chat", invalid)).ok, false);
      }
      const { pending: group } = await startWait({ refs });
      turnGates.get("second").resolve("abort");
      turnGates.get("first").resolve("done");
      const batch = await group;
      assert.equal(batch.ok, true);
      assert.equal(batch.completed, true);
      assert.deepEqual(batch.results.map((item) => item.ref), refs);
      assert.deepEqual(batch.results.map((item) => item.reply.status), ["complete", "aborted"]);
      for (const ref of refs) {
        assert.equal((await mcp.tool("read_chat", { ref })).newMessagesCount, 0);
      }
      const mixed = await mcp.tool("wait_for_chat", { refs: [sForeign.chatRef, refs[0]] });
      assert.equal(mixed.ok, false);
      assert.equal(mixed.results[0].ok, false);
      assert.equal(mixed.results[0].chat, undefined);
      assert.equal(mixed.results[1].alreadyRead, true);
      assert.match(mixed.results[1].reply.text, /:first$/);

      // 5. Error handling (clean engine error AND unexpected exception!)
      const errWait = await mcp.tool("create_chat", { message: "RETURN_ERROR", waitForReply: true });
      assert.equal(errWait.ok, true);
      assert.equal(errWait.waited, true);
      assert.equal(errWait.completed, true);
      assert.equal(errWait.reply.status, "error");
      assert.match(errWait.reply.text, /engine failed cleanly/);

      // Idle wait on that errored dialog preserves status="error"
      const errIdle = await mcp.tool("wait_for_chat", { ref: errWait.chat.ref });
      assert.equal(errIdle.reply.status, "error");

      const unexpectedWait = await mcp.tool("create_chat", { message: "THROW_UNEXPECTED", waitForReply: true });
      assert.equal(unexpectedWait.ok, true);
      assert.equal(unexpectedWait.waited, true);
      assert.equal(unexpectedWait.completed, true);
      assert.equal(unexpectedWait.reply.status, "error");
      assert.match(unexpectedWait.reply.text, /boom unexpected/);

      // 6. Abort handling
      const bgAbort = await mcp.tool("create_chat", { message: "WAIT_GATE:g_abort" });
      while (!turnGates.has("g_abort")) await new Promise((r) => setTimeout(r, 10));
      const { pending: abortWaitP } = await startWait({ ref: bgAbort.chat.ref });
      const bgAbortSess = (await apiCall(port, "GET", "/app/api/sessions", { owner: ADMIN_OWNER })).data.sessions
        .find((s) => s.chatRef === bgAbort.chat.ref);
      await chatOrchestrator.abortTurn(bgAbortSess.key, ADMIN_OWNER);
      const abortedRes = await abortWaitP;
      assert.equal(abortedRes.ok, true);
      assert.equal(abortedRes.waited, true);
      assert.equal(abortedRes.completed, true);
      assert.equal(abortedRes.reply.status, "aborted");

      // 7. MCP notifications/cancelled cancels in-flight wait cleanly without blocking next tool call
      const bgCancel = await mcp.tool("create_chat", { message: "WAIT_GATE:g_cancel" });
      const other = await mcp.tool("create_chat", { message: "WAIT_GATE:g_other" });
      const caller = chatOrchestrator.startTurn({
        sessionKey: sA.key, owner: ADMIN_OWNER, text: "WAIT_GATE:caller", origin: { source: "web" },
      });
      async function until(predicate) {
        const deadline = Date.now() + 5000;
        while (!predicate()) {
          assert.ok(Date.now() < deadline, "timed out waiting for chat state");
          await new Promise((r) => setTimeout(r, 10));
        }
      }
      await until(() => turnGates.has("caller") && turnGates.has("g_other") && turnGates.has("g_cancel"));
      const run = chatOrchestrator.getActiveRun(sA.key);
      const previous = run.status || "думает…";
      mcp.sendRaw({
        jsonrpc: "2.0",
        id: 999,
        method: "tools/call",
        params: { name: "wait_for_chat", arguments: { refs: [bgCancel.chat.ref, other.chat.ref] } },
      });
      await until(() => run.status.includes("ответы из чатов"));
      mcp.sendRaw({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 999 } });
      await until(() => run.status === previous);
      assert.equal((await mcp.tool("get_chat_info", {})).ok, true);
      turnGates.get("g_cancel").resolve("done");
      turnGates.get("g_other").resolve("done");
      turnGates.get("caller").resolve("done");
      await caller.completionPromise;
      const afterCancel = await mcp.tool("wait_for_chat", { refs: [bgCancel.chat.ref, other.chat.ref] });
      assert.ok(afterCancel.results.every((item) => !item.alreadyRead && item.reply.status === "complete"));
    } finally {
      await mcp.close();
    }
  } finally {
    shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test("AGY->AGY create_chat(waitForReply=true) and wait_for_chat succeed with 3 slots and prevent slot/cycle deadlocks", async () => {
  async function runScenario(capacity) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `amadeus-agy-wait-${capacity}-`));
    const userBase = path.join(tmp, "user-repos");
    fs.writeFileSync(path.join(tmp, "admin-users.json"), JSON.stringify({ [ADMIN_OWNER]: { agy: true } }));

    const slotQueue = createSlotQueue(capacity);
    const watchdogLog = [];
    const handlers = new Map();

    const fakeAgy = {
      name: "agy",
      maxConcurrency: capacity,
      reserveTurn: (controller, work) => slotQueue.reserveTurn(controller, work),
      pauseWatchdog: (sk) => watchdogLog.push(["pause", sk]),
      resumeWatchdog: (sk) => watchdogLog.push(["resume", sk]),
      isAvailable: () => true,
      listModels: async () => [
        { id: "agy/gemini-4-neon", shortId: "agy:gemini-4-neon", name: "AGY · Gemini 4 Neon", provider: "agy", engine: "agy", reasoning: true, thinkingOptions: ["high"] },
      ],
      getRateLimits: async () => ({ ok: true, items: [] }),
      runTurn: async (opts) => {
        const fn = handlers.get(opts.session.key) || handlers.get("*");
        return fn(opts);
      },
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

    const { server, chatOrchestrator, shutdown } = createChatApiServer({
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
    return {
      port,
      chatOrchestrator,
      handlers,
      watchdogLog,
      async cleanup() {
        shutdown();
        await new Promise((r) => server.close(r));
        fs.rmSync(tmp, { recursive: true, force: true });
      },
    };
  }

  // Case A: capacity = 3 -> AGY parent waits on AGY child via create_chat(waitForReply=true) AND wait_for_chat!
  const s3 = await runScenario(3);
  try {
    const parent = (await apiCall(s3.port, "POST", "/app/api/sessions", {
      owner: ADMIN_OWNER,
      body: { title: "AGY Родитель", engine: "agy", mirrorTelegram: false },
    })).data.session;

    let childWaitResult = null;
    let cycleRejectResult = null;

    s3.handlers.set("*", async ({ session, text, workspaceEnv }) => {
      if (session.key === parent.key) {
        const mcp = makeMcpClient(workspaceEnv.mcpAmadeus);
        try {
          childWaitResult = await mcp.tool("create_chat", {
            title: "AGY Ребёнок",
            message: "дважды два?",
            waitForReply: true,
          });
        } finally {
          await mcp.close();
        }
        return {
          status: "complete",
          text: `ребёнок сказал: ${childWaitResult.reply?.text}`,
          engineThreadId: "acp_parent",
          engineTurnId: "",
          tools: [],
          execs: [],
          diffs: [],
          generatedPaths: [],
        };
      }
      // Inside child: verify cycle detection when child tries to wait_for_chat(parent)!
      const childMcp = makeMcpClient(workspaceEnv.mcpAmadeus);
      try {
        cycleRejectResult = await childMcp.tool("wait_for_chat", { ref: parent.chatRef });
      } finally {
        await childMcp.close();
      }
      await new Promise((r) => setTimeout(r, 30));
      return {
        status: "complete",
        text: text.includes("дважды два") ? "четыре" : "ok",
        engineThreadId: "acp_child",
        engineTurnId: "",
        tools: [],
        execs: [],
        diffs: [],
        generatedPaths: [],
      };
    });

    const started = s3.chatOrchestrator.startTurn({
      sessionKey: parent.key,
      owner: ADMIN_OWNER,
      text: "запусти тест",
      origin: { source: "web" },
    });
    const finalParent = await started.completionPromise;
    assert.equal(childWaitResult.ok, true);
    assert.equal(childWaitResult.waited, true);
    assert.equal(childWaitResult.completed, true);
    assert.equal(childWaitResult.reply.text, "четыре");
    assert.equal(finalParent.text, "ребёнок сказал: четыре");

    // Cycle check inside child rejected waiting on parent!
    assert.equal(cycleRejectResult.ok, false);
    assert.match(cycleRejectResult.error, /цикл/i);

    // Watchdog was paused and resumed for parent during wait
    assert.ok(s3.watchdogLog.some(([ev, sk]) => ev === "pause" && sk === parent.key));
    assert.ok(s3.watchdogLog.some(([ev, sk]) => ev === "resume" && sk === parent.key));
  } finally {
    await s3.cleanup();
  }

  // Case B: capacity = 1 -> AGY parent holding the single slot refuses to deadlock on queued AGY child
  const s1 = await runScenario(1);
  try {
    const parent = (await apiCall(s1.port, "POST", "/app/api/sessions", {
      owner: ADMIN_OWNER,
      body: { title: "AGY Solo", engine: "agy", mirrorTelegram: false },
    })).data.session;

    let createRes = null;
    let waitRes = null;

    s1.handlers.set("*", async ({ session, workspaceEnv }) => {
      if (session.key === parent.key) {
        const mcp = makeMcpClient(workspaceEnv.mcpAmadeus);
        try {
          createRes = await mcp.tool("create_chat", {
            title: "AGY Queued",
            message: "привет",
            waitForReply: true,
          });
          waitRes = await mcp.tool("wait_for_chat", { ref: createRes.chat.ref });
        } finally {
          await mcp.close();
        }
        return { status: "complete", text: "parent done", engineThreadId: "acp_p1", engineTurnId: "", tools: [], execs: [], diffs: [], generatedPaths: [] };
      }
      return { status: "complete", text: "child ran after parent", engineThreadId: "acp_c1", engineTurnId: "", tools: [], execs: [], diffs: [], generatedPaths: [] };
    });

    const started = s1.chatOrchestrator.startTurn({
      sessionKey: parent.key,
      owner: ADMIN_OWNER,
      text: "run",
      origin: { source: "web" },
    });
    await started.completionPromise;
    assert.equal(createRes.ok, true);
    assert.equal(createRes.waited, false, "Single AGY slot must fall back to background instead of deadlocking");
    assert.equal(waitRes.ok, false);
    assert.equal(waitRes.deadlockRisk, true);
  } finally {
    await s1.cleanup();
  }
});
