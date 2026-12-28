import { BUILTIN_AMADEUS_MCPS, normalizeSessionMcps } from "./sandbox.mjs";

import { mcpDescription } from "./public/modules/mcp-descriptions.js";

const sourceOf = item => item.bindingId || item.deviceId;
const matches = (a, b) => a.name === b.name && sourceOf(a) === sourceOf(b);
const failure = error => ({ ok: false, error });

function display(text) {
  return String(text || "").replace(/[\p{Cc}\p{Cf}\s]+/gu, " ").replace(/[\[\]()]/g, "").trim().toLowerCase();
}

function describe(item) {
  const source = sourceOf(item);
  const label = item.builtin ? "Amadeus" : source.startsWith("plugin:")
    ? "плагин " + source.slice(7) : "пк " + display(item.deviceLabel);
  return { name: item.name, description: item.description, source, label };
}

export function createMcpAccess({
  db,
  pcWorkspaceProxy,
  pluginMcps,
  pcApprovals,
  eventBus,
  getRun,
  pauseWatchdog = null,
  resumeWatchdog = null,
  onMcpDecision = null,
}) {
  async function catalog(owner, clientId, forceRefresh = true) {
    const devices = await pcWorkspaceProxy.listAvailableMcps(owner, { forceRefresh });
    const disabledBuiltins = new Set(db.getDisabledBuiltinMcps?.(owner) || []);
    // The 32-server limit applies to the selection, not the whole catalog.
    const all = [
      ...Array.from(BUILTIN_AMADEUS_MCPS)
        .filter(name => !disabledBuiltins.has(name))
        .map(name => ({ name, builtin: true })),
      ...pluginMcps.list(owner, clientId).map(item => ({ ...item, deviceLabel: item.bindingId.slice(7) })),
      ...devices,
    ];
    const saved = db.getMcpDescriptions?.(owner);
    const unique = new Map();
    for (const raw of all) {
      const [item] = normalizeSessionMcps([raw]);
      if (item) unique.set(sourceOf(item) + "/" + item.name, {
        ...item, description: mcpDescription({ ...item, description: raw.description }, saved),
      });
    }
    return [...unique.values()];
  }

  async function listSnapshot(owner, { mcps = [], clientId = "", forceRefresh = false } = {}) {
    const servers = await catalog(String(owner || ""), String(clientId || ""), Boolean(forceRefresh));
    const selected = normalizeSessionMcps(mcps);
    return {
      ok: true,
      servers: servers.map(item => ({
        ...describe(item), connected: selected.some(m => matches(m, item)),
      })),
    };
  }

  async function mcpAccess(scope, body, signal) {
    const { owner, sessionKey } = scope;
    const run = getRun(sessionKey);
    if (scope.purpose !== "legacy-chat" || scope.pluginToolsEnabled || scope.clientToolsEnabled || scope.pageToolsEnabled || scope.mcpToolsEnabled || !run ||
        run.owner !== owner || !sessionKey || run.sessionKey !== sessionKey) {
      return failure("Нет активного диалога Amadeus");
    }
    const current = () => !signal?.aborted && getRun(sessionKey) === run && db.getSession(sessionKey, owner);
    const servers = await catalog(owner, run.clientId, !(body.action === "list_mcps" && body.snapshot));
    const session = current();
    if (!session) return failure("Диалог недоступен");
    const selected = normalizeSessionMcps(session.mcps);
    if (body.action === "list_mcps") {
      return { ok: true, servers: servers.map(item => ({
        ...describe(item), connected: selected.some(m => matches(m, item)),
      })) };
    }
    if (body.action !== "request_mcp" || session.readOnly) return failure("Изменение подключений недоступно");
    const name = typeof body.name === "string" ? body.name.trim().toLowerCase() : "";
    const choices = servers.filter(m => m.name === name && (body.source == null || sourceOf(m) === body.source));
    if (!choices.length) return failure("MCP не найден или не в сети. Проверь list_mcps.");
    if (choices.length > 1) return { ...failure("Уточни source для этого MCP"), choices: choices.map(describe) };
    const [item] = choices;
    const info = describe(item);
    const success = (alreadyConnected, autoRestart = false) => ({
      ok: true, ...info, connected: true, alreadyConnected, scope: "chat",
      ...(!alreadyConnected && {
        autoRestart,
        availableFrom: autoRestart ? "auto_restart" : "next_turn",
        ...(autoRestart && {
          instruction: "MCP подключён. Заверши текущий шаг без просьб написать «продолжай» — Amadeus автоматически перезапустит этот ход с новыми инструментами.",
        }),
      }),
    });
    if (selected.some(m => matches(m, item))) return success(true);
    if (!run.mcpApprovalClient && !run.approvalClient) return failure("Для подтверждения нужен запрос из окна Amadeus");
    if (selected.length >= 32) return failure("В диалоге уже выбрано 32 MCP");

    const reason = typeof body.reason === "string" ? display(body.reason).slice(0, 180) : "";
    const label = item.builtin || item.bindingId.startsWith("plugin:") ? info.label : info.label + " · " + info.source;
    const command = "подключить " + name + " · " + label +
      " к этому диалогу до отключения?" + (reason ? " цель запроса — " + reason : "");
    run.pendingMcpRequest = { name, label: info.label, reason };
    eventBus.broadcast(owner, "mcp_request", { sessionKey, request: run.pendingMcpRequest });
    pauseWatchdog?.(sessionKey);
    let answer;
    try {
      answer = await pcApprovals.requestMcp(run, name, command, signal);
    } finally {
      if (run.pendingMcpRequest?.name === name) run.pendingMcpRequest = null;
      eventBus.broadcast(owner, "mcp_request", { sessionKey, request: null });
      resumeWatchdog?.(sessionKey);
    }
    try {
      onMcpDecision?.(sessionKey, owner, {
        name,
        label: info.label,
        decision: answer?.decision,
        reason: answer?.reason,
      });
    } catch {}
    if (answer.decision !== "once") {
      return { ...failure("Доступ не выдан. Не повторяй запрос без указания пользователя."), reason: answer.reason || "denied" };
    }

    // Re-resolve the approved source and merge with the latest selection after both waits.
    const fresh = (await catalog(owner, run.clientId)).find(m => matches(m, item));
    const latest = current();
    if (!latest || latest.readOnly) return failure("Диалог недоступен для изменения");
    if (!fresh) return failure("Выбранный источник MCP больше недоступен");
    const existing = normalizeSessionMcps(latest.mcps);
    if (existing.some(m => matches(m, fresh))) return success(true);
    const mcps = normalizeSessionMcps([...existing, fresh]);
    if (mcps.length === existing.length) return failure("В диалоге уже выбрано 32 MCP");
    const updated = db.patchSession(sessionKey, owner, { mcps, touchUpdatedAt: false });
    eventBus.broadcast(owner, "sessions", { action: "mcps", sessionKey, mcps: updated.mcps });
    const autoRestart = typeof run.scheduleMcpReload === "function"
      ? Boolean(run.scheduleMcpReload(info.name))
      : false;
    return success(false, autoRestart);
  }

  mcpAccess.listSnapshot = listSnapshot;
  return mcpAccess;
}
