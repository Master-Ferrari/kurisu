import { isSessionOwnedBy, isValidOwner, resolveAgentForOwner } from "../user-scope.mjs";
import { readJsonBody, sendJson } from "./helpers.mjs";

const VALID_THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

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

function resolveTelegramSessionKey(owner, openclawConfig, { sessionKey = "", threadId = 0 } = {}) {
  const sk = String(sessionKey || "").trim();
  if (sk) return sk;
  const agentId = resolveAgentForOwner(owner, openclawConfig);
  const tid = Number(threadId || 0);
  if (Number.isSafeInteger(tid) && tid > 0) {
    return `agent:${agentId}:telegram:direct:${owner}:thread:${owner}:${tid}`;
  }
  return `agent:${agentId}:telegram:direct:${owner}`;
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
  dialogSearch,
  modelsCacheRef,
  pcWorkspaceProxy,
  resolveOwnerForEventKey,
  broadcastToOwner,
}) {
  // POST /internal/pc-tools (scoped bearer-token bridge for sandboxed amadeus-pc MCP server)
  if (req.method === "POST" && pathname === "/internal/pc-tools") {
    if (!pcWorkspaceProxy) {
      sendJson(res, 503, { ok: false, error: "PC workspace proxy is not configured" });
      return true;
    }
    const scope = pcWorkspaceProxy.verifyAuthHeader(req.headers.authorization);
    if (!scope) {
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
    const key = resolveTelegramSessionKey(owner, openclawConfig, body);
    if (!isSessionOwnedBy(key, owner, stateStore)) {
      sendJson(res, 403, { ok: false, error: "Session does not belong to this user" });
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
    const key = resolveTelegramSessionKey(owner, openclawConfig, body);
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
    await gateway.request("sessions.patch", gwPatch).catch(() => {});
    broadcastToOwner(owner, "sessions", { action: "patched", sessionKey: key });
    sendJson(res, 200, {
      ok: true,
      sessionKey: key,
      ...(localPatch.model ? { model: localPatch.model } : {}),
      ...(localPatch.thinkingLevel ? { thinkingLevel: localPatch.thinkingLevel } : {}),
    });
    return true;
  }

  return false;
}
