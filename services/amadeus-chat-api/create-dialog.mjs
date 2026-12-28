import { preferredModelId } from "./public/modules/model-selection.js";
import { filterAllowedWorkspace, normalizeSessionMcps } from "./sandbox.mjs";

export const VALID_THINKING = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
]);

export function listDialogModels(engine, { agyEngine, codexEngine, claudeEngine }) {
  const adapter = engine === "agy" ? agyEngine : engine === "claude" ? claudeEngine : codexEngine;
  return adapter ? adapter.listModels() : Promise.resolve([]);
}

function modelMatchesEnginePrefix(requested, engine) {
  if (engine === "agy") return requested.startsWith("agy/");
  if (engine === "claude") return requested.startsWith("claude/") || requested.startsWith("anthropic/");
  return !requested.startsWith("agy/") && !requested.startsWith("claude/") && !requested.startsWith("anthropic/");
}

async function resolveDialogModel(engine, model, caller, projectModel, engines, { owner = "", userLimits = null } = {}) {
  const rawModels = await listDialogModels(engine, engines).catch(() => []);
  const models = userLimits ? userLimits.filterModels(owner, engine, rawModels) : rawModels;
  if (caller?.engine === engine && model === undefined && caller.model) {
    if (userLimits) {
      const callerMeta = rawModels.find((m) => m.id === caller.model || m.shortId === caller.model) || null;
      userLimits.assertModelAndThinking(owner, { engine, model: caller.model, modelMeta: callerMeta });
    }
    return caller.model;
  }
  const requested = String(model || (caller ? "" : projectModel) || "").trim();
  const matchedRaw = rawModels.find((m) => m.id === requested || m.shortId === requested);
  if (model !== undefined && requested && userLimits) {
    userLimits.assertModelAndThinking(owner, { engine, model: matchedRaw?.id || requested, modelMeta: matchedRaw || null });
  }
  const matched = models.find((m) => m.id === requested || m.shortId === requested);
  if (matched) return matched.id;
  if (caller && model !== undefined) {
    throw new Error(models.length ? "Модель недоступна для выбранного движка. Проверь list_models." : "Не удалось проверить каталог моделей движка.");
  }
  if (requested && !models.length && modelMatchesEnginePrefix(requested, engine)) {
    if (userLimits) userLimits.assertModelAndThinking(owner, { engine, model: requested });
    return requested;
  }
  return preferredModelId(engine, models);
}

export function resolveDialogRoute({ nodes, owner, body, caller = null, projectsStore, adminService, routing, nodeLimitHistory }) {
  const projectId = String((body.projectId === undefined ? caller?.projectId : body.projectId) || "").trim();
  const project = projectId ? projectsStore.getForOwner(projectId, owner) : null;
  if (caller && projectId && !project) throw new Error("Проект не найден");
  const baseDefs = project ? project.defaults : projectsStore.getUngroupedDefaults(owner);

  const explicitEngineRaw = body.engine !== undefined && body.engine !== null ? String(body.engine).trim().toLowerCase() : "";
  if (explicitEngineRaw && !["auto", "codex", "agy", "claude", "openclaw"].includes(explicitEngineRaw)) {
    throw new Error("Неизвестный движок");
  }
  const rawDesiredEngine = String(body.engine || caller?.engine || body.preferredEngine || baseDefs?.engine || "").trim().toLowerCase();
  const wantAutoEngine = explicitEngineRaw === "auto" || (!explicitEngineRaw && rawDesiredEngine === "auto");
  const desiredEngine = rawDesiredEngine === "openclaw"
    ? "codex"
    : ["codex", "agy", "claude"].includes(rawDesiredEngine)
      ? rawDesiredEngine
      : "";

  const rawExplicitNodeId = typeof body.nodeId === "string" ? body.nodeId.trim() : "";
  const rawPreferredNodeId = String(caller?.nodeId || body.preferredNodeId || baseDefs?.nodeId || "").trim();
  const wantAutoNode = rawExplicitNodeId.toLowerCase() === "auto" || (!rawExplicitNodeId && rawPreferredNodeId.toLowerCase() === "auto");
  const explicitNodeId = rawExplicitNodeId.toLowerCase() === "auto" ? "" : rawExplicitNodeId;
  const preferredNodeId = rawPreferredNodeId.toLowerCase() === "auto" ? "" : rawPreferredNodeId;

  let routedNodeId = "";
  let routedEngine = "";
  if ((wantAutoNode || wantAutoEngine) && routing?.resolveRoute) {
    const fixedNodeId = wantAutoNode ? "" : (explicitNodeId || preferredNodeId);
    const fixedEngine = wantAutoEngine ? "" : (explicitEngineRaw && explicitEngineRaw !== "auto" ? (explicitEngineRaw === "openclaw" ? "codex" : explicitEngineRaw) : desiredEngine);
    const routeRes = routing.resolveRoute({
      owner,
      nodes,
      nodeLimitHistory,
      fixedNodeId,
      // Keep weighted choices stable while rechecking access and quotas at creation.
      random: Number.isFinite(body.routeRoll) && body.routeRoll >= 0 && body.routeRoll < 1
        ? () => body.routeRoll : Math.random,
      fixedEngine,
    });
    if (routeRes?.selected) {
      if (wantAutoNode || !explicitNodeId) routedNodeId = routeRes.selected.nodeId || "";
      if (wantAutoEngine || !explicitEngineRaw) routedEngine = routeRes.selected.engine || "";
    }
  }

  let nodeId = routedNodeId || explicitNodeId || preferredNodeId || "nd1";
  let fellBackNode = false;
  if (!routedNodeId && !explicitNodeId && nodes?.inspect) {
    const candidateInfo = preferredNodeId ? nodes.inspect(owner, preferredNodeId) : null;
    const candidateOk = Boolean(
      candidateInfo &&
      candidateInfo.online &&
      candidateInfo.engines?.length &&
      (!explicitEngineRaw || wantAutoEngine || !desiredEngine || candidateInfo.engines.includes(desiredEngine))
    );
    if (!candidateOk) {
      const accessible = nodes.list?.(owner) || [];
      const online = accessible.filter((n) => n.online && n.engines?.length);
      const targetEng = routedEngine || desiredEngine;
      const withEngine = targetEng ? online.filter((n) => n.engines.includes(targetEng)) : [];
      const fallback =
        withEngine.find((n) => n.mine) ||
        withEngine[0] ||
        online.find((n) => n.mine) ||
        online[0] ||
        (targetEng && accessible.find((n) => n.mine && n.engines?.includes(targetEng))) ||
        accessible.find((n) => n.mine) ||
        accessible[0];
      if (fallback?.id) {
        if (preferredNodeId && fallback.id !== preferredNodeId) {
          fellBackNode = true;
        }
        nodeId = fallback.id;
      }
    }
  }
  const node = nodes?.lookup(owner, nodeId);
  const codexAllowed = node ? node.engines.includes("codex") : (adminService.hasCodexAccess?.(owner) ?? true);
  const agyAllowed = node ? node.engines.includes("agy") : adminService.hasAgyAccess(owner);
  const claudeAllowed = node ? node.engines.includes("claude") : Boolean(adminService.hasClaudeAccess?.(owner));
  const allowedOrder = [
    ...(codexAllowed ? ["codex"] : []),
    ...(agyAllowed ? ["agy"] : []),
    ...(claudeAllowed ? ["claude"] : []),
  ];
  let requested = routedEngine || desiredEngine;
  if (!requested) {
    requested = allowedOrder[0] || "codex";
  } else if ((!explicitEngineRaw || wantAutoEngine) && (!caller?.engine || fellBackNode || wantAutoEngine) && !allowedOrder.includes(requested) && allowedOrder.length) {
    requested = allowedOrder[0];
  }
  const engine = requested === "agy" ? "agy" : requested === "claude" ? "claude" : "codex";
  if (engine === "agy" && !agyAllowed) {
    throw Object.assign(new Error("Нет доступа к движку AGY"), { status: 403 });
  }
  if (engine === "claude" && !claudeAllowed) {
    throw Object.assign(new Error("нет доступа к движку claude"), { status: 403 });
  }
  if (engine === "codex" && !codexAllowed) {
    throw Object.assign(new Error("нет доступа к движку codex"), { status: 403 });
  }

  return { nodeId, engine, project, baseDefs };
}

export async function createDialog({
  nodes, owner, body, caller = null, db, projectsStore, adminService, userLimits = null, agyEngine, codexEngine, claudeEngine = null,
  telegramBridge, eventBus, resolveRequestedWorkspace, legacyBranchKeys, routing = null, nodeLimitHistory = null,
}) {
  const { nodeId, engine, project, baseDefs } = resolveDialogRoute({
    nodes, owner, body, caller, projectsStore, adminService, routing, nodeLimitHistory,
  });
  if (nodes) {
    const adapter = nodes.resolve({ owner, nodeId, engine });
    if (engine === "agy") agyEngine = adapter;
    else if (engine === "claude") claudeEngine = adapter;
    else codexEngine = adapter;
  }
  const defaultModel = await resolveDialogModel(engine, body.model, caller, baseDefs?.model, { agyEngine, codexEngine, claudeEngine }, { owner, userLimits });

  const explicitThinking = typeof body.thinkingLevel === "string" && VALID_THINKING.has(body.thinkingLevel.trim())
    ? body.thinkingLevel.trim()
    : "";
  if (explicitThinking && userLimits) {
    userLimits.assertModelAndThinking(owner, { engine, thinkingLevel: explicitThinking });
  }
  const rawThinking = VALID_THINKING.has(String(body.thinkingLevel || baseDefs?.thinkingLevel || ""))
    ? String(body.thinkingLevel || baseDefs?.thinkingLevel)
    : "medium";
  const thinkingLevel = userLimits ? userLimits.clampThinking(owner, engine, rawThinking) : rawThinking;

  const resolvedWorkspace =
    body.workspace && typeof body.workspace === "object"
      ? await resolveRequestedWorkspace(body.workspace, { strictVm: false })
      : filterAllowedWorkspace(baseDefs?.workspace);

  nodes?.checkWorkspace(nodeId, resolvedWorkspace);
  const resolvedMcps = Array.isArray(body.mcps)
    ? normalizeSessionMcps(body.mcps)
    : normalizeSessionMcps(baseDefs?.mcps);

  const resolvedReadOnly =
    body.readOnly !== undefined
      ? Boolean(body.readOnly)
      : body.autoApprove === true
        ? false
        : Boolean(baseDefs?.readOnly);
  const resolvedAutoApprove =
    body.autoApprove !== undefined
      ? Boolean(body.autoApprove)
      : body.readOnly === true
        ? false
        : Boolean(baseDefs?.autoApprove);

  const parentKey = caller?.key || String(body.parentKey || "").trim();
  const legacyKeys = parentKey && legacyBranchKeys?.(parentKey);
  if (parentKey && !legacyKeys?.has(parentKey) && !db.getSession(parentKey, owner)) {
    throw Object.assign(new Error("родительский диалог не найден"), { status: 404 });
  }
  let session = db.createSession(owner, {
    nodeId, engine,
    title: body.title,
    model: defaultModel,
    thinkingLevel,
    projectId: project ? project.id : "",
    workspace: resolvedWorkspace,
    mcps: resolvedMcps,
    transferredFrom: body.transferredFrom ? String(body.transferredFrom).trim() : null,
    readIntroWords: body.readIntroWords !== undefined ? Boolean(body.readIntroWords) : baseDefs?.readIntroWords !== false,
    autoApprove: resolvedAutoApprove,
    readOnly: resolvedReadOnly,
  });

  const defaultMuted = Boolean(caller);
  const muted = typeof body.muted === "boolean" ? body.muted : defaultMuted;
  if (parentKey) db.setSessionParent(owner, session.key, parentKey, legacyKeys || undefined, { muted });

  const initialDraft =
    typeof body.initialDraft === "string" ? body.initialDraft.slice(0, 64 * 1024) : "";
  if (initialDraft) {
    db.setDraft(owner, session.key, initialDraft);
  }

  const wantTg =
    body.mirrorTelegram !== undefined
      ? Boolean(body.mirrorTelegram)
      : caller ? false : baseDefs?.mirrorTelegram !== false;

  let telegramCreated = false;
  if (wantTg) {
    const withTopic = await telegramBridge
      .ensureTopicForSession(session.key, owner)
      .catch(() => null);
    if (withTopic?.tgThreadId) {
      session = withTopic;
      telegramCreated = true;
    }
  }

  eventBus.broadcast(owner, "sessions", { action: "created", sessionKey: session.key });
  return { session, telegramCreated, ...(initialDraft ? { draftText: initialDraft } : {}) };
}

function shortModelLabel(modelId) {
  const s = String(modelId || "").trim();
  if (!s) return "";
  const idx = s.indexOf("/");
  return idx >= 0 ? s.slice(idx + 1) : s;
}

function formatTransferRoute(nodes, owner, nodeId, engine, model = "", includeModel = false) {
  const nId = String(nodeId || "nd1").trim() || "nd1";
  const info = nodes?.inspect ? nodes.inspect(owner, nId) : null;
  const nodeName = info?.name && info.name !== nId ? `${info.name} · ${nId}` : nId;
  const parts = [nodeName, String(engine || "codex")];
  if (includeModel) {
    const ml = shortModelLabel(model);
    if (ml) parts.push(ml);
  }
  return parts.join(" · ");
}

export async function resolveTargetRoute({
  nodes,
  owner,
  body = {},
  caller = null,
  baseDefs = null,
  adminService,
  userLimits = null,
  agyEngine,
  codexEngine,
  claudeEngine = null,
  routing = null,
  nodeLimitHistory = null,
}) {
  const explicitEngineRaw = body.engine !== undefined && body.engine !== null ? String(body.engine).trim().toLowerCase() : "";
  if (explicitEngineRaw && !["auto", "codex", "agy", "claude", "openclaw"].includes(explicitEngineRaw)) {
    throw new Error("Неизвестный движок");
  }
  const rawDesiredEngine = String(body.engine || caller?.engine || body.preferredEngine || baseDefs?.engine || "").trim().toLowerCase();
  const wantAutoEngine = explicitEngineRaw === "auto" || (!explicitEngineRaw && rawDesiredEngine === "auto");
  const desiredEngine = rawDesiredEngine === "openclaw"
    ? "codex"
    : ["codex", "agy", "claude"].includes(rawDesiredEngine)
      ? rawDesiredEngine
      : "";

  const rawExplicitNodeId = typeof body.nodeId === "string" ? body.nodeId.trim() : "";
  const rawPreferredNodeId = String(caller?.nodeId || body.preferredNodeId || baseDefs?.nodeId || "").trim();
  const wantAutoNode = rawExplicitNodeId.toLowerCase() === "auto" || (!rawExplicitNodeId && rawPreferredNodeId.toLowerCase() === "auto");
  const explicitNodeId = rawExplicitNodeId.toLowerCase() === "auto" ? "" : rawExplicitNodeId;
  const preferredNodeId = rawPreferredNodeId.toLowerCase() === "auto" ? "" : rawPreferredNodeId;

  let routedNodeId = "";
  let routedEngine = "";
  if ((wantAutoNode || wantAutoEngine) && routing?.resolveRoute) {
    const fixedNodeId = wantAutoNode ? "" : (explicitNodeId || preferredNodeId);
    const fixedEngine = wantAutoEngine ? "" : (explicitEngineRaw && explicitEngineRaw !== "auto" ? (explicitEngineRaw === "openclaw" ? "codex" : explicitEngineRaw) : desiredEngine);
    const routeRes = routing.resolveRoute({
      owner,
      nodes,
      nodeLimitHistory,
      fixedNodeId,
      fixedEngine,
    });
    if (routeRes?.selected) {
      if (wantAutoNode || !explicitNodeId) routedNodeId = routeRes.selected.nodeId || "";
      if (wantAutoEngine || !explicitEngineRaw) routedEngine = routeRes.selected.engine || "";
    }
  }

  let nodeId = routedNodeId || explicitNodeId || preferredNodeId || "nd1";
  let fellBackNode = false;
  if (!routedNodeId && !explicitNodeId && nodes?.inspect) {
    const candidateInfo = preferredNodeId ? nodes.inspect(owner, preferredNodeId) : null;
    const candidateOk = Boolean(
      candidateInfo &&
      candidateInfo.online &&
      candidateInfo.engines?.length &&
      (!explicitEngineRaw || wantAutoEngine || !desiredEngine || candidateInfo.engines.includes(desiredEngine))
    );
    if (!candidateOk) {
      const accessible = nodes.list?.(owner) || [];
      const online = accessible.filter((n) => n.online && n.engines?.length);
      const targetEng = routedEngine || desiredEngine;
      const withEngine = targetEng ? online.filter((n) => n.engines.includes(targetEng)) : [];
      const fallback =
        withEngine.find((n) => n.mine) ||
        withEngine[0] ||
        online.find((n) => n.mine) ||
        online[0] ||
        (targetEng && accessible.find((n) => n.mine && n.engines?.includes(targetEng))) ||
        accessible.find((n) => n.mine) ||
        accessible[0];
      if (fallback?.id) {
        if (preferredNodeId && fallback.id !== preferredNodeId) {
          fellBackNode = true;
        }
        nodeId = fallback.id;
      }
    }
  }
  const node = nodes?.lookup(owner, nodeId);
  const codexAllowed = node ? node.engines.includes("codex") : (adminService.hasCodexAccess?.(owner) ?? true);
  const agyAllowed = node ? node.engines.includes("agy") : adminService.hasAgyAccess(owner);
  const claudeAllowed = node ? node.engines.includes("claude") : Boolean(adminService.hasClaudeAccess?.(owner));
  const allowedOrder = [
    ...(codexAllowed ? ["codex"] : []),
    ...(agyAllowed ? ["agy"] : []),
    ...(claudeAllowed ? ["claude"] : []),
  ];
  let requested = routedEngine || desiredEngine;
  if (!requested) {
    requested = allowedOrder[0] || "codex";
  } else if ((!explicitEngineRaw || wantAutoEngine) && (!caller?.engine || fellBackNode || wantAutoEngine) && !allowedOrder.includes(requested) && allowedOrder.length) {
    requested = allowedOrder[0];
  }
  const engine = requested === "agy" ? "agy" : requested === "claude" ? "claude" : "codex";
  if (engine === "agy" && !agyAllowed) {
    throw Object.assign(new Error("Нет доступа к движку AGY"), { status: 403 });
  }
  if (engine === "claude" && !claudeAllowed) {
    throw Object.assign(new Error("нет доступа к движку claude"), { status: 403 });
  }
  if (engine === "codex" && !codexAllowed) {
    throw Object.assign(new Error("нет доступа к движку codex"), { status: 403 });
  }

  let effAgy = agyEngine;
  let effCodex = codexEngine;
  let effClaude = claudeEngine;
  if (nodes) {
    const adapter = nodes.resolve({ owner, nodeId, engine });
    if (engine === "agy") effAgy = adapter;
    else if (engine === "claude") effClaude = adapter;
    else effCodex = adapter;
  }
  const model = await resolveDialogModel(
    engine,
    body.model,
    caller,
    baseDefs?.model,
    { agyEngine: effAgy, codexEngine: effCodex, claudeEngine: effClaude },
    { owner, userLimits }
  );

  const explicitThinking = typeof body.thinkingLevel === "string" && VALID_THINKING.has(body.thinkingLevel.trim())
    ? body.thinkingLevel.trim()
    : "";
  if (explicitThinking && userLimits) {
    userLimits.assertModelAndThinking(owner, { engine, thinkingLevel: explicitThinking });
  }
  const rawThinking = VALID_THINKING.has(String(body.thinkingLevel || baseDefs?.thinkingLevel || ""))
    ? String(body.thinkingLevel || baseDefs?.thinkingLevel)
    : "medium";
  const thinkingLevel = userLimits ? userLimits.clampThinking(owner, engine, rawThinking) : rawThinking;

  return { nodeId, engine, model, thinkingLevel };
}

export async function transferDialog({
  sourceKey,
  nodes,
  owner,
  body = {},
  db,
  legacyReader = null,
  chatOrchestrator = null,
  projectsStore,
  adminService,
  userLimits = null,
  agyEngine,
  codexEngine,
  claudeEngine = null,
  telegramBridge,
  eventBus,
  resolveRequestedWorkspace,
  legacyBranchKeys,
  routing = null,
  nodeLimitHistory = null,
}) {
  const srcKey = String(sourceKey || body.sourceKey || "").trim();
  if (!srcKey || srcKey.startsWith("self:")) {
    throw Object.assign(new Error("Исходный диалог не найден"), { status: 404 });
  }
  const isLegacy = srcKey.startsWith("legacy:");

  // Archive (legacy:) dialogs live in a separate read-only archive DB and convert into a new v3 dialog.
  if (isLegacy) {
    const legData = legacyReader?.getSessionAndMessages(owner, srcKey, {
      limit: 1,
      overridesMap: db.getLegacyOverridesMap(owner),
    });
    if (!legData?.session) {
      throw Object.assign(new Error("Архивный диалог не найден"), { status: 404 });
    }
    const src = legData.session;
    const branch = db.getSessionBranch(owner, srcKey);
    const parentKey = branch?.parentKey || "";
    let projectId = String(src.projectId || "").trim();
    if (!projectId && parentKey && !parentKey.startsWith("legacy:")) {
      const root = db.getSession(parentKey, owner);
      if (root?.projectId) projectId = root.projectId;
    }
    const sourceEngine =
      src.engine === "agy" || src.source === "agy"
        ? "agy"
        : src.engine === "claude" || src.source === "claude"
          ? "claude"
          : "codex";
    const requestedEngine =
      body.engine !== undefined && body.engine !== null && String(body.engine).trim()
        ? String(body.engine).trim().toLowerCase()
        : "";
    const targetNodeId = typeof body.nodeId === "string" ? body.nodeId.trim() : "";
    let modelHint = body.model !== undefined ? body.model : (src.model || undefined);
    if (requestedEngine && requestedEngine !== sourceEngine && body.model === undefined) {
      modelHint = undefined;
    }
    const created = await createDialog({
      nodes,
      owner,
      body: {
        title: body.title !== undefined ? body.title : (src.title || ""),
        projectId,
        ...(targetNodeId ? { nodeId: targetNodeId } : { preferredNodeId: src.nodeId || "" }),
        ...(requestedEngine ? { engine: requestedEngine } : { preferredEngine: sourceEngine }),
        ...(modelHint !== undefined ? { model: modelHint } : {}),
        thinkingLevel: body.thinkingLevel !== undefined ? body.thinkingLevel : (src.thinkingLevel || undefined),
        workspace: src.workspace || { mode: "none" },
        readOnly: false,
        autoApprove: false,
        mirrorTelegram: body.mirrorTelegram !== undefined ? Boolean(body.mirrorTelegram) : false,
        ...(parentKey ? { parentKey, muted: Boolean(branch?.muted) } : { muted: false }),
        transferredFrom: srcKey,
      },
      db,
      projectsStore,
      adminService,
      userLimits,
      agyEngine,
      codexEngine,
      claudeEngine,
      telegramBridge,
      eventBus,
      resolveRequestedWorkspace,
      legacyBranchKeys,
      routing,
      nodeLimitHistory,
    });
    const toRoute = formatTransferRoute(nodes, owner, created.session.nodeId, created.session.engine);
    const transferMessage = db.appendMessage({
      sessionKey: created.session.key,
      owner,
      role: "system",
      kind: "transfer",
      text: `переезд: архив → ${toRoute}`,
      origin: {
        sourceKey: srcKey,
        fromNodeId: "archive",
        fromEngine: sourceEngine,
        toNodeId: created.session.nodeId,
        toEngine: created.session.engine,
        toModel: created.session.model || "",
      },
      status: "complete",
    });
    return {
      ...created,
      inPlace: false,
      sourceKey: srcKey,
      sourceSession: src,
      sourceTitle: String(src.title || "архив").trim(),
      fromNodeId: "archive",
      fromEngine: sourceEngine,
      toNodeId: created.session.nodeId,
      toEngine: created.session.engine,
      isLegacySource: true,
      transferMessage,
    };
  }

  // Regular v3 dialog: mutate in-place on the SAME session_key so messages, numbering (amadeus://chat/<id>/N),
  // drafts, attachments, MCPs, workspace, permissions, branches, snapshots, and Telegram topic stay intact.
  const src = db.getSession(srcKey, owner);
  if (!src) {
    throw Object.assign(new Error("Исходный диалог не найден"), { status: 404 });
  }
  if (chatOrchestrator?.getActiveRun?.(srcKey)) {
    throw Object.assign(new Error("дождись завершения ответа или останови его перед переносом"), { status: 409 });
  }

  const sourceEngine =
    src.engine === "agy" ? "agy" : src.engine === "claude" ? "claude" : "codex";
  const requestedEngine =
    body.engine !== undefined && body.engine !== null && String(body.engine).trim()
      ? String(body.engine).trim().toLowerCase()
      : "";
  const explicitNodeId = typeof body.nodeId === "string" ? body.nodeId.trim() : "";

  let modelHint = body.model !== undefined ? body.model : (src.model || undefined);
  if (requestedEngine && requestedEngine !== sourceEngine && body.model === undefined) {
    modelHint = undefined;
  }

  const resolved = await resolveTargetRoute({
    nodes,
    owner,
    body: {
      ...(explicitNodeId ? { nodeId: explicitNodeId } : { preferredNodeId: src.nodeId || "" }),
      ...(requestedEngine ? { engine: requestedEngine } : { preferredEngine: sourceEngine }),
      ...(modelHint !== undefined ? { model: modelHint } : {}),
      thinkingLevel: body.thinkingLevel !== undefined ? body.thinkingLevel : (src.thinkingLevel || undefined),
    },
    adminService,
    userLimits,
    agyEngine,
    codexEngine,
    claudeEngine,
    routing,
    nodeLimitHistory,
  });

  nodes?.checkWorkspace(resolved.nodeId, src.workspace || { mode: "none" });

  const existingPending =
    src.pendingTransfer && typeof src.pendingTransfer === "object" ? src.pendingTransfer : null;
  const lastMsg = db.getLastMessage ? db.getLastMessage(srcKey, { includeStreaming: true }) : null;
  const reusableNotice =
    existingPending &&
    lastMsg &&
    lastMsg.role === "system" &&
    lastMsg.kind === "transfer" &&
    (!existingPending.noticeEntryId || lastMsg.entryId === existingPending.noticeEntryId)
      ? lastMsg
      : null;

  const origFromNodeId = reusableNotice ? (existingPending.fromNodeId || src.nodeId) : src.nodeId;
  const origFromEngine = reusableNotice ? (existingPending.fromEngine || sourceEngine) : sourceEngine;
  const origFromModel = reusableNotice
    ? (existingPending.fromModel !== undefined ? String(existingPending.fromModel || "") : String(src.model || ""))
    : String(src.model || "");
  const origFromThinkingLevel = reusableNotice
    ? String(existingPending.fromThinkingLevel || src.thinkingLevel || "medium")
    : String(src.thinkingLevel || "medium");
  const origFromEngineThreadId = reusableNotice
    ? String(existingPending.fromEngineThreadId !== undefined ? existingPending.fromEngineThreadId : (src.engineThreadId || ""))
    : String(src.engineThreadId || "");
  const origFromEngineCwd = reusableNotice
    ? String(existingPending.fromEngineCwd !== undefined ? existingPending.fromEngineCwd : (src.engineCwd || ""))
    : String(src.engineCwd || "");
  const origFromContextUsed = reusableNotice
    ? Number(existingPending.fromContextUsed !== undefined ? existingPending.fromContextUsed : (src.contextUsed || 0))
    : Number(src.contextUsed || 0);
  const origFromContextLimit = reusableNotice
    ? Number(existingPending.fromContextLimit !== undefined ? existingPending.fromContextLimit : (src.contextLimit || 0))
    : Number(src.contextLimit || 0);
  const origFromContextMeasuredAt = reusableNotice
    ? Number(existingPending.fromContextMeasuredAt !== undefined ? existingPending.fromContextMeasuredAt : (src.contextMeasuredAt || 0))
    : Number(src.contextMeasuredAt || 0);
  const origFromContextInvalidatedAt = reusableNotice
    ? Number(existingPending.fromContextInvalidatedAt !== undefined ? existingPending.fromContextInvalidatedAt : (src.contextInvalidatedAt || 0))
    : Number(src.contextInvalidatedAt || 0);

  // Consecutive transfer back to the exact original route cancels the uncommitted transfer cleanly.
  if (
    reusableNotice &&
    resolved.nodeId === origFromNodeId &&
    resolved.engine === origFromEngine &&
    String(resolved.model || "") === origFromModel &&
    String(resolved.thinkingLevel || "medium") === origFromThinkingLevel
  ) {
    const restored = db.transferSessionRoute(srcKey, owner, {
      nodeId: origFromNodeId,
      engine: origFromEngine,
      model: origFromModel,
      thinkingLevel: origFromThinkingLevel,
      engineThreadId: origFromEngineThreadId,
      engineCwd: origFromEngineCwd,
      contextUsed: origFromContextUsed,
      contextLimit: origFromContextLimit,
      contextMeasuredAt: origFromContextMeasuredAt,
      contextInvalidatedAt: origFromContextInvalidatedAt,
      pendingTransfer: null,
    });
    db.deleteMessage(reusableNotice.entryId);
    eventBus.broadcast(owner, "sessions", { action: "patched", sessionKey: srcKey, transferCancelled: true });
    eventBus.broadcast(owner, "chat", {
      sessionKey: srcKey,
      state: "transfer_cancelled",
      entryId: reusableNotice.entryId,
    });
    return {
      session: restored || src,
      telegramCreated: false,
      inPlace: true,
      replaced: false,
      cancelled: true,
      removedEntryId: reusableNotice.entryId,
      sourceKey: srcKey,
      sourceSession: src,
      sourceTitle: String(src.title || "диалог").trim(),
      fromNodeId: origFromNodeId,
      fromEngine: origFromEngine,
      toNodeId: origFromNodeId,
      toEngine: origFromEngine,
      isLegacySource: false,
      transferMessage: null,
    };
  }

  const sameNodeAndEngine = resolved.nodeId === origFromNodeId && resolved.engine === origFromEngine;
  const fromRoute = formatTransferRoute(nodes, owner, origFromNodeId, origFromEngine, origFromModel, sameNodeAndEngine);
  const toRoute = formatTransferRoute(nodes, owner, resolved.nodeId, resolved.engine, resolved.model, sameNodeAndEngine);
  const noticeText = `переезд: ${fromRoute} → ${toRoute}`;
  const noticeOrigin = {
    fromNodeId: origFromNodeId,
    fromEngine: origFromEngine,
    fromModel: origFromModel,
    toNodeId: resolved.nodeId,
    toEngine: resolved.engine,
    toModel: resolved.model || "",
    thinkingLevel: resolved.thinkingLevel,
  };

  const transferMessage = reusableNotice
    ? db.updateMessage(reusableNotice.entryId, {
        text: noticeText,
        origin: noticeOrigin,
        createdAt: Date.now(),
      })
    : db.appendMessage({
        sessionKey: srcKey,
        owner,
        role: "system",
        kind: "transfer",
        text: noticeText,
        origin: noticeOrigin,
        status: "complete",
      });

  const pendingTransfer = {
    fromNodeId: origFromNodeId,
    fromEngine: origFromEngine,
    fromModel: origFromModel,
    fromThinkingLevel: origFromThinkingLevel,
    fromEngineThreadId: origFromEngineThreadId,
    fromEngineCwd: origFromEngineCwd,
    fromContextUsed: origFromContextUsed,
    fromContextLimit: origFromContextLimit,
    fromContextMeasuredAt: origFromContextMeasuredAt,
    fromContextInvalidatedAt: origFromContextInvalidatedAt,
    toNodeId: resolved.nodeId,
    toEngine: resolved.engine,
    toModel: resolved.model || "",
    thinkingLevel: resolved.thinkingLevel,
    noticeEntryId: transferMessage?.entryId || "",
    transferredAt: Date.now(),
  };

  const updated = db.transferSessionRoute(srcKey, owner, {
    nodeId: resolved.nodeId,
    engine: resolved.engine,
    model: resolved.model,
    thinkingLevel: resolved.thinkingLevel,
    pendingTransfer,
  });

  eventBus.broadcast(owner, "sessions", { action: "patched", sessionKey: srcKey, transferred: true });
  if (transferMessage) {
    eventBus.broadcast(owner, "chat", {
      sessionKey: srcKey,
      state: "transfer_notice",
      entryId: transferMessage.entryId,
      text: transferMessage.text,
      message: transferMessage,
      replaced: Boolean(reusableNotice),
    });
  }

  return {
    session: updated || src,
    telegramCreated: false,
    inPlace: true,
    replaced: Boolean(reusableNotice),
    cancelled: false,
    removedEntryId: null,
    sourceKey: srcKey,
    sourceSession: src,
    sourceTitle: String(src.title || "диалог").trim(),
    fromNodeId: origFromNodeId,
    fromEngine: origFromEngine,
    toNodeId: resolved.nodeId,
    toEngine: resolved.engine,
    isLegacySource: false,
    transferMessage,
  };
}

export async function cancelTransferDialog({
  sessionKey,
  owner,
  db,
  chatOrchestrator = null,
  eventBus,
}) {
  const key = String(sessionKey || "").trim();
  if (!key || key.startsWith("self:") || key.startsWith("legacy:")) {
    throw Object.assign(new Error("Диалог не найден"), { status: 404 });
  }
  const src = db.getSession(key, owner);
  if (!src) {
    throw Object.assign(new Error("Диалог не найден"), { status: 404 });
  }
  if (chatOrchestrator?.getActiveRun?.(key)) {
    throw Object.assign(new Error("дождись завершения ответа или останови его"), { status: 409 });
  }
  const pt = src.pendingTransfer && typeof src.pendingTransfer === "object" ? src.pendingTransfer : null;
  if (!pt || !pt.fromNodeId || !pt.fromEngine) {
    throw Object.assign(new Error("нет незавершённого переезда для отмены"), { status: 409 });
  }
  const lastMsg = db.getLastMessage ? db.getLastMessage(key, { includeStreaming: true }) : null;
  if (
    !lastMsg ||
    lastMsg.role !== "system" ||
    lastMsg.kind !== "transfer" ||
    (pt.noticeEntryId && lastMsg.entryId !== pt.noticeEntryId)
  ) {
    throw Object.assign(new Error("переезд уже совершён — отменить нельзя"), { status: 409 });
  }

  const restored = db.transferSessionRoute(key, owner, {
    nodeId: pt.fromNodeId,
    engine: pt.fromEngine,
    model: String(pt.fromModel || ""),
    thinkingLevel: String(pt.fromThinkingLevel || "medium"),
    engineThreadId: String(pt.fromEngineThreadId || ""),
    engineCwd: String(pt.fromEngineCwd || ""),
    contextUsed: Number(pt.fromContextUsed || 0),
    contextLimit: Number(pt.fromContextLimit || 0),
    contextMeasuredAt: Number(pt.fromContextMeasuredAt || 0),
    contextInvalidatedAt: Number(pt.fromContextInvalidatedAt || 0),
    pendingTransfer: null,
  });
  db.deleteMessage(lastMsg.entryId);

  eventBus.broadcast(owner, "sessions", { action: "patched", sessionKey: key, transferCancelled: true });
  eventBus.broadcast(owner, "chat", {
    sessionKey: key,
    state: "transfer_cancelled",
    entryId: lastMsg.entryId,
  });

  return {
    session: restored || src,
    removedEntryId: lastMsg.entryId,
    fromNodeId: pt.fromNodeId,
    fromEngine: pt.fromEngine,
  };
}
