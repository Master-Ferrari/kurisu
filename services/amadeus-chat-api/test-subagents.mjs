import assert from "node:assert/strict";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it } from "node:test";

import { extractAgySubagentEventsFromUpdate } from "./agy-engine.mjs";
import {
  extractCodexSubagentEventsFromItem,
  extractCodexSubagentFromThread,
  mapCodexThreadStatus,
  mapCollabAgentStatus,
} from "./codex-engine.mjs";
import { createAmadeusDb } from "./db.mjs";
import { buildSubagentsModal, formatSubagentsBarRuns } from "./public/modules/subagents-modal.js";
import { createChatApiServer } from "./server.mjs";

function makeTempDir(prefix = "amadeus-subagents-test-") {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

describe("Codex subagent protocol parsers", () => {
  it("extracts subagent metadata from thread/started notification without parentheses in role", () => {
    const sub = extractCodexSubagentFromThread({
      id: "thr_child_1",
      parentThreadId: "thr_root_1",
      agentNickname: "Atlas",
      agentRole: "worker",
      model: "gpt-6.2-astra",
      reasoningEffort: "high",
      status: { type: "active", activeFlags: [] },
      createdAt: 1796777000,
      preview: "Implement flight movement inertia",
      source: {
        subAgent: {
          thread_spawn: {
            parent_thread_id: "thr_root_1",
            depth: 1,
            agent_path: "/root/atlas",
            agent_nickname: "Atlas",
            agent_role: "worker",
          },
        },
      },
    });
    assert.ok(sub);
    assert.equal(sub.id, "thr_child_1");
    assert.equal(sub.parentId, "thr_root_1");
    assert.equal(sub.role, "Atlas");
    assert.equal(sub.typeName, "worker");
    assert.equal(sub.model, "gpt-6.2-astra · high");
    assert.equal(sub.status, "running");
    assert.equal(sub.statusExact, true);
    assert.ok(!sub.role.includes("(") && !sub.role.includes(")"));
    assert.equal(sub.startedAt, 1796777000 * 1000);
  });

  it("ignores top-level non-subagent threads", () => {
    const res = extractCodexSubagentFromThread({
      id: "thr_root_1",
      parentThreadId: null,
      source: "appServer",
      status: { type: "active", activeFlags: [] },
    });
    assert.equal(res, null);
  });

  it("extracts parallel subagent updates from collabAgentToolCall and subAgentActivity", () => {
    const events = extractCodexSubagentEventsFromItem(
      {
        type: "collabAgentToolCall",
        id: "call_1",
        tool: "wait",
        status: "completed",
        senderThreadId: "thr_root",
        receiverThreadIds: ["thr_a", "thr_b", "thr_c"],
        prompt: "run checks",
        model: "gpt-6.2-astra",
        reasoningEffort: "medium",
        agentsStates: {
          thr_a: { status: "running", message: "building tests" },
          thr_b: { status: "completed", message: "all 42 tests passed" },
          thr_c: { status: "errored", message: "compile error" },
        },
      },
      "thr_root"
    );
    assert.equal(events.length, 3);
    const byId = Object.fromEntries(events.map((e) => [e.subagent.id, e.subagent]));
    assert.equal(byId.thr_a.status, "running");
    assert.equal(byId.thr_a.lastMessage, "building tests");
    assert.equal(byId.thr_b.status, "done");
    assert.equal(byId.thr_b.lastMessage, "all 42 tests passed");
    assert.equal(byId.thr_c.status, "errored");

    const actEvts = extractCodexSubagentEventsFromItem(
      {
        type: "subAgentActivity",
        id: "act_1",
        kind: "completed",
        agentThreadId: "thr_a",
        agentPath: "/root/physics_worker",
        model: "gpt-6.2-astra",
        reasoningEffort: "high",
      },
      "thr_root"
    );
    assert.equal(actEvts.length, 1);
    assert.equal(actEvts[0].subagent.id, "thr_a");
    assert.equal(actEvts[0].subagent.status, "done");
    assert.equal(actEvts[0].subagent.role, "physics_worker");
  });

  it("maps Codex thread and collab statuses accurately", () => {
    assert.equal(mapCodexThreadStatus({ type: "active" }), "running");
    assert.equal(mapCodexThreadStatus({ type: "idle" }), "done");
    assert.equal(mapCodexThreadStatus({ type: "systemError" }), "errored");
    assert.equal(mapCodexThreadStatus({ type: "notLoaded" }), "stopped");
    assert.equal(mapCollabAgentStatus("pendingInit"), "running");
    assert.equal(mapCollabAgentStatus("shutdown"), "stopped");
    assert.equal(mapCollabAgentStatus("interrupted"), "stopped");
  });
});

describe("AGY ACP subagent protocol parser", () => {
  it("tracks parallel invoke_subagent calls with deduplication and inherit model resolution", () => {
    const seenCalls = new Set();
    const ctx = { model: "agy/gemini-4-neon", thinkingLevel: "high", seenCalls };

    const ev1 = extractAgySubagentEventsFromUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_sub_1",
        name: "invoke_subagent",
        status: "in_progress",
        args: {
          TypeName: "godot-worker",
          Role: "Locomotion Worker",
          Model: "inherit",
          Prompt: "Implement sprint and air inertia",
        },
      },
      ctx
    );
    assert.equal(ev1.length, 1);
    assert.equal(ev1[0].action, "upsert");
    assert.equal(ev1[0].subagent.id, "call_sub_1");
    assert.equal(ev1[0].subagent.role, "Locomotion Worker");
    assert.equal(ev1[0].subagent.typeName, "godot-worker");
    assert.equal(ev1[0].subagent.model, "gemini-4-neon · high");
    assert.equal(ev1[0].subagent.status, "running");
    assert.equal(ev1[0].subagent.statusExact, false);

    // Duplicate tool_call_update without rawOutput should not re-emit
    const ev1Dup = extractAgySubagentEventsFromUpdate(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_sub_1",
        name: "invoke_subagent",
        status: "completed",
        args: { TypeName: "godot-worker", Role: "Locomotion Worker", Model: "inherit" },
      },
      ctx
    );
    assert.equal(ev1Dup.length, 0);

    // Explicit model + forward-compatible rawOutput conversationId
    const ev2 = extractAgySubagentEventsFromUpdate(
      {
        sessionUpdate: "tool_call_update",
        toolCallId: "call_sub_2",
        name: "invoke_subagent",
        status: "completed",
        args: { TypeName: "research", Role: "Diff Reviewer", Model: "flash_lite", Prompt: "Review diff" },
      },
      { ...ctx, outStr: '{"conversationId":"98959bce-f021-40da-a827-01b32682e756"}' }
    );
    assert.equal(ev2.length, 1);
    assert.equal(ev2[0].subagent.model, "flash_lite");
    assert.equal(ev2[0].subagent.externalId, "98959bce-f021-40da-a827-01b32682e756");

    // manage_subagents kill_all / kill / send_message
    const killOne = extractAgySubagentEventsFromUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_kill_1",
        name: "manage_subagents",
        args: { Action: "kill", ConversationIds: ["98959bce-f021-40da-a827-01b32682e756"] },
      },
      ctx
    );
    assert.deepEqual(killOne, [
      { action: "kill_ids", engine: "agy", ids: ["98959bce-f021-40da-a827-01b32682e756"] },
    ]);

    const killAll = extractAgySubagentEventsFromUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_kill_all",
        name: "manage_subagents",
        args: { Action: "kill_all" },
      },
      ctx
    );
    assert.deepEqual(killAll, [{ action: "settle_all", engine: "agy", status: "stopped" }]);

    const msgEvt = extractAgySubagentEventsFromUpdate(
      {
        sessionUpdate: "tool_call",
        toolCallId: "call_msg_1",
        name: "send_message",
        args: { Recipient: "98959bce-f021-40da-a827-01b32682e756", Message: "fix edge case" },
      },
      ctx
    );
    assert.deepEqual(msgEvt, [
      {
        action: "send_message",
        engine: "agy",
        recipient: "98959bce-f021-40da-a827-01b32682e756",
        message: "fix edge case",
      },
    ]);
  });
});

describe("SQLite session_subagents storage & crash recovery", () => {
  it("persists, summarizes, orders, settles, cascades on delete, and recovers stale runs on restart", () => {
    const dir = makeTempDir();
    const dbPath = path.join(dir, "amadeus.db");
    let db = createAmadeusDb({ dbPath });
    try {
      const sess = db.createSession("332387588", { engine: "agy", title: "subagents test" });

      db.upsertSessionSubagent(sess.key, {
        id: "sub_1",
        engine: "agy",
        role: "Worker 1",
        typeName: "worker",
        model: "gemini-4-neon · high",
        status: "running",
        statusExact: false,
        taskPreview: "task one",
        startedAt: 1000,
      });
      db.upsertSessionSubagent(sess.key, {
        id: "sub_2",
        engine: "agy",
        role: "Worker 2",
        status: "done",
        startedAt: 2000,
        endedAt: 3000,
      });
      db.upsertSessionSubagent(sess.key, {
        id: "sub_3",
        engine: "agy",
        role: "Worker 3",
        status: "running",
        startedAt: 3000,
      });

      const list = db.listSessionSubagents(sess.key);
      assert.equal(list.length, 3);
      // Running first (newest first), then done
      assert.deepEqual(
        list.map((x) => x.id),
        ["sub_3", "sub_1", "sub_2"]
      );
      assert.deepEqual(db.getSessionSubagentSummary(sess.key), { active: 2, total: 3 });

      const ownerMap = db.getSubagentSummariesForOwner("332387588");
      assert.deepEqual(ownerMap.get(sess.key), { active: 2, total: 3 });

      // Partial update preserves role & taskPreview
      const updated = db.upsertSessionSubagent(sess.key, { id: "sub_1", status: "done", now: 5000 });
      assert.equal(updated.role, "Worker 1");
      assert.equal(updated.taskPreview, "task one");
      assert.equal(updated.status, "done");
      assert.equal(updated.endedAt, 5000);

      // Re-opening DB simulates service restart -> remaining running subagents become stopped
      db.close();
      db = createAmadeusDb({ dbPath });
      assert.deepEqual(db.getSessionSubagentSummary(sess.key), { active: 0, total: 3 });
      const afterRestart = db.listSessionSubagents(sess.key);
      assert.equal(afterRestart.find((x) => x.id === "sub_3")?.status, "stopped");

      // Cascade delete on session delete
      db.deleteSession(sess.key, "332387588");
      assert.equal(db.listSessionSubagents(sess.key).length, 0);
    } finally {
      db.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("End-to-end HTTP API & SSE subagents lifecycle", () => {
  it("streams AGY and Codex subagents over SSE and serves summary + list endpoints", async () => {
    const dir = makeTempDir();
    let releaseAgyTurn;
    const agyTurnGate = new Promise((r) => {
      releaseAgyTurn = r;
    });
    const agyModels = [
      { id: "agy/gemini-4-neon", shortId: "agy:neon", name: "Neon", provider: "agy", engine: "agy", thinkingOptions: ["high"] },
    ];
    const codexModels = [
      { id: "openai/gpt-6.2-astra", shortId: "astra", name: "Astra", provider: "openai", engine: "codex", thinkingOptions: ["high"] },
    ];

    const fakeAgyEngine = {
      name: "agy",
      isAvailable: () => true,
      listModels: async () => agyModels,
      getRateLimits: async () => ({ ok: true, items: [] }),
      async runTurn({ onSubagentEvent }) {
        onSubagentEvent?.({
          action: "upsert",
          subagent: { id: "a1", engine: "agy", role: "Worker A", typeName: "worker", model: "gemini-4-neon · high", status: "running", statusExact: false, taskPreview: "slice A" },
        });
        onSubagentEvent?.({
          action: "upsert",
          subagent: { id: "a2", engine: "agy", role: "Worker B", typeName: "worker", model: "gemini-4-neon · high", status: "running", statusExact: false, taskPreview: "slice B" },
        });
        onSubagentEvent?.({
          action: "upsert",
          subagent: { id: "a3", engine: "agy", role: "Reviewer", typeName: "reviewer", model: "gemini-4-neon · high", status: "running", statusExact: false, taskPreview: "review" },
        });
        await agyTurnGate;
        return { status: "complete", text: "all done", engineThreadId: "agy_thr_1", tools: ["invoke_subagent"], execs: [], diffs: [], generatedPaths: [] };
      },
      abortTurn: async () => false,
      answerQuestion: async () => ({ ok: false }),
      readContextUsage: async () => null,
      shutdownAll: async () => {},
    };

    const fakeCodexEngine = {
      name: "codex",
      isAvailable: () => true,
      listModels: async () => codexModels,
      getRateLimits: async () => ({ ok: true, items: [] }),
      async runTurn({ onThreadReady, onSubagentEvent }) {
        onThreadReady?.({ engineThreadId: "cdx_root_1", engineCwd: "/repo" });
        onSubagentEvent?.({
          action: "upsert",
          subagent: { id: "cdx_sub_1", externalId: "cdx_sub_1", parentId: "cdx_root_1", engine: "codex", role: "Scout", typeName: "explorer", model: "gpt-6.2-astra · high", status: "running", statusExact: true, taskPreview: "scan repo" },
        });
        onSubagentEvent?.({
          action: "upsert",
          subagent: { id: "cdx_sub_1", externalId: "cdx_sub_1", parentId: "cdx_root_1", engine: "codex", status: "done", statusExact: true, lastMessage: "found 3 files" },
        });
        return { status: "complete", text: "codex done", engineThreadId: "cdx_root_1", tools: [], execs: [], diffs: [], generatedPaths: [] };
      },
      abortTurn: async () => false,
      answerQuestion: async () => ({ ok: false }),
      readContextUsage: async () => null,
      shutdownAll: async () => {},
    };

    const INTERNAL_KEY = "k".repeat(48);
    const owner = "332387588";
    const adminMetaPath = path.join(dir, "admin-users.json");
    fs.writeFileSync(adminMetaPath, JSON.stringify({ [owner]: { agy: true } }));
    const srv = createChatApiServer({
      openclawConfig: {
        agents: { defaults: { model: { primary: "openai/gpt-6.2-astra" }, thinkingDefault: "medium" } },
        bindings: [
          { type: "route", agentId: "admin", match: { channel: "telegram", accountId: "default", peer: { kind: "direct", id: owner } } },
        ],
        commands: { allowFrom: { telegram: [owner] } },
        channels: { telegram: { allowFrom: [owner], accounts: { default: { botToken: "123:TEST", allowFrom: [owner] } } } },
      },
      dbPath: path.join(dir, "amadeus.db"),
      adminMetaPath,
      adminTokensPath: path.join(dir, "admin-tokens.json"),
      loginCodesPath: path.join(dir, "login-codes.json"),
      accessRequestsPath: path.join(dir, "access-requests.json"),
      selfChatPath: path.join(dir, "self-chat.json"),
      projectsPath: path.join(dir, "projects.json"),
      artifactsPath: path.join(dir, "artifacts.json"),
      internalKey: INTERNAL_KEY,
      vmOpts: { userBase: path.join(dir, "user-repos") },
      codexEngine: fakeCodexEngine,
      agyEngine: fakeAgyEngine,
      enableTelegramPoller: false,
      pilot: async () => ({ devices: [], bindings: [] }),
    });

    await new Promise((r) => srv.server.listen(0, "127.0.0.1", r));
    const port = srv.server.address().port;
    const base = `http://127.0.0.1:${port}`;
    const headers = {
      "x-amadeus-internal-key": INTERNAL_KEY,
      "x-amadeus-owner": owner,
      "content-type": "application/json",
    };

    const sseEvents = [];
    let unsub = () => {};
    try {
      const fakeReq = { headers: {}, on() {} };
      const fakeRes = {
        writeHead() {},
        on() {},
        write(frame) {
          const m = String(frame || "").match(/event:\s*subagents\ndata:\s*(.+)/);
          if (m) {
            try {
              sseEvents.push(JSON.parse(m[1]));
            } catch {}
          }
        },
      };
      unsub = srv.eventBus.attachClient(owner, fakeReq, fakeRes);
      // 1. Create AGY dialog and start turn with 3 parallel subagents
      const createRes = await fetch(`${base}/app/api/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ engine: "agy", title: "agy parallel" }),
      });
      assert.equal(createRes.status, 200);
      const agySess = (await createRes.json()).session;
      assert.deepEqual(agySess.subagents, { active: 0, total: 0 });

      const sendRes = await fetch(`${base}/app/api/sessions/send`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sessionKey: agySess.key, message: "run 3 workers" }),
      });
      assert.equal(sendRes.status, 200);

      // Wait briefly for the 3 subagents to register
      for (let i = 0; i < 40; i++) {
        if (sseEvents.some((e) => e.sessionKey === agySess.key && e.active === 3)) break;
        await new Promise((r) => setTimeout(r, 20));
      }

      // Mid-turn checks: 3 active, 3 total
      const listRes = await fetch(`${base}/app/api/sessions/subagents?key=${encodeURIComponent(agySess.key)}`, { headers });
      assert.equal(listRes.status, 200);
      const listJson = await listRes.json();
      assert.equal(listJson.active, 3);
      assert.equal(listJson.total, 3);
      assert.equal(listJson.items.length, 3);

      const sessionsRes = await fetch(`${base}/app/api/sessions`, { headers });
      const sessionsJson = await sessionsRes.json();
      const foundAgy = sessionsJson.sessions.find((s) => s.key === agySess.key);
      assert.deepEqual(foundAgy.subagents, { active: 3, total: 3 });

      // Release AGY turn -> Variant A settles all 3 running subagents to done
      releaseAgyTurn();
      for (let i = 0; i < 50; i++) {
        if (sseEvents.some((e) => e.sessionKey === agySess.key && e.active === 0 && e.total === 3)) break;
        await new Promise((r) => setTimeout(r, 20));
      }

      const histRes = await fetch(`${base}/app/api/sessions/history?key=${encodeURIComponent(agySess.key)}`, { headers });
      const histJson = await histRes.json();
      assert.equal(histJson.subagents.active, 0);
      assert.equal(histJson.subagents.total, 3);
      assert.ok(histJson.subagents.items.every((x) => x.status === "done"));

      // 2. Codex dialog with exact status transitions + out-of-turn status change
      const cdxCreate = await fetch(`${base}/app/api/sessions`, {
        method: "POST",
        headers,
        body: JSON.stringify({ engine: "codex", title: "codex exact" }),
      });
      const cdxSess = (await cdxCreate.json()).session;
      await fetch(`${base}/app/api/sessions/send`, {
        method: "POST",
        headers,
        body: JSON.stringify({ sessionKey: cdxSess.key, message: "inspect repo" }),
      });
      for (let i = 0; i < 50; i++) {
        const sub = srv.db.listSessionSubagents(cdxSess.key);
        if (sub.length === 1 && sub[0].status === "done") break;
        await new Promise((r) => setTimeout(r, 20));
      }
      const cdxList = await (await fetch(`${base}/app/api/sessions/subagents?key=${encodeURIComponent(cdxSess.key)}`, { headers })).json();
      assert.equal(cdxList.active, 0);
      assert.equal(cdxList.total, 1);
      assert.equal(cdxList.items[0].role, "Scout");
      assert.equal(cdxList.items[0].lastMessage, "found 3 files");
      assert.equal(cdxList.items[0].statusExact, true);

      // Out-of-turn child thread reactivation via handleEngineSubagentEvent
      srv.chatOrchestrator.handleEngineSubagentEvent({
        owner,
        parentThreadId: "cdx_root_1",
        threadId: "cdx_sub_1",
        action: "upsert",
        subagent: { id: "cdx_sub_1", externalId: "cdx_sub_1", engine: "codex", status: "running", statusExact: true },
      });
      assert.deepEqual(srv.db.getSessionSubagentSummary(cdxSess.key), { active: 1, total: 1 });
    } finally {
      releaseAgyTurn?.();
      unsub();
      srv.server.closeAllConnections?.();
      await new Promise((r) => srv.server.close(r));
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("Framemono subagents modal UI", () => {
  it("builds valid framemono overlay for list, active filter, and detail views", () => {
    let draws = 0;
    const notices = [];
    const sessionKey = "v3:codex:332387588:demo";
    const modal = { kind: "subagents", sessionKey, sessionTitle: "мувмент в полёте", loading: false, error: "" };
    const state = {
      cols: 120,
      rows: 40,
      modal,
      subagentsBySession: {
        [sessionKey]: {
          active: 1,
          total: 2,
          loaded: true,
          items: [
            {
              id: "sub_run",
              externalId: "01a25910-run",
              engine: "agy",
              role: "Locomotion Worker",
              typeName: "godot-worker",
              model: "gemini-4-neon · high",
              status: "running",
              statusExact: false,
              taskPreview: "Implement air inertia and shift sprint",
              lastMessage: "",
              startedAt: Date.now() - 45_000,
              updatedAt: Date.now(),
              endedAt: 0,
            },
            {
              id: "sub_done",
              externalId: "01a25910-done",
              engine: "codex",
              role: "sock",
              typeName: "",
              model: "gpt-6.2-astra · high",
              status: "done",
              statusExact: true,
              taskPreview: "Check movement tests",
              lastMessage: "All 42 tests passed",
              startedAt: Date.now() - 120_000,
              updatedAt: Date.now() - 60_000,
              endedAt: Date.now() - 60_000,
            },
          ],
        },
      },
    };
    const ctx = {
      state,
      draw: () => { draws++; },
      showNotice: (msg) => notices.push(msg),
    };
    const closeBtn = (id, w) => ({ id, type: "button", x: w - 5, y: 0, text: "[X]", onActivate: () => { state.modal = null; } });

    // 1. List view overlay contract
    const listOverlay = buildSubagentsModal(ctx, modal, closeBtn);
    assert.ok(listOverlay);
    assert.equal(listOverlay.type, "overlay");
    assert.equal(listOverlay.id, "modal-overlay");
    assert.equal(typeof listOverlay.onDismiss, "function");

    const scroll = listOverlay.items.find((it) => it.id === "sub-scroll");
    assert.ok(scroll && scroll.type === "scroll");
    assert.ok(scroll.items.some((it) => it.id === "sub-btn-0" && it.type === "button"));
    assert.ok(scroll.items.some((it) => it.id === "sub-btn-1" && it.type === "button"));
    assert.ok(scroll.items.some((it) => it.id === "sub-agy-note-0"));

    // No stray parentheses in static text items
    for (const it of [...listOverlay.items, ...scroll.items]) {
      if (it.type === "text") {
        assert.ok(!String(it.text).includes("(") && !String(it.text).includes(")"), `unexpected parens in: ${it.text}`);
      }
    }

    // 2. Toggle active-only filter
    const filterBtn = listOverlay.items.find((it) => it.id === "sub-filter-active");
    assert.ok(filterBtn);
    filterBtn.onActivate();
    assert.equal(modal.onlyActive, true);
    const filteredOverlay = buildSubagentsModal(ctx, modal, closeBtn);
    const filteredScroll = filteredOverlay.items.find((it) => it.id === "sub-scroll");
    assert.equal(filteredScroll.items.filter((it) => it.id.startsWith("sub-btn-")).length, 1);

    // 3. Click row -> detail view
    filteredScroll.items.find((it) => it.id === "sub-btn-0").onActivate();
    assert.equal(modal.selectedId, "sub_run");
    const detailOverlay = buildSubagentsModal(ctx, modal, closeBtn);
    assert.equal(detailOverlay.type, "overlay");
    assert.equal(detailOverlay.id, "modal-overlay");
    const backBtn = detailOverlay.items.find((it) => it.id === "sub-det-back");
    assert.ok(backBtn && backBtn.text === "[← к списку]");
    const cpIdBtn = detailOverlay.items.find((it) => it.id === "sub-det-cp-id");
    assert.ok(cpIdBtn);
    cpIdBtn.onActivate();
    assert.equal(notices.at(-1), "id субагента скопирован");

    // 4. Back to list & dismiss
    backBtn.onActivate();
    assert.equal(modal.selectedId, null);
    detailOverlay.onDismiss();
    assert.equal(state.modal, null);
    assert.ok(draws >= 4);
  });

  it("formats native subagents bar with engine label and active/inactive counters", () => {
    const joinRuns = (runs) => runs.map((r) => r.text).join("");

    const agyFull = formatSubagentsBarRuns({
      engine: "agy",
      active: 0,
      total: 1,
      availWidth: 90,
      listWidth: 8,
    });
    assert.equal(joinRuns(agyFull), "нативные субагенты antigravity | активны:0 · неактивны:1");

    const codexFull = formatSubagentsBarRuns({
      engine: "codex",
      active: 2,
      total: 5,
      availWidth: 90,
      listWidth: 8,
    });
    assert.equal(joinRuns(codexFull), "нативные субагенты codex | активны:2 · неактивны:3");
    assert.notEqual(
      codexFull.find((r) => r.text === "2")?.color,
      agyFull.find((r) => r.text === "0")?.color
    );

    const med = formatSubagentsBarRuns({
      engine: "agy",
      active: 1,
      total: 3,
      availWidth: 58,
      listWidth: 8,
    });
    assert.equal(joinRuns(med), "субагенты antigravity | активны:1 · неактивны:2");

    const compact = formatSubagentsBarRuns({
      engine: "agy",
      active: 1,
      total: 3,
      availWidth: 46,
      listWidth: 8,
    });
    assert.equal(joinRuns(compact), "субагенты | активны:1 · неактивны:2");

    const narrow = formatSubagentsBarRuns({
      engine: "agy",
      active: 1,
      total: 3,
      availWidth: 34,
      listWidth: 8,
    });
    assert.equal(joinRuns(narrow), "суб | акт:1 · неакт:2");

    const tiny = formatSubagentsBarRuns({
      engine: "agy",
      active: 1,
      total: 3,
      availWidth: 20,
      listWidth: 8,
    });
    assert.equal(joinRuns(tiny), "суб 1·2");
  });
});
