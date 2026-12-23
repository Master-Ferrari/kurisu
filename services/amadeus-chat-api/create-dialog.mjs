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

export function listDialogModels(engine, { agyEngine, codexEngine }) {
  return (engine === "agy" ? agyEngine : codexEngine).listModels();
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
  if (requested && !models.length && requested.startsWith("agy/") === (engine === "agy")) {
    if (userLimits) userLimits.assertModelAndThinking(owner, { engine, model: requested });
    return requested;
  }
  return preferredModelId(engine, models);
}

export async function createDialog({
  nodes, owner, body, caller = null, db, projectsStore, adminService, userLimits = null, agyEngine, codexEngine,
  telegramBridge, eventBus, resolveRequestedWorkspace, legacyBranchKeys,
}) {
  const projectId = String((body.projectId === undefined ? caller?.projectId : body.projectId) || "").trim();
  const project = projectId ? projectsStore.getForOwner(projectId, owner) : null;
  if (caller && projectId && !project) throw new Error("Проект не найден");
  const baseDefs = project ? project.defaults : projectsStore.getUngroupedDefaults(owner);
  const nodeId = body.nodeId || caller?.nodeId || baseDefs?.nodeId || "nd1";
  const node = nodes?.lookup(owner, nodeId);
  const codexAllowed = node ? node.engines.includes("codex") : (adminService.hasCodexAccess?.(owner) ?? true);
  const agyAllowed = node ? node.engines.includes("agy") : adminService.hasAgyAccess(owner);
  const explicitEngineRaw = body.engine !== undefined && body.engine !== null ? String(body.engine).trim().toLowerCase() : "";
  if (explicitEngineRaw && !["codex", "agy", "openclaw"].includes(explicitEngineRaw)) {
    throw new Error("Неизвестный движок");
  }
  let requested = String(body.engine || caller?.engine || baseDefs?.engine || "").trim().toLowerCase();
  if (requested === "openclaw") requested = "codex";
  if (!requested) {
    requested = codexAllowed ? "codex" : agyAllowed ? "agy" : "codex";
  } else if (!explicitEngineRaw && !caller?.engine) {
    if (requested === "codex" && !codexAllowed && agyAllowed) requested = "agy";
    else if (requested === "agy" && !agyAllowed && codexAllowed) requested = "codex";
  }
  const engine = requested === "agy" ? "agy" : "codex";
  if (engine === "agy" && !agyAllowed) {
    throw Object.assign(new Error("Нет доступа к движку AGY"), { status: 403 });
  }
  if (engine === "codex" && !codexAllowed) {
    throw Object.assign(new Error("нет доступа к движку codex"), { status: 403 });
  }

  if (nodes) {
    const adapter = nodes.resolve({ owner, nodeId, engine });
    if (engine === "agy") agyEngine = adapter;
    else codexEngine = adapter;
  }
  const defaultModel = await resolveDialogModel(engine, body.model, caller, baseDefs?.model, { agyEngine, codexEngine }, { owner, userLimits });
  const isAdmin = adminService.isAdmin(owner);
  const allowVm = Boolean(adminService?.getRights?.(owner)?.exec);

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
      : filterAllowedWorkspace(baseDefs?.workspace, { isAdmin, allowVm });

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
