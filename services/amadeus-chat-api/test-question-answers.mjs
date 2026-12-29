import assert from "node:assert/strict";
import fs from "node:fs";
import module from "node:module";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import { createAmadeusDb } from "./db.mjs";
import { createEventBus } from "./event-bus.mjs";
import { createChatOrchestrator, formatQuestionAnswerText } from "./chat-orchestrator.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const publicDir = path.join(__dirname, "public");
if (typeof module.registerHooks === "function") {
  module.registerHooks({
    resolve(specifier, context, nextResolve) {
      if (specifier.startsWith("/app/")) {
        const clean = specifier.slice("/app/".length).split("?")[0];
        return { url: pathToFileURL(path.join(publicDir, clean)).href, shortCircuit: true };
      }
      return nextResolve(specifier, context);
    },
  });
}
const { buildMessageItems } = await import("./public/modules/messages.js");

const OWNER = "332387588";

async function withTempDb(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-qa-"));
  const db = createAmadeusDb({ dbPath: path.join(dir, "amadeus.sqlite") });
  try {
    return await fn(db, dir);
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test("formatQuestionAnswerText formats single, multi-select, custom and multi-question answers", () => {
  assert.equal(
    formatQuestionAnswerText(
      [{ question: "Какую тему выбрать?", multiSelect: false, options: ["Тёмная — с контрастом", "Светлая"], optionValues: ["dark", "light"] }],
      [{ selected: "dark", otherChecked: false, otherText: "" }]
    ),
    "Какую тему выбрать?\n— Тёмная — с контрастом"
  );

  assert.equal(
    formatQuestionAnswerText(
      [{ question: "Свой вариант?", multiSelect: false, options: ["Да"], optionValues: ["yes"] }],
      [{ selected: "", otherChecked: true, otherText: "  позже  " }]
    ),
    "Свой вариант?\n— позже"
  );

  assert.equal(
    formatQuestionAnswerText(
      [
        { question: "Формат", multiSelect: false, options: ["JSON", "YAML"], optionValues: ["json", "yaml"] },
        { question: "Фичи", multiSelect: true, options: ["Поиск", "Кэш"], optionValues: ["search", "cache"] },
      ],
      [
        { selected: "json", otherChecked: false, otherText: "" },
        { selected: ["search", "cache"], otherChecked: true, otherText: "логи" },
      ]
    ),
    "1. Формат\n— JSON\n\n2. Фичи\n— Поиск, Кэш, логи"
  );
});

test("db.insertMessageBeforeStreaming preserves chronological seq, placeholder fields, FTS, rewind and fork", async () => {
  await withTempDb((db) => {
    const sess = db.createSession(OWNER, { engine: "codex", title: "QA order test" });
    const u1 = db.appendMessage({
      sessionKey: sess.key,
      owner: OWNER,
      role: "user",
      text: "Сделай форму",
    });
    const streaming = db.appendMessage({
      sessionKey: sess.key,
      owner: OWNER,
      role: "assistant",
      text: "",
      status: "streaming",
    });
    db.updateMessage(streaming.entryId, {
      promptContext: { tag: "ctx1" },
      steps: [{ title: "уточнить детали", status: "in_progress" }],
    });

    const qa = db.insertMessageBeforeStreaming(streaming.entryId, {
      sessionKey: sess.key,
      owner: OWNER,
      role: "user",
      kind: "question_answer",
      text: "Какой стиль?\n— Минимализм",
      origin: { source: "web", kind: "question_answer" },
    });
    assert.ok(qa?.entryId);
    assert.equal(qa.num, 2);

    // Complete the streaming placeholder using the same entryId
    db.updateMessage(streaming.entryId, {
      text: "Готово, применил минимализм.",
      engineTurnId: "turn_codex_1",
      status: "complete",
    });

    const msgs = db.listMessages(sess.key, { includeStreaming: false });
    assert.deepEqual(
      msgs.map((m) => [m.role, m.kind, m.text]),
      [
        ["user", "chat", "Сделай форму"],
        ["user", "question_answer", "Какой стиль?\n— Минимализм"],
        ["assistant", "chat", "Готово, применил минимализм."],
      ]
    );
    assert.ok(msgs[1].seq < msgs[2].seq, "answer message must precede completed assistant reply");
    assert.deepEqual(db.getPromptContext(sess.key), { tag: "ctx1" });
    assert.deepEqual(msgs[2].steps, [{ title: "уточнить детали", status: "in_progress" }]);
    assert.equal(db.getSession(sess.key, OWNER).lastTurnStatus, "complete");

    // FTS stays consistent after moving the streaming row
    const foundAnswer = db.searchDialogs(OWNER, "Минимализм");
    assert.ok(foundAnswer.contentMatches.some((m) => m.entryId === qa.entryId));
    const foundReply = db.searchDialogs(OWNER, "применил");
    assert.ok(foundReply.contentMatches.some((m) => m.entryId === streaming.entryId));

    // Forking on assistant reply keeps all 3 messages and engine_turn_id
    const forked = db.createSession(OWNER, { engine: "codex", title: "Forked" });
    const copied = db.copyMessagesForFork(sess.key, forked.key, OWNER, streaming.entryId);
    assert.equal(copied.copiedCount, 3);
    assert.equal(copied.lastTurnId, "turn_codex_1");
    assert.equal(db.listMessages(forked.key).length, 3);

    // Rewinding on the real turn-starting user message removes all 3 messages cleanly
    const rewound = db.rewindMessagesFromEntry(sess.key, u1.entryId);
    assert.equal(rewound.editorText, "Сделай форму");
    assert.equal(rewound.beforeTurnId, "turn_codex_1");
    assert.equal(rewound.removedEntryIds.length, 3);
    assert.equal(db.listMessages(sess.key).length, 0);
  });
});

test("chatOrchestrator.answerQuestion persists visual user answer without interrupting turn", async () => {
  await withTempDb(async (db, dir) => {
    const eventBus = createEventBus();
    const events = [];
    const origBroadcast = eventBus.broadcast.bind(eventBus);
    eventBus.broadcast = (owner, event, data) => {
      events.push({ owner, event, data });
      return origBroadcast(owner, event, data);
    };

    let releaseAnswer = null;
    let pendingOnQuestion = null;
    const mockCodexEngine = {
      isAvailable: () => true,
      async runTurn({ onQuestion }) {
        pendingOnQuestion = onQuestion;
        onQuestion({
          id: "q_1",
          isElicitation: true,
          questions: [
            {
              key: "mode",
              question: "Режим запуска?",
              multiSelect: false,
              options: ["Быстрый", "Полный"],
              optionValues: ["fast", "full"],
            },
          ],
        });
        const answered = await new Promise((resolve) => {
          releaseAnswer = resolve;
        });
        return {
          status: "complete",
          text: `Выбран режим: ${answered}`,
          engineTurnId: "turn_1",
          tools: ["ask_question"],
          execs: [],
          diffs: [],
          generatedPaths: [],
        };
      },
      async answerQuestion(_key, payload) {
        if (!releaseAnswer) return { ok: false, mode: "fallback" };
        pendingOnQuestion?.(null);
        const resolve = releaseAnswer;
        releaseAnswer = null;
        resolve(payload.action === "accept" ? payload.answers?.[0]?.selected || "" : "cancelled");
        return { ok: true, mode: "rpc" };
      },
      async abortTurn() {
        return true;
      },
    };

    const orchestrator = createChatOrchestrator({
      db,
      codexEngine: mockCodexEngine,
      agyEngine: mockCodexEngine,
      eventBus,
      telegramBridge: {
        startTurnFeedback: () => null,
        mirrorMessageAsync: async () => {},
        deleteRewoundMessages: async () => {},
        renameTopicIfLinked: async () => {},
      },
      mediaStore: { getForOwner: () => null, registerFile: () => null },
      storageArtifacts: null,
      pcWorkspaceProxy: null,
      adminService: { isAdmin: () => true, isApproved: () => true, canUseVm: () => true },
      userBase: dir,
    });

    const sess = db.createSession(OWNER, { engine: "codex", title: "Orchestrator QA" });
    const started = orchestrator.startTurn({
      sessionKey: sess.key,
      owner: OWNER,
      text: "Запусти задачу",
    });

    // Wait briefly for mock engine to emit onQuestion
    for (let i = 0; i < 20 && !orchestrator.getActiveRun(sess.key)?.pendingQuestion; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    assert.ok(orchestrator.getActiveRun(sess.key)?.pendingQuestion);

    const ansRes = await orchestrator.answerQuestion(sess.key, OWNER, {
      questionId: "q_1",
      answers: [{ selected: "full", otherChecked: false, otherText: "" }],
      action: "accept",
    });
    assert.equal(ansRes.ok, true);
    assert.equal(ansRes.mode, "rpc");
    assert.equal(ansRes.message?.role, "user");
    assert.equal(ansRes.message?.kind, "question_answer");
    assert.equal(ansRes.message?.text, "Режим запуска?\n— Полный");

    // Verify SSE event broadcast for live panes
    const qaEvt = events.find((e) => e.event === "chat" && e.data?.state === "question_answer");
    assert.ok(qaEvt, "question_answer SSE event must be broadcast");
    assert.equal(qaEvt.data.message.entryId, ansRes.message.entryId);

    // Wait for the original turn to finish uninterrupted
    const savedAssistant = await started.completionPromise;
    assert.equal(savedAssistant.text, "Выбран режим: full");

    const history = db.listMessages(sess.key);
    assert.deepEqual(
      history.map((m) => [m.role, m.kind, m.text]),
      [
        ["user", "chat", "Запусти задачу"],
        ["user", "question_answer", "Режим запуска?\n— Полный"],
        ["assistant", "chat", "Выбран режим: full"],
      ]
    );

    // Direct rewind/fork on question_answer is rejected with 400
    await assert.rejects(
      () => orchestrator.rewindSession(sess.key, OWNER, { entryId: ansRes.message.entryId }),
      (err) => err?.status === 400
    );
    await assert.rejects(
      () => orchestrator.forkSession(sess.key, OWNER, { entryId: ansRes.message.entryId }),
      (err) => err?.status === 400
    );

    // Fallback mode (no active pending question) does not create duplicate messages
    const fbRes = await orchestrator.answerQuestion(sess.key, OWNER, {
      questionId: "q_stale",
      answers: [{ selected: "fast", otherChecked: false, otherText: "" }],
      action: "accept",
    });
    assert.equal(fbRes.mode, "fallback");
    assert.equal(fbRes.message, undefined);
    assert.equal(db.listMessages(sess.key).length, 3);

    // Cancel action does not create a visual user answer message
    const started2 = orchestrator.startTurn({
      sessionKey: sess.key,
      owner: OWNER,
      text: "Вторая задача",
    });
    for (let i = 0; i < 20 && !orchestrator.getActiveRun(sess.key)?.pendingQuestion; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const cancelRes = await orchestrator.answerQuestion(sess.key, OWNER, {
      questionId: "q_1",
      answers: [],
      action: "cancel",
    });
    assert.equal(cancelRes.ok, true);
    assert.equal(cancelRes.mode, "rpc");
    assert.equal(cancelRes.message, undefined);
    await started2.completionPromise;
    const history2 = db.listMessages(sess.key);
    assert.equal(history2.length, 5);
    assert.equal(history2.filter((m) => m.kind === "question_answer").length, 1);
  });
});

test("buildMessageItems renders question_answer as user without fork/rewind and keeps assistant anchors on turn user", () => {
  const forkCalls = [];
  const rewindCalls = [];
  const state = {
    activeKey: "v3:codex:332387588:qa1",
    loadingHistory: false,
    loadingSessions: false,
    messages: [
      { entryId: "u1", num: 1, role: "user", kind: "chat", text: "Привет", timestamp: 1000 },
      { entryId: "qa1", num: 2, role: "user", kind: "question_answer", text: "Вопрос?\n— Ответ", timestamp: 1500 },
      { entryId: "a1", num: 3, role: "assistant", kind: "chat", text: "Принято", timestamp: 2000 },
    ],
    queuedTurns: [],
    streamingRunId: null,
    streamingText: "",
    streamingStatus: "",
    streamingSteps: [],
    activeTools: [],
    animFrame: 0,
    me: { owner: OWNER, username: "testuser" },
    snapshotMode: false,
    messageBodyExpansion: new Map(),
  };

  const built = buildMessageItems(
    {
      state,
      draw: () => {},
      showNotice: () => {},
      getNative: () => null,
      activeSession: () => ({
        key: state.activeKey,
        source: "codex",
        capabilities: { fork: true, rewind: true },
        workspace: { mode: "none" },
      }),
      isSelfChatActive: () => false,
      getQueueForSession: () => [],
      openForkModal: (id) => forkCalls.push(id),
      performTimeLeap: (id) => rewindCalls.push(id),
      forwardMessageToSelfChat: () => {},
      copyMessageRefLink: () => {},
      speechPlayer: { key: null, start: () => {} },
    },
    80,
    30
  );

  const qaMenu = built.items.find((it) => it.id === "mact-1");
  assert.ok(qaMenu, "question_answer should have action menu");
  assert.equal(qaMenu.options.some((o) => o.text === "дивергенция"), false);
  assert.equal(qaMenu.options.some((o) => o.text === "изменить прошлое"), false);
  assert.equal(qaMenu.options.some((o) => o.text === "копировать текст"), true);

  const assistantMenu = built.items.find((it) => it.id === "mact-2");
  assert.ok(assistantMenu, "assistant reply should have action menu");
  assistantMenu.options.find((o) => o.text === "дивергенция").onActivate();
  assistantMenu.options.find((o) => o.text === "изменить прошлое").onActivate();
  assert.deepEqual(forkCalls, ["u1"]);
  assert.deepEqual(rewindCalls, ["u1"]);
});

test("buildMessageItems renders wait boxes for pendingQuestion and pendingMcpRequest and same-frame answered boxes", () => {
  const makeCtx = (state) => ({
    state,
    draw: () => {},
    showNotice: () => {},
    getNative: () => null,
    activeSession: () => ({
      key: state.activeKey,
      source: "codex",
      capabilities: { fork: true, rewind: true },
      workspace: { mode: "none" },
    }),
    isSelfChatActive: () => false,
    getQueueForSession: () => [],
    openForkModal: () => {},
    performTimeLeap: () => {},
    forwardMessageToSelfChat: () => {},
    copyMessageRefLink: () => {},
    speechPlayer: { key: null, start: () => {} },
  });

  // 1. Pending question WITH preamble: preamble finishes without live spinner, wait box spins below
  const qState = {
    activeKey: "v3:codex:332387588:qa_wait",
    loadingHistory: false,
    loadingSessions: false,
    messages: [{ entryId: "u1", num: 1, role: "user", kind: "chat", text: "Настрой тему", timestamp: 1000 }],
    queuedTurns: [],
    pendingWaits: [],
    pendingQuestion: { id: "q1", questions: [{ question: "Какая тема?" }] },
    pendingMcpRequest: null,
    streamingRunId: "run_1",
    streamingText: "Уточню один момент:",
    streamingStatus: "инструмент: ask_question",
    streamingSteps: [],
    activeTools: ["ask_question"],
    animFrame: 2,
    me: { owner: OWNER, username: "testuser" },
    snapshotMode: false,
    messageBodyExpansion: new Map(),
  };
  const builtQ = buildMessageItems(makeCtx(qState), 80, 30);
  assert.ok(builtQ.items.some((it) => it.id?.startsWith("wait-") && String(it.text || "").startsWith("╭─") && String(it.text || "").endsWith("─╮") && String(it.text || "").includes(" вопрос ")));
  assert.ok(builtQ.items.some((it) => it.text === "ожидание ответа"));
  assert.ok(builtQ.items.some((it) => it._liveMeta?.kind === "waitSpin"));
  assert.equal(builtQ.items.some((it) => it.id?.startsWith("mlst-")), false, "Preamble bubble must end cleanly without live status spinner");

  // 2. Pending MCP WITHOUT preamble: no empty assistant bubble, wait box shows MCP name
  const mcpState = {
    ...qState,
    pendingQuestion: null,
    pendingMcpRequest: { name: "browser", label: "плагин browser" },
    streamingText: "",
    streamingStatus: "инструмент: request_mcp",
  };
  const builtMcp = buildMessageItems(makeCtx(mcpState), 80, 30);
  assert.equal(builtMcp.items.some((it) => String(it.text || "").includes("@kurisu")), false, "Empty streaming bubble must be hidden while waiting on MCP");
  assert.ok(builtMcp.items.some((it) => it.id?.startsWith("wait-") && String(it.text || "").startsWith("╭─") && String(it.text || "").endsWith("─╮") && String(it.text || "").includes(" доступ к мсп ")));
  assert.ok(builtMcp.items.some((it) => it.text === "ожидание ответа · browser"));

  // 3. Answered question_answer and mcp_decision render in the same centered full-frame system card style
  const doneState = {
    ...qState,
    pendingQuestion: null,
    pendingMcpRequest: null,
    streamingRunId: null,
    streamingText: "",
    messages: [
      { entryId: "u1", num: 1, role: "user", kind: "chat", text: "Настрой тему", timestamp: 1000 },
      { entryId: "qa1", num: 2, role: "user", kind: "question_answer", text: "Какая тема?\n— Тёмная", timestamp: 1500 },
      { entryId: "mcp1", num: 3, role: "user", kind: "mcp_decision", text: "browser · разрешено", timestamp: 1600 },
      { entryId: "a1", num: 4, role: "assistant", kind: "chat", text: "Готово", timestamp: 2000 },
    ],
  };
  const builtDone = buildMessageItems(makeCtx(doneState), 80, 30);
  const qaHeader = builtDone.items.find((it) => it.id === "mh-1");
  const mcpHeader = builtDone.items.find((it) => it.id === "mh-2");
  assert.ok(qaHeader && qaHeader.x > 1 && qaHeader.text.startsWith("╭─") && qaHeader.text.endsWith("─╮") && qaHeader.text.includes(" вопрос "));
  assert.ok(mcpHeader && mcpHeader.x > 1 && mcpHeader.text.startsWith("╭─") && mcpHeader.text.endsWith("─╮") && mcpHeader.text.includes(" доступ к мсп "));
  const qaMenuBtn = builtDone.items.find((it) => it.id === "mact-1");
  const qaBotL = builtDone.items.find((it) => it.id === "mf-1-l");
  const qaBotR = builtDone.items.find((it) => it.id === "mf-1-r");
  assert.ok(qaMenuBtn && qaBotL && qaBotR && qaMenuBtn.y === qaBotL.y && qaMenuBtn.y === qaBotR.y);
});

test("chatOrchestrator commits preamble before question_answer without duplication and persists mcp_decision", async () => {
  await withTempDb(async (db, dir) => {
    const eventBus = createEventBus();
    let releaseAnswer = null;
    let emitDelta = null;
    let emitQuestion = null;
    const mockEngine = {
      isAvailable: () => true,
      async runTurn({ onDelta, onQuestion }) {
        emitDelta = onDelta;
        emitQuestion = onQuestion;
        onDelta("Уточню один момент:");
        onQuestion({
          id: "q_pre",
          isElicitation: true,
          questions: [{ key: "k", question: "Формат?", multiSelect: false, options: ["JSON"], optionValues: ["json"] }],
        });
        await new Promise((resolve) => { releaseAnswer = resolve; });
        onDelta("Уточню один момент:\n\nСделал в JSON.");
        return {
          status: "complete",
          text: "Уточню один момент:\n\nСделал в JSON.",
          engineTurnId: "turn_pre_1",
          tools: [],
          execs: [],
          diffs: [],
          generatedPaths: [],
        };
      },
      async answerQuestion() {
        emitQuestion?.(null);
        releaseAnswer?.();
        return { ok: true, mode: "rpc" };
      },
      async abortTurn() { return true; },
    };

    const orchestrator = createChatOrchestrator({
      db,
      codexEngine: mockEngine,
      agyEngine: mockEngine,
      eventBus,
      telegramBridge: {
        startTurnFeedback: () => null,
        mirrorMessageAsync: async () => {},
        deleteRewoundMessages: async () => {},
        renameTopicIfLinked: async () => {},
      },
      mediaStore: { getForOwner: () => null, registerFile: () => null },
      storageArtifacts: null,
      pcWorkspaceProxy: null,
      adminService: { isAdmin: () => true, isApproved: () => true, canUseVm: () => true },
      userBase: dir,
    });

    const sess = db.createSession(OWNER, { engine: "codex", title: "Preamble + MCP" });
    const started = orchestrator.startTurn({ sessionKey: sess.key, owner: OWNER, text: "Сделай экспорт" });
    for (let i = 0; i < 20 && !orchestrator.getActiveRun(sess.key)?.pendingQuestion; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }

    const mcpMsg = orchestrator.recordMcpDecision(sess.key, OWNER, { name: "browser", decision: "once" });
    assert.equal(mcpMsg?.kind, "mcp_decision");
    assert.equal(mcpMsg?.text, "browser · разрешено");

    const ansRes = await orchestrator.answerQuestion(sess.key, OWNER, {
      questionId: "q_pre",
      answers: [{ selected: "json", otherChecked: false, otherText: "" }],
      action: "accept",
    });
    assert.equal(ansRes.ok, true);
    await started.completionPromise;

    const history = db.listMessages(sess.key);
    assert.deepEqual(
      history.map((m) => [m.role, m.kind, m.text]),
      [
        ["user", "chat", "Сделай экспорт"],
        ["assistant", "chat", "Уточню один момент:"],
        ["user", "mcp_decision", "browser · разрешено"],
        ["user", "question_answer", "Формат?\n— JSON"],
        ["assistant", "chat", "Сделал в JSON."],
      ]
    );

    await assert.rejects(
      () => orchestrator.rewindSession(sess.key, OWNER, { entryId: mcpMsg.entryId }),
      (err) => err?.status === 400
    );
  });
});
