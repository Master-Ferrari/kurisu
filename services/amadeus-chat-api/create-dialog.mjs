import { normalizeSessionMcps, normalizeWorkspaceSpec, workspaceItems } from "./sandbox.mjs";

export const VALID_THINKING = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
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
  if (engine === "agy") return models[0]?.id || "agy/gemini-4-neon";
  return models.find((m) => m.isDefault)?.id || models[0]?.id || "openai/gpt-6.2-astra";
}

export async function createDialog({
  owner, body, caller = null, db, projectsStore, adminService, userLimits = null, agyEngine, codexEngine,
  telegramBridge, eventBus, resolveRequestedWorkspace,
}) {
  const projectId = String((body.projectId === undefined ? caller?.projectId : body.projectId) || "").trim();
  const project = projectId ? projectsStore.getForOwner(projectId, owner) : null;
  if (caller && projectId && !project) throw new Error("Проект не найден");
  const baseDefs = project ? project.defaults : projectsStore.getUngroupedDefaults(owner);
  const codexAllowed = adminService.hasCodexAccess ? adminService.hasCodexAccess(owner) : true;
  const agyAllowed = adminService.hasAgyAccess(owner);
  const explicitEngineRaw = body.engine !== undefined && body.engine !== null ? String(body.engine).trim().toLowerCase() : "";
  if (caller && explicitEngineRaw && !["codex", "agy", "openclaw"].includes(explicitEngineRaw)) {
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

  const defaultModel = await resolveDialogModel(engine, body.model, caller, baseDefs?.model, { agyEngine, codexEngine }, { owner, userLimits });
  const isAdmin = adminService.isAdmin(owner);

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
      : isAdmin
        ? normalizeWorkspaceSpec(baseDefs?.workspace)
        : normalizeWorkspaceSpec({ mode: "multi", items: workspaceItems(baseDefs?.workspace).filter((i) => i.mode !== "host") });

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

  const title = String(body.title || "новый диалог").trim().slice(0, 120) || "новый диалог";
  let session = db.createSession(owner, {
    engine,
    title,
    model: defaultModel,
    thinkingLevel,
    projectId: project ? project.id : "",
    workspace: resolvedWorkspace,
    mcps: resolvedMcps,
    readIntroWords: body.readIntroWords !== false,
    autoApprove: resolvedAutoApprove,
    readOnly: resolvedReadOnly,
  });

  const initialDraft =
    typeof body.initialDraft === "string" ? body.initialDraft.slice(0, 64 * 1024) : "";
  if (initialDraft) {
    db.setDraft(owner, session.key, initialDraft);
  }

  const wantTg =
    body.mirrorTelegram !== undefined
      ? Boolean(body.mirrorTelegram)
      : baseDefs?.mirrorTelegram !== false;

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
