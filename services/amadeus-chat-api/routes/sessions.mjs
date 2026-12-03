import crypto from "node:crypto";
import fsp from "node:fs/promises";
import path from "node:path";

import { isAgySessionKey } from "../agy-backend.mjs";
import { isSelfChatKey, isSelfChatKeyForOwner, selfChatKeyForOwner } from "../self-chat.mjs";
import { isSubagentSessionKey, readAgyBrainTranscript } from "../subagents.mjs";
import {
  isTelegramMirrorEnabled,
  markMirrorDesynced,
  recordMirroredMessage,
  resolveEffectiveTelegramTarget,
  sendSingleMessageToTelegram,
  snapshotTelegramBaseline,
  syncSessionToTelegram,
} from "../telegram-sync.mjs";
import {
  classifySession,
  formatHistoryMessages,
  isSessionOwnedBy,
  mintProjectSessionKey,
} from "../user-scope.mjs";
import { resolveVmPath } from "../vm-browser.mjs";
import { readJsonBody, sendJson, telegramCall } from "./helpers.mjs";

const VALID_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

export async function handleSessionRoutes({
  req,
  res,
  pathname,
  urlObj,
  owner,
  agentId,
  gateway,
  stateStore,
  adminService,
  agyBackend,
  selfChat,
  storageArtifacts,
  mediaStore,
  vmOpts,
  botToken,
  fetchImpl,
  activeRuns,
  pendingMirrors,
  pilotCache,
  broadcastToOwner,
  resolveTopicTitles,
  syncAgySessionArtifacts,
  subagentManager,
  projectsStore,
  openclawConfig = null,
}) {
  async function loadNormalizedSessionHistory(key) {
    if (isAgySessionKey(key)) {
      const agySess = agyBackend.getSession(key);
      if (!agySess || agySess.owner !== owner) return [];
      const sessMeta = stateStore.getSession(key);
      const workspace = sessMeta?.workspace || agySess.workspace || { mode: "none" };
      return agyBackend.getHistory(key, {
        resolveFile: (p, opts) => mediaStore.registerFile(owner, agentId, p, { ...opts, includeMissing: true }),
        workspace,
      });
    }
    const hist = await gateway.request("chat.history", { sessionKey: key, limit: 600 }).catch(() => null);
    const managedRecords = mediaStore.readSessionManagedRecords(key);
    const sessMeta = stateStore.getSession(key);
    const workspace = sessMeta?.workspace || { mode: "none" };
    return formatHistoryMessages(hist?.messages, {
      resolveFile: (p, opts) => mediaStore.registerFile(owner, agentId, p, { ...opts, includeMissing: true }),
      managedRecords,
      owner,
      workspace,
      userBase: vmOpts?.userBase,
    });
  }

  function sideChatMsgSig(m) {
    if (!m || typeof m !== "object") return "";
    return `${m.entryId || m.id || ""}|${Number(m.timestamp || 0)}|${String(m.text || "").length}`;
  }

  function formatParentMsgsForSideChat(msgs, maxTotalChars = 22000) {
    if (!Array.isArray(msgs) || !msgs.length) return "";
    const formatted = [];
    for (const m of msgs) {
      if (!m || (m.role !== "user" && m.role !== "assistant")) continue;
      const who = m.role === "user" ? "Пользователь" : "Ассистент";
      let body = String(m.text || "").trim();
      if (body.length > 2200) body = body.slice(0, 2200) + "\n…[обрезано]";
      const extras = [];
      if (Array.isArray(m.tools) && m.tools.length) extras.push(`инструменты: ${m.tools.slice(0, 10).join(", ")}`);
      if (Array.isArray(m.diffs) && m.diffs.length) {
        extras.push(`изменены файлы: ${m.diffs.slice(0, 8).map((d) => d.name || d.path).filter(Boolean).join(", ")}`);
      }
      const metaLine = extras.length ? ` (${extras.join("; ")})` : "";
      if (!body && !metaLine) continue;
      formatted.push(`${who}${metaLine}:\n${body || "(без текста)"}`);
    }
    // Keep newest entries within budget
    const kept = [];
    let total = 0;
    for (let i = formatted.length - 1; i >= 0; i--) {
      const chunk = formatted[i];
      if (kept.length > 0 && total + chunk.length + 2 > maxTotalChars) break;
      kept.push(chunk);
      total += chunk.length + 2;
    }
    kept.reverse();
    return kept.join("\n\n");
  }

  async function buildSideChatParentSync(sideKey) {
    const sideMeta = stateStore.getSession(sideKey);
    const agySide = isAgySessionKey(sideKey) ? agyBackend.getSession(sideKey) : null;
    const parentKey = String(sideMeta?.sideChatOf || agySide?.sideChatOf || "").trim();
    if (!parentKey || !isSessionOwnedBy(parentKey, owner, stateStore)) return { promptBlock: "", summary: "" };

    const parentMeta = stateStore.getSession(parentKey);
    const agyParent = isAgySessionKey(parentKey) ? agyBackend.getSession(parentKey) : null;
    const parentTitle = String(parentMeta?.title || agyParent?.title || "основной чат").trim();
    const parentMsgs = (await loadNormalizedSessionHistory(parentKey)).filter((m) => m && m.kind !== "context");

    const prevCount = Number(sideMeta?.sideChatSyncedCount || 0);
    const prevSig = String(sideMeta?.sideChatSyncedTailSig || "");
    const parts = [];
    let summaryBase = "";

    if (prevCount <= 0) {
      const slice = parentMsgs.slice(-24);
      const body = formatParentMsgsForSideChat(slice, 24000);
      if (body) {
        parts.push(
          `[Сайд-чат привязан к основному диалогу «${parentTitle}». Актуальный контекст основного диалога (последние ${slice.length} из ${parentMsgs.length} сообщ.):\n\n${body}\n\nОтвечай на вопросы пользователя с учётом контекста основного диалога, не дублируя и не продолжая основную задачу без просьбы.]`
        );
        summaryBase = `контекст основного чата · ${slice.length} сообщ.`;
      } else {
        parts.push(`[Сайд-чат привязан к основному диалогу «${parentTitle}» (в основном диалоге пока нет завершённых сообщений).]`);
        summaryBase = `контекст основного чата · 0 сообщ.`;
      }
    } else if (
      parentMsgs.length > prevCount &&
      (!prevSig || sideChatMsgSig(parentMsgs[prevCount - 1]) === prevSig)
    ) {
      const delta = parentMsgs.slice(prevCount);
      const body = formatParentMsgsForSideChat(delta, 20000);
      if (body) {
        parts.push(
          `[Обновления из основного диалога «${parentTitle}» (+${delta.length} новых сообщ. с твоего последнего ответа):\n\n${body}]`
        );
        summaryBase = `обновление из основного чата · +${delta.length} сообщ.`;
      }
    } else if (
      parentMsgs.length < prevCount ||
      (prevCount > 0 && prevSig && sideChatMsgSig(parentMsgs[prevCount - 1]) !== prevSig)
    ) {
      const slice = parentMsgs.slice(-16);
      const body = formatParentMsgsForSideChat(slice, 20000);
      if (body) {
        parts.push(
          `[Основной диалог «${parentTitle}» изменился — актуальный срез (${slice.length} из ${parentMsgs.length} сообщ.):\n\n${body}]`
        );
        summaryBase = `обновление контекста основного чата · ${slice.length} сообщ.`;
      }
    }

    // Also attach live in-progress state if the parent dialog is actively running right now!
    let hasLiveActive = false;
    if (isAgySessionKey(parentKey)) {
      const snap = agyBackend.getActiveRunSnapshot?.(parentKey);
      if (snap) {
        const liveLines = [];
        if (snap.status) liveLines.push(`статус: ${snap.status}`);
        if (Array.isArray(snap.steps) && snap.steps.length) {
          liveLines.push(
            `этапы: ${snap.steps.map((st) => `[${st.status}] ${st.title}`).join("; ")}`
          );
        }
        if (Array.isArray(snap.tools) && snap.tools.length) {
          liveLines.push(`инструменты: ${snap.tools.slice(-10).join(", ")}`);
        }
        if (snap.text && snap.text.trim()) {
          liveLines.push(`текущий черновик ответа:\n${snap.text.trim().slice(-2000)}`);
        }
        if (liveLines.length) {
          parts.push(`[Основной диалог «${parentTitle}» прямо сейчас в работе:\n${liveLines.join("\n")}]`);
          hasLiveActive = true;
        }
      }
    } else if ((activeRuns.get(parentKey)?.size || 0) > 0) {
      parts.push(`[Основной диалог «${parentTitle}» прямо сейчас генерирует ответ.]`);
      hasLiveActive = true;
    }

    const summary = summaryBase
      ? hasLiveActive
        ? `${summaryBase} · агент в работе`
        : summaryBase
      : hasLiveActive
        ? `контекст основного чата · агент в работе`
        : "";

    const nextSig = parentMsgs.length ? sideChatMsgSig(parentMsgs[parentMsgs.length - 1]) : "";
    stateStore.upsertSession(sideKey, {
      owner,
      sideChatSyncedCount: parentMsgs.length,
      sideChatSyncedTailSig: nextSig,
    });
    return { promptBlock: parts.join("\n\n"), summary };
  }

  // GET /app/api/sessions
  if (req.method === "GET" && pathname === "/app/api/sessions") {
    const result = await gateway.request("sessions.list", {
      limit: 250,
      includeLastMessage: true,
    });
    const all = Array.isArray(result?.sessions) ? result.sessions : [];
    subagentManager?.syncNativeOpenClawSessions?.(owner, all);
    const titleHints = resolveTopicTitles(owner);
    const ownedMap = new Map();
    for (const s of all) {
      const k = s.key || s.sessionKey;
      if (isSubagentSessionKey(k, stateStore)) continue;
      if (isSessionOwnedBy(k, owner, stateStore)) {
        const runSet = activeRuns.get(k);
        const enriched = {
          ...s,
          hasActiveRun: Boolean(s.hasActiveRun) || (runSet?.size || 0) > 0,
          activeRunStartedAt: Number(runSet?.startedAt || 0),
        };
        ownedMap.set(k, classifySession(enriched, stateStore, titleHints));
      }
    }
    for (const k of stateStore.listOwnedKeys(owner)) {
      if (isSubagentSessionKey(k, stateStore)) continue;
      if (!ownedMap.has(k) && !isAgySessionKey(k)) {
        const runSet = activeRuns.get(k);
        ownedMap.set(
          k,
          classifySession(
            { key: k, agentId, hasActiveRun: (runSet?.size || 0) > 0, activeRunStartedAt: Number(runSet?.startedAt || 0) },
            stateStore,
            titleHints
          )
        );
      }
    }
    for (const agySess of agyBackend.listSessionsForOwner(owner, stateStore)) {
      if (agySess.conversationId) {
        const brain = readAgyBrainTranscript(agySess.conversationId);
        if (brain) {
          if (brain.contextUsed > 0) agySess.contextUsed = brain.contextUsed;
          if (brain.contextLimit > 0) agySess.contextLimit = brain.contextLimit;
        }
      }
      ownedMap.set(agySess.key, agySess);
    }
    // Suppress accidental shadow native Telegram thread sessions when a non-native AGY/Amadeus dialog owns that topic
    const claimedThreads = new Set();
    for (const item of ownedMap.values()) {
      const k = String(item?.key || "");
      if (/:telegram:direct:[1-9]\d{0,18}:thread:[1-9]\d{0,18}:\d+$/.test(k)) continue;
      if (item?.tgLinked && item?.tgMirrorEnabled && Number(item?.tgThreadId) > 0) {
        claimedThreads.add(Number(item.tgThreadId));
      }
    }
    if (claimedThreads.size > 0) {
      for (const [k] of [...ownedMap.entries()]) {
        const m = k.match(/:telegram:direct:[1-9]\d{0,18}:thread:[1-9]\d{0,18}:(\d+)$/);
        if (m && claimedThreads.has(Number(m[1]))) {
          ownedMap.delete(k);
        }
      }
    }
    const owned = [...ownedMap.values()].sort(
      (a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)) || (b.updatedAt || 0) - (a.updatedAt || 0)
    );
    const projects = projectsStore ? projectsStore.listForOwner(owner) : [];
    const ungroupedDefaults = projectsStore
      ? projectsStore.getUngroupedDefaults(owner)
      : { workspace: { mode: "none" }, engine: "", model: "", thinkingLevel: "", mirrorTelegram: true };
    sendJson(res, 200, { sessions: owned, projects, ungroupedDefaults });
    return true;
  }

  // POST /app/api/sessions/patch (rename, pin/unpin, model, thinkingLevel, autoApprove, telegramMirrorEnabled)
  if (req.method === "POST" && pathname === "/app/api/sessions/patch") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "");
    if (!isSessionOwnedBy(key, owner, stateStore)) {
      sendJson(res, 403, { error: "Session does not belong to this user" });
      return true;
    }
    const existingMeta = stateStore.getSession(key);
    const isSideChat = Boolean(existingMeta?.sideChatOf || (isAgySessionKey(key) && agyBackend.getSession(key)?.sideChatOf));
    const localPatch = { owner };
    const gwPatch = { key };
    let hasGwPatch = false;

    if (typeof body.title === "string") {
      const cleanTitle = body.title.trim().slice(0, 80);
      if (!cleanTitle) {
        sendJson(res, 400, { error: "Название чата не может быть пустым" });
        return true;
      }
      localPatch.title = cleanTitle;
      gwPatch.label = cleanTitle;
      hasGwPatch = true;
    }
    if (typeof body.pinned === "boolean") {
      if (isSideChat && body.pinned) {
        sendJson(res, 400, { error: "Сайд-чат нельзя закрепить — он привязан к основному диалогу" });
        return true;
      }
      localPatch.pinned = isSideChat ? false : body.pinned;
      gwPatch.pinned = localPatch.pinned;
      hasGwPatch = true;
    }
    if (typeof body.autoApprove === "boolean") {
      localPatch.autoApprove = body.autoApprove;
    }
    if (typeof body.readOnly === "boolean") {
      localPatch.readOnly = body.readOnly;
    }
    if (typeof body.model === "string" && body.model.trim()) {
      const cleanModel = body.model.trim().slice(0, 120);
      localPatch.model = cleanModel;
      gwPatch.model = cleanModel;
      hasGwPatch = true;
    }
    if (typeof body.thinkingLevel === "string" && VALID_THINKING_LEVELS.has(body.thinkingLevel)) {
      localPatch.thinkingLevel = body.thinkingLevel;
      gwPatch.thinkingLevel = body.thinkingLevel;
      hasGwPatch = true;
    }
    if (typeof body.projectId === "string") {
      if (isSideChat) {
        sendJson(res, 400, { error: "Сайд-чат нельзя перенести в другой проект — он всегда под родительским чатом" });
        return true;
      }
      const cleanPid = body.projectId.trim();
      if (cleanPid && projectsStore && !projectsStore.getForOwner(cleanPid, owner)) {
        sendJson(res, 404, { error: "проект не найден" });
        return true;
      }
      localPatch.projectId = cleanPid;
    }

    stateStore.upsertSession(key, localPatch);
    if (typeof body.telegramMirrorEnabled === "boolean") {
      const tgTarget = resolveEffectiveTelegramTarget(key, stateStore);
      if (body.telegramMirrorEnabled === false) {
        const hist = await loadNormalizedSessionHistory(key);
        snapshotTelegramBaseline(stateStore, key, owner, hist, {
          enabled: false,
          chatId: tgTarget?.chatId || owner,
          threadId: tgTarget?.threadId || 0,
        });
      } else if (tgTarget) {
        const prevMeta = stateStore.getSession(key) || {};
        const prevTm = prevMeta.telegramMirror && typeof prevMeta.telegramMirror === "object" ? prevMeta.telegramMirror : {};
        stateStore.upsertSession(key, {
          owner,
          telegramMirror: {
            ...prevTm,
            enabled: true,
            chatId: String(prevTm.chatId || tgTarget.chatId || owner),
            threadId: Number(prevTm.threadId || tgTarget.threadId || 0),
          },
        });
      }
    }

    if (localPatch.title && botToken) {
      const tgTarget = resolveEffectiveTelegramTarget(key, stateStore);
      if (tgTarget?.threadId) {
        telegramCall(
          botToken,
          "editForumTopic",
          { chat_id: tgTarget.chatId, message_thread_id: tgTarget.threadId, name: localPatch.title },
          fetchImpl
        ).catch(() => {});
      }
    }

    if (isAgySessionKey(key)) {
      const updated = agyBackend.patchSession(key, localPatch);
      if (!updated) {
        sendJson(res, 404, { error: "AGY session not found" });
        return true;
      }
      broadcastToOwner(owner, "sessions", { action: "patched", sessionKey: key });
      sendJson(res, 200, {
        ok: true,
        session: agyBackend.formatSessionSummary(updated, stateStore),
      });
      return true;
    }
    if (hasGwPatch) {
      await gateway.request("sessions.patch", gwPatch).catch(() => {});
    }
    broadcastToOwner(owner, "sessions", { action: "patched", sessionKey: key });
    sendJson(res, 200, {
      ok: true,
      session: classifySession({ key, agentId }, stateStore, resolveTopicTitles(owner)),
    });
    return true;
  }

  // POST /app/api/sessions/telegram-sync (create/backfill/reconcile Telegram topic & link dialog going forward)
  if (req.method === "POST" && pathname === "/app/api/sessions/telegram-sync") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    if (isSelfChatKey(key)) {
      sendJson(res, 400, { error: "Самочат нельзя перенести в Telegram" });
      return true;
    }
    if (!isSessionOwnedBy(key, owner, stateStore)) {
      sendJson(res, 403, { error: "Session does not belong to this user" });
      return true;
    }
    const meta = stateStore.getSession(key) || {};
    const agySess = isAgySessionKey(key) ? agyBackend.getSession(key) : null;
    if (isAgySessionKey(key) && (!agySess || agySess.owner !== owner)) {
      sendJson(res, 404, { error: "AGY session not found" });
      return true;
    }
    const title = String(meta.title || agySess?.title || body.title || "Диалог Amadeus").trim().slice(0, 80);
    const messages = await loadNormalizedSessionHistory(key);
    const syncRes = await syncSessionToTelegram({
      sessionKey: key,
      owner,
      agentId,
      title,
      messages,
      botToken,
      stateStore,
      mediaStore,
      fetchImpl,
      ...(typeof body.paceMs === "number" ? { paceMs: Math.max(0, Math.min(500, body.paceMs)) } : {}),
    });
    broadcastToOwner(owner, "sessions", { action: "patched", sessionKey: key });
    const sessionSummary = isAgySessionKey(key)
      ? agyBackend.formatSessionSummary(agySess, stateStore)
      : classifySession({ key, agentId }, stateStore, resolveTopicTitles(owner));
    sendJson(res, 200, {
      ok: true,
      mode: syncRes.mode,
      threadId: syncRes.threadId,
      syncedCount: syncRes.syncedCount,
      totalCount: syncRes.totalCount,
      session: sessionSummary,
    });
    return true;
  }

  // POST /app/api/sessions/read
  if (req.method === "POST" && pathname === "/app/api/sessions/read") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "");
    if (isSelfChatKeyForOwner(key, owner)) {
      sendJson(res, 200, { ok: true, lastReadAt: Date.now() });
      return true;
    }
    if (!isSessionOwnedBy(key, owner, stateStore)) {
      sendJson(res, 403, { error: "Session does not belong to this user" });
      return true;
    }
    const readTs = Date.now();
    stateStore.upsertSession(key, { owner, lastReadAt: readTs });
    if (isAgySessionKey(key)) agyBackend.patchSession(key, { lastReadAt: readTs });
    sendJson(res, 200, { ok: true });
    return true;
  }

  // POST /app/api/sessions/delete
  if (req.method === "POST" && pathname === "/app/api/sessions/delete") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "");
    if (!isSessionOwnedBy(key, owner, stateStore)) {
      sendJson(res, 403, { error: "Session does not belong to this user" });
      return true;
    }
    activeRuns.delete(key);
    if (isAgySessionKey(key)) {
      agyBackend.deleteSession(key);
    } else {
      await gateway.request("sessions.delete", { key }).catch(() => {});
    }
    stateStore.deleteSession(key);
    // Detach any side-chats whose parent was just deleted so they are never orphaned
    for (const k of stateStore.listOwnedKeys(owner)) {
      const m = stateStore.getSession(k);
      if (m?.sideChatOf === key) {
        stateStore.upsertSession(k, { owner, sideChatOf: "" });
        if (isAgySessionKey(k)) agyBackend.patchSession(k, { sideChatOf: "" });
      }
    }
    broadcastToOwner(owner, "sessions", { action: "deleted", sessionKey: key });
    sendJson(res, 200, { ok: true });
    return true;
  }

  // POST /app/api/sessions/side-chat (create a read-only side-chat nested under a parent dialog)
  if (req.method === "POST" && pathname === "/app/api/sessions/side-chat") {
    const body = await readJsonBody(req);
    const rawParentKey = String(body.parentSessionKey || body.sessionKey || "").trim();
    if (!rawParentKey || isSelfChatKey(rawParentKey)) {
      sendJson(res, 400, { error: "Для самочата нельзя создать сайд-чат" });
      return true;
    }
    if (!isSessionOwnedBy(rawParentKey, owner, stateStore)) {
      sendJson(res, 403, { error: "Parent session does not belong to this user" });
      return true;
    }
    const rawParentMeta = stateStore.getSession(rawParentKey);
    const rawParentAgy = isAgySessionKey(rawParentKey) ? agyBackend.getSession(rawParentKey) : null;
    // Always keep side-chat tree 1 level deep (attach to root parent if called on a side-chat)
    const parentKey = String(rawParentMeta?.sideChatOf || rawParentAgy?.sideChatOf || rawParentKey).trim();
    const parentMeta = stateStore.getSession(parentKey);
    const parentAgy = isAgySessionKey(parentKey) ? agyBackend.getSession(parentKey) : null;
    const isParentAgy = isAgySessionKey(parentKey);

    let existingSideCount = 0;
    for (const k of stateStore.listOwnedKeys(owner)) {
      if (stateStore.getSession(k)?.sideChatOf === parentKey) existingSideCount++;
    }
    const cleanTitle =
      typeof body.title === "string" && body.title.trim()
        ? body.title.trim().slice(0, 80)
        : existingSideCount === 0
          ? "сайд-чат"
          : `сайд-чат ${existingSideCount + 1}`;
    const inheritedWorkspace = parentMeta?.workspace || parentAgy?.workspace || { mode: "none" };
    const inheritedProjectId = String(parentMeta?.projectId || parentAgy?.projectId || "");
    const inheritedThink = parentMeta?.thinkingLevel || parentAgy?.thinkingLevel || "medium";
    const inheritedModel = parentMeta?.model || parentAgy?.model || "";

    if (isParentAgy) {
      if (!adminService.hasAgyAccess(owner)) {
        sendJson(res, 403, { error: "Доступ к AGY не включён для этого аккаунта" });
        return true;
      }
      if (!agyBackend.isInstalled()) {
        sendJson(res, 503, { error: "AGY CLI не установлен на сервере" });
        return true;
      }
      const created = agyBackend.createSession(owner, {
        title: cleanTitle,
        model: inheritedModel.startsWith("agy/") ? inheritedModel : "",
        thinkingLevel: inheritedThink,
        workspace: inheritedWorkspace,
        projectId: inheritedProjectId,
        readOnly: true,
        sideChatOf: parentKey,
      });
      stateStore.upsertSession(created.key, {
        owner,
        title: created.title,
        model: created.model,
        thinkingLevel: created.thinkingLevel,
        autoApprove: parentMeta?.autoApprove !== undefined ? Boolean(parentMeta.autoApprove) : Boolean(parentAgy?.autoApprove ?? true),
        readOnly: true,
        pinned: false,
        sideChatOf: parentKey,
        sideChatSyncedCount: 0,
        sideChatSyncedTailSig: "",
        projectId: inheritedProjectId,
        workspace: inheritedWorkspace,
      });
      broadcastToOwner(owner, "sessions", { action: "created", sessionKey: created.key });
      sendJson(res, 200, {
        ok: true,
        session: agyBackend.formatSessionSummary(created, stateStore),
      });
      return true;
    }

    const key = mintProjectSessionKey(agentId, owner, `side-${crypto.randomBytes(3).toString("hex")}`);
    const ocModel = inheritedModel && !inheritedModel.startsWith("agy/") ? inheritedModel : "";
    const now = Date.now();
    stateStore.upsertSession(key, {
      owner,
      title: cleanTitle,
      ...(ocModel ? { model: ocModel } : {}),
      thinkingLevel: inheritedThink,
      autoApprove: Boolean(parentMeta?.autoApprove),
      readOnly: true,
      pinned: false,
      sideChatOf: parentKey,
      sideChatSyncedCount: 0,
      sideChatSyncedTailSig: "",
      projectId: inheritedProjectId,
      workspace: inheritedWorkspace,
    });
    const gwPatch = { key, label: cleanTitle, thinkingLevel: inheritedThink };
    if (ocModel) gwPatch.model = ocModel;
    await gateway.request("sessions.patch", gwPatch).catch(() => {});
    broadcastToOwner(owner, "sessions", { action: "created", sessionKey: key });
    sendJson(res, 200, {
      ok: true,
      session: classifySession({ key, agentId, updatedAt: now, createdAt: now }, stateStore),
    });
    return true;
  }

  // POST /app/api/sessions (create new dialog — OpenClaw/Telegram OR AGY; inherits optional project defaults)
  if (req.method === "POST" && pathname === "/app/api/sessions") {
    const body = await readJsonBody(req);
    const rawProjectId = typeof body.projectId === "string" ? body.projectId.trim() : "";
    const projectObj = rawProjectId && projectsStore ? projectsStore.getForOwner(rawProjectId, owner) : null;
    if (rawProjectId && !projectObj) {
      sendJson(res, 404, { error: "проект не найден" });
      return true;
    }
    const projDefs = projectObj?.defaults || (projectsStore ? projectsStore.getUngroupedDefaults(owner) : {});
    const inheritedModel = typeof body.model === "string" && body.model.trim() ? body.model.trim() : projDefs.model || "";
    const inheritedThink =
      typeof body.thinkingLevel === "string" && VALID_THINKING_LEVELS.has(body.thinkingLevel)
        ? body.thinkingLevel
        : projDefs.thinkingLevel && VALID_THINKING_LEVELS.has(projDefs.thinkingLevel)
          ? projDefs.thinkingLevel
          : "";
    const inheritedWorkspace =
      projDefs.workspace && projDefs.workspace.mode && projDefs.workspace.mode !== "none"
        ? { ...projDefs.workspace }
        : { mode: "none" };

    let engine = body.engine === "agy" ? "agy" : body.engine === "openclaw" ? "openclaw" : "";
    if (!engine) {
      if (projDefs.engine === "agy" && adminService.hasAgyAccess(owner)) {
        engine = "agy";
      } else if (projDefs.engine === "openclaw") {
        engine = "openclaw";
      } else {
        engine = inheritedModel.startsWith("agy/") && adminService.hasAgyAccess(owner) ? "agy" : "openclaw";
      }
    }
    const title =
      typeof body.title === "string" && body.title.trim()
        ? body.title.trim().slice(0, 80)
        : engine === "agy"
          ? "Новый диалог AGY"
          : "Новый диалог";
    const defaultMirrorTg = projDefs.mirrorTelegram !== undefined ? Boolean(projDefs.mirrorTelegram) : true;
    const wantTelegram = (typeof body.telegram === "boolean" ? body.telegram : defaultMirrorTg) && Boolean(botToken);

    if (engine === "agy") {
      if (!adminService.hasAgyAccess(owner)) {
        sendJson(res, 403, { error: "Доступ к AGY не включён для этого аккаунта" });
        return true;
      }
      const created = agyBackend.createSession(owner, {
        title,
        model: inheritedModel.startsWith("agy/") ? inheritedModel : "",
        thinkingLevel: inheritedThink || "high",
        workspace: inheritedWorkspace,
        projectId: projectObj?.id || "",
      });
      let agyThreadId = 0;
      if (wantTelegram) {
        const topic = await telegramCall(
          botToken,
          "createForumTopic",
          { chat_id: owner, name: title },
          fetchImpl
        ).catch(() => null);
        const tid = Number(topic?.message_thread_id || 0);
        if (Number.isSafeInteger(tid) && tid > 0) agyThreadId = tid;
      }
      stateStore.upsertSession(created.key, {
        owner,
        title: created.title,
        model: created.model,
        thinkingLevel: created.thinkingLevel,
        autoApprove: true,
        projectId: projectObj?.id || "",
        workspace: inheritedWorkspace,
        telegramMirror: {
          enabled: agyThreadId > 0,
          chatId: owner,
          threadId: agyThreadId,
          syncedKeys: [],
          syncedMsgIds: [],
          baselineCaptured: true,
          desynced: false,
          ...(agyThreadId > 0 ? { lastSyncedAt: Date.now() } : {}),
        },
      });
      broadcastToOwner(owner, "sessions", { action: "created", sessionKey: created.key });
      sendJson(res, 200, {
        telegramCreated: agyThreadId > 0,
        session: agyBackend.formatSessionSummary(created, stateStore),
      });
      return true;
    }
    let key = "";
    let telegramCreated = false;
    let ocThreadId = 0;
    if (wantTelegram) {
      const topic = await telegramCall(
        botToken,
        "createForumTopic",
        { chat_id: owner, name: title },
        fetchImpl
      ).catch(() => null);
      const tid = Number(topic?.message_thread_id || 0);
      if (Number.isSafeInteger(tid) && tid > 0) {
        key = `agent:${agentId}:telegram:direct:${owner}:thread:${owner}:${tid}`;
        telegramCreated = true;
        ocThreadId = tid;
      }
    }
    if (!key) {
      key = mintProjectSessionKey(agentId, owner);
    }
    const ocModel = inheritedModel && !inheritedModel.startsWith("agy/") ? inheritedModel : "";
    stateStore.upsertSession(key, {
      owner,
      title,
      ...(ocModel ? { model: ocModel } : {}),
      ...(inheritedThink ? { thinkingLevel: inheritedThink } : {}),
      ...(projectObj?.id ? { projectId: projectObj.id } : {}),
      workspace: inheritedWorkspace,
      telegramMirror: {
        enabled: telegramCreated,
        chatId: owner,
        threadId: ocThreadId,
        syncedKeys: [],
        syncedMsgIds: [],
        baselineCaptured: true,
        desynced: false,
        ...(telegramCreated ? { lastSyncedAt: Date.now() } : {}),
      },
    });
    const gwPatch = { key, label: title };
    if (ocModel) gwPatch.model = ocModel;
    if (inheritedThink) gwPatch.thinkingLevel = inheritedThink;
    await gateway.request("sessions.patch", gwPatch).catch(() => {});
    broadcastToOwner(owner, "sessions", { action: "created", sessionKey: key });
    sendJson(res, 200, {
      telegramCreated,
      session: classifySession({ key, agentId, updatedAt: Date.now(), createdAt: Date.now() }, stateStore),
    });
    return true;
  }

  // POST /app/api/sessions/fork
  if (req.method === "POST" && pathname === "/app/api/sessions/fork") {
    const body = await readJsonBody(req);
    const sourceKey = String(body.sessionKey || "");
    const entryId = String(body.entryId || "").trim();
    if (!isSessionOwnedBy(sourceKey, owner, stateStore)) {
      sendJson(res, 403, { error: "Source session does not belong to this user" });
      return true;
    }
    if (!entryId) {
      sendJson(res, 400, { error: "entryId is required to fork" });
      return true;
    }
    const srcMeta = stateStore.getSession(sourceKey);
    if (isAgySessionKey(sourceKey)) {
      if (!adminService.hasAgyAccess(owner)) {
        sendJson(res, 403, { error: "Доступ к AGY не включён для этого аккаунта" });
        return true;
      }
      const { session: created, editorText } = agyBackend.forkSession(sourceKey, owner, entryId, {
        title: typeof body.title === "string" ? body.title : "",
      });
      stateStore.upsertSession(created.key, {
        owner,
        title: created.title,
        model: created.model,
        thinkingLevel: created.thinkingLevel,
        autoApprove: created.autoApprove,
        forkedFrom: sourceKey,
        ...(created.projectId ? { projectId: created.projectId } : {}),
        workspace: created.workspace || { mode: "none" },
      });
      broadcastToOwner(owner, "sessions", { action: "created", sessionKey: created.key });
      sendJson(res, 200, {
        session: agyBackend.formatSessionSummary(created, stateStore),
        editorText,
      });
      return true;
    }
    const forkRes = await gateway.request("sessions.fork", {
      sessionKey: sourceKey,
      entryId,
    });
    const newKey = forkRes?.sessionKey;
    if (!newKey) {
      sendJson(res, 502, { error: "Gateway fork did not return a sessionKey" });
      return true;
    }
    const title =
      typeof body.title === "string" && body.title.trim()
        ? body.title.trim().slice(0, 80)
        : `Форк: ${srcMeta?.title || "диалог"}`;
    stateStore.upsertSession(newKey, {
      owner,
      title,
      forkedFrom: sourceKey,
      ...(srcMeta?.projectId ? { projectId: srcMeta.projectId } : {}),
      workspace: srcMeta?.workspace || { mode: "none" },
    });
    await gateway.request("sessions.patch", { key: newKey, label: title }).catch(() => {});
    broadcastToOwner(owner, "sessions", { action: "created", sessionKey: newKey });
    sendJson(res, 200, {
      session: classifySession({ key: newKey, agentId, updatedAt: Date.now(), createdAt: Date.now() }, stateStore),
      editorText: forkRes?.editorText || "",
    });
    return true;
  }

  // POST /app/api/sessions/rewind
  if (req.method === "POST" && pathname === "/app/api/sessions/rewind") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "");
    const entryId = String(body.entryId || "").trim();
    if (!isSessionOwnedBy(key, owner, stateStore)) {
      sendJson(res, 403, { error: "Session does not belong to this user" });
      return true;
    }
    if (!entryId) {
      sendJson(res, 400, { error: "entryId is required to rewind" });
      return true;
    }
    if (isAgySessionKey(key)) {
      const rwRes = agyBackend.rewindSession(key, owner, entryId);
      markMirrorDesynced(stateStore, key, owner);
      broadcastToOwner(owner, "sessions", { action: "patched", sessionKey: key });
      sendJson(res, 200, {
        ok: true,
        sessionKey: key,
        editorText: rwRes?.editorText || "",
      });
      return true;
    }
    const rwRes = await gateway.request("sessions.rewind", {
      sessionKey: key,
      entryId,
    });
    markMirrorDesynced(stateStore, key, owner);
    sendJson(res, 200, {
      ok: true,
      sessionKey: key,
      editorText: rwRes?.editorText || "",
    });
    return true;
  }

  // POST /app/api/sessions/workspace (bind none / pc [any device!] / vm folder)
  if (req.method === "POST" && pathname === "/app/api/sessions/workspace") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "");
    if (!isSessionOwnedBy(key, owner, stateStore)) {
      sendJson(res, 403, { error: "Session does not belong to this user" });
      return true;
    }
    const mode = body.mode;
    let workspace = { mode: "none" };
    if (mode === "pc") {
      const localPath = typeof body.localPath === "string" ? body.localPath.trim() : "";
      const bindingId = typeof body.bindingId === "string" ? body.bindingId.trim().slice(0, 128) : "";
      const deviceId = typeof body.deviceId === "string" ? body.deviceId.trim().slice(0, 128) : "";
      const deviceLabel = typeof body.deviceLabel === "string" ? body.deviceLabel.trim().slice(0, 80) : "";
      if (!localPath && !bindingId && !deviceId && !deviceLabel) {
        sendJson(res, 400, { error: "localPath or device binding is required for mode=pc" });
        return true;
      }
      const rawName = typeof body.name === "string" ? body.name.trim() : "";
      const name = rawName || (localPath ? path.basename(localPath) : "") || deviceLabel || "ПК";
      workspace = {
        mode: "pc",
        name,
        ...(localPath ? { localPath } : {}),
        ...(bindingId ? { bindingId } : {}),
        ...(deviceId ? { deviceId } : {}),
        ...(deviceLabel ? { deviceLabel } : {}),
      };
    } else if (mode === "vm") {
      const rootId = typeof body.rootId === "string" ? body.rootId : "";
      const relPath = typeof body.relPath === "string" ? body.relPath : ".";
      const resolved = await resolveVmPath(owner, rootId, relPath, vmOpts);
      workspace = {
        mode: "vm",
        rootId: resolved.root.id,
        relPath: resolved.relPath,
        absPath: resolved.absPath,
        name: resolved.relPath === "." ? resolved.root.label : path.basename(resolved.absPath),
      };
    } else if (mode !== "none") {
      sendJson(res, 400, { error: "Invalid workspace mode" });
      return true;
    }
    const saved = stateStore.upsertSession(key, { owner, workspace });
    if (isAgySessionKey(key)) agyBackend.patchSession(key, { workspace });
    pilotCache?.invalidate?.(owner);
    broadcastToOwner(owner, "sessions", { action: "workspace", sessionKey: key, workspace: saved.workspace });
    sendJson(res, 200, { ok: true, workspace: saved.workspace });
    return true;
  }

  // GET /app/api/sessions/history?key=...
  if (req.method === "GET" && pathname === "/app/api/sessions/history") {
    const key = urlObj.searchParams.get("key") || "";
    if (isSelfChatKey(key)) {
      if (!isSelfChatKeyForOwner(key, owner)) {
        sendJson(res, 403, { error: "Session does not belong to this user" });
        return true;
      }
      const messages = selfChat.getHistory(owner, {
        resolveFile: (p, opts) => mediaStore.registerFile(owner, agentId, p, { ...opts, includeMissing: true }),
      });
      sendJson(res, 200, {
        sessionKey: key,
        hasActiveRun: false,
        workspace: { mode: "none" },
        messages,
      });
      return true;
    }
    if (!isSessionOwnedBy(key, owner, stateStore)) {
      sendJson(res, 403, { error: "Session does not belong to this user" });
      return true;
    }
    if (isAgySessionKey(key)) {
      const agySess = agyBackend.getSession(key);
      if (!agySess || agySess.owner !== owner) {
        sendJson(res, 404, { error: "AGY session not found" });
        return true;
      }
      const sessMeta = stateStore.getSession(key);
      const workspace = sessMeta?.workspace || agySess.workspace || { mode: "none" };
      const messages = agyBackend.getHistory(key, {
        resolveFile: (p, opts) => mediaStore.registerFile(owner, agentId, p, { ...opts, includeMissing: true }),
        workspace,
      });
      storageArtifacts
        .syncFromHistoryMessages(owner, agentId, {
          sessionKey: key,
          sessionTitle: sessMeta?.title || agySess.title || "",
          workspace,
          messages,
        })
        .catch(() => {});
      const activeSnap = agyBackend.getActiveRunSnapshot?.(key) || null;
      const hasActiveRun = Boolean(activeSnap) || agyBackend.hasActiveRun(key);
      sendJson(res, 200, {
        sessionKey: key,
        hasActiveRun,
        ...(activeSnap
          ? {
              activeRunId: activeSnap.runId,
              activeRunStartedAt: activeSnap.startedAt || 0,
              activeRunStatus: activeSnap.status || "",
              activeRunText: activeSnap.text || "",
              activeRunTools: activeSnap.tools || [],
            }
          : {}),
        workspace,
        pendingQuestion: agySess.pendingQuestion || null,
        steps: (activeSnap?.steps?.length ? activeSnap.steps : agySess.steps) || [],
        subagents: subagentManager?.listForOwner?.(owner, { parentSessionKey: key })?.items || [],
        messages,
      });
      return true;
    }
    const limit = Math.min(Math.max(Number(urlObj.searchParams.get("limit") || 600), 1), 1200);
    const hist = await gateway.request("chat.history", { sessionKey: key, limit });
    const managedRecords = mediaStore.readSessionManagedRecords(key);
    const sessMeta = stateStore.getSession(key);
    const workspace = sessMeta?.workspace || { mode: "none" };
    const defaultOpenClawThinking = String(openclawConfig?.agents?.defaults?.thinkingDefault || "");
    const messages = formatHistoryMessages(hist?.messages, {
      resolveFile: (p, opts) => mediaStore.registerFile(owner, agentId, p, { ...opts, includeMissing: true }),
      managedRecords,
      owner,
      workspace,
      userBase: vmOpts?.userBase,
      turnMeta: Array.isArray(sessMeta?.turnMeta) ? sessMeta.turnMeta : [],
      sessionModel: sessMeta?.model || "",
      sessionThinkingLevel: sessMeta?.thinkingLevel || defaultOpenClawThinking,
    });
    storageArtifacts
      .syncFromHistoryMessages(owner, agentId, {
        sessionKey: key,
        sessionTitle: sessMeta?.title || "",
        workspace,
        messages,
      })
      .catch(() => {});
    const ocRunSet = activeRuns.get(key);
    sendJson(res, 200, {
      sessionKey: key,
      hasActiveRun: (ocRunSet?.size || 0) > 0,
      activeRunStartedAt: Number(ocRunSet?.startedAt || 0),
      workspace,
      subagents: subagentManager?.listForOwner?.(owner, { parentSessionKey: key })?.items || [],
      messages,
    });
    return true;
  }

  // POST /app/api/sessions/answer (submit structured answer to a pending AGY elicitation / ask_question)
  if (req.method === "POST" && pathname === "/app/api/sessions/answer") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    if (!isSessionOwnedBy(key, owner, stateStore)) {
      sendJson(res, 403, { error: "Session does not belong to this user" });
      return true;
    }
    if (!isAgySessionKey(key)) {
      sendJson(res, 200, { ok: true, mode: "fallback" });
      return true;
    }
    const result = agyBackend.answerQuestion(key, owner, {
      questionId: String(body.questionId || ""),
      answers: Array.isArray(body.answers) ? body.answers : [],
      action: body.action === "cancel" ? "cancel" : "accept",
    });
    broadcastToOwner(owner, "question", { sessionKey: key, question: null });
    sendJson(res, 200, result);
    return true;
  }

  // POST /app/api/sessions/compact (compact conversation context window)
  if (req.method === "POST" && pathname === "/app/api/sessions/compact") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "").trim();
    if (!isSessionOwnedBy(key, owner, stateStore)) {
      sendJson(res, 403, { error: "Session does not belong to this user" });
      return true;
    }
    if (isAgySessionKey(key)) {
      const agySess = agyBackend.getSession(key);
      if (!agySess || agySess.owner !== owner) {
        sendJson(res, 404, { error: "AGY session not found" });
        return true;
      }
      const sessMeta = stateStore.getSession(key);
      const ws = sessMeta?.workspace || agySess.workspace || { mode: "none" };
      const r = agyBackend.sendTurn({
        sessionKey: key,
        owner,
        text: "/compact",
        model: sessMeta?.model || agySess.model,
        thinkingLevel: sessMeta?.thinkingLevel || agySess.thinkingLevel,
        workspace: ws,
        onDelta: ({ runId, text }) => {
          broadcastToOwner(owner, "chat", {
            sessionKey: key,
            runId,
            state: "delta",
            message: { role: "assistant", content: [{ type: "text", text }] },
          });
        },
        onFinal: ({ runId, text }) => {
          broadcastToOwner(owner, "chat", {
            sessionKey: key,
            runId,
            state: "final",
            message: { role: "assistant", content: [{ type: "text", text }] },
          });
          broadcastToOwner(owner, "sessions", { action: "compacted", sessionKey: key });
        },
        onError: ({ runId, error }) => {
          broadcastToOwner(owner, "chat", {
            sessionKey: key,
            runId,
            state: "error",
            errorMessage: error,
          });
        },
      });
      sendJson(res, 200, { ok: true, engine: "agy", runId: r.runId });
      return true;
    }
    const compactRes = await gateway.request("sessions.compact", { key }, 60_000);
    broadcastToOwner(owner, "sessions", { action: "compacted", sessionKey: key });
    sendJson(res, 200, { ok: true, engine: "openclaw", result: compactRes || {} });
    return true;
  }

  // POST /app/api/selfchat/forward (duplicate a message from another dialog into self-chat with origin backlink)
  if (req.method === "POST" && pathname === "/app/api/selfchat/forward") {
    const body = await readJsonBody(req);
    const rawOrigin = body.origin && typeof body.origin === "object" ? body.origin : null;
    if (rawOrigin?.sessionKey && !isSessionOwnedBy(String(rawOrigin.sessionKey), owner, stateStore)) {
      sendJson(res, 403, { error: "Source session does not belong to this user" });
      return true;
    }
    const filePaths = [];
    if (Array.isArray(body.mediaTokens)) {
      for (const tok of body.mediaTokens.slice(0, 20)) {
        const entry = mediaStore.getForOwner(String(tok || ""), owner);
        if (entry?.realPath) {
          filePaths.push({ absPath: entry.realPath, name: entry.name, mime: entry.mime });
        }
      }
    }
    const msg = selfChat.appendMessage(owner, {
      text: typeof body.text === "string" ? body.text : "",
      filePaths,
      origin: rawOrigin,
      resolveFile: (p, opts) => mediaStore.registerFile(owner, agentId, p, { ...opts, includeMissing: true }),
    });
    broadcastToOwner(owner, "selfchat", {
      sessionKey: selfChatKeyForOwner(owner),
      action: "append",
      message: msg,
    });
    sendJson(res, 200, { ok: true, message: msg });
    return true;
  }

  // POST /app/api/selfchat/edit
  if (req.method === "POST" && pathname === "/app/api/selfchat/edit") {
    const body = await readJsonBody(req);
    const entryId = String(body.entryId || "").trim();
    if (!entryId) {
      sendJson(res, 400, { error: "entryId is required" });
      return true;
    }
    const updated = selfChat.editMessage(owner, entryId, body.text, {
      resolveFile: (p, opts) => mediaStore.registerFile(owner, agentId, p, opts),
    });
    if (!updated) {
      sendJson(res, 404, { error: "Сообщение не найдено" });
      return true;
    }
    broadcastToOwner(owner, "selfchat", {
      sessionKey: selfChatKeyForOwner(owner),
      action: "edit",
      message: updated,
    });
    sendJson(res, 200, { ok: true, message: updated });
    return true;
  }

  // POST /app/api/selfchat/delete
  if (req.method === "POST" && pathname === "/app/api/selfchat/delete") {
    const body = await readJsonBody(req);
    const entryId = String(body.entryId || "").trim();
    if (!entryId) {
      sendJson(res, 400, { error: "entryId is required" });
      return true;
    }
    const deleted = selfChat.deleteMessage(owner, entryId);
    if (deleted) {
      broadcastToOwner(owner, "selfchat", {
        sessionKey: selfChatKeyForOwner(owner),
        action: "delete",
        entryId,
      });
    }
    sendJson(res, 200, { ok: true, deleted });
    return true;
  }

  // POST /app/api/sessions/send
  if (req.method === "POST" && pathname === "/app/api/sessions/send") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "");
    const rawMessage = typeof body.message === "string" ? body.message.trim() : "";
    const attachedFiles = storageArtifacts.resolveUploadedFilesForSend(owner, body.attachments);
    if (isSelfChatKey(key)) {
      if (!isSelfChatKeyForOwner(key, owner)) {
        sendJson(res, 403, { error: "Session does not belong to this user" });
        return true;
      }
      if (!rawMessage && !attachedFiles.length) {
        sendJson(res, 400, { error: "Message cannot be empty" });
        return true;
      }
      for (const f of attachedFiles) {
        await storageArtifacts.recordCloudArtifact(owner, agentId, {
          absPath: f.absPath,
          name: f.name,
          mime: f.mime,
          size: f.size,
          sessionKey: key,
          sessionTitle: "Самочат",
          origin: "user",
          copyIntoStorage: false,
        });
      }
      const msg = selfChat.appendMessage(owner, {
        text: rawMessage,
        filePaths: attachedFiles,
        resolveFile: (p, opts) => mediaStore.registerFile(owner, agentId, p, opts),
      });
      broadcastToOwner(owner, "selfchat", {
        sessionKey: key,
        action: "append",
        message: msg,
      });
      sendJson(res, 200, { ok: true, engine: "self", message: msg });
      return true;
    }
    const thinking = VALID_THINKING_LEVELS.has(body.thinking) ? body.thinking : undefined;
    if (!isSessionOwnedBy(key, owner, stateStore)) {
      sendJson(res, 403, { error: "Session does not belong to this user" });
      return true;
    }
    if (!rawMessage && !attachedFiles.length) {
      sendJson(res, 400, { error: "Message cannot be empty" });
      return true;
    }

    const tgTarget = resolveEffectiveTelegramTarget(key, stateStore);
    const wantMirror = isTelegramMirrorEnabled(key, stateStore, body.deliver) && Boolean(botToken) && Boolean(tgTarget);

    if (isAgySessionKey(key)) {
      if (!adminService.hasAgyAccess(owner)) {
        sendJson(res, 403, { error: "Доступ к AGY не включён для этого аккаунта" });
        return true;
      }
      const sessMeta = stateStore.getSession(key);
      const agySess = agyBackend.getSession(key);
      if (!agySess || agySess.owner !== owner) {
        sendJson(res, 404, { error: "AGY session not found" });
        return true;
      }
      const sessTitle = sessMeta?.title || agySess.title || String(body.sessionTitle || "");
      for (const f of attachedFiles) {
        await storageArtifacts.recordCloudArtifact(owner, agentId, {
          absPath: f.absPath,
          name: f.name,
          mime: f.mime,
          size: f.size,
          sessionKey: key,
          sessionTitle: sessTitle,
          origin: "user",
          copyIntoStorage: false,
        });
      }

      let agyReplyToId;
      if (wantMirror && tgTarget) {
        const echo = await sendSingleMessageToTelegram({
          botToken,
          chatId: tgTarget.chatId,
          threadId: tgTarget.threadId,
          role: "user",
          text: rawMessage,
          files: attachedFiles,
          owner,
          agentId,
          mediaStore,
          fetchImpl,
          disableNotification: true,
        }).catch(() => ({ tgMsgIds: [], firstMsgId: undefined }));
        agyReplyToId = echo.firstMsgId;
        recordMirroredMessage(stateStore, key, owner, {
          role: "user",
          text: rawMessage,
          files: attachedFiles,
          tgMsgIds: echo.tgMsgIds,
          chatId: tgTarget.chatId,
          threadId: tgTarget.threadId,
        });
      } else if (tgTarget) {
        markMirrorDesynced(stateStore, key, owner);
      }

      const sideChatSync = await buildSideChatParentSync(key);
      const effectiveReadOnly =
        sessMeta?.readOnly !== undefined ? Boolean(sessMeta.readOnly) : Boolean(agySess.readOnly);
      const seenTools = new Set();
      const result = agyBackend.sendTurn({
        sessionKey: key,
        owner,
        text: rawMessage,
        attachments: attachedFiles,
        model: sessMeta?.model || agySess.model,
        thinkingLevel: thinking || sessMeta?.thinkingLevel || agySess.thinkingLevel || "high",
        workspace: sessMeta?.workspace || agySess.workspace || { mode: "none" },
        autoApprove: sessMeta?.autoApprove !== undefined ? Boolean(sessMeta.autoApprove) : Boolean(agySess.autoApprove ?? true),
        readOnly: effectiveReadOnly,
        contextPrefix: sideChatSync.promptBlock,
        contextSummary: sideChatSync.summary,
        onDelta: ({ runId, text, tools }) => {
          for (const t of tools || []) {
            if (!seenTools.has(t)) {
              seenTools.add(t);
              broadcastToOwner(owner, "tool", { sessionKey: key, runId, data: { name: t, phase: "start" } });
            }
          }
          broadcastToOwner(owner, "chat", {
            sessionKey: key,
            runId,
            state: "delta",
            message: { role: "assistant", content: [{ type: "text", text }] },
          });
        },
        onSteps: ({ runId, steps }) => {
          broadcastToOwner(owner, "steps", { sessionKey: key, runId, steps });
        },
        onStatus: ({ runId, text }) => {
          broadcastToOwner(owner, "status", { sessionKey: key, runId, text });
        },
        onQuestion: ({ runId, question }) => {
          broadcastToOwner(owner, "question", { sessionKey: key, runId, question });
        },
        onFinal: ({ runId, text, aborted }) => {
          syncAgySessionArtifacts(owner, agentId, key).catch(() => {});
          if (wantMirror && tgTarget && String(text || "").trim()) {
            sendSingleMessageToTelegram({
              botToken,
              chatId: tgTarget.chatId,
              threadId: tgTarget.threadId,
              role: "assistant",
              text,
              owner,
              agentId,
              mediaStore,
              fetchImpl,
              disableNotification: false,
              replyToMessageId: agyReplyToId,
            })
              .then((sent) => {
                recordMirroredMessage(stateStore, key, owner, {
                  role: "assistant",
                  text,
                  tgMsgIds: sent.tgMsgIds,
                  chatId: tgTarget.chatId,
                  threadId: tgTarget.threadId,
                });
              })
              .catch(() => {});
          } else if (tgTarget && !wantMirror && String(text || "").trim()) {
            markMirrorDesynced(stateStore, key, owner);
          }
          broadcastToOwner(owner, "chat", {
            sessionKey: key,
            runId,
            state: aborted ? "aborted" : "final",
            message: { role: "assistant", content: [{ type: "text", text }] },
          });
        },
        onError: ({ runId, error }) => {
          broadcastToOwner(owner, "chat", {
            sessionKey: key,
            runId,
            state: "error",
            errorMessage: error,
          });
        },
      });
      broadcastToOwner(owner, "sessions", { action: "sent", sessionKey: key, runId: result.runId });
      sendJson(res, 200, {
        ok: true,
        runId: result.runId,
        status: "accepted",
        engine: "agy",
        mirrored: wantMirror,
        ...(sideChatSync.summary ? { contextSummary: sideChatSync.summary } : {}),
      });
      return true;
    }

    const openclawAttachments = [];
    const largeFileNotes = [];
    const sessMeta = stateStore.getSession(key);
    const sessTitle = sessMeta?.title || String(body.sessionTitle || "");
    for (const f of attachedFiles) {
      await storageArtifacts.recordCloudArtifact(owner, agentId, {
        absPath: f.absPath,
        name: f.name,
        mime: f.mime,
        size: f.size,
        sessionKey: key,
        sessionTitle: sessTitle,
        origin: "user",
        copyIntoStorage: false,
      });
      const canSendInline =
        (f.kind === "image" && f.size <= 6 * 1024 * 1024) ||
        (f.kind !== "image" && f.size <= 20 * 1024 * 1024);
      if (canSendInline) {
        try {
          const buf = await fsp.readFile(f.absPath);
          openclawAttachments.push({
            fileName: f.name,
            mimeType: f.mime,
            content: buf.toString("base64"),
          });
        } catch {
          largeFileNotes.push(`[Прикреплён артефакт: ${f.name} -> ${f.absPath}]`);
        }
      } else {
        const mb = (f.size / (1024 * 1024)).toFixed(1);
        largeFileNotes.push(`[Прикреплён артефакт: ${f.name} (${mb} MB) -> ${f.absPath}]`);
      }
    }

    const ws = sessMeta?.workspace;
    const userBody = [rawMessage, ...largeFileNotes].filter(Boolean).join("\n\n") || "Прикреплены файлы.";
    let outgoing = userBody;
    if (ws?.mode === "vm" && ws.absPath) {
      outgoing = `[Amadeus workspace: VM dir ${ws.absPath}]\n\n${userBody}`;
    } else if (ws?.mode === "pc" && (ws.name || ws.deviceLabel)) {
      const devHint = ws.deviceLabel ? ` on device "${ws.deviceLabel}"` : "";
      const pathHint = ws.localPath ? ` (${ws.localPath})` : "";
      outgoing = `[Amadeus workspace: PC folder "${ws.name || "project"}"${devHint}${pathHint} via amadeus_* tools; clickable Explorer/artifact links supported via markdown link to explorer://rel/path or full local path]\n\n${userBody}`;
    }
    const sideChatSync = await buildSideChatParentSync(key);
    const effectiveReadOnly = Boolean(sessMeta?.readOnly);
    const prevPromptReadOnly = Boolean(sessMeta?.lastPromptReadOnly);
    const ctxHeaderParts = [];
    if (sideChatSync.summary) {
      ctxHeaderParts.push(`<!--AMADEUS_CTX_SUMMARY:${sideChatSync.summary.replace(/-->/g, "—")}-->`);
    }
    if (sideChatSync.promptBlock) ctxHeaderParts.push(sideChatSync.promptBlock);
    if (effectiveReadOnly) {
      ctxHeaderParts.push(
        "[Режим «только чтение» (read-only): НЕ изменяй, НЕ создавай и НЕ удаляй файлы, НЕ запускай команды, изменяющие состояние. Можно только читать файлы, искать и отвечать на вопросы.]"
      );
    } else if (prevPromptReadOnly) {
      ctxHeaderParts.push(
        "[Режим «только чтение» отключён — теперь при необходимости можно изменять файлы и выполнять команды.]"
      );
    }
    if (effectiveReadOnly !== prevPromptReadOnly) {
      stateStore.upsertSession(key, { owner, lastPromptReadOnly: effectiveReadOnly });
    }
    if (ctxHeaderParts.length) {
      outgoing = `<!--AMADEUS_CTX_START-->\n${ctxHeaderParts.join("\n\n")}\n<!--AMADEUS_CTX_END-->\n\n${outgoing}`;
    }

    let mirrorInfo = null;
    if (wantMirror && tgTarget) {
      const echo = await sendSingleMessageToTelegram({
        botToken,
        chatId: tgTarget.chatId,
        threadId: tgTarget.threadId,
        role: "user",
        text: rawMessage,
        files: attachedFiles,
        owner,
        agentId,
        mediaStore,
        fetchImpl,
        disableNotification: true,
      }).catch(() => ({ tgMsgIds: [], firstMsgId: undefined }));
      recordMirroredMessage(stateStore, key, owner, {
        role: "user",
        text: rawMessage,
        files: attachedFiles,
        tgMsgIds: echo.tgMsgIds,
        chatId: tgTarget.chatId,
        threadId: tgTarget.threadId,
      });
      mirrorInfo = {
        sessionKey: key,
        chatId: tgTarget.chatId,
        threadId: tgTarget.threadId,
        replyToMessageId: echo.firstMsgId,
        sentAt: Date.now(),
        sentKeys: new Set(),
      };
    } else if (tgTarget) {
      markMirrorDesynced(stateStore, key, owner);
    }

    const runId = crypto.randomUUID();
    const sentThinking = thinking || sessMeta?.thinkingLevel || String(openclawConfig?.agents?.defaults?.thinkingDefault || "");
    const sentModel = sessMeta?.model || String(openclawConfig?.agents?.defaults?.model?.primary || "");
    if (sentThinking || sentModel) {
      const prevMeta = Array.isArray(sessMeta?.turnMeta) ? sessMeta.turnMeta : [];
      const nextMeta = [...prevMeta, { ts: Date.now(), model: sentModel, thinkingLevel: sentThinking }].slice(-60);
      stateStore.upsertSession(key, { owner, turnMeta: nextMeta });
    }
    const resp = await gateway.request(
      "chat.send",
      {
        sessionKey: key,
        message: outgoing,
        ...(openclawAttachments.length ? { attachments: openclawAttachments } : {}),
        ...(thinking ? { thinking } : {}),
        deliver: false,
        idempotencyKey: runId,
      },
      60000
    );
    const finalRunId = resp?.runId || runId;
    let runSet = activeRuns.get(key);
    if (!runSet) {
      runSet = new Set();
      runSet.startedAt = Date.now();
      activeRuns.set(key, runSet);
    }
    runSet.add(finalRunId);
    setTimeout(() => {
      activeRuns.get(key)?.delete(finalRunId);
      if (activeRuns.get(key)?.size === 0) activeRuns.delete(key);
    }, 15 * 60 * 1000).unref?.();
    if (mirrorInfo) {
      pendingMirrors.set(finalRunId, mirrorInfo);
      setTimeout(() => pendingMirrors.delete(finalRunId), 15 * 60 * 1000).unref?.();
    }
    broadcastToOwner(owner, "status", { sessionKey: key, runId: finalRunId, text: "ожидание ответа…" });
    broadcastToOwner(owner, "sessions", { action: "sent", sessionKey: key, runId: finalRunId });
    sendJson(res, 200, {
      ok: true,
      runId: finalRunId,
      status: resp?.status,
      mirrored: Boolean(mirrorInfo),
      ...(sideChatSync.summary ? { contextSummary: sideChatSync.summary } : {}),
    });
    return true;
  }

  // POST /app/api/sessions/abort
  if (req.method === "POST" && pathname === "/app/api/sessions/abort") {
    const body = await readJsonBody(req);
    const key = String(body.sessionKey || "");
    if (!isSessionOwnedBy(key, owner, stateStore)) {
      sendJson(res, 403, { error: "Session does not belong to this user" });
      return true;
    }
    if (isAgySessionKey(key)) {
      agyBackend.abortTurn(key);
      sendJson(res, 200, { ok: true });
      return true;
    }
    if (body.runId) {
      pendingMirrors.delete(String(body.runId));
      activeRuns.get(key)?.delete(String(body.runId));
      if (activeRuns.get(key)?.size === 0) activeRuns.delete(key);
    } else {
      activeRuns.delete(key);
    }
    await gateway.request("chat.abort", {
      sessionKey: key,
      ...(body.runId ? { runId: String(body.runId) } : {}),
    });
    sendJson(res, 200, { ok: true });
    return true;
  }

  return false;
}
