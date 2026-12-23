export const WINDOW_5H_MS = 5 * 60 * 60 * 1000;
export const WINDOW_7D_MS = 7 * 24 * 60 * 60 * 1000;
export const FIVE_HOUR_RATIO = 0.2;

// Default weekly limits calibrated to ~half of an active dev week (~1900 units/week, ~380 per 5h window)
export const DEFAULT_USER_LIMITS = Object.freeze({
  enabled: false,
  codexMax: 1900,
  agyMax: 1900,
  claudeMax: 1900,
  restrictModels: false,
  allowExpensive: true,
});

const THINKING_ORDER = ["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"];

const THINKING_COST_MULTIPLIERS = Object.freeze({
  off: 0.75,
  minimal: 0.85,
  low: 0.9,
  medium: 1.0,
  high: 1.4,
  xhigh: 2.0,
  max: 3.0,
  ultra: 4.0,
  persistent: 6.0,
});

function round2(n) {
  return Math.round((Number(n) || 0) * 100) / 100;
}

function clampMax(val, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  if (n <= 0) return 0;
  return Math.min(1_000_000, Math.round(n));
}

export function normalizeUserLimits(raw) {
  if (!raw || typeof raw !== "object") {
    return { ...DEFAULT_USER_LIMITS };
  }
  const enabled = Boolean(raw.enabled);
  const restrictModels =
    raw.restrictModels !== undefined
      ? Boolean(raw.restrictModels)
      : raw.allowExpensive !== undefined
        ? Boolean(enabled && !raw.allowExpensive)
        : false;
  return {
    enabled,
    codexMax: raw.codexMax !== undefined ? clampMax(raw.codexMax, DEFAULT_USER_LIMITS.codexMax) : DEFAULT_USER_LIMITS.codexMax,
    agyMax: raw.agyMax !== undefined ? clampMax(raw.agyMax, DEFAULT_USER_LIMITS.agyMax) : DEFAULT_USER_LIMITS.agyMax,
    claudeMax: raw.claudeMax !== undefined ? clampMax(raw.claudeMax, DEFAULT_USER_LIMITS.claudeMax) : DEFAULT_USER_LIMITS.claudeMax,
    restrictModels,
    allowExpensive: !restrictModels,
  };
}

export function isModelsRestricted(limits) {
  if (!limits || typeof limits !== "object") return false;
  if (limits.restrictModels !== undefined) return Boolean(limits.restrictModels);
  return Boolean(limits.enabled && !limits.allowExpensive);
}

export function fiveHourMaxFromWeekly(weeklyMax) {
  const w = Number(weeklyMax) || 0;
  if (w <= 0) return 0;
  return Math.max(1, round2(w * FIVE_HOUR_RATIO));
}

function modelTextSignature(model, modelMeta = null) {
  return [
    String(model || ""),
    String(modelMeta?.id || ""),
    String(modelMeta?.shortId || ""),
    String(modelMeta?.name || ""),
  ]
    .join(" ")
    .toLowerCase();
}

export function isCarbonModel(model, modelMeta = null) {
  const rawId = String(modelMeta?.id || model || "").trim().toLowerCase();
  const shortId = String(modelMeta?.shortId || "").trim().toLowerCase();
  if (
    rawId === "agy/gemini-pro-orchestrator" ||
    rawId === "gemini-pro-orchestrator" ||
    shortId === "agy:gemini-pro-orchestrator" ||
    shortId === "agy:orchestrator"
  ) {
    return true;
  }
  const sig = modelTextSignature(model, modelMeta);
  return /(?:^|[^a-z0-9])carbon(?:[^a-z0-9]|$)/i.test(sig);
}

export function isExpensiveModel(engine, model, modelMeta = null) {
  return isCarbonModel(model, modelMeta);
}

export function maxAllowedThinking(engine) {
  return engine === "agy" ? "high" : "xhigh";
}

export function isExpensiveThinking(engine, thinkingLevel) {
  const lv = String(thinkingLevel || "").trim().toLowerCase();
  if (!lv) return false;
  const idx = THINKING_ORDER.indexOf(lv);
  if (idx < 0) return false;
  const maxIdx = THINKING_ORDER.indexOf(maxAllowedThinking(engine));
  return idx > maxIdx;
}

export function clampThinkingForLimits(limits, engine, thinkingLevel) {
  const lv = String(thinkingLevel || "").trim().toLowerCase();
  if (!isModelsRestricted(limits)) return lv || "medium";
  if (isExpensiveThinking(engine, lv)) return maxAllowedThinking(engine);
  return lv || "medium";
}

export function filterThinkingOptionsForLimits(limits, engine, options) {
  const list = Array.isArray(options) ? options : [];
  if (!isModelsRestricted(limits)) return [...list];
  const filtered = list.filter((lv) => !isExpensiveThinking(engine, lv));
  return filtered.length ? filtered : ["low", "medium", maxAllowedThinking(engine)];
}

export function filterModelsForLimits(limits, engine, models) {
  const list = Array.isArray(models) ? models : [];
  if (!isModelsRestricted(limits)) return list;
  return list
    .filter((m) => !isExpensiveModel(m?.engine || engine, m?.id || m?.shortId || "", m))
    .map((m) => {
      const eng = m?.engine || engine;
      return {
        ...m,
        thinkingOptions: filterThinkingOptionsForLimits(limits, eng, m?.thinkingOptions),
      };
    });
}

export function assertModelAndThinkingAllowed(limits, { engine, model, modelMeta = null, thinkingLevel = "" }) {
  if (!isModelsRestricted(limits)) return;
  const eng = engine === "agy" ? "agy" : engine === "claude" ? "claude" : "codex";
  if (model && isExpensiveModel(eng, model, modelMeta)) {
    throw Object.assign(
      new Error("дорогие модели carbon недоступны по твоему лимиту — выбери другую модель"),
      { status: 403, code: "EXPENSIVE_MODEL_RESTRICTED" }
    );
  }
  if (thinkingLevel && isExpensiveThinking(eng, thinkingLevel)) {
    const cap = maxAllowedThinking(eng);
    throw Object.assign(
      new Error(`уровень размышлений ${thinkingLevel} недоступен по твоему лимиту · максимум ${cap}`),
      { status: 403, code: "EXPENSIVE_THINKING_RESTRICTED" }
    );
  }
}

export function modelCostMultiplier(engine, model, modelMeta = null) {
  if (isCarbonModel(model, modelMeta)) return 2.5;
  const sig = modelTextSignature(model, modelMeta);
  if (/\bopus\b/i.test(sig)) return 2.0;
  if (/\bterra\b/i.test(sig)) return 1.5;
  if (/(?:^|[^a-z0-9])(hydrogen|mini|flash|haiku|nano|lite|luna|argon)(?:[^a-z0-9]|$)/i.test(sig)) {
    return 0.5;
  }
  // Standalone pro tier (excluding gemini-pro-orchestrator-neon / -argon)
  if (
    /(?:^|[^a-z0-9])pro(?:[^a-z0-9]|$)/i.test(sig) &&
    !/gemini-pro-orchestrator-(?:neon|argon)/i.test(sig) &&
    !/orchestrator\s*\((?:neon|argon)\)/i.test(sig)
  ) {
    return 1.8;
  }
  return 1.0;
}

export function thinkingCostMultiplier(thinkingLevel) {
  const lv = String(thinkingLevel || "medium").trim().toLowerCase();
  return THINKING_COST_MULTIPLIERS[lv] ?? 1.0;
}

export function contextCostMultiplier(contextUsed) {
  const ctx = Math.max(0, Number(contextUsed) || 0);
  return round2(1 + Math.max(0, ctx - 32_000) / 128_000);
}

export function isAgyClaudeModel(model) {
  const s = String(model || "").trim().toLowerCase();
  return Boolean(s && /(?:claude|opus|sonnet|haiku|gpt)/i.test(s));
}

export function countSpecialToolCalls(tools = [], generatedImagesCount = 0) {
  let imageToolCalls = 0;
  let subagentCalls = 0;
  if (Array.isArray(tools)) {
    for (const raw of tools) {
      const name = typeof raw === "string"
        ? raw
        : String(raw?.name || raw?.tool || raw?.typeName || raw?.role || "");
      const low = name.trim().toLowerCase();
      if (!low) continue;
      if (/(?:image[-_]?gen|generate[-_]?image|nano[-_]?banana|imagen)/i.test(low)) {
        imageToolCalls += 1;
      } else if (/(?:invoke_subagent|spawn_agent|collab|subagent)/i.test(low)) {
        subagentCalls += 1;
      }
    }
  }
  const genImgs = Math.max(0, Math.floor(Number(generatedImagesCount) || 0));
  return {
    imageCalls: Math.max(imageToolCalls, genImgs),
    subagentCalls,
  };
}

export function workCostMultiplier({
  engine = "codex",
  inputTokens = 0,
  outputTokens = 0,
  toolCalls = 0,
  execCalls = 0,
  outputChars = 0,
  imageCalls = 0,
  subagentCalls = 0,
} = {}) {
  const tools = Math.max(0, Number(toolCalls) || 0) + Math.max(0, Number(execCalls) || 0);
  const inTok = Math.max(0, Number(inputTokens) || 0);
  const outTok = Math.max(0, Number(outputTokens) || 0);
  const estOutTok = outTok > 0 ? outTok : Math.ceil(Math.max(0, Number(outputChars) || 0) / 4);
  const specialLoad =
    Math.max(0, Number(imageCalls) || 0) * 2.5 +
    Math.max(0, Number(subagentCalls) || 0) * 1.5;

  if ((engine === "codex" || engine === "claude") && (inTok > 0 || outTok > 0)) {
    // Codex input_tokens includes cached prompt re-reads across tool steps; discount heavily for prompt cache
    const tokenLoad = (inTok * 0.02 + estOutTok * 1.0) / 20_000;
    const toolLoad = tools * 0.2;
    return round2(1 + Math.max(tokenLoad, toolLoad) + specialLoad);
  }
  const toolLoad = tools * 0.2 + (estOutTok / 4_000) * 0.5;
  return round2(1 + toolLoad + specialLoad);
}

export function estimateInitialTurnUnits({
  engine = "codex",
  model = "",
  modelMeta = null,
  thinkingLevel = "medium",
  contextUsed = 0,
} = {}) {
  const raw =
    modelCostMultiplier(engine, model, modelMeta) *
    thinkingCostMultiplier(thinkingLevel) *
    contextCostMultiplier(contextUsed);
  return Math.max(0.25, round2(raw));
}

export function computeFinalTurnUnits({
  engine = "codex",
  model = "",
  modelMeta = null,
  thinkingLevel = "medium",
  contextUsed = 0,
  inputTokens = 0,
  outputTokens = 0,
  toolCalls = 0,
  execCalls = 0,
  outputChars = 0,
  imageCalls = 0,
  subagentCalls = 0,
} = {}) {
  const raw =
    modelCostMultiplier(engine, model, modelMeta) *
    thinkingCostMultiplier(thinkingLevel) *
    contextCostMultiplier(contextUsed) *
    workCostMultiplier({ engine, inputTokens, outputTokens, toolCalls, execCalls, outputChars, imageCalls, subagentCalls });
  return Math.max(0.25, round2(raw));
}

export function formatDurationShort(ms) {
  const diff = Math.max(0, Number(ms) || 0);
  if (diff <= 60_000) return "менее минуты";
  const mins = Math.ceil(diff / 60_000);
  const days = Math.floor(mins / (60 * 24));
  const hours = Math.floor((mins % (60 * 24)) / 60);
  const remMins = mins % 60;
  if (days > 0) return hours > 0 ? `${days}д ${hours}ч` : `${days}д`;
  if (hours > 0) return remMins > 0 ? `${hours}ч ${remMins}м` : `${hours}ч`;
  return `${remMins}м`;
}

function evaluateWindow(rows, { now, windowMs, codexMax, agyMax, claudeMax = 1900 }) {
  const cutoff = now - windowMs;
  const active = [];
  let codexUsed = 0;
  let agyUsed = 0;
  let claudeUsed = 0;
  let totalFraction = 0;

  for (const r of rows) {
    const ts = Number(r.createdAt || 0);
    const units = Number(r.units || 0);
    if (ts < cutoff || units <= 0) continue;
    const eng = r.engine === "agy" ? "agy" : r.engine === "claude" ? "claude" : "codex";
    let frac = 0;
    if (eng === "codex") {
      codexUsed += units;
      frac = codexMax > 0 ? units / codexMax : 1;
    } else if (eng === "claude") {
      claudeUsed += units;
      frac = claudeMax > 0 ? units / claudeMax : 1;
    } else {
      agyUsed += units;
      frac = agyMax > 0 ? units / agyMax : 1;
    }
    totalFraction += frac;
    active.push({ createdAt: ts, frac });
  }

  active.sort((a, b) => a.createdAt - b.createdAt);

  const usedPercent = Math.min(100, Math.round(totalFraction * 100));
  const remainingPercent = Math.max(0, 100 - usedPercent);
  const blocked = totalFraction >= 1 - 1e-9;

  let resetAt = 0;
  if (blocked && active.length > 0) {
    let rem = totalFraction;
    for (const item of active) {
      rem -= item.frac;
      if (rem < 1 - 1e-9) {
        resetAt = item.createdAt + windowMs;
        break;
      }
    }
    if (!resetAt) resetAt = active[active.length - 1].createdAt + windowMs;
  } else if (active.length > 0) {
    resetAt = active[0].createdAt + windowMs;
  }

  return {
    windowMs,
    codexUsed: round2(codexUsed),
    codexMax: round2(codexMax),
    agyUsed: round2(agyUsed),
    agyMax: round2(agyMax),
    claudeUsed: round2(claudeUsed),
    claudeMax: round2(claudeMax),
    usedFraction: round2(totalFraction),
    usedPercent,
    remainingPercent,
    blocked,
    resetAt,
    turnsCount: active.length,
  };
}

export function createUserLimitsService({ db, adminService, clock = Date.now }) {
  function getConfig(owner) {
    if (typeof adminService?.getUserLimits === "function") {
      return normalizeUserLimits(adminService.getUserLimits(owner));
    }
    return { ...DEFAULT_USER_LIMITS };
  }

  function isRestricted(owner) {
    return Boolean(getConfig(owner).enabled);
  }

  function getSnapshot(owner) {
    const now = Number(clock()) || Date.now();
    const cfg = getConfig(owner);
    const rows = db.listUsageLedgerSince(owner, now - WINDOW_7D_MS);

    const fiveHour = evaluateWindow(rows, {
      now,
      windowMs: WINDOW_5H_MS,
      codexMax: fiveHourMaxFromWeekly(cfg.codexMax),
      agyMax: fiveHourMaxFromWeekly(cfg.agyMax),
      claudeMax: fiveHourMaxFromWeekly(cfg.claudeMax),
    });
    const weekly = evaluateWindow(rows, {
      now,
      windowMs: WINDOW_7D_MS,
      codexMax: cfg.codexMax,
      agyMax: cfg.agyMax,
      claudeMax: cfg.claudeMax,
    });

    return {
      enabled: cfg.enabled,
      restrictModels: cfg.restrictModels,
      allowExpensive: cfg.allowExpensive,
      codexMax: cfg.codexMax,
      agyMax: cfg.agyMax,
      claudeMax: cfg.claudeMax,
      codexMax5h: fiveHour.codexMax,
      agyMax5h: fiveHour.agyMax,
      claudeMax5h: fiveHour.claudeMax,
      updatedAt: now,
      windows: [
        {
          id: "5h",
          label: "5 часов",
          usedPercent: fiveHour.usedPercent,
          remainingPercent: fiveHour.remainingPercent,
          resetAt: fiveHour.resetAt,
          blocked: fiveHour.blocked,
          turnsCount: fiveHour.turnsCount,
        },
        {
          id: "7d",
          label: "неделя",
          usedPercent: weekly.usedPercent,
          remainingPercent: weekly.remainingPercent,
          resetAt: weekly.resetAt,
          blocked: weekly.blocked,
          turnsCount: weekly.turnsCount,
        },
      ],
      fiveHour,
      weekly,
    };
  }

  function assertModelAndThinking(owner, { engine, model, modelMeta = null, thinkingLevel = "" }) {
    const cfg = getConfig(owner);
    assertModelAndThinkingAllowed(cfg, { engine, model, modelMeta, thinkingLevel });
  }

  function filterModels(owner, engine, models) {
    return filterModelsForLimits(getConfig(owner), engine, models);
  }

  function filterThinkingOptions(owner, engine, options) {
    return filterThinkingOptionsForLimits(getConfig(owner), engine, options);
  }

  function clampThinking(owner, engine, thinkingLevel) {
    return clampThinkingForLimits(getConfig(owner), engine, thinkingLevel);
  }

  function checkTurnAllowed(owner, { engine, model, modelMeta = null, thinkingLevel = "" }) {
    const cfg = getConfig(owner);
    assertModelAndThinkingAllowed(cfg, { engine, model, modelMeta, thinkingLevel });
    if (!cfg.enabled) return { ok: true };

    const eng = engine === "agy" ? "agy" : engine === "claude" ? "claude" : "codex";
    if (eng === "codex" && cfg.codexMax <= 0) {
      throw Object.assign(new Error("доступ к codex ограничен · лимит 0"), {
        status: 429,
        code: "USER_LIMIT_EXCEEDED",
      });
    }
    if (eng === "agy" && cfg.agyMax <= 0) {
      throw Object.assign(new Error("доступ к antigravity ограничен · лимит 0"), {
        status: 429,
        code: "USER_LIMIT_EXCEEDED",
      });
    }
    if (eng === "claude" && cfg.claudeMax <= 0) {
      throw Object.assign(new Error("доступ к claude ограничен · лимит 0"), {
        status: 429,
        code: "USER_LIMIT_EXCEEDED",
      });
    }

    const snap = getSnapshot(owner);
    const now = snap.updatedAt;

    if (snap.weekly.blocked) {
      const wait = snap.weekly.resetAt > now ? ` · обновится через ${formatDurationShort(snap.weekly.resetAt - now)}` : "";
      throw Object.assign(new Error(`недельный лимит исчерпан${wait}`), {
        status: 429,
        code: "USER_LIMIT_EXCEEDED",
        window: "7d",
        resetAt: snap.weekly.resetAt,
      });
    }
    if (snap.fiveHour.blocked) {
      const wait = snap.fiveHour.resetAt > now ? ` · обновится через ${formatDurationShort(snap.fiveHour.resetAt - now)}` : "";
      throw Object.assign(new Error(`пятичасовой лимит исчерпан${wait}`), {
        status: 429,
        code: "USER_LIMIT_EXCEEDED",
        window: "5h",
        resetAt: snap.fiveHour.resetAt,
      });
    }
    return { ok: true, snapshot: snap };
  }

  function recordTurnStart({
    runId,
    owner,
    sessionKey,
    nodeId = "",
    engine,
    model = "",
    thinkingLevel = "medium",
    source = "web",
    contextUsed = 0,
  }) {
    if (!runId || !owner) return;
    const now = Number(clock()) || Date.now();
    const units = estimateInitialTurnUnits({ engine, model, thinkingLevel, contextUsed });
    db.insertUsageLedger({
      owner: String(owner),
      sessionKey: String(sessionKey || ""),
      nodeId: String(nodeId || ""),
      runId: String(runId),
      engine: engine === "agy" ? "agy" : engine === "claude" ? "claude" : "codex",
      model: String(model || ""),
      thinkingLevel: String(thinkingLevel || "medium"),
      source: String(source || "web"),
      status: "running",
      contextUsed: Math.max(0, Math.floor(Number(contextUsed) || 0)),
      inputTokens: 0,
      outputTokens: 0,
      toolCalls: 0,
      units,
      createdAt: now,
      finishedAt: 0,
    });
  }

  function updateTurnUsage({
    runId,
    engine,
    model = "",
    thinkingLevel = "medium",
    contextUsed = 0,
    inputTokens = 0,
    outputTokens = 0,
    toolCalls = 0,
    execCalls = 0,
    outputChars = 0,
    imageCalls = 0,
    subagentCalls = 0,
  }) {
    if (!runId) return;
    const units = computeFinalTurnUnits({
      engine,
      model,
      thinkingLevel,
      contextUsed,
      inputTokens,
      outputTokens,
      toolCalls,
      execCalls,
      outputChars,
      imageCalls,
      subagentCalls,
    });
    db.updateUsageLedger(String(runId), {
      contextUsed: Math.max(0, Math.floor(Number(contextUsed) || 0)),
      inputTokens: Math.max(0, Math.floor(Number(inputTokens) || 0)),
      outputTokens: Math.max(0, Math.floor(Number(outputTokens) || 0)),
      toolCalls: Math.max(0, Math.floor((Number(toolCalls) || 0) + (Number(execCalls) || 0))),
      units,
    });
  }

  function finishTurn({
    runId,
    engine,
    model = "",
    thinkingLevel = "medium",
    status = "complete",
    contextUsed = 0,
    inputTokens = 0,
    outputTokens = 0,
    toolCalls = 0,
    execCalls = 0,
    outputChars = 0,
    imageCalls = 0,
    subagentCalls = 0,
    hadOutput = true,
  }) {
    if (!runId) return;
    const now = Number(clock()) || Date.now();
    const chargeZero = status === "error" && !hadOutput && (Number(toolCalls) || 0) === 0 && (Number(execCalls) || 0) === 0;
    const units = chargeZero
      ? 0
      : computeFinalTurnUnits({
          engine,
          model,
          thinkingLevel,
          contextUsed,
          inputTokens,
          outputTokens,
          toolCalls,
          execCalls,
          outputChars,
          imageCalls,
          subagentCalls,
        });
    db.updateUsageLedger(String(runId), {
      status: String(status || "complete"),
      contextUsed: Math.max(0, Math.floor(Number(contextUsed) || 0)),
      inputTokens: Math.max(0, Math.floor(Number(inputTokens) || 0)),
      outputTokens: Math.max(0, Math.floor(Number(outputTokens) || 0)),
      toolCalls: Math.max(0, Math.floor((Number(toolCalls) || 0) + (Number(execCalls) || 0))),
      units,
      finishedAt: now,
    });
  }

  function getPersonalRollingStats(owner) {
    const now = Number(clock()) || Date.now();
    const rows = db.listUsageLedgerSince(owner, now - WINDOW_7D_MS);
    const summarize = (windowMs) => {
      const cutoff = now - windowMs;
      let turnsCount = 0;
      let units = 0;
      let codexUnits = 0;
      let agyUnits = 0;
      let agyClaudeUnits = 0;
      let claudeUnits = 0;
      let inputTokens = 0;
      let outputTokens = 0;
      let toolCalls = 0;
      let earliestTs = 0;
      for (const r of rows) {
        const ts = Number(r.createdAt || 0);
        if (ts < cutoff) continue;
        turnsCount += 1;
        if (!earliestTs || ts < earliestTs) earliestTs = ts;
        const u = Math.max(0, Number(r.units || 0));
        units += u;
        if (r.engine === "agy") {
          if (isAgyClaudeModel(r.model)) agyClaudeUnits += u;
          else agyUnits += u;
        } else if (r.engine === "claude") {
          claudeUnits += u;
        } else {
          codexUnits += u;
        }
        inputTokens += Math.max(0, Number(r.inputTokens || 0));
        outputTokens += Math.max(0, Number(r.outputTokens || 0));
        toolCalls += Math.max(0, Number(r.toolCalls || 0));
      }
      return {
        windowMs,
        turnsCount,
        units: round2(units),
        codexUnits: round2(codexUnits),
        agyUnits: round2(agyUnits),
        agyClaudeUnits: round2(agyClaudeUnits),
        claudeUnits: round2(claudeUnits),
        inputTokens,
        outputTokens,
        totalTokens: inputTokens + outputTokens,
        toolCalls,
        resetAt: earliestTs > 0 ? earliestTs + windowMs : 0,
      };
    };
    return {
      updatedAt: now,
      window5h: summarize(WINDOW_5H_MS),
      window7d: summarize(WINDOW_7D_MS),
    };
  }

  function formatTelegramLimitsReport(owner, v3Usage) {
    const snap = getSnapshot(owner);
    const now = snap.updatedAt;
    const lines = ["📊 личные лимиты"];
    for (const w of snap.windows) {
      const rst = w.resetAt > now ? ` · обновление через ${formatDurationShort(w.resetAt - now)}` : "";
      lines.push(`• ${w.label}: осталось ${w.remainingPercent}%${rst}`);
    }
    if (!snap.allowExpensive) {
      lines.push("• дорогие модели и сверхвысокий effort: выкл");
    }
    if (v3Usage) {
      const tok = Number(v3Usage.totalTokens || 0);
      const tokStr = tok >= 1e6 ? `${(tok / 1e6).toFixed(2)}M` : tok >= 1e3 ? `${(tok / 1e3).toFixed(1)}k` : String(tok);
      lines.push(`\namadeus v3: ${tokStr} ток. · ${v3Usage.messagesCount || 0} сообщ.`);
    }
    return lines.join("\n");
  }

  return {
    getConfig,
    isRestricted,
    getSnapshot,
    getPersonalRollingStats,
    assertModelAndThinking,
    filterModels,
    filterThinkingOptions,
    clampThinking,
    checkTurnAllowed,
    recordTurnStart,
    updateTurnUsage,
    finishTurn,
    formatTelegramLimitsReport,
  };
}
