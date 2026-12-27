import assert from "node:assert/strict";
import { once } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test } from "node:test";
import { createChatApiServer } from "./server.mjs";
import { registerHooks } from "node:module";
import { paneComposer } from "./public/modules/composer-header.js";

function installAppResolveHook(t) {
  const hook = registerHooks({
    resolve(spec, ctx, next) {
      if (spec.startsWith("/app/")) {
        return next(new URL("./public/" + spec.slice(5), import.meta.url).href, ctx);
      }
      return next(spec, ctx);
    },
  });
  t.after(() => hook.deregister());
}

test("dialog transfer endpoint, deferred history injection on first message, multi-hop chain, draft/MCP carry-over, and Telegram button", { timeout: 20000 }, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "transfer-dialog-"));
  const owner = "123456";
  const internalKey = "k".repeat(48);
  const tgCalls = [];
  let nextTopicId = 500;

  const enginePrompts = [];
  const makeMockEngine = (name, models) => ({
    name,
    isAvailable: () => true,
    listModels: async () => models,
    getRateLimits: async () => ({ ok: true, items: [], providers: [] }),
    abortTurn: async () => false,
    answerQuestion: async () => false,
    readContextUsage: async () => ({ contextUsed: 1200, contextLimit: 128000 }),
    async runTurn({ session, text, onThreadReady, onDelta }) {
      enginePrompts.push({ engine: name, sessionKey: session.key, text });
      const tid = session.engineThreadId || `thr_${name}_${enginePrompts.length}`;
      onThreadReady?.({ engineThreadId: tid, engineCwd: root });
      const reply = `Ответ ${name} (#${enginePrompts.length})`;
      onDelta?.(reply);
      return {
        status: "complete",
        text: reply,
        engineThreadId: tid,
        tools: [],
        execs: [],
        diffs: [],
        generatedPaths: [],
      };
    },
  });

  const codexEngine = makeMockEngine("codex", [
    { id: "gpt-5.4", shortId: "gpt-5.4", thinkingOptions: ["low", "medium", "high", "xhigh"] },
  ]);
  const agyEngine = makeMockEngine("agy", [
    { id: "agy/gemini-4-carbon", shortId: "gemini-4-carbon", thinkingOptions: ["low", "medium", "high"] },
  ]);

  fs.writeFileSync(
    path.join(root, "meta.json"),
    JSON.stringify({ [owner]: { username: "@tester", agy: true, codex: true } })
  );

  const app = createChatApiServer({
    baseOwner: owner,
    internalKey,
    openclawDir: root,
    dbPath: path.join(root, "core.db"),
    adminMetaPath: path.join(root, "meta.json"),
    userBase: root,
    vmOpts: { userBase: root },
    enableTelegramPoller: false,
    openclawConfig: {
      channels: {
        telegram: {
          allowFrom: [owner],
          accounts: { default: { botToken: "fixture-token", allowFrom: [owner] } },
        },
      },
      commands: { allowFrom: { telegram: [owner] } },
      bindings: [{ type: "route", agentId: "admin", match: { channel: "telegram", accountId: "default", peer: { kind: "direct", id: owner } } }],
    },
    fetchImpl: async (url, init) => {
      const method = String(url).split("/").pop();
      const body = init?.body ? JSON.parse(init.body) : {};
      tgCalls.push({ method, body });
      if (method === "createForumTopic") {
        const tid = ++nextTopicId;
        return Response.json({ ok: true, result: { message_thread_id: tid, name: body.name } });
      }
      if (method === "sendMessage") {
        return Response.json({ ok: true, result: { message_id: 1000 + tgCalls.length } });
      }
      return Response.json({ ok: true, result: true });
    },
    codexEngine,
    agyEngine,
  });

  app.server.listen(0, "127.0.0.1");
  await once(app.server, "listening");
  const baseUrl = `http://127.0.0.1:${app.server.address().port}`;

  t.after(() => {
    app.shutdown();
    app.server.closeAllConnections();
    app.server.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  const apiCall = async (pathname, body = null, expectedStatus = 200) => {
    const res = await fetch(baseUrl + pathname, {
      method: body ? "POST" : "GET",
      headers: {
        "x-amadeus-internal-key": internalKey,
        "x-amadeus-owner": owner,
        ...(body ? { "content-type": "application/json" } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const data = await res.json();
    assert.equal(res.status, expectedStatus, JSON.stringify(data));
    return data;
  };

  // 1. Create an old session on an offline/retired node ("nd9") with conversation history, MCPs, permissions, and unsent draft + attachment
  const projRes = await apiCall("/app/api/projects", { name: "amadeus-dev" });
  const projectId = projRes.project.id;

  const ownerUploadDir = path.join(root, owner, "uploads");
  fs.mkdirSync(ownerUploadDir, { recursive: true });
  const sampleFile = path.join(ownerUploadDir, "note.txt");
  fs.writeFileSync(sampleFile, "draft attachment content");
  const regMedia = app.db ? null : null;

  const oldSess = app.db.createSession(owner, {
    nodeId: "nd9",
    engine: "codex",
    title: "старый чат на nd9",
    model: "gpt-5.4",
    thinkingLevel: "high",
    projectId,
    mcps: [
      { builtin: true, name: "plugins", deviceLabel: "Amadeus" },
      { bindingId: "pc1", deviceLabel: "MyPC", name: "cinema4d" },
    ],
    autoApprove: true,
    readOnly: false,
    readIntroWords: false,
    tgThreadId: 321,
    tgMirrorEnabled: true,
  });
  app.db.appendMessage({
    sessionKey: oldSess.key,
    owner,
    role: "user",
    text: "Привет, запомни кодовое слово ШТЕЙН.",
    status: "complete",
  });
  app.db.appendMessage({
    sessionKey: oldSess.key,
    owner,
    role: "assistant",
    text: "Приняла, кодовое слово ШТЕЙН зафиксировано.",
    status: "complete",
  });

  await apiCall("/app/api/sessions/draft", {
    sessionKey: oldSess.key,
    draftText: "неотправленный черновик со старой ноды",
    draftAttachments: [{ relPath: "uploads/note.txt", name: "note.txt", mime: "text/plain", size: 24 }],
  });

  // 2. Transfer dialog to online nd1 + agy + gemini-4-carbon + high
  const trRes = await apiCall("/app/api/sessions/transfer", {
    sourceKey: oldSess.key,
    nodeId: "nd1",
    engine: "agy",
    model: "agy/gemini-4-carbon",
    thinkingLevel: "high",
  });
  assert.equal(trRes.ok, true);
  const movedSess = trRes.session;
  assert.equal(movedSess.nodeId, "nd1");
  assert.equal(movedSess.engine, "agy");
  assert.equal(movedSess.model, "agy/gemini-4-carbon");
  assert.equal(movedSess.thinkingLevel, "high");
  assert.equal(movedSess.projectId, projectId);
  assert.equal(movedSess.autoApprove, true);
  assert.equal(movedSess.readOnly, false);
  assert.equal(movedSess.transferredFrom, oldSess.key);
  assert.equal(Array.isArray(movedSess.mcps) && movedSess.mcps.length, 2);
  assert.equal(movedSess.mcps[0].name, "plugins");
  assert.equal(movedSess.mcps[1].name, "cinema4d");

  // Unsent draft text & attachments moved to new session and cleared from offline source session
  assert.equal(trRes.draftText, "неотправленный черновик со старой ноды");
  assert.equal(trRes.draftAttachments.length, 1);
  assert.equal(trRes.draftAttachments[0].name, "note.txt");
  assert.equal(app.db.getDraftState(owner, oldSess.key).text, "");
  assert.equal(app.db.getDraftState(owner, movedSess.key).text, "неотправленный черновик со старой ноды");

  // No LLM turn executed yet! Only the technical transfer message exists in history
  assert.equal(enginePrompts.length, 0);
  const histBefore = await apiCall(`/app/api/sessions/history?key=${encodeURIComponent(movedSess.key)}`);
  assert.equal(histBefore.messages.length, 1);
  assert.equal(histBefore.messages[0].role, "system");
  assert.equal(histBefore.messages[0].kind, "transfer");
  assert.match(histBefore.messages[0].text, /история подключится с первым сообщением/);

  // 3. First user message triggers history injection BEFORE user message; user message in DB remains clean
  await apiCall("/app/api/sessions/send", {
    sessionKey: movedSess.key,
    message: "напомни кодовое слово?",
  });
  for (let i = 0; i < 40 && app.chatOrchestrator.getActiveRun(movedSess.key); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(enginePrompts.length, 1);
  assert.match(enginePrompts[0].text, /ШТЕЙН/);
  assert.match(enginePrompts[0].text, /Продолжай общение естественно от лица ассистента/);
  assert.ok(
    enginePrompts[0].text.indexOf("ШТЕЙН") < enginePrompts[0].text.indexOf("напомни кодовое слово?"),
    "history must be inserted before the first user message"
  );

  const histAfter1 = await apiCall(`/app/api/sessions/history?key=${encodeURIComponent(movedSess.key)}`);
  const sysNotice = histAfter1.messages.find((m) => m.role === "system" && m.kind === "transfer");
  assert.match(sysNotice.text, /передано сообщений: 2/);
  const firstUserBubble = histAfter1.messages.find((m) => m.role === "user");
  assert.equal(firstUserBubble.text, "напомни кодовое слово?");
  assert.equal(firstUserBubble.num, 1, "technical transfer message must not shift user message numbering");

  // 4. Second message in same session does NOT re-inject transferred history
  await apiCall("/app/api/sessions/send", {
    sessionKey: movedSess.key,
    message: "второй ход без повтора истории",
  });
  for (let i = 0; i < 40 && app.chatOrchestrator.getActiveRun(movedSess.key); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(enginePrompts.length, 2);
  assert.doesNotMatch(enginePrompts[1].text, /<transferred_dialog_history/);

  // 5. Multi-hop transfer (oldSess -> movedSess -> thirdSess) carries combined history (4 messages total)
  const trHop2 = await apiCall("/app/api/sessions/transfer", {
    sourceKey: movedSess.key,
    nodeId: "nd1",
    engine: "codex",
    model: "gpt-5.4",
    thinkingLevel: "medium",
  });
  await apiCall("/app/api/sessions/send", {
    sessionKey: trHop2.session.key,
    message: "третий чат в цепочке",
  });
  for (let i = 0; i < 40 && app.chatOrchestrator.getActiveRun(trHop2.session.key); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(enginePrompts.length, 3);
  assert.match(enginePrompts[2].text, /ШТЕЙН/);
  assert.match(enginePrompts[2].text, /напомни кодовое слово\?/);

  // 6. Telegram unavailable node shows "переместить в новую" button and callback transfers into a new forum topic
  tgCalls.length = 0;
  await app.telegramPoller.processUpdate({
    update_id: 1,
    message: {
      message_id: 77,
      message_thread_id: 321,
      from: { id: Number(owner), is_bot: false, username: "tester" },
      chat: { id: Number(owner), type: "private" },
      text: "пишу в старый топик nd9",
    },
  });
  const warnMsg = tgCalls.find((c) => c.method === "sendMessage" && String(c.body.text || "").includes("⚠️"));
  assert.ok(warnMsg, "expected Telegram warning message for unavailable node");
  const mvBtn = warnMsg.body?.reply_markup?.inline_keyboard?.[0]?.[0];
  assert.equal(mvBtn?.text, "переместить в новую");
  assert.match(mvBtn?.callback_data || "", /^amadeus:mv:/);

  await app.telegramPoller.processUpdate({
    update_id: 2,
    callback_query: {
      id: "cb_1",
      from: { id: Number(owner), is_bot: false, username: "tester" },
      data: mvBtn.callback_data,
      message: {
        message_id: 1001,
        message_thread_id: 321,
        chat: { id: Number(owner), type: "private" },
      },
    },
  });
  const createdTopicCall = tgCalls.find((c) => c.method === "createForumTopic");
  assert.ok(createdTopicCall, "callback should create a new forum topic");
  const newTopicMsg = tgCalls.find(
    (c) => c.method === "sendMessage" && Number(c.body.message_thread_id) === nextTopicId
  );
  assert.ok(newTopicMsg);
  assert.match(newTopicMsg.body.text, /перенесён/);
});

test("UI modules expose (переместить?), (перенести диалог) modal with 4 pickers, and simple technical message rendering", async (t) => {
  installAppResolveHook(t);
  const { buildChatSettingsCardItems, buildModalOverlay } = await import("./public/modules/modals.js");
  const { buildMessageItems } = await import("./public/modules/messages.js");
  const pane = { rightView: "chat", activeKey: "v3:agy:1:abc" };
  const unavailHeader = paneComposer(pane, { key: "v3:agy:1:abc", nodeUnavailable: true }, false, false, false, [], true);
  assert.equal(unavailHeader.title, "нода недоступна");
  assert.equal(unavailHeader.transferable, true);

  const legHeader = paneComposer(pane, { key: "legacy:leg_1", legacy: true }, false, true, false, [], false);
  assert.equal(legHeader.title, "архив");
  assert.equal(legHeader.transferable, true);

  let openedTransferFor = null;
  const mockState = {
    cols: 88,
    rows: 36,
    activeKey: "v3:agy:1:abc",
    nodes: [{ id: "nd5", online: true, mine: true, engines: ["agy", "codex"] }],
    nodeModels: {
      nd5: [
        { id: "agy/gemini-4-carbon", shortId: "gemini-4-carbon", thinkingOptions: ["low", "medium", "high"] },
        { id: "gpt-5.4", shortId: "gpt-5.4", thinkingOptions: ["low", "medium", "high"] },
      ],
    },
    models: [],
    projects: [],
    me: { owner: "1", agyEnabled: true, codexEnabled: true, devices: [] },
    workspaces: [],
  };
  const card = buildChatSettingsCardItems(
    {
      state: mockState,
      frame: {},
      draw: () => {},
      activeSession: () => ({ key: "v3:agy:1:abc", title: "тест", engine: "agy", nodeId: "nd1" }),
      activeThinkingOptions: () => ["low", "medium", "high"],
      openTransferDialogModal: (s) => { openedTransferFor = s.key; },
    },
    { session: { key: "v3:agy:1:abc", title: "тест", engine: "agy", nodeId: "nd1" }, isModal: true }
  );
  const trBtn = card.items.find((it) => it.type === "button" && String(it.text || "").includes("перенести диалог"));
  assert.ok(trBtn, "chat settings context menu must contain (перенести диалог)");
  trBtn.onActivate();
  assert.equal(openedTransferFor, "v3:agy:1:abc");

  mockState.modal = {
    kind: "transfer-dialog",
    sourceKey: "v3:agy:1:abc",
    sourceTitle: "тест",
    nodeId: "nd5",
    engine: "agy",
    model: "agy/gemini-4-carbon",
    thinkingLevel: "high",
    busy: false,
  };
  const overlay = buildModalOverlay({
    state: mockState,
    frame: {},
    draw: () => {},
    performTransferDialog: async () => {},
  });
  assert.ok(overlay);
  for (const id of ["tr-node", "tr-engine", "tr-model", "tr-think", "tr-ok"]) {
    assert.ok(overlay.items.some((it) => it.id === id), `missing ${id} in transfer-dialog modal`);
  }

  const scroll = buildMessageItems(
    {
      state: {
        activeKey: "v3:agy:1:new",
        messages: [
          { entryId: "sys1", role: "system", kind: "transfer", text: "диалог перенесён из «тест» · передано сообщений: 2" },
          { entryId: "u1", role: "user", kind: "chat", text: "первое сообщение", num: 1 },
        ],
        queuedTurns: [],
        pendingWaits: [],
        expandedTools: {},
        expandedThinking: {},
        me: { owner: "1", username: "user" },
      },
      draw: () => {},
      getNative: () => null,
      isSelfChatActive: () => false,
      activeSession: () => ({ key: "v3:agy:1:new", capabilities: {} }),
      getQueueForSession: () => [],
    },
    72,
    24
  );
  assert.ok(scroll.items.some((it) => it.type === "text" && String(it.text || "").includes("диалог перенесён")));
});
