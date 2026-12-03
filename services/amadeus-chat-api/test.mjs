import assert from "node:assert/strict";
import fs from "node:fs";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import zlib from "node:zlib";

import { parseAgyModelsOutput, parseAgyUsageOutput } from "./agy-engine.mjs";
import { createAmadeusDb } from "./db.mjs";
import { createEventBus } from "./event-bus.mjs";
import { runLegacyArchive } from "./legacy-archive.mjs";
import { buildSandboxSpawn } from "./sandbox.mjs";
import { createChatApiServer } from "./server.mjs";

const INTERNAL_KEY = "k".repeat(48);
const ADMIN_OWNER = "332387588";
const USER_OWNER = "187882872";

function makeTempDir(prefix = "amadeus-v3-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeOpenClawConfig() {
  return {
    agents: {
      defaults: {
        model: { primary: "openai/gpt-6.2-astra" },
        thinkingDefault: "medium",
      },
    },
    bindings: [
      {
        type: "route",
        agentId: "admin",
        match: { channel: "telegram", accountId: "default", peer: { kind: "direct", id: ADMIN_OWNER } },
      },
      {
        type: "route",
        agentId: "main",
        match: { channel: "telegram", accountId: "default" },
      },
    ],
    commands: {
      allowFrom: { telegram: [ADMIN_OWNER, USER_OWNER] },
    },
    channels: {
      telegram: {
        allowFrom: [ADMIN_OWNER, USER_OWNER],
        accounts: {
          default: {
            botToken: "123456:TEST_BOT_TOKEN",
            allowFrom: [ADMIN_OWNER, USER_OWNER],
          },
        },
      },
    },
  };
}

async function apiCall(port, method, urlPath, { owner = ADMIN_OWNER, body = undefined, internalOnly = false } = {}) {
  const headers = {
    "x-amadeus-internal-key": INTERNAL_KEY,
    ...(internalOnly ? {} : { "x-amadeus-owner": owner }),
    ...(body !== undefined ? { "content-type": "application/json" } : {}),
  };
  const res = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  return { status: res.status, data: json };
}

test("1. Legacy archive migrator preserves AGY, OpenClaw (incl. zstd), self-chat, projects, and raw snapshots", () => {
  const tmp = makeTempDir("amadeus-archive-");
  const dataDir = path.join(tmp, "data");
  const ocDir = path.join(tmp, "openclaw");
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(ocDir, "agents", "main", "agent"), { recursive: true });
  fs.mkdirSync(path.join(ocDir, "state"), { recursive: true });

  // Seed legacy JSON stores
  fs.writeFileSync(
    path.join(dataDir, "state.json"),
    JSON.stringify({
      sessions: {
        "agy:332387588:abc": {
          owner: ADMIN_OWNER,
          telegramMirror: { threadId: 777, enabled: true },
        },
      },
    })
  );
  fs.writeFileSync(
    path.join(dataDir, "agy-sessions.json"),
    JSON.stringify({
      sessions: {
        "agy:332387588:abc": {
          owner: ADMIN_OWNER,
          title: "Старый AGY диалог",
          model: "agy/gemini-4-carbon",
          thinkingLevel: "high",
          conversationId: "conv-uuid-1",
          createdAt: 1700000000000,
          updatedAt: 1700000005000,
          messages: [
            { entryId: "m1", role: "user", text: "Привет AGY", timestamp: 1700000001000 },
            { entryId: "m2", role: "assistant", text: "Ответ AGY", tools: ["read_file"], timestamp: 1700000002000 },
          ],
        },
      },
    })
  );
  fs.writeFileSync(
    path.join(dataDir, "self-chat.json"),
    JSON.stringify({
      owners: {
        [ADMIN_OWNER]: [{ id: "sc_1", role: "user", text: "Моя важная заметка", timestamp: 1700000010000 }],
      },
    })
  );
  fs.writeFileSync(
    path.join(dataDir, "projects.json"),
    JSON.stringify({
      projects: [{ id: "prj_1", owner: ADMIN_OWNER, name: "Kurisu", defaults: {}, createdAt: 1700000000000 }],
    })
  );

  // Seed mock OpenClaw SQLite with both plain JSON and zstd-compressed transcript events
  const ocAgentDb = new DatabaseSync(path.join(ocDir, "agents", "main", "agent", "openclaw-agent.sqlite"));
  ocAgentDb.exec(`
    CREATE TABLE session_nodes (
      session_key TEXT PRIMARY KEY,
      current_session_id TEXT NOT NULL,
      entry_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      created_at INTEGER,
      owner_actor_id TEXT,
      project_id TEXT,
      label TEXT,
      display_name TEXT
    );
    CREATE TABLE session_windows (
      session_id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      model TEXT
    );
    CREATE TABLE transcript_events (
      session_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      event_json TEXT,
      event_zstd BLOB,
      message_role TEXT,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (session_id, seq)
    );
  `);
  const ocKey = `agent:main:telegram:direct:${USER_OWNER}:thread:${USER_OWNER}:42`;
  ocAgentDb
    .prepare(
      "INSERT INTO session_nodes VALUES (?, 'win_1', '{}', 1700000020000, 1700000015000, ?, '', 'Старый Codex чат', NULL)"
    )
    .run(ocKey, USER_OWNER);
  ocAgentDb
    .prepare("INSERT INTO session_windows VALUES ('win_1', ?, 1700000015000, 1700000020000, 'gpt-6.2-astra')")
    .run(ocKey);
  ocAgentDb
    .prepare("INSERT INTO transcript_events VALUES ('win_1', 1, ?, NULL, 'user', 1700000016000)")
    .run(JSON.stringify({ role: "user", text: "Сообщение 1 (JSON)" }));
  const zstdBlob = zlib.zstdCompressSync(
    Buffer.from(JSON.stringify({ role: "assistant", text: "Сообщение 2 (ZSTD сжатое)" }), "utf8")
  );
  ocAgentDb
    .prepare("INSERT INTO transcript_events VALUES ('win_1', 2, NULL, ?, 'assistant', 1700000017000)")
    .run(zstdBlob);
  ocAgentDb.close();

  const res1 = runLegacyArchive({ dataDir, openclawDir: ocDir });
  assert.equal(res1.skipped, false);
  assert.equal(res1.stats.agySessions, 1);
  assert.equal(res1.stats.agyMessages, 2);
  assert.equal(res1.stats.openclawSessions, 1);
  assert.equal(res1.stats.openclawEvents, 2);
  assert.equal(res1.stats.selfChatMessages, 1);
  assert.equal(res1.stats.projects, 1);

  // Idempotency check
  const res2 = runLegacyArchive({ dataDir, openclawDir: ocDir });
  assert.equal(res2.skipped, true);

  // Verify decompressed content inside archive DB
  const archDb = new DatabaseSync(res1.archiveDbPath, { open: true, readOnly: true });
  const msgs = archDb
    .prepare("SELECT role, text FROM legacy_messages WHERE session_key = ? ORDER BY seq ASC")
    .all(ocKey);
  assert.equal(msgs.length, 2);
  assert.equal(msgs[0].text, "Сообщение 1 (JSON)");
  assert.equal(msgs[1].text, "Сообщение 2 (ZSTD сжатое)");
  archDb.close();

  fs.rmSync(tmp, { recursive: true, force: true });
});

test("2. SQLite core recovers interrupted streaming turns, runs FTS5 search, forks, and rewinds cleanly", () => {
  const tmp = makeTempDir("amadeus-db-");
  const dbPath = path.join(tmp, "amadeus.db");

  const db1 = createAmadeusDb({ dbPath });
  const sess = db1.createSession(ADMIN_OWNER, {
    engine: "codex",
    title: "Архитектура Amadeus",
    model: "openai/gpt-6.2-astra",
  });
  assert.equal(sess.capabilities.fork, true);
  assert.equal(sess.capabilities.rewind, true);

  const u1 = db1.appendMessage({
    sessionKey: sess.key,
    owner: ADMIN_OWNER,
    role: "user",
    text: "Как устроен квантовый телепорт?",
  });
  db1.appendMessage({
    sessionKey: sess.key,
    owner: ADMIN_OWNER,
    role: "assistant",
    text: "Частичный ответ до падения",
    engineTurnId: "turn_01",
    status: "streaming",
  });
  db1.close();

  // Re-open DB -> streaming turn must be automatically recovered as 'aborted' (never lost!)
  const db2 = createAmadeusDb({ dbPath });
  const recovered = db2.listMessages(sess.key);
  assert.equal(recovered.length, 2);
  assert.equal(recovered[1].status, "aborted");
  assert.match(recovered[1].text, /Частичный ответ до падения/);
  assert.match(recovered[1].text, /прервано при перезапуске/);

  // FTS5 search
  const search = db2.searchDialogs(ADMIN_OWNER, "квантовый");
  assert.equal(search.contentMatches.length, 1);
  assert.equal(search.contentMatches[0].sessionKey, sess.key);

  // Fork before u1 vs after assistant
  const u2 = db2.appendMessage({
    sessionKey: sess.key,
    owner: ADMIN_OWNER,
    role: "user",
    text: "Второй вопрос",
  });
  const forkSess = db2.createSession(ADMIN_OWNER, { engine: "codex", title: "Форк" });
  const forked = db2.copyMessagesForFork(sess.key, forkSess.key, ADMIN_OWNER, u2.entryId);
  assert.equal(forked.copiedCount, 2);
  assert.equal(forked.editorText, "Второй вопрос");
  assert.equal(forked.lastTurnId, "turn_01");

  // Rewind at u1
  db2.recordTgLink({
    entryId: u1.entryId,
    sessionKey: sess.key,
    owner: ADMIN_OWNER,
    tgThreadId: 555,
    tgMessageId: 9001,
    direction: "outbound",
  });
  const rewound = db2.rewindMessagesFromEntry(sess.key, u1.entryId);
  assert.equal(rewound.editorText, "Как устроен квантовый телепорт?");
  assert.equal(rewound.beforeTurnId, "turn_01");
  assert.deepEqual(rewound.tgMessagesToDelete, [{ tgThreadId: 555, tgMessageId: 9001 }]);
  assert.equal(db2.listMessages(sess.key).length, 0);

  db2.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("3. EventBus replays missed SSE events by afterSeq and emits resync on ring overflow", async () => {
  const bus = createEventBus({ ringSize: 3, pingIntervalMs: 60_000 });
  const s1 = bus.broadcast(ADMIN_OWNER, "status", { text: "one" });
  const s2 = bus.broadcast(ADMIN_OWNER, "status", { text: "two" });
  const s3 = bus.broadcast(ADMIN_OWNER, "status", { text: "three" });
  assert.equal(s1, 1);
  assert.equal(s3, 3);

  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, "http://127.0.0.1");
    bus.attachClient(ADMIN_OWNER, req, res, { afterSeq: Number(u.searchParams.get("afterSeq") || 0) });
  });
  await new Promise((r) => srv.listen(0, "127.0.0.1", r));
  const port = srv.address().port;

  // Replay from afterSeq=1 -> should immediately yield seq 2 and seq 3
  const chunks = await new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/events?afterSeq=${s1}`, (res) => {
      let acc = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        acc += c;
        if (acc.includes(`id: ${s3}`)) {
          req.destroy();
          resolve(acc);
        }
      });
    });
  });
  assert.match(chunks, /id: 2\nevent: status/);
  assert.match(chunks, /id: 3\nevent: status/);

  // Overflow ring buffer (ringSize=3) -> afterSeq=1 should emit resync
  bus.broadcast(ADMIN_OWNER, "status", { text: "four" });
  bus.broadcast(ADMIN_OWNER, "status", { text: "five" });
  const overflowOut = await new Promise((resolve) => {
    const req = http.get(`http://127.0.0.1:${port}/events?afterSeq=1`, (res) => {
      let acc = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        acc += c;
        if (acc.includes('"resync"')) {
          req.destroy();
          resolve(acc);
        }
      });
    });
  });
  assert.match(overflowOut, /"action":"resync"/);

  await new Promise((r) => srv.close(r));
});

test("4. AGY CLI parsers and bwrap sandbox builder work deterministically", () => {
  const models = parseAgyModelsOutput(
    [
      "gemini-4-neon-low\tGemini 4 Neon (Low)",
      "gemini-4-neon-high\tGemini 4 Neon (High)",
      "gemini-4-carbon-medium\tGemini 4 Carbon (Medium)",
    ].join("\n")
  );
  assert.equal(models.length, 2);
  assert.equal(models[0].id, "agy/gemini-4-neon");
  assert.deepEqual(models[0].thinkingOptions, ["low", "high"]);
  assert.equal(models[0].variants.high, "gemini-4-neon-high");

  const usage = parseAgyUsageOutput("Gemini\tPro Quota\t84.2%\t2026-12-04T00:00:00Z\n");
  assert.equal(usage.length, 1);
  assert.equal(usage[0].remainingPercent, 84);
  assert.equal(usage[0].usedPercent, 16);

  const tmp = makeTempDir("amadeus-sbx-");
  const spec = buildSandboxSpawn({
    owner: ADMIN_OWNER,
    binPath: process.execPath,
    binArgs: ["--version"],
    userBase: tmp,
    sandboxEnabled: false,
  });
  assert.equal(spec.sandboxed, false);
  assert.equal(spec.command, process.execPath);
  fs.rmSync(tmp, { recursive: true, force: true });
});

test("5. Full HTTP + SSE + Bi-directional Telegram + Capability Gating integration", async () => {
  const tmp = makeTempDir("amadeus-srv-");
  const tgCalls = [];
  let nextTgMsgId = 100;

  const mockFetch = async (url, init) => {
    const method = String(url).split("/").pop();
    const body = init?.body ? JSON.parse(init.body) : {};
    tgCalls.push({ method, body });
    if (method === "createForumTopic") {
      return new Response(JSON.stringify({ ok: true, result: { message_thread_id: 4242 } }), { status: 200 });
    }
    if (method === "sendMessage") {
      return new Response(JSON.stringify({ ok: true, result: { message_id: ++nextTgMsgId } }), { status: 200 });
    }
    if (method === "editForumTopic" || method === "deleteMessage" || method === "sendChatAction") {
      return new Response(JSON.stringify({ ok: true, result: true }), { status: 200 });
    }
    return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
  };

  let codexTurnTrigger = null;
  const mockCodexEngine = {
    name: "codex",
    isAvailable: () => true,
    listModels: async () => [
      {
        id: "openai/gpt-6.2-astra",
        shortId: "gpt-6.2-astra",
        name: "GPT-6.2 Astra",
        provider: "openai",
        engine: "codex",
        reasoning: true,
        thinkingOptions: ["low", "medium", "high"],
        isDefault: true,
      },
    ],
    getRateLimits: async () => ({
      ok: true,
      updatedAt: Date.now(),
      providers: [{ provider: "openai", displayName: "Codex", plan: "pro", windows: [{ label: "7д", usedPercent: 10, remainingPercent: 90, resetAt: Date.now() + 3600_000 }] }],
    }),
    runTurn: async ({ text, onThreadReady, onDelta, onTokenUsage }) => {
      onThreadReady?.({ engineThreadId: "thr_codex_1", engineCwd: tmp });
      if (codexTurnTrigger) await codexTurnTrigger();
      onDelta?.("Привет! ");
      onDelta?.(`Привет! Ответ на: ${text}`);
      onTokenUsage?.({ contextUsed: 1200, contextLimit: 128000, inputTokens: 200, outputTokens: 50 });
      return {
        status: "complete",
        text: `Привет! Ответ на: ${text}`,
        engineThreadId: "thr_codex_1",
        engineTurnId: "turn_codex_1",
        tools: ["bash: ls"],
        execs: [{ command: "ls", cwd: tmp, exitCode: 0, output: "README.md" }],
        diffs: [],
        generatedPaths: [],
      };
    },
    abortTurn: async () => true,
    answerQuestion: async () => ({ ok: true, mode: "rpc" }),
    forkSession: async () => ({ engineThreadId: "thr_codex_forked" }),
    rewindSession: async () => ({ ok: true, resetThread: false }),
    compactSession: async () => ({ ok: true }),
    shutdownAll: () => {},
  };

  const mockAgyEngine = {
    name: "agy",
    isAvailable: () => true,
    listModels: async () => [
      {
        id: "agy/gemini-4-carbon",
        shortId: "agy:gemini-4-carbon",
        name: "AGY · Gemini 4 Carbon",
        provider: "agy",
        engine: "agy",
        reasoning: true,
        thinkingOptions: ["low", "medium", "high"],
      },
    ],
    getRateLimits: async () => ({
      ok: true,
      updatedAt: Date.now(),
      items: [{ group: "Gemini", label: "Carbon", remainingPercent: 92, usedPercent: 8, resetAt: 0 }],
    }),
    runTurn: async ({ text, onThreadReady, onDelta }) => {
      onThreadReady?.({ engineThreadId: "acp_sess_1", engineCwd: tmp });
      onDelta?.(`AGY ответ: ${text}`);
      return {
        status: "complete",
        text: `AGY ответ: ${text}`,
        engineThreadId: "acp_sess_1",
        engineTurnId: "",
        tools: [],
        execs: [],
        diffs: [],
        generatedPaths: [],
      };
    },
    abortTurn: async () => true,
    answerQuestion: async () => ({ ok: true, mode: "rpc" }),
    shutdownAll: () => {},
  };

  const adminMetaPath = path.join(tmp, "admin-users.json");
  fs.writeFileSync(adminMetaPath, JSON.stringify({ [ADMIN_OWNER]: { agy: true } }));

  const { server, shutdown } = createChatApiServer({
    openclawConfig: makeOpenClawConfig(),
    openclawDir: tmp,
    dbPath: path.join(tmp, "amadeus.db"),
    adminMetaPath,
    selfChatPath: path.join(tmp, "self-chat.json"),
    projectsPath: path.join(tmp, "projects.json"),
    artifactsPath: path.join(tmp, "artifacts.json"),
    internalKey: INTERNAL_KEY,
    pilot: async () => ({ devices: [], bindings: [], requests: [] }),
    vmOpts: { userBase: path.join(tmp, "user-repos") },
    codexEngine: mockCodexEngine,
    agyEngine: mockAgyEngine,
    fetchImpl: mockFetch,
  });

  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;

  try {
    // A. Create Codex session (auto-creates Telegram topic 4242!)
    const created = await apiCall(port, "POST", "/app/api/sessions", {
      body: { title: "новый диалог", engine: "codex" },
    });
    assert.equal(created.status, 200);
    assert.equal(created.data.telegramCreated, true);
    const codexKey = created.data.session.key;
    assert.equal(created.data.session.tgThreadId, 4242);
    assert.equal(created.data.session.capabilities.rewind, true);

    // B. Hold turn mid-flight and verify /history IMMEDIATELY shows user message & hasActiveRun=true!
    let releaseTurn;
    codexTurnTrigger = () => new Promise((r) => { releaseTurn = r; });

    const sent = await apiCall(port, "POST", "/app/api/sessions/send", {
      body: { sessionKey: codexKey, message: "Проверка мгновенной записи" },
    });
    assert.equal(sent.status, 200);
    assert.ok(sent.data.runId);
    assert.ok(sent.data.entryId);

    const midHist = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(codexKey)}`);
    assert.equal(midHist.status, 200);
    assert.equal(midHist.data.hasActiveRun, true);
    assert.equal(midHist.data.messages.length, 1);
    assert.equal(midHist.data.messages[0].text, "Проверка мгновенной записи");

    const activeCheck = await apiCall(port, "GET", "/internal/active-runs", { internalOnly: true });
    assert.equal(activeCheck.data.totalActive, 1);

    releaseTurn();
    codexTurnTrigger = null;

    // Wait for background turn & TG mirror to settle
    await new Promise((r) => setTimeout(r, 120));

    const doneHist = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(codexKey)}`);
    assert.equal(doneHist.data.hasActiveRun, false);
    assert.equal(doneHist.data.messages.length, 2);
    assert.equal(doneHist.data.messages[1].text, "Привет! Ответ на: Проверка мгновенной записи");

    // Verify outbound TG echo + assistant reply were sent & linked
    const sendMsgCalls = tgCalls.filter((c) => c.method === "sendMessage");
    assert.equal(sendMsgCalls.length, 2);
    assert.match(sendMsgCalls[0].body.text, /💻 Из Amadeus:/);
    assert.match(sendMsgCalls[1].body.text, /Привет! Ответ на:/);

    // Manual telegram-sync should see 0 unsynced messages (zero duplicates!)
    const reSync = await apiCall(port, "POST", "/app/api/sessions/telegram-sync", {
      body: { sessionKey: codexKey },
    });
    assert.equal(reSync.data.syncedCount, 0);
    assert.equal(reSync.data.mode, "up_to_date");

    // C. Inbound Telegram message into topic 4242 -> claimed, deduplicated, answered!
    const inbound1 = await apiCall(port, "POST", "/internal/telegram/inbound", {
      internalOnly: true,
      body: {
        owner: ADMIN_OWNER,
        threadId: 4242,
        text: "Вопрос из Телеграма",
        messageId: 7777,
      },
    });
    assert.equal(inbound1.data.claimed, true);
    await new Promise((r) => setTimeout(r, 120));

    // Duplicate webhook/update with same messageId=7777 is ignored!
    const inboundDup = await apiCall(port, "POST", "/internal/telegram/inbound", {
      internalOnly: true,
      body: {
        owner: ADMIN_OWNER,
        threadId: 4242,
        text: "Вопрос из Телеграма",
        messageId: 7777,
      },
    });
    assert.equal(inboundDup.data.deduplicated, true);

    const afterTgHist = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(codexKey)}`);
    assert.equal(afterTgHist.data.messages.length, 4);

    // D. AGY session enforces capability gating (no destructive rewind/fork)
    const agyCreated = await apiCall(port, "POST", "/app/api/sessions", {
      body: { title: "AGY тест", engine: "agy", mirrorTelegram: false },
    });
    assert.equal(agyCreated.status, 200);
    const agyKey = agyCreated.data.session.key;
    assert.equal(agyCreated.data.session.capabilities.rewind, false);
    assert.equal(agyCreated.data.session.capabilities.fork, false);

    const agySend = await apiCall(port, "POST", "/app/api/sessions/send", {
      body: { sessionKey: agyKey, message: "Привет Карбон" },
    });
    assert.equal(agySend.status, 200);
    await new Promise((r) => setTimeout(r, 100));

    const agyRewindAttempt = await apiCall(port, "POST", "/app/api/sessions/rewind", {
      body: { sessionKey: agyKey, entryId: agySend.data.entryId },
    });
    assert.equal(agyRewindAttempt.status, 400);

    // E. Codex native fork & rewind work cleanly (and delete rewound TG messages!)
    const codexFork = await apiCall(port, "POST", "/app/api/sessions/fork", {
      body: { sessionKey: codexKey, entryId: sent.data.entryId, title: "Ветка Codex" },
    });
    assert.equal(codexFork.status, 200);
    assert.equal(codexFork.data.editorText, "Проверка мгновенной записи");

    const codexRewind = await apiCall(port, "POST", "/app/api/sessions/rewind", {
      body: { sessionKey: codexKey, entryId: sent.data.entryId },
    });
    assert.equal(codexRewind.status, 200);
    await new Promise((r) => setTimeout(r, 80));
    assert.ok(tgCalls.some((c) => c.method === "deleteMessage"));

    // F. Cross-owner isolation check
    const crossRead = await apiCall(port, "GET", `/app/api/sessions/history?key=${encodeURIComponent(agyKey)}`, {
      owner: USER_OWNER,
    });
    assert.equal(crossRead.status, 404);
  } finally {
    shutdown();
    await new Promise((r) => server.close(r));
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
