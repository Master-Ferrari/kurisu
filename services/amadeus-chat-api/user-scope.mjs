import crypto from "node:crypto";
import { enrichDiffEntries, extractDiffsFromToolCall, mergeDiffEntries } from "./diff-utils.mjs";
import { extractRawMediaRefsFromMessage, stripMediaDirectives } from "./media-store.mjs";

export const OWNER_RE = /^[1-9]\d{0,18}$/;
export const WS_CONTEXT_PREFIX_RE = /^\[Amadeus workspace:[^\n]+\]\n\n/;

export function isValidOwner(owner) {
  return typeof owner === "string" && OWNER_RE.test(owner);
}

/**
 * Strictly checks whether a sessionKey belongs to the given Telegram owner ID.
 * Allowed patterns:
 *   agent:<agentId>:telegram:direct:<owner>[:...]
 *   agent:<agentId>:amadeus:direct:<owner>[:...]
 *   OR explicitly owned in stateStore (used for native OpenClaw sessions.fork keys).
 */
export function isSessionOwnedBy(sessionKey, owner, stateStore = null) {
  if (!isValidOwner(owner) || typeof sessionKey !== "string") return false;
  const re = new RegExp(`^agent:(?:main|admin|exec|admin_safe|agy):(?:telegram|amadeus):direct:${owner}(?::|$)`);
  if (re.test(sessionKey)) return true;
  if (stateStore) {
    const meta = stateStore.getSession(sessionKey);
    if (meta && meta.owner === owner) return true;
  }
  return false;
}

export function resolveTelegramTargetFromKey(sessionKey) {
  if (typeof sessionKey !== "string") return null;
  const m = sessionKey.match(
    /^agent:(?:main|admin|exec|admin_safe):telegram:direct:([1-9]\d{0,18})(?::thread:[1-9]\d{0,18}:(\d+))?$/
  );
  if (!m) return null;
  return {
    chatId: m[1],
    threadId: m[2] ? Number(m[2]) : undefined,
  };
}

export function resolveAgentForOwner(owner, openclawConfig) {
  const bindings = Array.isArray(openclawConfig?.bindings) ? openclawConfig.bindings : [];
  for (const b of bindings) {
    if (
      b?.match?.channel === "telegram" &&
      b?.match?.peer?.kind === "direct" &&
      String(b?.match?.peer?.id) === String(owner) &&
      typeof b.agentId === "string"
    ) {
      return b.agentId;
    }
  }
  return "main";
}

export function mintProjectSessionKey(agentId, owner, slug) {
  if (!["main", "admin", "exec", "admin_safe"].includes(agentId)) throw new Error("Invalid agentId");
  if (!isValidOwner(owner)) throw new Error("Invalid owner");
  const clean =
    typeof slug === "string" && /^[a-z0-9-]{3,40}$/i.test(slug)
      ? slug.toLowerCase()
      : "proj-" + crypto.randomBytes(4).toString("hex");
  return `agent:${agentId}:amadeus:direct:${owner}:${clean}`;
}

export function classifySession(s, stateStore = null, titleHints = null) {
  const key = s.key || s.sessionKey || "";
  const meta = stateStore?.getSession(key) || null;
  const isTelegram = key.includes(":telegram:direct:");
  const threadMatch = key.match(/:thread:\d+:(\d+)$/);
  const threadId = threadMatch ? threadMatch[1] : null;
  const projMatch = key.match(/:amadeus:direct:\d+:([^:]+)$/);

  let telegramHint = "";
  if (isTelegram && titleHints) {
    if (threadId && titleHints.byThreadId?.get(threadId)) {
      telegramHint = titleHints.byThreadId.get(threadId);
    } else if (titleHints.bySessionKey?.get(key)) {
      telegramHint = titleHints.bySessionKey.get(key);
    }
  }
  if (!telegramHint && isTelegram && typeof s.lastMessagePreview === "string" && s.lastMessagePreview.trim()) {
    const clean = s.lastMessagePreview.replace(/\s+/g, " ").trim();
    telegramHint = clean.length > 48 ? clean.slice(0, 47).trimEnd() + "…" : clean;
  }

  const defaultTitle = !isTelegram
    ? meta?.forkedFrom
      ? `Форк ${key.slice(-6)}`
      : `Проект ${projMatch ? projMatch[1] : ""}`.trim()
    : threadId
      ? telegramHint || `Telegram #${threadId}`
      : telegramHint || "Telegram (основной)";
  const fullModel =
    meta?.model ||
    (s.modelProvider && s.model
      ? `${s.modelProvider}/${s.model}`
      : typeof s.model === "string"
        ? s.model
        : "");
  const thinkingOptions =
    Array.isArray(s.thinkingOptions) && s.thinkingOptions.length
      ? s.thinkingOptions
      : Array.isArray(s.thinkingLevels) && s.thinkingLevels.length
        ? s.thinkingLevels.map((x) => (typeof x === "string" ? x : x?.id)).filter(Boolean)
        : ["low", "medium", "high", "xhigh", "max", "ultra"];

  const activityTs = Number(s.lastActivityAt || s.updatedAt || s.createdAt || 0);
  const lastReadAt = Number(meta?.lastReadAt || s.lastReadAt || 0);
  const hasActiveRun = Boolean(s.hasActiveRun);
  const unread = !hasActiveRun && (lastReadAt > 0 ? activityTs > lastReadAt : Boolean(s.unread));
  const modelLower = String(fullModel || "").toLowerCase();
  const inferredLimit = modelLower.includes("gemini")
    ? 1_000_000
    : modelLower.includes("claude")
      ? 200_000
      : modelLower.includes("gpt-4")
        ? 128_000
        : 258_400;
  const contextUsed = Number(s.totalTokens || s.inputTokens || meta?.contextUsed || 0);
  const contextLimit = Number(s.contextTokens || s.contextWindow || meta?.contextLimit || inferredLimit || 0);
  const tm = meta?.telegramMirror && typeof meta.telegramMirror === "object" ? meta.telegramMirror : null;
  const tgThreadId = Number(tm?.threadId || threadId || 0);
  const tgLinked = Boolean(isTelegram || tgThreadId > 0);
  const tgMirrorEnabled = tgLinked ? (tm && typeof tm.enabled === "boolean" ? tm.enabled : true) : false;
  const tgDesynced = Boolean(tm?.desynced);

  return {
    key,
    agentId: s.agentId || (key.startsWith("agent:admin:") ? "admin" : "main"),
    source: isTelegram ? "telegram" : "amadeus",
    tgLinked,
    tgMirrorEnabled,
    tgThreadId,
    tgDesynced,
    title: meta?.title || s.label || s.title || s.displayName || defaultTitle,
    pinned: Boolean(meta?.pinned !== undefined ? meta.pinned : s.pinned),
    autoApprove: Boolean(meta?.autoApprove),
    hasActiveRun,
    unread,
    lastReadAt,
    model: fullModel,
    thinkingLevel: meta?.thinkingLevel || s.thinkingLevel || s.thinkingDefault || "medium",
    thinkingOptions,
    contextUsed,
    contextLimit,
    forkedFrom: meta?.forkedFrom || null,
    projectId: meta?.projectId || "",
    workspace: meta?.workspace || { mode: "none" },
    updatedAt: Math.max(s.updatedAt || s.createdAt || 0, meta?.updatedAt || 0),
    createdAt: s.createdAt || 0,
  };
}

function extractTextBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (!block || typeof block !== "object") continue;
    if (block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n").trim();
}

function extractToolNames(content) {
  if (!Array.isArray(content)) return [];
  const names = [];
  for (const block of content) {
    if (block && (block.type === "toolCall" || block.type === "tool_use") && typeof block.name === "string") {
      names.push(block.name);
    }
  }
  return names;
}

function extractToolDiffs(content) {
  if (!Array.isArray(content)) return [];
  const diffs = [];
  for (const block of content) {
    if (!block || (block.type !== "toolCall" && block.type !== "tool_use") || typeof block.name !== "string") continue;
    const rawArgs = block.arguments ?? block.input ?? block.args ?? {};
    let parsedArgs = rawArgs;
    if (typeof rawArgs === "string") {
      try {
        parsedArgs = JSON.parse(rawArgs);
      } catch {
        parsedArgs = {};
      }
    }
    const extracted = extractDiffsFromToolCall(block.name, parsedArgs);
    if (extracted.length) diffs.push(...extracted);
  }
  return diffs;
}

/**
 * Clean OpenClaw transcript history into user-friendly chat messages
 * (hides raw internal toolResult dumps, strips workspace context prefix & MEDIA: lines,
 * preserves entryId for forking, and attaches downloadable/previewable media files & file diffs).
 */
export function formatHistoryMessages(
  rawMessages,
  { resolveFile = null, managedRecords = [], owner = "", workspace = null, userBase = undefined } = {}
) {
  if (!Array.isArray(rawMessages)) return [];
  const out = [];
  let pendingTools = [];
  let pendingFiles = [];
  let pendingDiffs = [];

  const finalizeDiffs = (rawList) => {
    if (!rawList.length) return [];
    return enrichDiffEntries(mergeDiffEntries(rawList), {
      owner,
      workspace,
      ...(userBase ? { userBase } : {}),
    });
  };

  const dedupeFiles = (list) => {
    const seen = new Set();
    const liveNames = new Set(
      list.filter((f) => f && !f.missing && f.name).map((f) => String(f.name).toLowerCase())
    );
    const res = [];
    for (const f of list) {
      if (!f || !f.token || seen.has(f.token)) continue;
      if (f.missing && f.name && liveNames.has(String(f.name).toLowerCase())) continue;
      seen.add(f.token);
      res.push(f);
    }
    return res;
  };

  const resolveRefs = (refs) => {
    if (typeof resolveFile !== "function" || !refs.length) return [];
    const resolved = [];
    for (const ref of refs) {
      const f = resolveFile(ref.path, { filename: ref.filename, mime: ref.mime });
      if (f) resolved.push(f);
    }
    return resolved;
  };

  const managedByMsgId = new Map();
  const unmatchedManaged = [];
  for (const rec of managedRecords || []) {
    const f = typeof resolveFile === "function" ? resolveFile(rec.path, { filename: rec.filename, mime: rec.mime }) : null;
    if (!f) continue;
    if (rec.messageId) {
      const arr = managedByMsgId.get(rec.messageId) || [];
      arr.push(f);
      managedByMsgId.set(rec.messageId, arr);
    } else {
      unmatchedManaged.push(f);
    }
  }

  for (const m of rawMessages) {
    if (!m || typeof m !== "object") continue;
    const entryId = m?.__openclaw?.id || m?.id || null;
    if (m.role === "user") {
      if (pendingFiles.length || pendingDiffs.length) {
        const files = dedupeFiles(pendingFiles);
        const diffs = finalizeDiffs(pendingDiffs);
        out.push({
          role: "assistant",
          text: "",
          entryId: null,
          tools: [...new Set(pendingTools)],
          ...(files.length ? { files } : {}),
          ...(diffs.length ? { diffs } : {}),
          timestamp: m.timestamp || 0,
        });
        pendingFiles = [];
        pendingDiffs = [];
      }
      const rawText = extractTextBlocks(m.content).replace(WS_CONTEXT_PREFIX_RE, "");
      const { cleanText } = stripMediaDirectives(rawText);
      const userFiles = dedupeFiles(resolveRefs(extractRawMediaRefsFromMessage(m)));
      if (cleanText || userFiles.length) {
        out.push({
          role: "user",
          text: cleanText,
          entryId,
          ...(userFiles.length ? { files: userFiles } : {}),
          timestamp: m.timestamp || 0,
        });
      }
      pendingTools = [];
      pendingDiffs = [];
      continue;
    }
    if (m.role === "toolResult" || m.role === "tool") {
      const refs = extractRawMediaRefsFromMessage(m);
      if (refs.length) pendingFiles.push(...resolveRefs(refs));
      continue;
    }
    if (m.role === "assistant") {
      const tools = extractToolNames(m.content);
      if (tools.length) pendingTools.push(...tools);
      const tDiffs = extractToolDiffs(m.content);
      if (tDiffs.length) pendingDiffs.push(...tDiffs);
      const refs = extractRawMediaRefsFromMessage(m);
      if (refs.length) pendingFiles.push(...resolveRefs(refs));
      if (entryId && managedByMsgId.has(entryId)) {
        pendingFiles.push(...managedByMsgId.get(entryId));
        managedByMsgId.delete(entryId);
      }
      const { cleanText } = stripMediaDirectives(extractTextBlocks(m.content));
      if (cleanText) {
        const files = dedupeFiles(pendingFiles);
        const diffs = finalizeDiffs(pendingDiffs);
        out.push({
          role: "assistant",
          text: cleanText,
          entryId,
          tools: [...new Set(pendingTools)],
          ...(files.length ? { files } : {}),
          ...(diffs.length ? { diffs } : {}),
          timestamp: m.timestamp || 0,
        });
        pendingTools = [];
        pendingFiles = [];
        pendingDiffs = [];
      }
      continue;
    }
  }

  // Flush any trailing files/diffs sent without accompanying assistant text
  if (pendingFiles.length || pendingDiffs.length) {
    const files = dedupeFiles(pendingFiles);
    const diffs = finalizeDiffs(pendingDiffs);
    out.push({
      role: "assistant",
      text: "",
      entryId: null,
      tools: [...new Set(pendingTools)],
      ...(files.length ? { files } : {}),
      ...(diffs.length ? { diffs } : {}),
      timestamp: Date.now(),
    });
  }

  // Attach any remaining managed records matched to session but not to a specific messageId
  const leftovers = [...unmatchedManaged];
  for (const arr of managedByMsgId.values()) leftovers.push(...arr);
  if (leftovers.length && out.length) {
    for (let i = out.length - 1; i >= 0; i--) {
      if (out[i].role === "assistant") {
        out[i].files = dedupeFiles([...(out[i].files || []), ...leftovers]);
        break;
      }
    }
  }

  return out;
}
