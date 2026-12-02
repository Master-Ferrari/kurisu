import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { isAgySessionKey } from "./agy-backend.mjs";
import { extractEventText } from "./routes/helpers.mjs";
import { formatHistoryMessages, isValidOwner } from "./user-scope.mjs";

export const SUBAGENT_PRESETS = [
  {
    id: "researcher",
    label: "исследователь",
    defaultEngine: "openclaw",
    defaultMode: "read-only",
    defaultThinking: "medium",
    systemPrompt:
      "Ты субагент-исследователь. Изучи вопрос, код или веб-источники и верни структурированную, краткую выжимку с фактами и путями к файлам.",
  },
  {
    id: "coder",
    label: "разработчик",
    defaultEngine: "openclaw",
    defaultMode: "write",
    defaultThinking: "high",
    systemPrompt:
      "Ты субагент-разработчик. Аккуратно выполни поставленную инженерную задачу, проверь изменения и коротко отчитайся о результате.",
  },
  {
    id: "reviewer",
    label: "ревьюер",
    defaultEngine: "openclaw",
    defaultMode: "read-only",
    defaultThinking: "high",
    systemPrompt:
      "Ты субагент-ревьюер. Найди баги, уязвимости, граничные случаи и регрессии. Не меняй файлы — дай чёткий список замечаний по приоритету.",
  },
  {
    id: "artist",
    label: "художник",
    defaultEngine: "agy",
    defaultMode: "write",
    defaultThinking: "medium",
    systemPrompt:
      "Ты субагент-художник и дизайнер (AGY). Сгенерируй требуемое изображение или визуальный артефакт (используя image-generator при необходимости) и укажи точный путь к созданному файлу.",
  },
  {
    id: "custom",
    label: "своя задача",
    defaultEngine: "openclaw",
    defaultMode: "read-only",
    defaultThinking: "medium",
    systemPrompt: "",
  },
];

const PRESET_MAP = new Map(SUBAGENT_PRESETS.map((p) => [p.id, p]));
const VALID_THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);

export function isSubagentSessionKey(key, stateStore = null) {
  if (typeof key !== "string" || !key) return false;
  if (/:subagent:/.test(key) || /:amadeus:direct:\d+:sub-/.test(key)) return true;
  const meta = stateStore?.getSession(key);
  return Boolean(meta?.isSubagent || meta?.hidden);
}

export function createSubagentManager({
  filePath = null,
  maxConcurrentPerOwner = 3,
  maxStoredPerOwner = 80,
  gateway,
  agyBackend,
  stateStore,
  adminService,
  mediaStore,
  storageArtifacts,
  broadcastToOwner = () => {},
  syncAgySessionArtifacts = async () => {},
} = {}) {
  /** @type {Map<string, object>} id -> subagent record */
  const records = new Map();
  /** @type {Map<string, string>} childSessionKey -> subagent id */
  const byChildKey = new Map();
  /** @type {Map<string, Array<(rec: object) => void>>} id -> completion waiters */
  const completionWaiters = new Map();

  if (filePath && fs.existsSync(filePath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (raw && Array.isArray(raw.items)) {
        for (const rec of raw.items) {
          if (!rec || typeof rec !== "object" || !rec.id || !isValidOwner(String(rec.owner || ""))) continue;
          // Any run that was "running" before process restart is now stale/aborted
          if (rec.status === "running") {
            rec.status = "aborted";
            rec.error = rec.error || "прервано при перезапуске сервиса";
            rec.finishedAt = rec.finishedAt || Date.now();
          }
          records.set(rec.id, rec);
          if (rec.childSessionKey) byChildKey.set(rec.childSessionKey, rec.id);
        }
      }
    } catch {}
  }

  function persist() {
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const items = [...records.values()];
      const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify({ items }, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, filePath);
    } catch {}
  }

  function pruneOwner(owner) {
    const mine = [...records.values()]
      .filter((r) => r.owner === owner)
      .sort((a, b) => Number(b.startedAt || 0) - Number(a.startedAt || 0));
    if (mine.length <= maxStoredPerOwner) return;
    for (const old of mine.slice(maxStoredPerOwner)) {
      if (old.status === "running") continue;
      records.delete(old.id);
      if (old.childSessionKey) byChildKey.delete(old.childSessionKey);
    }
  }

  function formatSummary(rec) {
    return {
      id: rec.id,
      owner: rec.owner,
      parentSessionKey: rec.parentSessionKey,
      childSessionKey: rec.childSessionKey || "",
      engine: rec.engine,
      preset: rec.preset || "custom",
      role: rec.role || "субагент",
      mode: rec.mode || "read-only",
      model: rec.model || "",
      thinkingLevel: rec.thinkingLevel || "medium",
      prompt: rec.prompt || "",
      status: rec.status || "done",
      tools: Array.isArray(rec.tools) ? rec.tools.slice(-12) : [],
      outputPreview: String(rec.outputText || "").replace(/\s+/g, " ").trim().slice(0, 220),
      outputText: String(rec.outputText || ""),
      error: rec.error || "",
      filesCount: Array.isArray(rec.files) ? rec.files.length : 0,
      artifactsCount: Array.isArray(rec.artifacts) ? rec.artifacts.length : 0,
      native: Boolean(rec.native),
      canFollowUp: !rec.native && Boolean(rec.childSessionKey),
      startedAt: Number(rec.startedAt || 0),
      updatedAt: Number(rec.updatedAt || 0),
      finishedAt: Number(rec.finishedAt || 0),
    };
  }

  function emitUpdate(rec, action = "update") {
    broadcastToOwner(rec.owner, "subagent", {
      action,
      parentSessionKey: rec.parentSessionKey,
      subagent: formatSummary(rec),
    });
  }

  function resolveWaiters(rec) {
    const list = completionWaiters.get(rec.id);
    if (!list || !list.length) return;
    completionWaiters.delete(rec.id);
    for (const fn of list) {
      try {
        fn(rec);
      } catch {}
    }
  }

  function countActiveForOwner(owner) {
    let n = 0;
    for (const r of records.values()) {
      if (r.owner === String(owner) && r.status === "running" && !r.native) n++;
    }
    return n;
  }

  function buildSubagentPrompt({ presetObj, role, mode, prompt, workspace }) {
    const lines = [];
    lines.push(`[Amadeus subagent | роль: ${role || presetObj?.label || "субагент"} | режим: ${mode}]`);
    if (presetObj?.systemPrompt) lines.push(presetObj.systemPrompt);
    if (mode === "read-only") {
      lines.push("ВАЖНО: режим read-only — НЕ изменяй, НЕ создавай и НЕ удаляй файлы и не запускай модифицирующие команды.");
    }
    if (workspace?.mode === "vm" && workspace.absPath) {
      lines.push(`[Amadeus workspace: VM dir ${workspace.absPath}]`);
    } else if (workspace?.mode === "pc" && (workspace.name || workspace.deviceLabel)) {
      const devHint = workspace.deviceLabel ? ` on device "${workspace.deviceLabel}"` : "";
      const pathHint = workspace.localPath ? ` (${workspace.localPath})` : "";
      lines.push(`[Amadeus workspace: PC folder "${workspace.name || "project"}"${devHint}${pathHint} via amadeus_* tools]`);
    }
    return `${lines.join("\n")}\n\n${prompt}`;
  }

  function listForOwner(owner, { parentSessionKey = "" } = {}) {
    const ownerStr = String(owner || "");
    const pKey = String(parentSessionKey || "").trim();
    const items = [];
    for (const rec of records.values()) {
      if (rec.owner !== ownerStr) continue;
      if (pKey && rec.parentSessionKey !== pKey) continue;
      items.push(formatSummary(rec));
    }
    items.sort((a, b) => {
      const ar = a.status === "running" ? 1 : 0;
      const br = b.status === "running" ? 1 : 0;
      if (ar !== br) return br - ar;
      return (b.updatedAt || b.startedAt) - (a.updatedAt || a.startedAt);
    });
    return {
      presets: SUBAGENT_PRESETS.map((p) => ({
        id: p.id,
        label: p.label,
        defaultEngine: p.defaultEngine,
        defaultMode: p.defaultMode,
        defaultThinking: p.defaultThinking,
      })),
      maxConcurrent: maxConcurrentPerOwner,
      activeCount: countActiveForOwner(ownerStr),
      items,
    };
  }

  function getForOwner(id, owner) {
    const rec = records.get(String(id || ""));
    if (!rec || rec.owner !== String(owner || "")) return null;
    return rec;
  }

  async function spawn({
    owner,
    agentId,
    parentSessionKey,
    engine = "",
    preset = "researcher",
    role = "",
    mode = "",
    model = "",
    thinkingLevel = "",
    prompt = "",
  }) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) throw Object.assign(new Error("Invalid owner"), { status: 400 });
    const cleanPrompt = String(prompt || "").trim();
    if (!cleanPrompt) throw Object.assign(new Error("Задача субагента не может быть пустой"), { status: 400 });

    const activeCnt = countActiveForOwner(ownerStr);
    if (activeCnt >= maxConcurrentPerOwner) {
      throw Object.assign(
        new Error(`Достигнут лимит активных субагентов (${maxConcurrentPerOwner}) — дождись завершения или останови один из них`),
        { status: 429 }
      );
    }

    const presetObj = PRESET_MAP.get(String(preset || "researcher")) || PRESET_MAP.get("custom");
    let chosenEngine = engine === "agy" || engine === "openclaw" ? engine : presetObj.defaultEngine;
    if (chosenEngine === "agy" && !adminService?.hasAgyAccess?.(ownerStr)) {
      if (engine === "agy") {
        throw Object.assign(new Error("Доступ к AGY не включён для этого аккаунта"), { status: 403 });
      }
      chosenEngine = "openclaw";
    }
    const chosenMode = mode === "write" || mode === "read-only" ? mode : presetObj.defaultMode;
    const chosenRole = String(role || "").trim().slice(0, 48) || presetObj.label;
    const chosenThinking = VALID_THINKING.has(thinkingLevel) ? thinkingLevel : presetObj.defaultThinking;

    const parentMeta = stateStore?.getSession(parentSessionKey) || null;
    const parentWs = parentMeta?.workspace || { mode: "none" };
    const id = "sub_" + crypto.randomBytes(6).toString("hex");
    const now = Date.now();

    const fullPrompt = buildSubagentPrompt({
      presetObj,
      role: chosenRole,
      mode: chosenMode,
      prompt: cleanPrompt,
      workspace: parentWs,
    });

    if (chosenEngine === "agy") {
      if (!agyBackend?.isInstalled?.()) {
        throw Object.assign(new Error("AGY CLI не установлен на сервере"), { status: 503 });
      }
      const created = agyBackend.createSession(ownerStr, {
        title: `субагент: ${chosenRole}`,
        model: typeof model === "string" && model.startsWith("agy/") ? model : "",
        thinkingLevel: chosenThinking,
        hidden: true,
        parentSessionKey,
      });
      stateStore?.upsertSession(created.key, {
        owner: ownerStr,
        title: `субагент: ${chosenRole}`,
        model: created.model,
        thinkingLevel: created.thinkingLevel,
        workspace: parentWs,
        isSubagent: true,
        hidden: true,
        parentSessionKey,
      });
      const rec = {
        id,
        owner: ownerStr,
        parentSessionKey,
        childSessionKey: created.key,
        engine: "agy",
        preset: presetObj.id,
        role: chosenRole,
        mode: chosenMode,
        model: created.model,
        thinkingLevel: created.thinkingLevel,
        prompt: cleanPrompt,
        status: "running",
        tools: [],
        outputText: "",
        error: "",
        files: [],
        artifacts: [],
        native: false,
        startedAt: now,
        updatedAt: now,
        finishedAt: 0,
        runId: "",
      };
      records.set(id, rec);
      byChildKey.set(created.key, id);
      pruneOwner(ownerStr);
      persist();
      emitUpdate(rec, "spawn");

      const result = agyBackend.sendTurn({
        sessionKey: created.key,
        owner: ownerStr,
        text: fullPrompt,
        model: created.model,
        thinkingLevel: created.thinkingLevel,
        workspace: parentWs,
        onDelta: ({ runId, text, tools }) => {
          rec.runId = runId;
          if (text) rec.outputText = text;
          if (Array.isArray(tools) && tools.length) rec.tools = [...new Set([...rec.tools, ...tools])].slice(-12);
          rec.updatedAt = Date.now();
          emitUpdate(rec, "delta");
        },
        onFinal: ({ runId, text, aborted }) => {
          rec.runId = runId;
          if (text) rec.outputText = text;
          rec.status = aborted ? "aborted" : "done";
          rec.updatedAt = Date.now();
          rec.finishedAt = rec.updatedAt;
          const hist = agyBackend.getHistory(created.key, {
            resolveFile: (p, opts) => mediaStore?.registerFile?.(ownerStr, agentId, p, { ...opts, includeMissing: true }),
          });
          const lastAssistant = [...hist].reverse().find((m) => m.role === "assistant");
          if (lastAssistant?.files?.length) rec.files = lastAssistant.files;
          if (lastAssistant?.artifacts?.length) rec.artifacts = lastAssistant.artifacts;
          syncAgySessionArtifacts(ownerStr, agentId, created.key).catch(() => {});
          persist();
          emitUpdate(rec, "final");
          resolveWaiters(rec);
        },
        onError: ({ runId, error }) => {
          rec.runId = runId;
          rec.status = "error";
          rec.error = String(error || "ошибка AGY");
          rec.updatedAt = Date.now();
          rec.finishedAt = rec.updatedAt;
          persist();
          emitUpdate(rec, "error");
          resolveWaiters(rec);
        },
      });
      rec.runId = result.runId;
      return formatSummary(rec);
    }

    // OpenClaw engine subagent
    const childKey = `agent:${agentId}:amadeus:direct:${ownerStr}:sub-${id.slice(4)}`;
    const cleanModel = typeof model === "string" && model.trim() && !model.startsWith("agy/") ? model.trim() : "";
    stateStore?.upsertSession(childKey, {
      owner: ownerStr,
      title: `субагент: ${chosenRole}`,
      ...(cleanModel ? { model: cleanModel } : {}),
      thinkingLevel: chosenThinking,
      workspace: parentWs,
      isSubagent: true,
      hidden: true,
      parentSessionKey,
    });
    const gwPatch = { key: childKey, label: `субагент: ${chosenRole}`, thinkingLevel: chosenThinking };
    if (cleanModel) gwPatch.model = cleanModel;
    await gateway.request("sessions.patch", gwPatch).catch(() => {});

    const runId = crypto.randomUUID();
    const rec = {
      id,
      owner: ownerStr,
      parentSessionKey,
      childSessionKey: childKey,
      engine: "openclaw",
      preset: presetObj.id,
      role: chosenRole,
      mode: chosenMode,
      model: cleanModel,
      thinkingLevel: chosenThinking,
      prompt: cleanPrompt,
      status: "running",
      tools: [],
      outputText: "",
      error: "",
      files: [],
      artifacts: [],
      native: false,
      startedAt: now,
      updatedAt: now,
      finishedAt: 0,
      runId,
    };
    records.set(id, rec);
    byChildKey.set(childKey, id);
    pruneOwner(ownerStr);
    persist();
    emitUpdate(rec, "spawn");

    try {
      const resp = await gateway.request(
        "chat.send",
        {
          sessionKey: childKey,
          message: fullPrompt,
          thinking: chosenThinking,
          deliver: false,
          idempotencyKey: runId,
        },
        60_000
      );
      if (resp?.runId) rec.runId = resp.runId;
    } catch (err) {
      rec.status = "error";
      rec.error = err instanceof Error ? err.message : String(err);
      rec.finishedAt = Date.now();
      rec.updatedAt = rec.finishedAt;
      persist();
      emitUpdate(rec, "error");
      resolveWaiters(rec);
    }
    return formatSummary(rec);
  }

  async function sendFollowUp({ id, owner, agentId, text }) {
    const rec = getForOwner(id, owner);
    if (!rec) throw Object.assign(new Error("Субагент не найден"), { status: 404 });
    if (rec.native || !rec.childSessionKey) {
      throw Object.assign(new Error("В этот нативный субагент нельзя отправить сообщение напрямую"), { status: 400 });
    }
    const cleanText = String(text || "").trim();
    if (!cleanText) throw Object.assign(new Error("Сообщение не может быть пустым"), { status: 400 });
    if (rec.status === "running") {
      throw Object.assign(new Error("Дождись завершения текущего шага субагента или останови его"), { status: 409 });
    }

    rec.status = "running";
    rec.error = "";
    rec.finishedAt = 0;
    rec.updatedAt = Date.now();
    persist();
    emitUpdate(rec, "update");

    if (rec.engine === "agy") {
      const parentWs = stateStore?.getSession(rec.parentSessionKey)?.workspace || { mode: "none" };
      const res = agyBackend.sendTurn({
        sessionKey: rec.childSessionKey,
        owner: rec.owner,
        text: cleanText,
        model: rec.model,
        thinkingLevel: rec.thinkingLevel,
        workspace: parentWs,
        onDelta: ({ runId, text: dt, tools }) => {
          rec.runId = runId;
          if (dt) rec.outputText = dt;
          if (Array.isArray(tools) && tools.length) rec.tools = [...new Set([...rec.tools, ...tools])].slice(-12);
          rec.updatedAt = Date.now();
          emitUpdate(rec, "delta");
        },
        onFinal: ({ runId, text: ft, aborted }) => {
          rec.runId = runId;
          if (ft) rec.outputText = ft;
          rec.status = aborted ? "aborted" : "done";
          rec.updatedAt = Date.now();
          rec.finishedAt = rec.updatedAt;
          syncAgySessionArtifacts(rec.owner, agentId, rec.childSessionKey).catch(() => {});
          persist();
          emitUpdate(rec, "final");
          resolveWaiters(rec);
        },
        onError: ({ runId, error }) => {
          rec.runId = runId;
          rec.status = "error";
          rec.error = String(error || "ошибка AGY");
          rec.updatedAt = Date.now();
          rec.finishedAt = rec.updatedAt;
          persist();
          emitUpdate(rec, "error");
          resolveWaiters(rec);
        },
      });
      rec.runId = res.runId;
      return formatSummary(rec);
    }

    const runId = crypto.randomUUID();
    rec.runId = runId;
    try {
      const resp = await gateway.request(
        "chat.send",
        {
          sessionKey: rec.childSessionKey,
          message: cleanText,
          thinking: rec.thinkingLevel,
          deliver: false,
          idempotencyKey: runId,
        },
        60_000
      );
      if (resp?.runId) rec.runId = resp.runId;
    } catch (err) {
      rec.status = "error";
      rec.error = err instanceof Error ? err.message : String(err);
      rec.finishedAt = Date.now();
      rec.updatedAt = rec.finishedAt;
      persist();
      emitUpdate(rec, "error");
      resolveWaiters(rec);
    }
    return formatSummary(rec);
  }

  async function abort({ id, owner }) {
    const rec = getForOwner(id, owner);
    if (!rec) throw Object.assign(new Error("Субагент не найден"), { status: 404 });
    if (rec.childSessionKey) {
      if (rec.engine === "agy" && isAgySessionKey(rec.childSessionKey)) {
        agyBackend?.abortTurn?.(rec.childSessionKey);
      } else {
        await gateway
          ?.request?.("chat.abort", {
            sessionKey: rec.childSessionKey,
            ...(rec.runId ? { runId: rec.runId } : {}),
          })
          .catch(() => {});
      }
    }
    if (rec.status === "running") {
      rec.status = "aborted";
      rec.finishedAt = Date.now();
      rec.updatedAt = rec.finishedAt;
      persist();
      emitUpdate(rec, "aborted");
      resolveWaiters(rec);
    }
    return formatSummary(rec);
  }

  async function remove({ id, owner }) {
    const rec = getForOwner(id, owner);
    if (!rec) return false;
    if (rec.status === "running") {
      await abort({ id, owner }).catch(() => {});
    }
    records.delete(rec.id);
    if (rec.childSessionKey) {
      byChildKey.delete(rec.childSessionKey);
      if (!rec.native) {
        if (rec.engine === "agy") agyBackend?.deleteSession?.(rec.childSessionKey);
        else gateway?.request?.("sessions.delete", { key: rec.childSessionKey }).catch(() => {});
        stateStore?.deleteSession?.(rec.childSessionKey);
      }
    }
    persist();
    emitUpdate(rec, "delete");
    return true;
  }

  async function getHistory({ id, owner, agentId }) {
    const rec = getForOwner(id, owner);
    if (!rec) throw Object.assign(new Error("Субагент не найден"), { status: 404 });
    let messages = [];
    if (rec.native && !rec.childSessionKey) {
      if (rec.prompt) messages.push({ role: "user", text: rec.prompt, timestamp: rec.startedAt });
      if (rec.outputText || rec.error) {
        messages.push({
          role: "assistant",
          text: rec.outputText || `ошибка: ${rec.error}`,
          tools: rec.tools || [],
          timestamp: rec.finishedAt || rec.updatedAt,
        });
      }
    } else if (rec.engine === "agy" && rec.childSessionKey) {
      messages = agyBackend.getHistory(rec.childSessionKey, {
        resolveFile: (p, opts) => mediaStore?.registerFile?.(owner, agentId, p, { ...opts, includeMissing: true }),
      });
    } else if (rec.childSessionKey) {
      const hist = await gateway.request("chat.history", { sessionKey: rec.childSessionKey, limit: 200 }).catch(() => null);
      const managedRecords = mediaStore?.readSessionManagedRecords?.(rec.childSessionKey) || [];
      messages = formatHistoryMessages(hist?.messages, {
        resolveFile: (p, opts) => mediaStore?.registerFile?.(owner, agentId, p, { ...opts, includeMissing: true }),
        managedRecords,
      });
    }
    return {
      subagent: formatSummary(rec),
      messages,
    };
  }

  function recordNativeAgySubagent(ev) {
    if (!ev || !ev.owner || !ev.sessionKey || !ev.callId) return;
    const id = `nat_agy_${String(ev.callId).replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32)}`;
    const now = Date.now();
    let rec = records.get(id);
    if (!rec) {
      rec = {
        id,
        owner: String(ev.owner),
        parentSessionKey: String(ev.sessionKey),
        childSessionKey: "",
        engine: "agy",
        preset: ev.typeName === "image-generator" ? "artist" : ev.typeName === "research" ? "researcher" : "custom",
        role: String(ev.role || ev.typeName || "subagent").slice(0, 48),
        mode: ev.typeName === "research" ? "read-only" : "write",
        model: String(ev.model || "inherit"),
        thinkingLevel: "high",
        prompt: String(ev.prompt || ""),
        status: ev.status || "running",
        tools: [],
        outputText: String(ev.output || ""),
        error: "",
        files: [],
        artifacts: [],
        native: true,
        startedAt: now,
        updatedAt: now,
        finishedAt: ev.status === "done" || ev.status === "error" ? now : 0,
        runId: "",
      };
      records.set(id, rec);
      pruneOwner(rec.owner);
    } else {
      if (ev.role) rec.role = String(ev.role).slice(0, 48);
      if (ev.prompt && !rec.prompt) rec.prompt = String(ev.prompt);
      if (ev.output) rec.outputText = String(ev.output);
      if (ev.status) rec.status = ev.status;
      rec.updatedAt = now;
      if (rec.status === "done" || rec.status === "error") rec.finishedAt = now;
    }
    persist();
    emitUpdate(rec, "update");
  }

  function syncNativeOpenClawSessions(owner, rawSessions) {
    if (!Array.isArray(rawSessions)) return;
    const ownerStr = String(owner || "");
    let changed = false;
    for (const s of rawSessions) {
      const k = s?.key || s?.sessionKey || "";
      const parentKey = String(s?.spawnedBy || s?.parentSessionKey || "").trim();
      if (!k || !parentKey || !/:subagent:/.test(k)) continue;
      // Only adopt if parent belongs to this owner
      const parentOwned =
        new RegExp(`^agent:(?:main|admin|exec|admin_safe):(?:telegram|amadeus):direct:${ownerStr}(?::|$)`).test(parentKey) ||
        stateStore?.getSession(parentKey)?.owner === ownerStr;
      if (!parentOwned) continue;
      if (!byChildKey.has(k)) {
        const id = "nat_oc_" + crypto.createHash("sha256").update(k).digest("hex").slice(0, 12);
        const now = Date.now();
        const rec = {
          id,
          owner: ownerStr,
          parentSessionKey: parentKey,
          childSessionKey: k,
          engine: "openclaw",
          preset: "custom",
          role: String(s.label || s.title || "субагент openclaw").slice(0, 48),
          mode: "write",
          model: String(s.model || ""),
          thinkingLevel: String(s.thinkingLevel || "medium"),
          prompt: "",
          status: s.hasActiveRun ? "running" : "done",
          tools: [],
          outputText: String(s.lastMessagePreview || ""),
          error: "",
          files: [],
          artifacts: [],
          native: true,
          startedAt: Number(s.createdAt || s.updatedAt || now),
          updatedAt: Number(s.updatedAt || now),
          finishedAt: s.hasActiveRun ? 0 : Number(s.updatedAt || now),
          runId: "",
        };
        records.set(id, rec);
        byChildKey.set(k, id);
        stateStore?.upsertSession(k, { owner: ownerStr, isSubagent: true, hidden: true, parentSessionKey: parentKey });
        changed = true;
      }
    }
    if (changed) {
      pruneOwner(ownerStr);
      persist();
    }
  }

  function handleGatewayEvent(evt) {
    const p = evt?.payload;
    if (!p || typeof p !== "object") return false;
    const sk = p.sessionKey;
    if (typeof sk !== "string") return false;
    const id = byChildKey.get(sk);
    if (!id) return false;
    const rec = records.get(id);
    if (!rec) return false;

    if (evt.event === "agent" && p.stream === "tool") {
      const tName = p.data?.name || p.data?.tool;
      if (tName && !rec.tools.includes(tName)) {
        rec.tools.push(String(tName));
        if (rec.tools.length > 12) rec.tools.shift();
        rec.updatedAt = Date.now();
        emitUpdate(rec, "delta");
      }
      return true;
    }

    if (evt.event === "chat") {
      if (p.state === "delta") {
        const txt = extractEventText(p.message);
        if (txt) rec.outputText = txt;
        rec.status = "running";
        rec.updatedAt = Date.now();
        emitUpdate(rec, "delta");
      } else if (p.state === "final" || p.state === "error" || p.state === "aborted") {
        const txt = extractEventText(p.message);
        if (txt) rec.outputText = txt;
        rec.status = p.state === "final" ? "done" : p.state === "aborted" ? "aborted" : "error";
        if (p.state === "error" && p.errorMessage) rec.error = String(p.errorMessage);
        rec.updatedAt = Date.now();
        rec.finishedAt = rec.updatedAt;
        persist();
        emitUpdate(rec, rec.status);
        resolveWaiters(rec);
      }
      return true;
    }
    return false;
  }

  async function delegateAndWait({
    owner,
    agentId,
    parentSessionKey,
    engine = "agy",
    preset = "researcher",
    role = "",
    mode = "",
    model = "",
    thinkingLevel = "",
    prompt = "",
    wait = true,
    timeoutMs = 180_000,
  }) {
    const summary = await spawn({
      owner,
      agentId,
      parentSessionKey,
      engine,
      preset,
      role,
      mode,
      model,
      thinkingLevel,
      prompt,
    });
    if (!wait || summary.status !== "running") {
      return summary;
    }
    const rec = records.get(summary.id);
    if (!rec || rec.status !== "running") return formatSummary(rec || summary);

    const finished = await new Promise((resolve) => {
      const timer = setTimeout(() => {
        const arr = completionWaiters.get(rec.id);
        if (arr) {
          const idx = arr.indexOf(onDone);
          if (idx >= 0) arr.splice(idx, 1);
        }
        resolve(rec);
      }, Math.min(Math.max(5000, Number(timeoutMs || 180_000)), 300_000));
      timer.unref?.();
      const onDone = (doneRec) => {
        clearTimeout(timer);
        resolve(doneRec);
      };
      const arr = completionWaiters.get(rec.id) || [];
      arr.push(onDone);
      completionWaiters.set(rec.id, arr);
    });

    const out = formatSummary(finished);
    // Attach real file paths for OpenClaw tool callers (so Kurisu can send MEDIA: images/files!)
    const realFilePaths = [];
    for (const f of finished.files || []) {
      const entry = f?.token ? mediaStore?.getForOwner?.(f.token, String(owner)) : null;
      if (entry?.realPath) realFilePaths.push({ name: entry.name, kind: entry.kind, absPath: entry.realPath });
    }
    for (const a of finished.artifacts || []) {
      const entry = a?.token ? mediaStore?.getForOwner?.(a.token, String(owner)) : null;
      if (entry?.realPath) realFilePaths.push({ name: entry.name, kind: "file", absPath: entry.realPath });
    }
    return {
      ...out,
      timedOut: finished.status === "running",
      files: realFilePaths,
    };
  }

  return {
    listForOwner,
    getForOwner,
    spawn,
    sendFollowUp,
    abort,
    remove,
    getHistory,
    recordNativeAgySubagent,
    syncNativeOpenClawSessions,
    handleGatewayEvent,
    delegateAndWait,
  };
}
