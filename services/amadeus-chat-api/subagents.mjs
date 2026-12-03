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
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DEFAULT_AGY_BRAIN_DIR =
  process.env.AMADEUS_AGY_BRAIN_DIR || "/home/nv1c56f5f39540/.gemini/antigravity-cli/brain";

export function inferContextLimitForModel(model = "") {
  const m = String(model || "").toLowerCase();
  if (!m) return 0;
  if (m.includes("gemini")) return 1_000_000;
  if (m.includes("claude")) return 200_000;
  if (m.includes("gpt-5") || m.includes("gpt-6") || m.includes("codex")) return 258_400;
  if (m.includes("gpt-4")) return 128_000;
  return 200_000;
}

function unquoteTranscriptArg(val) {
  if (val === undefined || val === null) return "";
  if (typeof val !== "string") {
    try {
      return JSON.stringify(val);
    } catch {
      return String(val);
    }
  }
  const s = val.trim();
  if (s.length >= 2 && s.startsWith('"') && s.endsWith('"')) {
    try {
      const parsed = JSON.parse(s);
      if (typeof parsed === "string") return parsed;
    } catch {}
  }
  return val;
}

function summarizeTranscriptToolCall(tc) {
  if (!tc || typeof tc !== "object") return "";
  const name = String(tc.name || tc.toolName || "").trim();
  if (!name) return "";
  const args = tc.args && typeof tc.args === "object" ? tc.args : {};
  const summary = unquoteTranscriptArg(args.toolSummary || args.Description || "").trim();
  if (summary) return `${name}: ${summary}`;
  const target = unquoteTranscriptArg(
    args.path || args.Path || args.file_path || args.TargetFile || args.CommandLine || args.command || args.query || args.Query || ""
  )
    .replace(/\s+/g, " ")
    .trim();
  if (target) return `${name}: ${target.slice(0, 90)}`;
  return name;
}

/**
 * Safely reads an AGY brain transcript by strict UUID and extracts readable messages, status, tools & context stats.
 */
export function readAgyBrainTranscript(conversationId, { brainDir = DEFAULT_AGY_BRAIN_DIR } = {}) {
  const cid = String(conversationId || "").trim();
  if (!UUID_RE.test(cid)) return null;
  const logsDir = path.join(brainDir, cid, ".system_generated", "logs");
  const compactPath = path.join(logsDir, "transcript.jsonl");
  const fullPath = path.join(logsDir, "transcript_full.jsonl");
  const logPath = fs.existsSync(compactPath) ? compactPath : fs.existsSync(fullPath) ? fullPath : "";
  if (!logPath) return null;
  let raw = "";
  let fileMtimeMs = 0;
  try {
    fileMtimeMs = fs.statSync(logPath).mtimeMs || 0;
    raw = fs.readFileSync(logPath, "utf8");
  } catch {
    return null;
  }
  let fullLines = null;
  const loadFullLine = (lineIdx) => {
    if (logPath === fullPath || !fs.existsSync(fullPath)) return null;
    if (fullLines === null) {
      try {
        const st = fs.statSync(fullPath);
        fullLines = st.size <= 24 * 1024 * 1024 ? fs.readFileSync(fullPath, "utf8").split(/\r?\n/) : [];
      } catch {
        fullLines = [];
      }
    }
    const ln = fullLines[lineIdx];
    if (!ln || !ln.trim()) return null;
    try {
      return JSON.parse(ln.trim());
    } catch {
      return null;
    }
  };

  const lines = raw.split(/\r?\n/);
  const messages = [];
  const toolsSet = new Set();
  const recentActions = [];
  let totalToolCalls = 0;
  let model = "";
  let parentConversationId = "";
  let lastContextUsed = 0;
  let totalInputTokens = 0;
  let totalOutputTokens = 0;
  let firstUserPrompt = "";
  let startedAt = 0;
  let lastActivityAt = 0;
  let lastRow = null;
  let lastRowTs = 0;
  let lastPlannerRow = null;
  let lastPlannerHadTools = false;
  let lastPlannerText = "";
  let hasSendMessage = false;
  let lastSendMessageText = "";

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const trimmed = lines[lineIdx].trim();
    if (!trimmed) continue;
    let row = null;
    try {
      row = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!row || typeof row !== "object") continue;

    // If compact transcript truncated planner response or tool_calls, hydrate this single row from transcript_full.jsonl
    const truncFields = Array.isArray(row.truncated_fields) ? row.truncated_fields : [];
    if (
      truncFields.length &&
      (row.type === "PLANNER_RESPONSE" ||
        row.type === "SYSTEM_MESSAGE" ||
        truncFields.some((f) => /content|response|tool_calls|Message/i.test(String(f))))
    ) {
      const hydrated = loadFullLine(lineIdx);
      if (hydrated && typeof hydrated === "object") row = hydrated;
    }

    if (typeof row.model === "string" && row.model) model = row.model;
    const inTok = Number(row.input_tokens || 0);
    const cacheTok = Number(row.cache_read_tokens || 0);
    const outTok = Number(row.output_tokens || 0);
    if (inTok > 0 || cacheTok > 0 || outTok > 0) {
      totalInputTokens += inTok;
      totalOutputTokens += outTok;
      lastContextUsed = Math.max(lastContextUsed, inTok + cacheTok + outTok);
    }

    const ts = row.created_at ? Date.parse(row.created_at) || 0 : 0;
    if (ts > 0) {
      if (!startedAt) startedAt = ts;
      if (ts > lastActivityAt) lastActivityAt = ts;
    }
    lastRow = row;
    if (ts > 0) lastRowTs = ts;

    const type = String(row.type || "");
    const content =
      typeof row.content === "string"
        ? row.content
        : typeof row.response === "string"
          ? row.response
          : typeof row.text === "string"
            ? row.text
            : "";

    if (type === "USER_INPUT" && content) {
      const m = content.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
      const clean = (m ? m[1] : content).trim();
      if (clean) {
        if (!firstUserPrompt) firstUserPrompt = clean;
        messages.push({ role: "user", text: clean, timestamp: ts });
      }
    } else if (type === "SYSTEM_MESSAGE" && content) {
      if (!parentConversationId) {
        const sm = content.match(/\bsender=([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i);
        if (sm) parentConversationId = sm[1];
      }
      if (!messages.length) {
        // Subagent initial task arrives as a <SYSTEM_MESSAGE> with content=...
        const m = content.match(/content=([\s\S]+)$/);
        const clean = (m ? m[1] : content).replace(/<\/?SYSTEM_MESSAGE>/gi, "").trim();
        if (clean) {
          if (!firstUserPrompt) firstUserPrompt = clean;
          messages.push({ role: "user", text: clean.slice(0, 4000), timestamp: ts });
        }
      }
    } else if (type === "PLANNER_RESPONSE") {
      const tcs = Array.isArray(row.tool_calls) ? row.tool_calls : Array.isArray(row.toolCalls) ? row.toolCalls : [];
      const rowToolNames = [];
      for (const tc of tcs) {
        if (!tc || typeof tc !== "object") continue;
        totalToolCalls++;
        const tName = String(tc.name || tc.toolName || "").trim();
        if (tName) {
          toolsSet.add(tName);
          if (!rowToolNames.includes(tName)) rowToolNames.push(tName);
        }
        const actSum = summarizeTranscriptToolCall(tc);
        if (actSum) {
          recentActions.push(actSum);
          if (recentActions.length > 20) recentActions.shift();
        }
        if (tName === "send_message") {
          const tcArgs = tc.args && typeof tc.args === "object" ? tc.args : {};
          const sentMsg = unquoteTranscriptArg(tcArgs.Message ?? tcArgs.message ?? "").trim();
          if (sentMsg) {
            hasSendMessage = true;
            lastSendMessageText = sentMsg;
            messages.push({ role: "assistant", text: sentMsg, tools: [...toolsSet].slice(-12), timestamp: ts });
          }
        }
      }
      const respText = content.trim();
      lastPlannerRow = row;
      lastPlannerHadTools = tcs.length > 0;
      lastPlannerText = respText;
      if (respText) {
        messages.push({
          role: "assistant",
          text: respText,
          ...(rowToolNames.length ? { tools: rowToolNames } : {}),
          timestamp: ts,
        });
      }
    }
  }

  const now = Date.now();
  const effectiveLastTs = Math.max(lastActivityAt, lastRowTs, Math.round(fileMtimeMs));
  const staleMs = effectiveLastTs > 0 ? Math.max(0, now - effectiveLastTs) : 0;

  let status = "running";
  let finishedAt = 0;
  if (lastRow && lastRow === lastPlannerRow) {
    const rSt = String(lastPlannerRow.status || "").toUpperCase();
    if (rSt === "ERROR" || lastPlannerRow.error) {
      status = "error";
      finishedAt = lastRowTs || effectiveLastTs;
    } else if (rSt === "DONE" && !lastPlannerHadTools && (lastPlannerText || hasSendMessage)) {
      status = "done";
      finishedAt = lastRowTs || effectiveLastTs;
    } else if (staleMs > 30 * 60 * 1000) {
      status = "done";
      finishedAt = lastRowTs || effectiveLastTs;
    }
  } else if (
    hasSendMessage &&
    lastRow?.type === "GENERIC" &&
    /Message sent to/i.test(String(lastRow.content || "")) &&
    staleMs > 15_000
  ) {
    status = "done";
    finishedAt = lastRowTs || effectiveLastTs;
  } else if (staleMs > 30 * 60 * 1000 && (lastPlannerText || hasSendMessage)) {
    status = "done";
    finishedAt = lastRowTs || effectiveLastTs;
  }

  const tools = [...toolsSet].slice(-12);
  const hasRealAssistant = messages.some((m) => m.role === "assistant" && String(m.text || "").trim());
  if (!hasRealAssistant && totalToolCalls > 0) {
    const progLines = [
      status === "running" ? `выполняется (шагов: ${totalToolCalls}):` : `выполнено шагов: ${totalToolCalls}:`,
      ...recentActions.slice(-10).map((a) => `- ${a}`),
    ];
    messages.push({
      role: "assistant",
      text: progLines.join("\n"),
      tools,
      timestamp: effectiveLastTs,
      live: status === "running",
    });
  }

  let lastAssistantText = "";
  if (lastSendMessageText && (!lastPlannerText || lastPlannerText.length < 320)) {
    lastAssistantText =
      lastPlannerText && !lastSendMessageText.includes(lastPlannerText)
        ? `${lastPlannerText}\n\n${lastSendMessageText}`
        : lastSendMessageText;
  } else if (lastPlannerText) {
    lastAssistantText = lastPlannerText;
  } else if (recentActions.length) {
    lastAssistantText = recentActions[recentActions.length - 1];
  }

  const contextLimit = inferContextLimitForModel(model);
  return {
    id: cid,
    parentConversationId,
    title: firstUserPrompt ? firstUserPrompt.replace(/\s+/g, " ").slice(0, 64) : `разговор ${cid.slice(0, 8)}`,
    model,
    contextUsed: lastContextUsed,
    contextLimit,
    inputTokens: totalInputTokens,
    outputTokens: totalOutputTokens,
    startedAt,
    lastActivityAt: effectiveLastTs,
    finishedAt,
    status,
    tools,
    totalToolCalls,
    recentActions,
    lastAssistantText,
    messages,
  };
}

export function isSubagentSessionKey(key, stateStore = null) {
  if (typeof key !== "string" || !key) return false;
  if (/:subagent:/.test(key) || /:amadeus:direct:\d+:sub-/.test(key)) return true;
  const meta = stateStore?.getSession(key);
  return Boolean(meta?.isSubagent || meta?.hidden);
}

export function createSubagentManager({
  filePath = null,
  brainDir = DEFAULT_AGY_BRAIN_DIR,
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
  /** @type {Map<string, number>} id -> last transcript sync timestamp */
  const lastTranscriptSync = new Map();

  if (filePath && fs.existsSync(filePath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (raw && Array.isArray(raw.items)) {
        for (const rec of raw.items) {
          if (!rec || typeof rec !== "object" || !rec.id || !isValidOwner(String(rec.owner || ""))) continue;
          // Any non-native run that was "running" before process restart is now stale/aborted;
          // native AGY subagents are verified directly against their brain transcript.
          if (rec.status === "running" && !(rec.native && rec.engine === "agy")) {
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
      conversationId: rec.conversationId || "",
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
      contextUsed: Number(rec.contextUsed || 0),
      contextLimit: Number(rec.contextLimit || 0),
      inputTokens: Number(rec.inputTokens || 0),
      outputTokens: Number(rec.outputTokens || 0),
      native: Boolean(rec.native),
      canFollowUp: !rec.native && Boolean(rec.childSessionKey),
      startedAt: Number(rec.startedAt || 0),
      updatedAt: Number(rec.updatedAt || 0),
      finishedAt: Number(rec.finishedAt || 0),
    };
  }

  function discoverChildConversationIdsFromParent(parentConvId) {
    const pid = String(parentConvId || "").trim();
    if (!UUID_RE.test(pid)) return [];
    const logsDir = path.join(brainDir, pid, ".system_generated", "logs");
    const logPath = fs.existsSync(path.join(logsDir, "transcript.jsonl"))
      ? path.join(logsDir, "transcript.jsonl")
      : path.join(logsDir, "transcript_full.jsonl");
    if (!fs.existsSync(logPath)) return [];
    let raw = "";
    try {
      raw = fs.readFileSync(logPath, "utf8");
    } catch {
      return [];
    }
    const found = [];
    const seen = new Set();
    for (const line of raw.split(/\r?\n/)) {
      if (!line.includes("conversationId")) continue;
      let row = null;
      try {
        row = JSON.parse(line);
      } catch {
        continue;
      }
      const txt = typeof row?.content === "string" ? row.content : "";
      if (!txt || !txt.includes("conversationId")) continue;
      const re = /"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/gi;
      let m;
      while ((m = re.exec(txt)) !== null) {
        const cid = m[1];
        if (cid.toLowerCase() === pid.toLowerCase() || seen.has(cid.toLowerCase())) continue;
        seen.add(cid.toLowerCase());
        found.push({
          conversationId: cid,
          createdAt: row.created_at ? Date.parse(row.created_at) || 0 : 0,
        });
      }
    }
    return found;
  }

  function resolveNativeAgyConversationId(rec) {
    if (!rec || !rec.native || rec.engine !== "agy") return "";
    if (rec.conversationId && UUID_RE.test(rec.conversationId)) return rec.conversationId;
    const parentConvId = rec.parentSessionKey ? agyBackend?.getSession?.(rec.parentSessionKey)?.conversationId || "" : "";
    if (!parentConvId || !UUID_RE.test(parentConvId)) return "";

    const claimed = new Set();
    for (const other of records.values()) {
      if (other.id !== rec.id && other.conversationId) {
        claimed.add(String(other.conversationId).toLowerCase());
      }
    }

    const candidates = discoverChildConversationIdsFromParent(parentConvId).filter(
      (c) => !claimed.has(c.conversationId.toLowerCase())
    );
    if (!candidates.length) return "";

    const normPrompt = String(rec.prompt || "").replace(/\s+/g, " ").trim().toLowerCase();
    const promptPrefix = normPrompt.slice(0, 90);
    const recStart = Number(rec.startedAt || 0);

    let best = null;
    let bestScore = 0;
    for (const cand of candidates) {
      const parsed = readAgyBrainTranscript(cand.conversationId, { brainDir });
      if (!parsed) continue;
      let score = 0;
      const firstUser = parsed.messages.find((m) => m.role === "user");
      const candPrompt = String(firstUser?.text || "").replace(/\s+/g, " ").trim().toLowerCase();
      if (promptPrefix.length >= 16 && candPrompt) {
        if (candPrompt.startsWith(promptPrefix) || candPrompt.includes(promptPrefix)) {
          score += 1000;
        } else if (promptPrefix.length >= 40 && candPrompt.includes(promptPrefix.slice(0, 40))) {
          score += 600;
        }
      }
      const candStart = parsed.startedAt || cand.createdAt || 0;
      if (recStart > 0 && candStart > 0) {
        const diffMs = Math.abs(candStart - recStart);
        if (diffMs <= 120_000) {
          score += Math.max(10, Math.round(300 - diffMs / 400));
        }
      }
      if (score > bestScore) {
        bestScore = score;
        best = { conversationId: cand.conversationId, parsed };
      }
    }
    if (best && bestScore >= 100) {
      rec.conversationId = best.conversationId;
      return best.conversationId;
    }
    return "";
  }

  function syncNativeAgySubagent(rec, { force = false } = {}) {
    if (!rec || !rec.native || rec.engine !== "agy") return { changed: false, parsed: null };
    const now = Date.now();
    const lastSync = lastTranscriptSync.get(rec.id) || 0;
    if (!force && now - lastSync < 2000) return { changed: false, parsed: null };
    lastTranscriptSync.set(rec.id, now);

    let changed = false;
    if (!rec.conversationId || !UUID_RE.test(rec.conversationId)) {
      const discovered = resolveNativeAgyConversationId(rec);
      if (discovered) changed = true;
    }
    if (!rec.conversationId || !UUID_RE.test(rec.conversationId)) {
      return { changed, parsed: null };
    }
    const parsed = readAgyBrainTranscript(rec.conversationId, { brainDir });
    if (!parsed) return { changed, parsed: null };

    if (parsed.contextUsed > 0 && parsed.contextUsed !== rec.contextUsed) {
      rec.contextUsed = parsed.contextUsed;
      changed = true;
    }
    if (parsed.contextLimit > 0 && parsed.contextLimit !== rec.contextLimit) {
      rec.contextLimit = parsed.contextLimit;
      changed = true;
    }
    if (parsed.inputTokens > 0 && parsed.inputTokens !== rec.inputTokens) {
      rec.inputTokens = parsed.inputTokens;
      changed = true;
    }
    if (parsed.outputTokens > 0 && parsed.outputTokens !== rec.outputTokens) {
      rec.outputTokens = parsed.outputTokens;
      changed = true;
    }
    if (parsed.model && (!rec.model || rec.model === "inherit")) {
      rec.model = parsed.model;
      changed = true;
    }
    if (Array.isArray(parsed.tools) && parsed.tools.length) {
      const nextTools = parsed.tools.slice(-12);
      if (nextTools.join(",") !== (rec.tools || []).join(",")) {
        rec.tools = nextTools;
        changed = true;
      }
    }
    if (parsed.startedAt > 0 && (!rec.startedAt || Math.abs(rec.startedAt - parsed.startedAt) > 10_000)) {
      rec.startedAt = parsed.startedAt;
      changed = true;
    }
    if (parsed.lastAssistantText && parsed.lastAssistantText !== rec.outputText) {
      rec.outputText = parsed.lastAssistantText;
      changed = true;
    }
    if (parsed.status && parsed.status !== rec.status) {
      rec.status = parsed.status;
      changed = true;
    }
    const nextFinished =
      parsed.status === "done" || parsed.status === "error"
        ? parsed.finishedAt || parsed.lastActivityAt || rec.finishedAt || now
        : 0;
    if (nextFinished !== Number(rec.finishedAt || 0)) {
      rec.finishedAt = nextFinished;
      changed = true;
    }
    if (parsed.lastActivityAt > Number(rec.updatedAt || 0)) {
      rec.updatedAt = parsed.lastActivityAt;
      changed = true;
    }
    return { changed, parsed };
  }

  function refreshAgyContextStats(rec) {
    if (!rec || rec.engine !== "agy") return false;
    if (rec.native) {
      return syncNativeAgySubagent(rec, { force: true }).changed;
    }
    const cid =
      rec.conversationId ||
      (rec.childSessionKey ? agyBackend?.getSession?.(rec.childSessionKey)?.conversationId || "" : "");
    if (!cid || !UUID_RE.test(cid)) return false;
    rec.conversationId = cid;
    const parsed = readAgyBrainTranscript(cid, { brainDir });
    if (!parsed) return false;
    let changed = false;
    if (parsed.contextUsed > 0 && parsed.contextUsed !== rec.contextUsed) {
      rec.contextUsed = parsed.contextUsed;
      changed = true;
    }
    if (parsed.contextLimit > 0 && parsed.contextLimit !== rec.contextLimit) {
      rec.contextLimit = parsed.contextLimit;
      changed = true;
    }
    if (parsed.inputTokens > 0) rec.inputTokens = parsed.inputTokens;
    if (parsed.outputTokens > 0) rec.outputTokens = parsed.outputTokens;
    if (parsed.model && (!rec.model || rec.model === "inherit")) rec.model = parsed.model;
    return changed;
  }

  async function refreshOpenClawContextStats(rec) {
    if (!rec || rec.engine !== "openclaw" || !rec.childSessionKey) return false;
    try {
      const res = await gateway?.request?.("sessions.list", { limit: 250 });
      const all = Array.isArray(res?.sessions) ? res.sessions : [];
      const found = all.find((s) => (s?.key || s?.sessionKey) === rec.childSessionKey);
      if (!found) return false;
      const used = Number(found.totalTokens || found.inputTokens || 0);
      const limit = Number(found.contextTokens || found.contextWindow || inferContextLimitForModel(found.model || rec.model) || 0);
      if (used > 0) rec.contextUsed = used;
      if (limit > 0) rec.contextLimit = limit;
      if (Number(found.inputTokens || 0) > 0) rec.inputTokens = Number(found.inputTokens);
      if (Number(found.outputTokens || 0) > 0) rec.outputTokens = Number(found.outputTokens);
      if (found.model && !rec.model) {
        rec.model = found.modelProvider ? `${found.modelProvider}/${found.model}` : String(found.model);
      }
      return true;
    } catch {
      return false;
    }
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
    let anyChanged = false;
    for (const rec of records.values()) {
      if (rec.owner !== ownerStr) continue;
      if (pKey && rec.parentSessionKey !== pKey) continue;
      if (rec.native && rec.engine === "agy") {
        if (syncNativeAgySubagent(rec).changed) anyChanged = true;
      }
      items.push(formatSummary(rec));
    }
    if (anyChanged) persist();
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
          refreshAgyContextStats(rec);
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
          refreshAgyContextStats(rec);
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
      if (rec.engine === "agy") {
        const { changed, parsed } = syncNativeAgySubagent(rec, { force: true });
        if (changed) persist();
        if (parsed?.messages?.length) {
          messages = parsed.messages;
        }
      }
      if (!messages.length) {
        if (rec.prompt) messages.push({ role: "user", text: rec.prompt, timestamp: rec.startedAt });
        if (rec.outputText || rec.error) {
          messages.push({
            role: "assistant",
            text: rec.outputText || `ошибка: ${rec.error}`,
            tools: rec.tools || [],
            timestamp: rec.finishedAt || rec.updatedAt,
          });
        }
      }
    } else if (rec.engine === "agy" && rec.childSessionKey) {
      refreshAgyContextStats(rec);
      messages = agyBackend.getHistory(rec.childSessionKey, {
        resolveFile: (p, opts) => mediaStore?.registerFile?.(owner, agentId, p, { ...opts, includeMissing: true }),
      });
    } else if (rec.childSessionKey) {
      const [hist] = await Promise.all([
        gateway.request("chat.history", { sessionKey: rec.childSessionKey, limit: 200 }).catch(() => null),
        refreshOpenClawContextStats(rec),
      ]);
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

  function findByConversationIdForOwner(convId, owner) {
    const cid = String(convId || "").trim().toLowerCase();
    const ownerStr = String(owner || "");
    if (!cid) return null;
    for (const rec of records.values()) {
      if (rec.owner !== ownerStr) continue;
      if (String(rec.conversationId || "").toLowerCase() === cid) return rec;
      if (rec.childSessionKey && rec.engine === "agy") {
        const s = agyBackend?.getSession?.(rec.childSessionKey);
        if (s?.conversationId && String(s.conversationId).toLowerCase() === cid) {
          rec.conversationId = s.conversationId;
          return rec;
        }
      }
    }
    return null;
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
        conversationId: typeof ev.conversationId === "string" ? ev.conversationId : "",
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
      if (ev.output && !/created the following subagent|logAbsoluteUri|"conversationId"/i.test(String(ev.output))) {
        rec.outputText = String(ev.output);
      }
      if (ev.conversationId && !rec.conversationId) rec.conversationId = String(ev.conversationId);
      if (ev.status === "error") {
        rec.status = "error";
        rec.finishedAt = now;
      } else if (ev.status && rec.status !== "done") {
        rec.status = ev.status;
      }
      rec.updatedAt = now;
    }
    syncNativeAgySubagent(rec, { force: true });
    persist();
    emitUpdate(rec, "update");
  }

  function syncNativeOpenClawSessions(owner, rawSessions) {
    if (!Array.isArray(rawSessions)) return;
    const ownerStr = String(owner || "");
    let changed = false;
    for (const s of rawSessions) {
      const k = s?.key || s?.sessionKey || "";
      if (!k) continue;
      // Update context stats for any tracked OpenClaw subagent session (managed OR native)
      const trackedId = byChildKey.get(k);
      if (trackedId) {
        const tracked = records.get(trackedId);
        if (tracked && tracked.owner === ownerStr) {
          const used = Number(s.totalTokens || s.inputTokens || 0);
          const limit = Number(s.contextTokens || s.contextWindow || inferContextLimitForModel(s.model || tracked.model) || 0);
          if (used > 0 && used !== tracked.contextUsed) {
            tracked.contextUsed = used;
            changed = true;
          }
          if (limit > 0 && limit !== tracked.contextLimit) {
            tracked.contextLimit = limit;
            changed = true;
          }
          if (Number(s.inputTokens || 0) > 0) tracked.inputTokens = Number(s.inputTokens);
          if (Number(s.outputTokens || 0) > 0) tracked.outputTokens = Number(s.outputTokens);
          if (s.model && !tracked.model) {
            tracked.model = s.modelProvider ? `${s.modelProvider}/${s.model}` : String(s.model);
          }
        }
        continue;
      }
      const parentKey = String(s?.spawnedBy || s?.parentSessionKey || "").trim();
      if (!parentKey || !/:subagent:/.test(k)) continue;
      // Only adopt if parent belongs to this owner
      const parentOwned =
        new RegExp(`^agent:(?:main|admin|exec|admin_safe):(?:telegram|amadeus):direct:${ownerStr}(?::|$)`).test(parentKey) ||
        stateStore?.getSession(parentKey)?.owner === ownerStr;
      if (!parentOwned) continue;
      const id = "nat_oc_" + crypto.createHash("sha256").update(k).digest("hex").slice(0, 12);
      const now = Date.now();
      const used = Number(s.totalTokens || s.inputTokens || 0);
      const limit = Number(s.contextTokens || s.contextWindow || inferContextLimitForModel(s.model) || 0);
      const rec = {
        id,
        owner: ownerStr,
        parentSessionKey: parentKey,
        childSessionKey: k,
        engine: "openclaw",
        preset: "custom",
        role: String(s.label || s.title || "субагент openclaw").slice(0, 48),
        mode: "write",
        model: s.modelProvider && s.model ? `${s.modelProvider}/${s.model}` : String(s.model || ""),
        thinkingLevel: String(s.thinkingLevel || "medium"),
        prompt: "",
        status: s.hasActiveRun ? "running" : "done",
        tools: [],
        outputText: String(s.lastMessagePreview || ""),
        error: "",
        files: [],
        artifacts: [],
        contextUsed: used,
        contextLimit: limit,
        inputTokens: Number(s.inputTokens || 0),
        outputTokens: Number(s.outputTokens || 0),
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
        refreshOpenClawContextStats(rec)
          .then((ok) => {
            if (ok) {
              persist();
              emitUpdate(rec, "update");
            }
          })
          .catch(() => {});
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
    findByConversationIdForOwner,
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
