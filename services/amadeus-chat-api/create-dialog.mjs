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

export async function createDialog({
  nodes, owner, body, caller = null, db, projectsStore, adminService, userLimits = null, agyEngine, codexEngine, claudeEngine = null,
  telegramBridge, eventBus, resolveRequestedWorkspace, legacyBranchKeys,
}) {
  const projectId = String((body.projectId === undefined ? caller?.projectId : body.projectId) || "").trim();
  const project = projectId ? projectsStore.getForOwner(projectId, owner) : null;
  if (caller && projectId && !project) throw new Error("Проект не найден");
  const baseDefs = project ? project.defaults : projectsStore.getUngroupedDefaults(owner);

  const explicitEngineRaw = body.engine !== undefined && body.engine !== null ? String(body.engine).trim().toLowerCase() : "";
  if (explicitEngineRaw && !["codex", "agy", "claude", "openclaw"].includes(explicitEngineRaw)) {
    throw new Error("Неизвестный движок");
  }
  const rawDesiredEngine = String(body.engine || caller?.engine || body.preferredEngine || baseDefs?.engine || "").trim().toLowerCase();
  const desiredEngine = rawDesiredEngine === "openclaw"
    ? "codex"
    : ["codex", "agy", "claude"].includes(rawDesiredEngine)
      ? rawDesiredEngine
      : "";

  const explicitNodeId = typeof body.nodeId === "string" ? body.nodeId.trim() : "";
  const preferredNodeId = String(caller?.nodeId || body.preferredNodeId || baseDefs?.nodeId || "").trim();
  let nodeId = explicitNodeId || preferredNodeId || "nd1";
  let fellBackNode = false;
  if (!explicitNodeId && nodes?.inspect) {
    const candidateInfo = preferredNodeId ? nodes.inspect(owner, preferredNodeId) : null;
    const candidateOk = Boolean(
      candidateInfo &&
      candidateInfo.online &&
      candidateInfo.engines?.length &&
      (!explicitEngineRaw || !desiredEngine || candidateInfo.engines.includes(desiredEngine))
    );
    if (!candidateOk) {
      const accessible = nodes.list?.(owner) || [];
      const online = accessible.filter((n) => n.online && n.engines?.length);
      const withEngine = desiredEngine ? online.filter((n) => n.engines.includes(desiredEngine)) : [];
      const fallback =
        withEngine.find((n) => n.mine) ||
        withEngine[0] ||
        online.find((n) => n.mine) ||
        online[0] ||
        (desiredEngine && accessible.find((n) => n.mine && n.engines?.includes(desiredEngine))) ||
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
  let requested = desiredEngine;
  if (!requested) {
    requested = allowedOrder[0] || "codex";
  } else if (!explicitEngineRaw && (!caller?.engine || fellBackNode) && !allowedOrder.includes(requested) && allowedOrder.length) {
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

export async function transferDialog({
  sourceKey,
  nodes,
  owner,
  body = {},
  db,
  legacyReader = null,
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
}) {
  const srcKey = String(sourceKey || body.sourceKey || "").trim();
  if (!srcKey || srcKey.startsWith("self:")) {
    throw Object.assign(new Error("Исходный диалог не найден"), { status: 404 });
  }
  const isLegacy = srcKey.startsWith("legacy:");
  let src = null;
  if (isLegacy) {
    const legData = legacyReader?.getSessionAndMessages(owner, srcKey, {
      limit: 1,
      overridesMap: db.getLegacyOverridesMap(owner),
    });
    if (!legData?.session) {
      throw Object.assign(new Error("Архивный диалог не найден"), { status: 404 });
    }
    src = legData.session;
  } else {
    src = db.getSession(srcKey, owner);
    if (!src) {
      throw Object.assign(new Error("Исходный диалог не найден"), { status: 404 });
    }
  }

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
      title: body.title !== undefined ? body.title : (isLegacy ? (src.title || "") : (src.autoTitle ? "" : src.title)),
      projectId,
      ...(targetNodeId ? { nodeId: targetNodeId } : { preferredNodeId: src.nodeId || "" }),
      ...(requestedEngine ? { engine: requestedEngine } : { preferredEngine: sourceEngine }),
      ...(modelHint !== undefined ? { model: modelHint } : {}),
      thinkingLevel: body.thinkingLevel !== undefined ? body.thinkingLevel : (src.thinkingLevel || undefined),
      workspace: src.workspace || { mode: "none" },
      ...(isLegacy ? {} : { mcps: Array.isArray(src.mcps) ? src.mcps : [] }),
      readOnly: !isLegacy && Boolean(src.readOnly),
      autoApprove: !isLegacy && Boolean(src.autoApprove),
      ...(isLegacy ? {} : { readIntroWords: src.readIntroWords !== false }),
      mirrorTelegram:
        body.mirrorTelegram !== undefined
          ? Boolean(body.mirrorTelegram)
          : (!isLegacy && Boolean(src.tgMirrorEnabled)),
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
  });

  const sourceTitle = String(src.title || "диалог").trim();
  const sourceRef = isLegacy
    ? String(src.legacyRef || `amadeus://legacy/${srcKey.replace(/^legacy:/, "")}`)
    : String(src.chatRef || `amadeus://chat/${srcKey.split(":").pop() || srcKey}`);

  const transferMessage = db.appendMessage({
    sessionKey: created.session.key,
    owner,
    role: "system",
    kind: "transfer",
    text: `диалог перенесён из «${sourceTitle}» (${sourceRef}) · история подключится с первым сообщением`,
    origin: { sourceKey: srcKey, sourceRef, sourceTitle },
    status: "complete",
  });

  return {
    ...created,
    sourceKey: srcKey,
    sourceSession: src,
    sourceTitle,
    sourceRef,
    isLegacySource: isLegacy,
    transferMessage,
  };
}
