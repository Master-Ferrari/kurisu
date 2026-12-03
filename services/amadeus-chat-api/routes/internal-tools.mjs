import crypto from "node:crypto";

import { isAgySessionKey } from "../agy-backend.mjs";
import { recordMirroredMessage, sendSingleMessageToTelegram } from "../telegram-sync.mjs";
import { isSessionOwnedBy, isValidOwner, resolveAgentForOwner } from "../user-scope.mjs";
import { readJsonBody, sendJson, telegramCall } from "./helpers.mjs";

const VALID_THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const NATIVE_TG_THREAD_RE = /:telegram:direct:[1-9]\d{0,18}:thread:[1-9]\d{0,18}:(\d+)$/;

function formatTokensShort(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
}

function localizeWindowLabel(lbl) {
  const s = String(lbl || "").trim().toLowerCase();
  if (!s) return "окно";
  if (s === "168h" || s.includes("week")) return "неделя";
  if (s === "5h" || s.includes("five hour") || s.includes("5 hour")) return "5ч";
  if (s === "24h" || s.includes("day") || s.includes("daily")) return "сутки";
  return String(lbl).trim();
}

function formatResetShort(resetAt) {
  const ms = Number(resetAt || 0) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `сброс через ${mins}м`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `сброс через ${hrs}ч ${mins % 60}м`;
  const days = Math.floor(hrs / 24);
  return `сброс через ${days}д ${hrs % 24}ч`;
}

function extractThreadId(body = {}) {
  const explicit = Number(body.threadId || 0);
  if (Number.isSafeInteger(explicit) && explicit > 0) return explicit;
  const sk = String(body.sessionKey || "").trim();
  const m = sk.match(/:thread:\d+:(\d+)$/);
  if (m) {
    const parsed = Number(m[1]);
    if (Number.isSafeInteger(parsed) && parsed > 0) return parsed;
  }
  return 0;
}

/**
 * Resolve a Telegram DM topic (`threadId`) to a linked non-native Amadeus/AGY session
 * if one actively owns this topic (`telegramMirror.enabled !== false`).
 */
function findLinkedSessionForThread(owner, threadId, stateStore, agyBackend) {
  const tid = Number(threadId || 0);
  if (!Number.isSafeInteger(tid) || tid <= 0 || !stateStore) return null;
  const ownerStr = String(owner);
  const candidates = [];
  for (const k of stateStore.listOwnedKeys(ownerStr)) {
    if (NATIVE_TG_THREAD_RE.test(k)) continue;
    const meta = stateStore.getSession(k);
    const tm = meta?.telegramMirror;
    if (!tm || typeof tm !== "object") continue;
    if (Number(tm.threadId || 0) !== tid) continue;
    if (tm.enabled === false) continue;
    if (isAgySessionKey(k)) {
      const agySess = agyBackend?.getSession?.(k);
      if (!agySess || agySess.owner !== ownerStr) continue;
      candidates.push({
        sessionKey: k,
        engine: "agy",
        linked: true,
        threadId: tid,
        score: Number(tm.lastSyncedAt || meta.updatedAt || agySess.updatedAt || 0),
      });
    } else {
      candidates.push({
        sessionKey: k,
        engine: "openclaw",
        linked: true,
        threadId: tid,
        score: Number(tm.lastSyncedAt || meta.updatedAt || 0),
      });
    }
  }
  if (!candidates.length) return null;
  candidates.sort((a, b) => (b.engine === "agy" ? 1 : 0) - (a.engine === "agy" ? 1 : 0) || b.score - a.score);
  return candidates[0];
}

function resolveTelegramSession(owner, openclawConfig, body, stateStore, agyBackend) {
  const tid = extractThreadId(body);
  if (tid > 0) {
    const linked = findLinkedSessionForThread(owner, tid, stateStore, agyBackend);
    if (linked) return linked;
  }
  const sk = String(body?.sessionKey || "").trim();
  if (sk) {
    return {
      sessionKey: sk,
      engine: isAgySessionKey(sk) ? "agy" : "openclaw",
      linked: false,
      threadId: tid,
    };
  }
  const agentId = resolveAgentForOwner(owner, openclawConfig);
  if (tid > 0) {
    return {
      sessionKey: `agent:${agentId}:telegram:direct:${owner}:thread:${owner}:${tid}`,
      engine: "openclaw",
      linked: false,
      threadId: tid,
    };
  }
  return {
    sessionKey: `agent:${agentId}:telegram:direct:${owner}`,
    engine: "openclaw",
    linked: false,
    threadId: 0,
  };
}

async function getOpenClawModels(gateway, modelsCacheRef) {
  const now = Date.now();
  if (!modelsCacheRef.models.length || now - modelsCacheRef.at > 60_000) {
    try {
      const resModels = await gateway.request("models.list", {});
      const raw = Array.isArray(resModels?.models) ? resModels.models : [];
      modelsCacheRef.at = now;
      modelsCacheRef.models = raw
        .filter((m) => m && m.id && !String(m.id).includes("-healthcare"))
        .map((m) => ({
          id: m.provider ? `${m.provider}/${m.id}` : String(m.id),
          shortId: String(m.id),
          name: String(m.name || m.id),
          provider: String(m.provider || ""),
          reasoning: Boolean(m.reasoning),
          thinkingOptions: Array.isArray(m.thinkingLevels)
            ? m.thinkingLevels.map((x) => (typeof x === "string" ? x : x?.id)).filter(Boolean)
            : m.reasoning
              ? ["low", "medium", "high", "xhigh", "max", "ultra"]
              : [],
        }));
    } catch {}
  }
  return [...modelsCacheRef.models];
}

export async function handleInternalToolsRoutes({
  req,
  res,
  pathname,
  authenticateInternalKeyOnly,
  openclawConfig,
  gateway,
  stateStore,
  adminService,
  agyBackend,
  storageArtifacts,
  mediaStore,
  dialogSearch,
  modelsCacheRef,
  pcWorkspaceProxy,
  botToken,
  fetchImpl,
  activeRuns,
  pendingMirrors,
  syncAgySessionArtifacts,
  resolveOwnerForEventKey,
  broadcastToOwner,
}) {
  // GET /internal/active-runs (deploy safety check: list active AGY & OpenClaw turns)
  if (req.method === "GET" && pathname === "/internal/active-runs") {
    authenticateInternalKeyOnly(req);
    const agyRuns = typeof agyBackend?.getActiveRuns === "function" ? agyBackend.getActiveRuns() : [];
    const openclawRuns = [];
    if (activeRuns) {
      for (const [sessionKey, runSet] of activeRuns.entries()) {
        if (runSet && runSet.size > 0) {
          openclawRuns.push({ sessionKey, count: runSet.size, runIds: [...runSet] });
        }
      }
    }
    sendJson(res, 200, {
      ok: true,
      agyRuns,
      openclawRuns,
      totalActive: agyRuns.length + openclawRuns.length,
    });
    return true;
  }
  // Resolve the parent from the trusted caller session, never from tool arguments.
  if (req.method === "POST" && pathname === "/internal/parent-context") {
    let scope;
    if (req.headers.authorization) {
      scope = pcWorkspaceProxy?.verifyAuthHeader(req.headers.authorization);
      if (scope?.purpose !== "parent-context") {
        sendJson(res, 403, { ok: false, error: "Invalid context token" });
        return true;
      }
    } else {
      authenticateInternalKeyOnly(req);
    }
    const body = await readJsonBody(req);
    const key = scope?.sessionKey ?? String(body.sessionKey || "");
    const owner = scope?.owner ?? resolveOwnerForEventKey(key);
    const result = await dialogSearch.readParent(owner, key, body.args || {});
    sendJson(res, 200, result);
    return true;
  }
  // POST /internal/pc-tools (scoped bearer-token bridge for sandboxed amadeus-pc MCP server)
  if (req.method === "POST" && pathname === "/internal/pc-tools") {
    if (!pcWorkspaceProxy) {
      sendJson(res, 503, { ok: false, error: "PC workspace proxy is not configured" });
      return true;
    }
    const scope = pcWorkspaceProxy.verifyAuthHeader(req.headers.authorization);
    if (!scope || scope.purpose !== "pc") {
      sendJson(res, 403, { ok: false, error: "Unauthorized PC workspace token" });
      return true;
    }
    const body = await readJsonBody(req, 1024 * 1024);
    const tool = String(body.tool || "").trim();
    const args = body.args && typeof body.args === "object" ? body.args : {};
    const result = await pcWorkspaceProxy.executeTool(scope, tool, args);
    sendJson(res, 200, result);
    return true;
  }
  // POST /internal/search/dialogs (cross-dialog search for the same owner)
  if (req.method === "POST" && pathname === "/internal/search/dialogs") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const parentSessionKey = String(body.parentSessionKey || "").trim();
    const owner = resolveOwnerForEventKey(parentSessionKey);
    if (!owner) {
      sendJson(res, 403, { ok: false, error: "Could not resolve owner for sessionKey" });
      return true;
    }
    const result = await dialogSearch.search({
      owner,
      scope: "all",
      currentSessionKey: parentSessionKey,
      query: body.query || "",
      includeCurrent: Boolean(body.includeCurrent),
      includeSelfChat: body.includeSelfChat !== false,
      limit: body.limit,
      maxPerDialog: body.maxPerDialog,
    });
    sendJson(res, 200, result);
    return true;
  }

  // POST /internal/search/project (in-project dialog search for the same owner)
  if (req.method === "POST" && pathname === "/internal/search/project") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const parentSessionKey = String(body.parentSessionKey || "").trim();
    const owner = resolveOwnerForEventKey(parentSessionKey);
    if (!owner) {
      sendJson(res, 403, { ok: false, error: "Could not resolve owner for sessionKey" });
      return true;
    }
    const result = await dialogSearch.search({
      owner,
      scope: "project",
      currentSessionKey: parentSessionKey,
      query: body.query || "",
      projectId: body.projectId || "",
      projectName: body.projectName || "",
      includeCurrent: Boolean(body.includeCurrent),
      includeSelfChat: false,
      limit: body.limit,
      maxPerDialog: body.maxPerDialog,
    });
    sendJson(res, 200, result);
    return true;
  }

  // POST /internal/telegram/limits (compact limits-only report for Telegram /limits)
  if (req.method === "POST" && pathname === "/internal/telegram/limits") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const owner = String(body.owner || "").trim();
    if (!isValidOwner(owner)) {
      sendJson(res, 400, { ok: false, error: "Invalid owner" });
      return true;
    }
    const agyEnabled = adminService.hasAgyAccess(owner);
    const [codexRaw, agyRes] = await Promise.all([
      gateway.request("usage.status", {}, 10_000).catch((err) => ({ _error: err?.message || "недоступно" })),
      agyEnabled ? agyBackend.getUsage({ force: false }) : Promise.resolve({ ok: false, items: [] }),
    ]);
    const since7d = Date.now() - 7 * 24 * 60 * 60 * 1000;
    const ocUsage = adminService.getOwnerUsage(owner, { sinceMs: since7d });

    const lines = ["📊 лимиты"];
    if (codexRaw && !codexRaw._error && Array.isArray(codexRaw.providers) && codexRaw.providers.length) {
      for (const p of codexRaw.providers) {
        const title = p.displayName || p.provider || "codex";
        const plan = p.plan ? ` (${p.plan})` : "";
        lines.push(`\n${title}${plan}:`);
        for (const w of Array.isArray(p.windows) ? p.windows : []) {
          const used = Math.max(0, Math.min(100, Math.round(Number(w.usedPercent ?? 0))));
          const rem = 100 - used;
          const rst = formatResetShort(w.resetAt);
          lines.push(`• ${localizeWindowLabel(w.label)}: осталось ${rem}%${rst ? ` (${rst})` : ""}`);
        }
      }
    } else {
      lines.push(`\ncodex: ${codexRaw?._error || "нет данных"}`);
    }

    if (agyEnabled) {
      if (agyRes?.ok && Array.isArray(agyRes.items) && agyRes.items.length) {
        const byGroup = new Map();
        for (const item of agyRes.items) {
          const grp = String(item.group || "AGY").trim();
          if (!byGroup.has(grp)) byGroup.set(grp, []);
          byGroup.get(grp).push(item);
        }
        for (const [grp, grpItems] of byGroup) {
          lines.push(`\nAGY · ${grp}:`);
          for (const item of grpItems) {
            const rst = formatResetShort(item.resetAt);
            lines.push(`• ${localizeWindowLabel(item.label)}: осталось ${item.remainingPercent}%${rst ? ` (${rst})` : ""}`);
          }
        }
      } else {
        lines.push(`\nAGY: ${agyRes?.error || "нет данных"}`);
      }
    }

    lines.push(
      `\nза 7 дней: ${formatTokensShort(ocUsage.totalTokens || 0)} ток. · ${Number(ocUsage.messagesCount || 0)} сообщ.`
    );

    sendJson(res, 200, { ok: true, text: lines.join("\n") });
    return true;
  }

  // POST /internal/telegram/session-info (get current model, thinkingLevel, and available options for Telegram /think & /model)
  if (req.method === "POST" && pathname === "/internal/telegram/session-info") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const owner = String(body.owner || "").trim();
    if (!isValidOwner(owner)) {
      sendJson(res, 400, { ok: false, error: "Invalid owner" });
      return true;
    }
    const resolved = resolveTelegramSession(owner, openclawConfig, body, stateStore, agyBackend);
    const key = resolved.sessionKey;
    if (!isSessionOwnedBy(key, owner, stateStore)) {
      sendJson(res, 403, { ok: false, error: "Session does not belong to this user" });
      return true;
    }
    if (isAgySessionKey(key)) {
      const agySess = agyBackend?.getSession?.(key);
      if (!agySess || agySess.owner !== owner) {
        sendJson(res, 404, { ok: false, error: "AGY session not found" });
        return true;
      }
      const meta = stateStore.getSession(key) || null;
      const agyModelsRes = await agyBackend.listModels({ force: false }).catch(() => ({ models: [] }));
      const models = Array.isArray(agyModelsRes?.models) ? agyModelsRes.models : [];
      const defaultModel = models[0]?.id || "agy/gemini-4-neon";
      const currentModel = meta?.model || agySess.model || defaultModel;
      const currentThink = meta?.thinkingLevel || agySess.thinkingLevel || "high";
      const modelObj = models.find((m) => m.id === currentModel || m.shortId === currentModel) || null;
      const thinkingOptions =
        Array.isArray(modelObj?.thinkingOptions) && modelObj.thinkingOptions.length
          ? modelObj.thinkingOptions
          : ["low", "medium", "high", "xhigh"];
      sendJson(res, 200, {
        ok: true,
        engine: "agy",
        sessionKey: key,
        model: currentModel,
        defaultModel,
        thinkingLevel: currentThink,
        thinkingOptions,
        models: models.map((m) => ({
          id: m.id,
          shortId: m.shortId || m.id,
          name: m.name || m.id,
          provider: m.provider || "agy",
          thinkingOptions: m.thinkingOptions || ["low", "medium", "high"],
        })),
      });
      return true;
    }
    const [models, listRes] = await Promise.all([
      getOpenClawModels(gateway, modelsCacheRef),
      gateway.request("sessions.list", { limit: 250 }).catch(() => ({ sessions: [] })),
    ]);
    const rawSess = (Array.isArray(listRes?.sessions) ? listRes.sessions : []).find((s) => (s.key || s.sessionKey) === key) || null;
    const meta = stateStore.getSession(key) || null;
    const defaultModel = openclawConfig?.agents?.defaults?.model?.primary || "";
    const defaultThink = openclawConfig?.agents?.defaults?.thinkingDefault || "medium";
    const currentModel =
      meta?.model ||
      (rawSess?.modelProvider && rawSess?.model ? `${rawSess.modelProvider}/${rawSess.model}` : rawSess?.model || "") ||
      defaultModel;
    const currentThink = meta?.thinkingLevel || rawSess?.thinkingLevel || rawSess?.thinkingDefault || defaultThink;
    const modelObj = models.find((m) => m.id === currentModel || m.shortId === currentModel) || null;
    const thinkingOptions =
      Array.isArray(modelObj?.thinkingOptions) && modelObj.thinkingOptions.length
        ? modelObj.thinkingOptions
        : Array.isArray(rawSess?.thinkingOptions) && rawSess.thinkingOptions.length
          ? rawSess.thinkingOptions
          : ["off", "low", "medium", "high", "xhigh"];

    sendJson(res, 200, {
      ok: true,
      engine: "openclaw",
      sessionKey: key,
      model: currentModel,
      defaultModel,
      thinkingLevel: currentThink,
      thinkingOptions,
      models: models.map((m) => ({
        id: m.id,
        shortId: m.shortId,
        name: m.name,
        provider: m.provider,
        thinkingOptions: m.thinkingOptions,
      })),
    });
    return true;
  }

  // POST /internal/telegram/session-patch (switch model or thinkingLevel from Telegram inline buttons)
  if (req.method === "POST" && pathname === "/internal/telegram/session-patch") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const owner = String(body.owner || "").trim();
    if (!isValidOwner(owner)) {
      sendJson(res, 400, { ok: false, error: "Invalid owner" });
      return true;
    }
    const resolved = resolveTelegramSession(owner, openclawConfig, body, stateStore, agyBackend);
    const key = resolved.sessionKey;
    if (!isSessionOwnedBy(key, owner, stateStore)) {
      sendJson(res, 403, { ok: false, error: "Session does not belong to this user" });
      return true;
    }
    const localPatch = { owner };
    const gwPatch = { key };
    let changed = false;

    if (typeof body.thinkingLevel === "string" && VALID_THINKING.has(body.thinkingLevel.trim())) {
      const lv = body.thinkingLevel.trim();
      localPatch.thinkingLevel = lv;
      gwPatch.thinkingLevel = lv;
      changed = true;
    }
    if (typeof body.model === "string" && body.model.trim()) {
      const cleanModel = body.model.trim().slice(0, 120);
      localPatch.model = cleanModel;
      gwPatch.model = cleanModel;
      changed = true;
    }
    if (!changed) {
      sendJson(res, 400, { ok: false, error: "Nothing valid to patch" });
      return true;
    }
    stateStore.upsertSession(key, localPatch);
    if (isAgySessionKey(key)) {
      agyBackend?.patchSession?.(key, localPatch);
    } else {
      await gateway.request("sessions.patch", gwPatch).catch(() => {});
    }
    broadcastToOwner(owner, "sessions", { action: "patched", sessionKey: key });
    sendJson(res, 200, {
      ok: true,
      engine: isAgySessionKey(key) ? "agy" : "openclaw",
      sessionKey: key,
      ...(localPatch.model ? { model: localPatch.model } : {}),
      ...(localPatch.thinkingLevel ? { thinkingLevel: localPatch.thinkingLevel } : {}),
    });
    return true;
  }

  // POST /internal/telegram/inbound (route inbound Telegram topic messages & commands into linked AGY or non-native Amadeus sessions)
  if (req.method === "POST" && pathname === "/internal/telegram/inbound") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const owner = String(body.owner || "").trim();
    if (!isValidOwner(owner)) {
      sendJson(res, 400, { ok: false, error: "Invalid owner" });
      return true;
    }
    const threadId = extractThreadId(body);
    if (!threadId) {
      sendJson(res, 200, { ok: true, claimed: false });
      return true;
    }
    const linked = findLinkedSessionForThread(owner, threadId, stateStore, agyBackend);
    if (!linked) {
      sendJson(res, 200, { ok: true, claimed: false });
      return true;
    }
    const key = linked.sessionKey;
    const agentId = resolveAgentForOwner(owner, openclawConfig);
    const rawText = String(body.text || "").trim();
    const incomingMsgId = Number(body.messageId || 0);
    const replyToMessageId = Number.isSafeInteger(incomingMsgId) && incomingMsgId > 0 ? incomingMsgId : undefined;
    const replyToBody = typeof body.replyToBody === "string" ? body.replyToBody.trim() : "";

    const replyTg = async (text) => {
      if (!botToken || !String(text || "").trim()) return;
      await telegramCall(
        botToken,
        "sendMessage",
        {
          chat_id: owner,
          message_thread_id: threadId,
          text: String(text).slice(0, 4000),
          ...(replyToMessageId ? { reply_parameters: { message_id: replyToMessageId } } : {}),
        },
        fetchImpl
      ).catch(() => {});
    };

    if (linked.engine === "agy") {
      if (!adminService.hasAgyAccess(owner)) {
        await replyTg("Доступ к AGY не включён для этого аккаунта.");
        sendJson(res, 200, { ok: true, claimed: true, engine: "agy" });
        return true;
      }
      const agySess = agyBackend?.getSession?.(key);
      if (!agySess || agySess.owner !== owner) {
        sendJson(res, 200, { ok: true, claimed: false });
        return true;
      }
      if (/^\/stop(?:@[a-z0-9_]+)?(?:\s|$)/i.test(rawText)) {
        const stopped = agyBackend.abortTurn(key);
        await replyTg(stopped ? "остановлено." : "активного ответа AGY сейчас нет.");
        sendJson(res, 200, { ok: true, claimed: true, engine: "agy", command: "stop" });
        return true;
      }
      if (/^\/(?:new|reset)(?:@[a-z0-9_]+)?(?:\s|$)/i.test(rawText)) {
        agyBackend.abortTurn(key);
        agySess.conversationId = "";
        agySess.replayContextMessages = null;
        agyBackend.patchSession(key, {});
        await replyTg("контекст AGY сброшен.");
        broadcastToOwner(owner, "sessions", { action: "patched", sessionKey: key });
        sendJson(res, 200, { ok: true, claimed: true, engine: "agy", command: "new" });
        return true;
      }
      if (!rawText) {
        sendJson(res, 200, { ok: true, claimed: true, engine: "agy" });
        return true;
      }
      if (agyBackend.hasActiveRun(key)) {
        await replyTg("Дождись завершения текущего ответа AGY или отправь /stop.");
        sendJson(res, 200, { ok: true, claimed: true, engine: "agy", busy: true });
        return true;
      }

      const effectiveText = replyToBody
        ? `[В ответ на сообщение: ${replyToBody.slice(0, 600)}]\n\n${rawText}`
        : rawText;
      const sessMeta = stateStore.getSession(key) || {};
      recordMirroredMessage(stateStore, key, owner, {
        role: "user",
        text: effectiveText,
        tgMsgIds: replyToMessageId ? [replyToMessageId] : [],
        chatId: owner,
        threadId,
      });

      const sendTyping = () => {
        if (!botToken) return;
        telegramCall(
          botToken,
          "sendChatAction",
          { chat_id: owner, message_thread_id: threadId, action: "typing" },
          fetchImpl
        ).catch(() => {});
      };
      sendTyping();
      const typingTimer = setInterval(sendTyping, 4500);
      typingTimer.unref?.();
      const stopTyping = () => clearInterval(typingTimer);

      const seenTools = new Set();
      let result;
      try {
        result = agyBackend.sendTurn({
          sessionKey: key,
          owner,
          text: effectiveText,
          model: sessMeta?.model || agySess.model,
          thinkingLevel: sessMeta?.thinkingLevel || agySess.thinkingLevel || "high",
          workspace: sessMeta?.workspace || agySess.workspace || { mode: "none" },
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
            stopTyping();
            syncAgySessionArtifacts?.(owner, agentId, key)?.catch?.(() => {});
            const lastMsg = agySess.messages?.[agySess.messages.length - 1];
            const outFiles =
              lastMsg?.role === "assistant" && Array.isArray(lastMsg.filePaths) && lastMsg.filePaths.length
                ? lastMsg.filePaths
                : [];
            if (botToken && (String(text || "").trim() || outFiles.length)) {
              sendSingleMessageToTelegram({
                botToken,
                chatId: owner,
                threadId,
                role: "assistant",
                text: String(text || ""),
                files: outFiles,
                owner,
                agentId,
                mediaStore,
                fetchImpl,
                disableNotification: false,
                replyToMessageId,
              })
                .then((sent) => {
                  recordMirroredMessage(stateStore, key, owner, {
                    role: "assistant",
                    text: String(text || ""),
                    files: outFiles,
                    tgMsgIds: sent.tgMsgIds,
                    chatId: owner,
                    threadId,
                  });
                })
                .catch(() => {});
            }
            broadcastToOwner(owner, "chat", {
              sessionKey: key,
              runId,
              state: aborted ? "aborted" : "final",
              message: { role: "assistant", content: [{ type: "text", text }] },
            });
          },
          onError: ({ runId, error }) => {
            stopTyping();
            replyTg(`⚠️ ${error || "Ошибка AGY"}`).catch(() => {});
            broadcastToOwner(owner, "chat", {
              sessionKey: key,
              runId,
              state: "error",
              errorMessage: error,
            });
          },
        });
      } catch (err) {
        stopTyping();
        await replyTg(`⚠️ ${err?.message || "Не удалось запустить AGY"}`);
        sendJson(res, 200, { ok: true, claimed: true, engine: "agy", error: err?.message || String(err) });
        return true;
      }

      broadcastToOwner(owner, "sessions", { action: "sent", sessionKey: key, runId: result.runId });
      sendJson(res, 200, { ok: true, claimed: true, engine: "agy", sessionKey: key, runId: result.runId });
      return true;
    }

    // Linked non-native OpenClaw session (started in Amadeus, then synced to a Telegram topic)
    if (!rawText) {
      sendJson(res, 200, { ok: true, claimed: true, engine: "openclaw" });
      return true;
    }
    if (/^\/stop(?:@[a-z0-9_]+)?(?:\s|$)/i.test(rawText)) {
      await gateway.request("chat.abort", { sessionKey: key }).catch(() => {});
      await replyTg("остановлено.");
      sendJson(res, 200, { ok: true, claimed: true, engine: "openclaw", command: "stop" });
      return true;
    }
    const sessMeta = stateStore.getSession(key) || {};
    const ws = sessMeta?.workspace;
    let outgoing = replyToBody ? `[В ответ на сообщение: ${replyToBody.slice(0, 600)}]\n\n${rawText}` : rawText;
    if (ws?.mode === "vm" && ws.absPath) {
      outgoing = `[Amadeus workspace: VM dir ${ws.absPath}]\n\n${outgoing}`;
    } else if (ws?.mode === "pc" && (ws.name || ws.deviceLabel)) {
      const devHint = ws.deviceLabel ? ` on device "${ws.deviceLabel}"` : "";
      const pathHint = ws.localPath ? ` (${ws.localPath})` : "";
      outgoing = `[Amadeus workspace: PC folder "${ws.name || "project"}"${devHint}${pathHint} via amadeus_* tools; clickable Explorer/artifact links supported via markdown link to explorer://rel/path or full local path]\n\n${outgoing}`;
    }
    recordMirroredMessage(stateStore, key, owner, {
      role: "user",
      text: rawText,
      tgMsgIds: replyToMessageId ? [replyToMessageId] : [],
      chatId: owner,
      threadId,
    });
    const runId = crypto.randomUUID();
    const resp = await gateway.request(
      "chat.send",
      {
        sessionKey: key,
        message: outgoing,
        deliver: false,
        idempotencyKey: runId,
      },
      60_000
    );
    const finalRunId = resp?.runId || runId;
    if (activeRuns) {
      let runSet = activeRuns.get(key);
      if (!runSet) {
        runSet = new Set();
        activeRuns.set(key, runSet);
      }
      runSet.add(finalRunId);
      setTimeout(() => {
        activeRuns.get(key)?.delete(finalRunId);
        if (activeRuns.get(key)?.size === 0) activeRuns.delete(key);
      }, 15 * 60 * 1000).unref?.();
    }
    if (pendingMirrors) {
      pendingMirrors.set(finalRunId, {
        sessionKey: key,
        chatId: owner,
        threadId,
        replyToMessageId,
        sentAt: Date.now(),
        sentKeys: new Set(),
      });
      setTimeout(() => pendingMirrors.delete(finalRunId), 15 * 60 * 1000).unref?.();
    }
    broadcastToOwner(owner, "status", { sessionKey: key, runId: finalRunId, text: "ожидание ответа…" });
    broadcastToOwner(owner, "sessions", { action: "sent", sessionKey: key, runId: finalRunId });
    sendJson(res, 200, { ok: true, claimed: true, engine: "openclaw", sessionKey: key, runId: finalRunId });
    return true;
  }

  return false;
}
