import { isValidOwner } from "../user-scope.mjs";
import { readJsonBody, sendJson, telegramCall, telegramSend } from "./helpers.mjs";

const VALID_THINKING = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
]);

function formatTokensShort(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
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
  return m ? Number(m[1]) || 0 : 0;
}

export async function handleInternalToolsRoutes({
  req,
  res,
  pathname,
  authenticateInternalKeyOnly,
  openclawConfig,
  db,
  legacyReader = null,
  chatOrchestrator,
  codexEngine,
  agyEngine,
  adminService,
  pcWorkspaceProxy,
  botToken,
  fetchImpl,
  eventBus,
}) {
  // GET /internal/active-runs (deploy safety check)
  if (req.method === "GET" && pathname === "/internal/active-runs") {
    authenticateInternalKeyOnly(req);
    const active = chatOrchestrator.listActiveRuns();
    sendJson(res, 200, {
      ok: true,
      activeRuns: active,
      agyRuns: active.filter((r) => r.sessionKey.startsWith("v3:agy:")),
      openclawRuns: active.filter((r) => !r.sessionKey.startsWith("v3:agy:")),
      totalActive: active.length,
    });
    return true;
  }

  // POST /internal/pc-tools (scoped bearer-token bridge for sandboxed amadeus-pc-mcp)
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

  // POST /internal/legacy-chat (scoped bearer-token bridge for agent read_chat / read_legacy_chat MCP tool)
  if (req.method === "POST" && pathname === "/internal/legacy-chat") {
    const scope = pcWorkspaceProxy?.verifyAuthHeader(req.headers.authorization);
    if (!scope || (scope.purpose !== "legacy-chat" && scope.purpose !== "pc")) {
      sendJson(res, 403, { ok: false, error: "Unauthorized chat-reference token" });
      return true;
    }
    const body = (await readJsonBody(req, 128 * 1024)) || {};
    const rawRef = String(body.ref || "").trim();

    if (!rawRef) {
      const v3Res = db.readChatForAgent(scope.owner, {});
      const legRes = legacyReader ? legacyReader.readForAgent(scope.owner, {}) : { archivedDialogs: [] };
      sendJson(res, 200, {
        ok: true,
        dialogs: v3Res.dialogs || [],
        archivedDialogs: legRes.dialogs || legRes.archivedDialogs || [],
      });
      return true;
    }

    const isLegacyRef =
      /amadeus:\/\/legacy\//i.test(rawRef) ||
      /^legacy:/i.test(rawRef) ||
      /\bleg_[a-f0-9]{10}\b/i.test(rawRef);

    if (isLegacyRef) {
      if (!legacyReader) {
        sendJson(res, 503, { ok: false, error: "Legacy chat archive is unavailable" });
        return true;
      }
      sendJson(res, 200, legacyReader.readForAgent(scope.owner, body));
      return true;
    }

    const v3Result = db.readChatForAgent(scope.owner, body);
    if (!v3Result.ok && legacyReader) {
      const fallbackLeg = legacyReader.readForAgent(scope.owner, body);
      if (fallbackLeg?.ok) {
        sendJson(res, 200, fallbackLeg);
        return true;
      }
    }
    sendJson(res, 200, v3Result);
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
    const [codexRes, agyRes] = await Promise.all([
      codexEngine.getRateLimits({ force: false }),
      agyEnabled ? agyEngine.getRateLimits({ force: false }) : Promise.resolve({ ok: false, items: [] }),
    ]);
    const v3Usage = db.getOwnerUsageStats(owner);

    const lines = ["📊 лимиты"];
    if (codexRes?.ok && Array.isArray(codexRes.providers) && codexRes.providers.length) {
      for (const p of codexRes.providers) {
        const plan = p.plan ? ` (${p.plan})` : "";
        lines.push(`\n${p.displayName || "Codex"}${plan}:`);
        for (const w of p.windows || []) {
          const rst = formatResetShort(w.resetAt);
          lines.push(
            `• ${w.label || "квота"}: осталось ${w.remainingPercent ?? 100 - (w.usedPercent || 0)}%${rst ? ` (${rst})` : ""}`
          );
        }
      }
    } else {
      lines.push(`\ncodex: ${codexRes?.error || "нет данных"}`);
    }

    if (agyEnabled) {
      if (agyRes?.ok && Array.isArray(agyRes.items) && agyRes.items.length) {
        lines.push("\nAGY:");
        for (const item of agyRes.items.slice(0, 6)) {
          const rst = formatResetShort(item.resetAt);
          lines.push(
            `• ${item.label || item.group}: осталось ${item.remainingPercent}%${rst ? ` (${rst})` : ""}`
          );
        }
      } else if (agyRes?.error) {
        lines.push(`\nAGY: ${agyRes.error}`);
      }
    }

    lines.push(
      `\namadeus v3: ${formatTokensShort(v3Usage.totalTokens)} ток. · ${v3Usage.messagesCount} сообщ.`
    );
    sendJson(res, 200, { ok: true, text: lines.join("\n") });
    return true;
  }

  // POST /internal/telegram/session-info (for Telegram /think & /model pickers)
  if (req.method === "POST" && pathname === "/internal/telegram/session-info") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const owner = String(body.owner || "").trim();
    if (!isValidOwner(owner)) {
      sendJson(res, 400, { ok: false, error: "Invalid owner" });
      return true;
    }
    const tid = extractThreadId(body);
    const linked = tid > 0 ? db.findSessionByTgThread(owner, tid) : null;

    if (linked && linked.tgMirrorEnabled) {
      const models =
        linked.engine === "agy"
          ? await agyEngine.listModels()
          : await codexEngine.listModels();
      const matched = models.find((m) => m.id === linked.model || m.shortId === linked.model);
      sendJson(res, 200, {
        ok: true,
        engine: linked.engine === "agy" ? "agy" : "openclaw",
        sessionKey: linked.key,
        model: linked.model,
        defaultModel: models[0]?.id || linked.model,
        thinkingLevel: linked.thinkingLevel,
        thinkingOptions: matched?.thinkingOptions || ["low", "medium", "high", "xhigh"],
        models,
      });
      return true;
    }

    // Fallback metadata for unlinked native Kurisu chats
    const codexModels = await codexEngine.listModels();
    const defModel = openclawConfig?.agents?.defaults?.model?.primary || "openai/gpt-6.2-astra";
    sendJson(res, 200, {
      ok: true,
      engine: "openclaw",
      sessionKey: String(body.sessionKey || ""),
      model: defModel,
      defaultModel: defModel,
      thinkingLevel: openclawConfig?.agents?.defaults?.thinkingDefault || "medium",
      thinkingOptions: ["low", "medium", "high", "xhigh", "max", "ultra"],
      models: codexModels,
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
    const tid = extractThreadId(body);
    const linked = tid > 0 ? db.findSessionByTgThread(owner, tid) : null;
    if (!linked || !linked.tgMirrorEnabled) {
      sendJson(res, 200, { ok: true, claimed: false });
      return true;
    }

    const patch = { touchUpdatedAt: false };
    if (typeof body.thinkingLevel === "string" && VALID_THINKING.has(body.thinkingLevel.trim())) {
      patch.thinkingLevel = body.thinkingLevel.trim();
    }
    if (typeof body.model === "string" && body.model.trim()) {
      patch.model = body.model.trim().slice(0, 120);
    }
    const updated = db.patchSession(linked.key, owner, patch);
    eventBus.broadcast(owner, "sessions", { action: "patched", sessionKey: linked.key });
    sendJson(res, 200, {
      ok: true,
      engine: updated.engine === "agy" ? "agy" : "openclaw",
      sessionKey: updated.key,
      model: updated.model,
      thinkingLevel: updated.thinkingLevel,
    });
    return true;
  }

  // POST /internal/telegram/inbound (route messages from linked Telegram topics into Amadeus v3)
  if (req.method === "POST" && pathname === "/internal/telegram/inbound") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const owner = String(body.owner || "").trim();
    if (!isValidOwner(owner)) {
      sendJson(res, 400, { ok: false, error: "Invalid owner" });
      return true;
    }

    const threadId = extractThreadId(body);
    if (threadId <= 0) {
      sendJson(res, 200, { ok: true, claimed: false });
      return true;
    }

    const linked = db.findSessionByTgThread(owner, threadId);
    if (!linked || !linked.tgMirrorEnabled) {
      sendJson(res, 200, { ok: true, claimed: false });
      return true;
    }

    const rawText = String(body.text || "").trim();
    const messageId = Number(body.messageId || 0);
    const replyToBody = String(body.replyToBody || "").trim();
    const rawMediaPaths = Array.isArray(body.mediaPaths) ? body.mediaPaths : [];

    // Deduplicate already processed inbound Telegram messages
    if (messageId > 0 && db.hasTgMessageId(owner, threadId, messageId)) {
      sendJson(res, 200, { ok: true, claimed: true, deduplicated: true });
      return true;
    }

    const replyTg = async (text) => {
      if (!botToken || !text) return;
      await telegramSend(
        botToken,
        {
          chat_id: owner,
          message_thread_id: threadId,
          text,
        },
        fetchImpl
      ).catch(() => {});
    };

    if (/^\/stop(?:@[a-z0-9_]+)?(?:\s|$)/i.test(rawText)) {
      await chatOrchestrator.abortTurn(linked.key, owner);
      await replyTg("остановлено.");
      sendJson(res, 200, { ok: true, claimed: true, engine: linked.engine, command: "stop" });
      return true;
    }

    if (/^\/compact(?:@[a-z0-9_]+)?(?:\s|$)/i.test(rawText)) {
      try {
        await chatOrchestrator.compactSession(linked.key, owner);
        if (linked.engine === "codex") await replyTg("контекст сжат.");
      } catch (err) {
        await replyTg(`⚠️ ${err?.message || "не удалось сжать контекст"}`);
      }
      sendJson(res, 200, { ok: true, claimed: true, engine: linked.engine, command: "compact" });
      return true;
    }

    const attachments = rawMediaPaths
      .filter((p) => typeof p === "string" && p.trim())
      .map((p) => ({ absPath: p.trim() }));

    if (!rawText && !attachments.length) {
      sendJson(res, 200, { ok: true, claimed: true, engine: linked.engine });
      return true;
    }

    const effectiveText = replyToBody
      ? `[В ответ на сообщение: ${replyToBody.slice(0, 600)}]\n\n${rawText}`
      : rawText;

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

    try {
      const started = chatOrchestrator.startTurn({
        sessionKey: linked.key,
        owner,
        text: effectiveText,
        attachments,
        origin: { source: "telegram" },
        inboundTgMessageId: messageId,
      });
      started.completionPromise.finally(() => clearInterval(typingTimer));
      sendJson(res, 200, {
        ok: true,
        claimed: true,
        engine: linked.engine,
        sessionKey: linked.key,
        runId: started.runId,
      });
      return true;
    } catch (err) {
      clearInterval(typingTimer);
      await replyTg(`⚠️ ${err?.message || "Не удалось запустить ход"}`);
      sendJson(res, 200, {
        ok: true,
        claimed: true,
        engine: linked.engine,
        error: err?.message || String(err),
      });
      return true;
    }
  }

  return false;
}
