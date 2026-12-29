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
      if (text.includes("simulate-quota")) {
        return { status: "error", text: text.includes("partial") ? "часть ответа" : "",
          errorMessage: "Individual quota reached. Resets in 3h22m38s." };
      }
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

  // 2. In-place transfer of dialog to online nd1 + agy + gemini-4-carbon + high
  app.db.patchSession(oldSess.key, owner, {
    engineThreadId: "orig_thr_kv_1",
    engineCwd: "/tmp/orig",
    touchUpdatedAt: false,
  });
  const trRes = await apiCall("/app/api/sessions/transfer", {
    sourceKey: oldSess.key,
    nodeId: "nd1",
    engine: "agy",
    model: "agy/gemini-4-carbon",
    thinkingLevel: "high",
  });
  assert.equal(trRes.ok, true);
  assert.equal(trRes.inPlace, true);
  assert.equal(trRes.replaced, false);
  const firstNoticeId = trRes.transferMessage?.entryId;
  assert.ok(firstNoticeId, "first transfer must return notice entryId");

  // 2a. Consecutive transfer BEFORE any message replaces the SAME single system message in-place (preserving original origin)
  const trRes2 = await apiCall("/app/api/sessions/transfer", {
    sourceKey: oldSess.key,
    nodeId: "nd1",
    engine: "codex",
    model: "gpt-5.4",
    thinkingLevel: "medium",
  });
  assert.equal(trRes2.ok, true);
  assert.equal(trRes2.inPlace, true);
  assert.equal(trRes2.replaced, true);
  assert.equal(trRes2.transferMessage?.entryId, firstNoticeId, "consecutive transfer must update the same system message");
  assert.match(trRes2.transferMessage?.text || "", /переезд: nd9 · codex → nd1 · codex/);
  const histConsec = await apiCall(`/app/api/sessions/history?key=${encodeURIComponent(oldSess.key)}`);
  assert.equal(histConsec.messages.length, 3, "consecutive transfers must not append extra system messages");
  assert.equal(histConsec.messages[2].entryId, firstNoticeId);

  // 2b. Cancelling uncommitted transfer restores original route + KV-cache engineThreadId and deletes the system notice
  const cancelRes = await apiCall("/app/api/sessions/transfer/cancel", {
    sessionKey: oldSess.key,
  });
  assert.equal(cancelRes.ok, true);
  assert.equal(cancelRes.removedEntryId, firstNoticeId);
  assert.equal(cancelRes.session.nodeId, "nd9");
  assert.equal(cancelRes.session.engine, "codex");
  assert.equal(cancelRes.session.pendingTransfer, null);
  const restoredRaw = app.db.getSession(oldSess.key, owner);
  assert.equal(restoredRaw.engineThreadId, "orig_thr_kv_1", "cancel must restore original engineThreadId (KV-cache)");
  const histCancelled = await apiCall(`/app/api/sessions/history?key=${encodeURIComponent(oldSess.key)}`);
  assert.equal(histCancelled.messages.length, 2, "cancelled transfer notice must be removed");

  // 2c. Transfer again to nd1 + agy + gemini-4-carbon + high for the rest of the flow
  const trResFinal = await apiCall("/app/api/sessions/transfer", {
    sourceKey: oldSess.key,
    nodeId: "nd1",
    engine: "agy",
    model: "agy/gemini-4-carbon",
    thinkingLevel: "high",
  });
  assert.equal(trResFinal.ok, true);
  assert.equal(trResFinal.inPlace, true);
  const movedSess = trResFinal.session;
  assert.equal(movedSess.key, oldSess.key, "transfer must modify existing session in-place without creating a new dialog");
  assert.equal(app.db.listSessionsForOwner(owner).length, 1, "no duplicate dialog should be created");
  assert.equal(movedSess.nodeId, "nd1");
  assert.equal(movedSess.engine, "agy");
  assert.equal(movedSess.model, "agy/gemini-4-carbon");
  assert.equal(movedSess.thinkingLevel, "high");
  assert.equal(movedSess.projectId, projectId);
  assert.equal(movedSess.autoApprove, true);
  assert.equal(movedSess.readOnly, false);
  assert.equal(movedSess.tgThreadId, 321);
  assert.equal(Array.isArray(movedSess.mcps) && movedSess.mcps.length, 2);
  assert.equal(movedSess.mcps[0].name, "plugins");
  assert.equal(movedSess.mcps[1].name, "cinema4d");

  // Trigger still protects against raw/accidental route updates
  assert.throws(() => app.db.rawDb.exec("UPDATE sessions SET node_id = 'nd9'"), /immutable/);

  // Unsent draft text & attachments remain intact on the same session
  assert.equal(trResFinal.draftText, "неотправленный черновик со старой ноды");
  assert.equal(trResFinal.draftAttachments.length, 1);
  assert.equal(trResFinal.draftAttachments[0].name, "note.txt");
  assert.equal(app.db.getDraftState(owner, oldSess.key).text, "неотправленный черновик со старой ноды");

  // No LLM turn executed yet! Old messages stay intact and technical transfer notice appears after them
  assert.equal(enginePrompts.length, 0);
  const histBefore = await apiCall(`/app/api/sessions/history?key=${encodeURIComponent(oldSess.key)}`);
  assert.equal(histBefore.messages.length, 3);
  assert.equal(histBefore.messages[0].num, 1);
  assert.equal(histBefore.messages[1].num, 2);
  assert.equal(histBefore.messages[2].role, "system");
  assert.equal(histBefore.messages[2].kind, "transfer");
  assert.match(histBefore.messages[2].text, /переезд: nd9 · codex → nd1 · agy/);

  // 3. First user message triggers history injection BEFORE user message; numbering continues 2 -> 3 seamlessly
  await apiCall("/app/api/sessions/send", {
    sessionKey: oldSess.key,
    message: "напомни кодовое слово?",
  });
  for (let i = 0; i < 40 && app.chatOrchestrator.getActiveRun(oldSess.key); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(enginePrompts.length, 1);
  assert.equal(enginePrompts[0].engine, "agy");
  assert.match(enginePrompts[0].text, /ШТЕЙН/);
  assert.match(enginePrompts[0].text, /Продолжай общение естественно от лица ассистента/);
  assert.ok(
    enginePrompts[0].text.indexOf("ШТЕЙН") < enginePrompts[0].text.indexOf("напомни кодовое слово?"),
    "history must be inserted before the first user message"
  );

  const histAfter1 = await apiCall(`/app/api/sessions/history?key=${encodeURIComponent(oldSess.key)}`);
  const postTransferUser = histAfter1.messages.find((m) => m.role === "user" && m.text === "напомни кодовое слово?");
  assert.ok(postTransferUser);
  assert.equal(postTransferUser.num, 3, "numbering must continue seamlessly across transfer (2 -> 3)");

  // MCP read_chat / search_messages see a completely continuous 1..4 conversation with zero transfer artifacts
  const agentMsgs = app.db.getAgentMessagesForSession(oldSess.key);
  assert.deepEqual(agentMsgs.map((m) => m.num), [1, 2, 3, 4]);
  assert.ok(agentMsgs.every((m) => m.role === "user" || m.role === "assistant"));

  // Once a message was sent after transfer, cancelling the committed transfer must be rejected (409)
  const cancelAfterRes = await fetch(`${baseUrl}/app/api/sessions/transfer/cancel`, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "X-Amadeus-Internal-Key": internalKey,
      "X-Amadeus-Owner": owner,
    },
    body: JSON.stringify({ sessionKey: oldSess.key }),
  });
  assert.equal(cancelAfterRes.status, 409, "committed transfer must not be cancellable");

  // 4. Second message in same session does NOT re-inject transferred history
  await apiCall("/app/api/sessions/send", {
    sessionKey: oldSess.key,
    message: "второй ход без повтора истории",
  });
  for (let i = 0; i < 40 && app.chatOrchestrator.getActiveRun(oldSess.key); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(enginePrompts.length, 2);
  assert.doesNotMatch(enginePrompts[1].text, /<transferred_dialog_history/);

  // 5. Second in-place transfer on the SAME dialog (agy -> codex) carries full combined history 1..6
  const trHop2 = await apiCall("/app/api/sessions/transfer", {
    sourceKey: oldSess.key,
    nodeId: "nd1",
    engine: "codex",
    model: "gpt-5.4",
    thinkingLevel: "medium",
  });
  assert.equal(trHop2.inPlace, true);
  assert.equal(trHop2.session.key, oldSess.key);
  assert.equal(app.db.listSessionsForOwner(owner).length, 1);
  await apiCall("/app/api/sessions/send", {
    sessionKey: oldSess.key,
    message: "третий ход после второго переезда",
  });
  for (let i = 0; i < 40 && app.chatOrchestrator.getActiveRun(oldSess.key); i++) {
    await new Promise((r) => setTimeout(r, 25));
  }
  assert.equal(enginePrompts.length, 3);
  assert.equal(enginePrompts[2].engine, "codex");
  assert.match(enginePrompts[2].text, /ШТЕЙН/);
  assert.match(enginePrompts[2].text, /напомни кодовое слово\?/);
  assert.deepEqual(app.db.getAgentMessagesForSession(oldSess.key).map((m) => m.num), [1, 2, 3, 4, 5, 6, 7, 8]);

  for (const partial of [false, true]) {
    await apiCall("/app/api/sessions/send", {
      sessionKey: oldSess.key, message: partial ? "simulate-quota partial" : "simulate-quota",
    });
    for (let i = 0; i < 40 && app.chatOrchestrator.getActiveRun(oldSess.key); i++) {
      await new Promise((r) => setTimeout(r, 25));
    }
    const { messages } = await apiCall(`/app/api/sessions/history?key=${encodeURIComponent(oldSess.key)}`);
    assert.equal(messages.at(-1).role, "system");
    assert.equal(messages.at(-1).kind, "quota");
    assert.match(messages.at(-1).text, /3h22m38s/);
    assert.equal(messages.at(-2).role, partial ? "assistant" : "user");
    if (partial) assert.equal(messages.at(-2).text, "часть ответа");
    assert.ok(!app.db.getAgentMessagesForSession(oldSess.key).some(m => m.text.includes("Individual quota")));
  }

  // 6. Telegram unavailable node shows "переместить в новую" button and callback transfers the SAME session in-place
  const tgOfflineSess = app.db.createSession(owner, {
    nodeId: "nd9",
    engine: "codex",
    title: "чат в тг на nd9",
    model: "gpt-5.4",
    thinkingLevel: "medium",
    tgThreadId: 555,
    tgMirrorEnabled: true,
  });
  tgCalls.length = 0;
  await app.telegramPoller.processUpdate({
    update_id: 1,
    message: {
      message_id: 77,
      message_thread_id: 555,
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
        message_thread_id: 555,
        chat: { id: Number(owner), type: "private" },
      },
    },
  });
  const updatedTgSess = app.db.getSession(tgOfflineSess.key, owner);
  assert.equal(updatedTgSess.nodeId, "nd1");
  assert.equal(updatedTgSess.tgThreadId, 555, "Telegram session must keep the same topic in-place");
  assert.equal(tgCalls.filter((c) => c.method === "createForumTopic").length, 0, "must not create a duplicate topic");
  const editedWarn = tgCalls.find((c) => c.method === "editMessageText");
  assert.ok(editedWarn);
  assert.match(editedWarn.body.text, /переезд: nd9 · codex → nd1/);
});

test("UI modules expose (переместить?), (перенести диалог) modal with 4 pickers, and simple technical message rendering", async (t) => {
  installAppResolveHook(t);
  const { buildChatSettingsCardItems, buildModalOverlay } = await import("./public/modules/modals.js");
  const { buildMessageItems } = await import("./public/modules/messages.js");
  const pane = { rightView: "chat", activeKey: "v3:agy:1:abc" };
  const session = { key: pane.activeKey };
  let target;
  const quotaCtx = {
    state: { ...pane, messages: [{ entryId: "q", role: "system", kind: "quota", text: "Individual quota reached" }],
      queuedTurns: [], pendingWaits: [], expandedTools: {}, expandedThinking: {}, me: { owner: "1" } },
    draw: () => {}, getNative: () => null, isSelfChatActive: () => false,
    activeSession: () => session, getQueueForSession: () => [],
    openTransferDialogModal: s => { target = s; },
  };
  const renderQuota = () => buildMessageItems(quotaCtx, 32, 24).items;
  const quotaCard = renderQuota();
  const move = quotaCard.find(it => it.text === "[переехать]");
  assert.ok(move && quotaCard.some(it => it.y === move.y && it.text.startsWith("╰")));
  move.onActivate();
  assert.equal(target, session);
  quotaCtx.state.messages.push({ entryId: "u", role: "user", text: "дальше", num: 1 });
  assert.ok(!renderQuota().some(it => it.text === "[переехать]"));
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
  assert.equal(overlay.label, "параметры переезда");
  const trBox = overlay.items.find((it) => it.id === "tr-box");
  assert.equal(trBox?.title, "параметры переезда");
  assert.equal(trBox?.dividers, undefined);
  assert.equal(overlay.items.some((it) => it.id === "tr-src"), false);
  const trHint = overlay.items.find((it) => it.id === "tr-hint");
  const hints = overlay.items.filter((it) => it.id?.startsWith("tr-hint"));
  assert.equal(hints.length, 2);
  assert.equal(hints.map((it) => it.text).join(" "), "переносятся только сообщения, вложения и параметры чата");
  assert.equal(hints[1].y, trHint.y + 1);
  for (const id of ["tr-node", "tr-engine", "tr-model", "tr-think", "tr-ok"]) {
    assert.ok(overlay.items.some((it) => it.id === id), `missing ${id} in transfer-dialog modal`);
  }
  const trNode = overlay.items.find((it) => it.id === "tr-node");
  const trModel = overlay.items.find((it) => it.id === "tr-model");
  assert.equal(trNode.x, 2);
  assert.equal(trNode.y, 1);
  assert.equal(trModel.y, 2);
  assert.equal(trHint.y, 3);
  assert.equal(overlay.height, 6);

  const narrowOverlay = buildModalOverlay({
    state: { ...mockState, cols: 34, rows: 36 },
    frame: {},
    draw: () => {},
    performTransferDialog: async () => {},
  });
  const narrowHintText = narrowOverlay.items
    .filter((it) => String(it.id || "").startsWith("tr-hint"))
    .map((it) => it.text)
    .join(" ");
  assert.equal(narrowHintText, "переносятся только сообщения, вложения и параметры чата");

  // Committed transfer notice (followed by a user message) must NOT show (отмена) button
  const scrollCommitted = buildMessageItems(
    {
      state: {
        activeKey: "v3:agy:1:new",
        messages: [
          { entryId: "sys1", role: "system", kind: "transfer", text: "переезд: nd9 · codex → nd1 · agy" },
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
      activeSession: () => ({
        key: "v3:agy:1:new",
        capabilities: {},
        pendingTransfer: { fromNodeId: "nd9", fromEngine: "codex", noticeEntryId: "sys1" },
      }),
      getQueueForSession: () => [],
    },
    72,
    24
  );
  assert.ok(
    scrollCommitted.items.some(
      (it) => it.type === "text" && String(it.text || "").startsWith("╭─") && String(it.text || "").includes(" переезд ") && String(it.text || "").endsWith("─╮")
    ),
    "transfer notice must render centered full-frame header with переезд"
  );
  assert.ok(scrollCommitted.items.some((it) => it.type === "text" && String(it.text || "").includes("nd9 · codex → nd1 · agy")));
  assert.equal(
    scrollCommitted.items.some((it) => it.type === "button" && String(it.text || "").includes("отмена")),
    false,
    "non-last transfer notice must not show (отмена) button"
  );

  // Uncommitted transfer notice (last message + pendingTransfer) MUST show (отмена) button and invoke cancelTransferDialog
  let cancelledArgs = null;
  const scrollPending = buildMessageItems(
    {
      state: {
        activeKey: "v3:agy:1:new",
        messages: [
          { entryId: "u0", role: "user", kind: "chat", text: "старое сообщение", num: 1 },
          { entryId: "sys2", role: "system", kind: "transfer", text: "переезд: nd9 · codex → nd1 · agy" },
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
      activeSession: () => ({
        key: "v3:agy:1:new",
        capabilities: {},
        pendingTransfer: { fromNodeId: "nd9", fromEngine: "codex", noticeEntryId: "sys2" },
      }),
      getQueueForSession: () => [],
      cancelTransferDialog: (sk, eid) => { cancelledArgs = { sk, eid }; },
    },
    72,
    24
  );
  const cancelBtn = scrollPending.items.find((it) => it.type === "button" && it.text === "[отмена]");
  assert.ok(cancelBtn, "last uncommitted transfer notice must expose [отмена] button");
  const trBotL = scrollPending.items.find((it) => it.id === "compact-1-bot-l");
  const trBotR = scrollPending.items.find((it) => it.id === "compact-1-bot-r");
  assert.ok(trBotL && trBotR && cancelBtn.y === trBotL.y && cancelBtn.y === trBotR.y, "[отмена] button must sit inside bottom frame border");
  cancelBtn.onActivate();
  assert.deepEqual(cancelledArgs, { sk: "v3:agy:1:new", eid: "sys2" });
});
