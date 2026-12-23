import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import {
  buildClaudeMcpConfig,
  createClaudeEngine,
  extractQuestionsFromAskUser,
  formatClaudeLimitsFromUsage,
  normalizeClaudeEffort,
  parseClaudeStructuredPatch,
} from "./claude-engine.mjs";
import { DatabaseSync } from "node:sqlite";
import { createAmadeusDb } from "./db.mjs";
import { createChatApiServer } from "./server.mjs";

function makeTempDir(prefix = "amadeus-claude-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFakeClaudeCli(dir) {
  const scriptPath = path.join(dir, "fake-claude.mjs");
  const binPath = path.join(dir, "fake-claude");
  const script = `#!/usr/bin/env node
import readline from "node:readline";
const args = process.argv.slice(2);
const rl = readline.createInterface({ input: process.stdin });
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\\n");

let pendingQuestionResolve = null;

rl.on("line", async (line) => {
  const t = line.trim();
  if (!t) return;
  let msg;
  try { msg = JSON.parse(t); } catch { return; }

  if (msg.type === "control_request") {
    const id = msg.request_id;
    const sub = msg.request?.subtype;
    if (sub === "initialize") {
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: id,
          response: {
            models: [
              { value: "default", resolvedModel: "claude-opus-5-6", displayName: "Default", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
              { value: "opus", resolvedModel: "claude-opus-5-6", displayName: "Opus", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high", "xhigh", "max"] },
              { value: "sonnet", resolvedModel: "claude-sonnet-5-6", displayName: "Sonnet", supportsEffort: true, supportedEffortLevels: ["low", "medium", "high"] },
            ],
            account: { tokenSource: "oauth", apiProvider: "firstParty" },
          },
        },
      });
      return;
    }
    if (sub === "get_usage") {
      send({
        type: "control_response",
        response: {
          subtype: "success",
          request_id: id,
          response: {
            subscription_type: "max",
            rate_limits_available: true,
            rate_limits: {
              five_hour: { utilization: 0.25, resets_at: 1900000000 },
              seven_day: { utilization: 0.6, resets_at: 1900500000 },
            },
          },
        },
      });
      return;
    }
    if (sub === "interrupt") {
      send({
        type: "control_response",
        response: { subtype: "success", request_id: id, response: {} },
      });
      send({
        type: "result",
        subtype: "interrupted",
        is_error: false,
        session_id: "sess-cld-001",
      });
      return;
    }
    return;
  }

  if (msg.type === "control_response") {
    if (pendingQuestionResolve) {
      const fn = pendingQuestionResolve;
      pendingQuestionResolve = null;
      fn(msg.response?.response || {});
    }
    return;
  }

  if (msg.type === "user") {
    const raw = msg.message?.content;
    const text = typeof raw === "string"
      ? raw
      : Array.isArray(raw)
        ? raw.filter(b => b.type === "text").map(b => b.text).join("\\n")
        : "";

    send({ type: "system", subtype: "init", session_id: "sess-cld-001" });

    if (text === "/compact") {
      send({ type: "system", subtype: "status", status: "compacting" });
      send({ type: "system", subtype: "compact_boundary", compact_metadata: { trigger: "manual", pre_tokens: 45000 } });
      send({ type: "result", subtype: "success", is_error: false, session_id: "sess-cld-001", result: "" });
      return;
    }

    if (text.includes("ASK_ME")) {
      const answerPromise = new Promise((res) => { pendingQuestionResolve = res; });
      send({
        type: "control_request",
        request_id: "ask_1",
        request: {
          subtype: "can_use_tool",
          tool_name: "AskUserQuestion",
          input: {
            questions: [
              {
                question: "Какой формат?",
                multiSelect: false,
                options: [
                  { label: "JSON", description: "машиночитаемый" },
                  { label: "YAML", description: "человекочитаемый" },
                ],
              },
            ],
          },
        },
      });
      const resp = await answerPromise;
      const ans = resp?.updatedInput?.answers?.["Какой формат?"] || "none";
      send({ type: "stream_event", event: { type: "message_start", message: { id: "m_ask", usage: { input_tokens: 1200, cache_read_input_tokens: 800 } } } });
      send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Выбрано: " + ans } } });
      send({ type: "result", subtype: "success", is_error: false, session_id: "sess-cld-001", usage: { input_tokens: 1200, output_tokens: 20 }, modelUsage: { "claude-opus-5-6": { contextWindow: 200000 } } });
      return;
    }

    if (text.includes("READONLY_TEST")) {
      const permPromise = new Promise((res) => { pendingQuestionResolve = res; });
      send({
        type: "control_request",
        request_id: "perm_1",
        request: { subtype: "can_use_tool", tool_name: "Bash", input: { command: "rm -rf /tmp/x" } },
      });
      const resp = await permPromise;
      send({ type: "stream_event", event: { type: "message_start", message: { id: "m_ro" } } });
      send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "perm=" + (resp.behavior || "unknown") } } });
      send({ type: "result", subtype: "success", is_error: false, session_id: "sess-cld-001" });
      return;
    }

    if (text.includes("HOLD_FOR_ABORT")) {
      send({ type: "stream_event", event: { type: "message_start", message: { id: "m_hold" } } });
      send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "working..." } } });
      return;
    }

    send({
      type: "rate_limit_event",
      rate_limit_info: { rateLimitType: "five_hour", utilization: 0.4, resetsAt: 1900000000 },
    });
    send({ type: "stream_event", event: { type: "message_start", message: { id: "m_1", usage: { input_tokens: 1000, cache_read_input_tokens: 4000, cache_creation_input_tokens: 500 } } } });
    send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "thinking_delta", thinking: "Анализирую файлы" } } });
    send({
      type: "assistant",
      message: {
        id: "m_1",
        content: [
          { type: "tool_use", id: "tu_todo", name: "TodoWrite", input: { todos: [{ content: "Проверить код", status: "in_progress" }, { content: "Готово", status: "completed" }] } },
          { type: "tool_use", id: "tu_bash", name: "Bash", input: { command: "echo ok" } },
          { type: "tool_use", id: "tu_edit", name: "Edit", input: { file_path: "/repo/a.txt", old_string: "old", new_string: "new" } },
          { type: "tool_use", id: "tu_sub", name: "Task", input: { subagent_type: "Explore", description: "scan repo" } },
        ],
      },
    });
    send({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "tu_bash", content: "ok" },
        ],
      },
      tool_use_result: { stdout: "ok\\n", stderr: "", exitCode: 0 },
    });
    send({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "tu_edit", content: "edited" },
        ],
      },
      tool_use_result: {
        type: "update",
        filePath: "/repo/a.txt",
        structuredPatch: [{ oldStart: 1, oldLines: 1, newStart: 1, newLines: 1, lines: ["-old", "+new"] }],
      },
    });
    send({
      type: "user",
      message: {
        content: [
          { type: "tool_result", tool_use_id: "tu_sub", content: "found 3 files" },
        ],
      },
      tool_use_result: { agentId: "sub_abc" },
    });
    send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "Привет, " } } });
    send({ type: "stream_event", event: { type: "content_block_delta", delta: { type: "text_delta", text: "мир!" } } });
    send({
      type: "result",
      subtype: "success",
      is_error: false,
      session_id: "sess-cld-001",
      usage: { input_tokens: 1000, output_tokens: 55 },
      modelUsage: { "claude-opus-5-6": { contextWindow: 200000 } },
    });
  }
});
`;
  fs.writeFileSync(scriptPath, script, { mode: 0o755 });
  fs.writeFileSync(binPath, `#!/usr/bin/env bash\nexec "${process.execPath}" "${scriptPath}" "$@"\n`, { mode: 0o755 });
  return binPath;
}

test("claude-engine helpers: effort, structuredPatch, questions, limits, mcp config", () => {
  assert.equal(normalizeClaudeEffort("minimal"), "low");
  assert.equal(normalizeClaudeEffort("ultra"), "max");
  assert.equal(normalizeClaudeEffort("xhigh"), "xhigh");
  assert.equal(normalizeClaudeEffort("unknown"), "medium");

  const patch = parseClaudeStructuredPatch([
    { oldStart: 10, oldLines: 2, newStart: 10, newLines: 2, lines: [" ctx", "-before", "+after"] },
  ]);
  assert.equal(patch.added, 1);
  assert.equal(patch.removed, 1);
  assert.equal(patch.lines.length, 3);

  const qs = extractQuestionsFromAskUser({
    questions: [
      {
        question: "Выберите режим",
        multiSelect: true,
        options: [{ label: "A", description: "Fast" }, { label: "B" }],
      },
    ],
  });
  assert.equal(qs.length, 1);
  assert.equal(qs[0].key, "Выберите режим");
  assert.equal(qs[0].multiSelect, true);
  assert.deepEqual(qs[0].options, ["A — Fast", "B"]);
  assert.deepEqual(qs[0].optionValues, ["A", "B"]);

  const lim = formatClaudeLimitsFromUsage({
    subscription_type: "max",
    rate_limits_available: true,
    rate_limits: {
      five_hour: { utilization: 0.35, resets_at: 1900000000 },
      seven_day: { utilization: 0.72, resets_at: 1900500000 },
    },
  });
  assert.equal(lim.ok, true);
  assert.equal(lim.providers[0].plan, "max");
  assert.equal(lim.providers[0].windows[0].label, "5ч");
  assert.equal(lim.providers[0].windows[0].remainingPercent, 65);
  assert.equal(lim.providers[0].windows[1].label, "7д");
  assert.equal(lim.providers[0].windows[1].remainingPercent, 28);

  const mcp = buildClaudeMcpConfig({
    mcpAmadeus: { name: "amadeus", command: "node", args: ["a.mjs"], envMap: { AMADEUS_LEGACY_TOKEN: "secret123", FOO: "bar" } },
  });
  assert.equal(mcp.mcpServers.amadeus.env.AMADEUS_LEGACY_TOKEN, undefined);
  assert.equal(mcp.mcpServers.amadeus.env.AMADEUS_TOKEN_KEY, "amadeus");
  assert.equal(mcp.mcpServers.amadeus.env.FOO, "bar");
});

test("claude-engine end-to-end with fake Claude CLI: models, limits, turn, tools, questions, readOnly, compact, abort", async () => {
  const tmpDir = makeTempDir();
  const userBase = path.join(tmpDir, "users");
  fs.mkdirSync(userBase, { recursive: true });
  const fakeBin = writeFakeClaudeCli(tmpDir);
  const engine = createClaudeEngine({
    claudeBin: fakeBin,
    bwrapBin: "/nonexistent-bwrap",
    userBase,
  });

  try {
    assert.equal(engine.isAvailable(), true);
    const models = await engine.listModels({ force: true });
    assert.equal(models.length, 2);
    assert.equal(models[0].id, "claude/claude-opus-5-6");
    assert.equal(models[0].isDefault, true);

    const limits = await engine.getRateLimits({ force: true });
    assert.equal(limits.ok, true);
    assert.equal(limits.providers[0].windows.length, 2);

    const deltas = [];
    let stepsSeen = [];
    const subEvents = [];
    let usageSeen = null;
    let threadSeen = "";
    const workspaceEnv = { cwd: tmpDir, mounts: [], extraBindDirs: [], unsandboxed: true, mcpUser: [] };
    const session = { key: "v3:claude:1001:abc1", owner: "1001", engine: "claude", model: "claude/claude-opus-5-6", thinkingLevel: "high", readOnly: false };

    const res1 = await engine.runTurn({
      session,
      text: "Привет",
      workspaceEnv,
      onThreadReady: (i) => { threadSeen = i.engineThreadId; },
      onDelta: (t) => deltas.push(t),
      onSteps: (s) => { stepsSeen = s; },
      onSubagentEvent: (e) => subEvents.push(e),
      onTokenUsage: (u) => { usageSeen = u; },
    });

    assert.equal(res1.status, "complete");
    assert.equal(res1.text, "Привет, мир!");
    assert.equal(threadSeen, "sess-cld-001");
    assert.equal(stepsSeen.length, 2);
    assert.equal(stepsSeen[0].status, "in_progress");
    assert.equal(stepsSeen[1].status, "done");
    assert.equal(res1.execs.length, 1);
    assert.equal(res1.execs[0].command, "echo ok");
    assert.equal(res1.diffs.length, 1);
    assert.equal(res1.diffs[0].added, 1);
    assert.equal(res1.diffs[0].removed, 1);
    assert.ok(subEvents.some((e) => e.subagent?.status === "running"));
    assert.ok(subEvents.some((e) => e.subagent?.status === "done"));
    assert.equal(usageSeen?.contextUsed, 5500);
    assert.equal(usageSeen?.contextLimit, 200000);

    // AskUserQuestion flow
    let asked = null;
    const askTurnPromise = engine.runTurn({
      session: { ...session, engineThreadId: "sess-cld-001" },
      text: "ASK_ME",
      workspaceEnv,
      onQuestion: (q) => {
        if (q) {
          asked = q;
          setTimeout(() => {
            engine.answerQuestion(session.key, {
              action: "accept",
              answers: [{ selected: ["JSON"] }],
            });
          }, 20);
        }
      },
    });
    const askRes = await askTurnPromise;
    assert.ok(asked);
    assert.equal(asked.questions[0].question, "Какой формат?");
    assert.equal(askRes.status, "complete");
    assert.equal(askRes.text, "Выбрано: JSON");

    // Read-only permission denial
    const roRes = await engine.runTurn({
      session: { ...session, key: "v3:claude:1001:ro1", readOnly: true },
      text: "READONLY_TEST",
      workspaceEnv,
    });
    assert.equal(roRes.status, "complete");
    assert.equal(roRes.text, "perm=deny");

    // Compaction
    const compRes = await engine.runTurn({
      session: { ...session, engineThreadId: "sess-cld-001" },
      text: "/compact",
      compact: true,
      workspaceEnv,
    });
    assert.equal(compRes.status, "complete");

    // Abort turn
    const abortSession = { ...session, key: "v3:claude:1001:ab1" };
    const abortPromise = engine.runTurn({
      session: abortSession,
      text: "HOLD_FOR_ABORT",
      workspaceEnv,
      onDelta: (t) => {
        if (t.includes("working")) {
          engine.abortTurn(abortSession.key);
        }
      },
    });
    const abortRes = await abortPromise;
    assert.equal(abortRes.status, "aborted");
  } finally {
    engine.shutdownAll();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("db migration upgrades legacy CHECK(engine IN ('codex','agy')) tables to allow claude with intact FKs", () => {
  const tmpDir = makeTempDir("amadeus-claude-mig-");
  const dbPath = path.join(tmpDir, "amadeus.sqlite");
  try {
    // Create an old DB with legacy CHECK constraints (without 'claude')
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      PRAGMA foreign_keys = ON;
      CREATE TABLE sessions (
        session_key TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        engine TEXT NOT NULL CHECK (engine IN ('codex', 'agy')),
        title TEXT NOT NULL,
        model TEXT NOT NULL DEFAULT '',
        thinking_level TEXT NOT NULL DEFAULT 'medium',
        project_id TEXT NOT NULL DEFAULT '',
        pinned INTEGER NOT NULL DEFAULT 0,
        auto_approve INTEGER NOT NULL DEFAULT 0,
        read_only INTEGER NOT NULL DEFAULT 0,
        unread INTEGER NOT NULL DEFAULT 0,
        forked_from TEXT,
        workspace_json TEXT NOT NULL DEFAULT '{"mode":"none"}',
        mcps_json TEXT NOT NULL DEFAULT '[]',
        engine_thread_id TEXT NOT NULL DEFAULT '',
        engine_cwd TEXT NOT NULL DEFAULT '',
        tg_thread_id INTEGER,
        tg_mirror_enabled INTEGER NOT NULL DEFAULT 0,
        context_used INTEGER NOT NULL DEFAULT 0,
        context_limit INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE messages (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        entry_id TEXT NOT NULL UNIQUE,
        session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
        owner TEXT NOT NULL,
        role TEXT NOT NULL,
        kind TEXT NOT NULL DEFAULT 'message',
        status TEXT NOT NULL DEFAULT 'complete',
        text TEXT NOT NULL DEFAULT '',
        tools_json TEXT NOT NULL DEFAULT '[]',
        execs_json TEXT NOT NULL DEFAULT '[]',
        diffs_json TEXT NOT NULL DEFAULT '[]',
        files_json TEXT NOT NULL DEFAULT '[]',
        steps_json TEXT NOT NULL DEFAULT '[]',
        meta_json TEXT NOT NULL DEFAULT '{}',
        engine_turn_id TEXT NOT NULL DEFAULT '',
        prompt_context_json TEXT,
        created_at INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE usage_ledger (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        owner TEXT NOT NULL,
        session_key TEXT NOT NULL DEFAULT '',
        run_id TEXT NOT NULL UNIQUE,
        engine TEXT NOT NULL CHECK (engine IN ('codex', 'agy')),
        model TEXT NOT NULL DEFAULT '',
        thinking_level TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'web',
        status TEXT NOT NULL DEFAULT 'running',
        context_used INTEGER NOT NULL DEFAULT 0,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        tool_calls INTEGER NOT NULL DEFAULT 0,
        units REAL NOT NULL DEFAULT 0,
        created_at INTEGER NOT NULL,
        finished_at INTEGER NOT NULL DEFAULT 0
      ) STRICT;
      CREATE TABLE session_subagents (
        session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
        id TEXT NOT NULL,
        external_id TEXT NOT NULL DEFAULT '',
        parent_id TEXT NOT NULL DEFAULT '',
        engine TEXT NOT NULL CHECK (engine IN ('codex', 'agy')),
        role TEXT NOT NULL DEFAULT '',
        type_name TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'running',
        status_exact INTEGER NOT NULL DEFAULT 1,
        task_preview TEXT NOT NULL DEFAULT '',
        last_message TEXT NOT NULL DEFAULT '',
        started_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        ended_at INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (session_key, id)
      ) STRICT;
      INSERT INTO sessions (session_key, owner, engine, title, created_at, updated_at)
        VALUES ('v3:codex:1001:old1', '1001', 'codex', 'old chat', 1000, 1000);
      INSERT INTO messages (entry_id, session_key, owner, role, text, created_at)
        VALUES ('e1', 'v3:codex:1001:old1', '1001', 'user', 'hello', 1000);
      INSERT INTO usage_ledger (owner, session_key, run_id, engine, units, created_at)
        VALUES ('1001', 'v3:codex:1001:old1', 'r1', 'codex', 1.5, 1000);
      INSERT INTO session_subagents (session_key, id, engine, started_at, updated_at)
        VALUES ('v3:codex:1001:old1', 's1', 'codex', 1000, 1000);
    `);
    raw.close();

    const db = createAmadeusDb({ dbPath });
    try {
      const fkErrors = db.rawDb.prepare("PRAGMA foreign_key_check").all();
      assert.deepEqual(fkErrors, []);
      assert.equal(db.getSession("v3:codex:1001:old1", "1001")?.title, "old chat");
      assert.equal(db.listMessages("v3:codex:1001:old1").length, 1);

      const cld = db.createSession("1001", { engine: "claude", title: "claude chat", model: "claude/claude-opus-5-6" });
      assert.equal(cld.engine, "claude");
      assert.ok(cld.key.startsWith("v3:claude:1001:"));
      db.insertUsageLedger({ owner: "1001", sessionKey: cld.key, runId: "r-cld", engine: "claude", units: 2.0 });
      const sub = db.upsertSessionSubagent(cld.key, { id: "sub-cld-1", engine: "claude", role: "Explore", status: "running" });
      assert.equal(sub.engine, "claude");
      const stats = db.getOwnerUsageStats("1001");
      assert.equal(stats.claudeSessionsCount, 1);
    } finally {
      db.close();
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("claude engine access control (default-off on nd1) and API integration", async () => {
  const tmpDir = makeTempDir("amadeus-claude-srv-");
  const key = "k".repeat(40);
  const ownerAdmin = "1001";
  const ownerGuest = "2002";
  const mockEngine = (name, modelId) => ({
    name,
    isAvailable: () => true,
    listModels: async () => [{ id: modelId, shortId: modelId.split("/").pop(), name: modelId, provider: name, engine: name, thinkingOptions: ["low", "medium", "high"], isDefault: true }],
    getRateLimits: async () => ({ ok: true, updatedAt: Date.now(), providers: [{ provider: name, displayName: name, plan: "max", windows: [{ label: "5ч", usedPercent: 20, remainingPercent: 80, resetAt: Date.now() + 3600_000 }] }] }),
    runTurn: async () => ({ status: "complete", text: `reply from ${name}`, engineThreadId: `${name}-t1`, tools: [], execs: [], diffs: [] }),
    abortTurn: async () => false,
    answerQuestion: async () => ({ ok: false }),
    shutdownAll: () => {},
  });

  const userBase = path.join(tmpDir, "users");
  fs.mkdirSync(userBase, { recursive: true });
  const app = createChatApiServer({
    stateDir: tmpDir,
    dbPath: path.join(tmpDir, "amadeus.db"),
    adminMetaPath: path.join(tmpDir, "admin-meta.json"),
    vmOpts: { userBase },
    internalKey: key,
    baseOwner: ownerAdmin,
    initialAcl: {
      allowed: [ownerAdmin, ownerGuest],
      rights: { [ownerAdmin]: { admin: true, exec: true }, [ownerGuest]: { admin: false, exec: false } },
    },
    pilot: async () => ({ devices: [], bindings: [] }),
    codexEngine: mockEngine("codex", "openai/gpt-6.3-astra"),
    agyEngine: mockEngine("agy", "agy/gemini-4-neon"),
    claudeEngine: mockEngine("claude", "claude/claude-opus-5-6"),
    enableTelegramPoller: false,
  });

  await new Promise((res) => app.server.listen(0, "127.0.0.1", res));
  const { port } = app.server.address();
  const api = async (owner, urlPath, opts = {}) => {
    const r = await fetch(`http://127.0.0.1:${port}${urlPath}`, {
      ...opts,
      headers: {
        "x-amadeus-internal-key": key,
        "x-amadeus-owner": owner,
        ...(opts.body ? { "content-type": "application/json" } : {}),
      },
    });
    return { status: r.status, body: await r.json() };
  };

  try {
    // baseOwner has claude enabled; regular guest does not by default
    const meAdmin = await api(ownerAdmin, "/app/api/me");
    assert.equal(meAdmin.body.claudeEnabled, true);
    const meGuest = await api(ownerGuest, "/app/api/me");
    assert.equal(meGuest.body.claudeEnabled, false);

    // Guest cannot create claude session before grant
    const denied = await api(ownerGuest, "/app/api/sessions", {
      method: "POST",
      body: JSON.stringify({ engine: "claude", title: "nope" }),
    });
    assert.equal(denied.status, 403);

    // Grant claude to guest via node access panel
    app.nodes.access.panel(ownerAdmin, { action: "grant", id: "nd1", target: ownerGuest, engine: "claude", enabled: true });
    const meGuestAfter = await api(ownerGuest, "/app/api/me");
    assert.equal(meGuestAfter.body.claudeEnabled, true);

    // Models & limits include claude
    const modelsRes = await api(ownerGuest, "/app/api/models");
    assert.equal(modelsRes.body.claudeEnabled, true);
    assert.ok(modelsRes.body.models.some((m) => m.id === "claude/claude-opus-5-6"));

    const limRes = await api(ownerGuest, "/app/api/limits?source=claude");
    assert.equal(limRes.status, 200);
    assert.equal(limRes.body.claude.ok, true);

    // Guest can now create claude session
    const created = await api(ownerGuest, "/app/api/sessions", {
      method: "POST",
      body: JSON.stringify({ engine: "claude", title: "claude test", mirrorTelegram: false }),
    });
    assert.equal(created.status, 200);
    assert.equal(created.body.session.engine, "claude");
  } finally {
    app.shutdown();
    await new Promise((res) => app.server.close(res));
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
