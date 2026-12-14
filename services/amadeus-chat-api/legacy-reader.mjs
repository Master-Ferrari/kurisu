import crypto from "node:crypto";
import fs from "node:fs";
import { DatabaseSync } from "node:sqlite";

import { enrichDiffEntries, extractDiffsFromToolCall, mergeDiffEntries } from "./diff-utils.mjs";
import { extractRawMediaRefsFromMessage, stripMediaDirectives } from "./media-store.mjs";
import { isValidOwner } from "./user-scope.mjs";

const WS_CONTEXT_PREFIX_RE = /^\[Amadeus workspace:[^\n]+\]\n\n/;
const AMADEUS_CTX_BLOCK_RE = /^<!--AMADEUS_CTX_START-->[\s\S]*?<!--AMADEUS_CTX_END-->\s*/;

export const LEGACY_CAPABILITIES = Object.freeze({
  fork: false,
  rewind: false,
  compact: false,
  thinking: false,
  modelSwitch: false,
  workspace: false,
  autoApprove: false,
  readOnly: false,
  telegramSync: false,
  legacy: true,
});

export function isLegacySessionKey(key) {
  return typeof key === "string" && /^legacy:leg_[a-f0-9]{10}$/i.test(key.trim());
}

export function legacyIdForRawKey(owner, rawSessionKey) {
  const hash = crypto
    .createHash("sha256")
    .update(`${String(owner)}:${String(rawSessionKey)}`)
    .digest("hex")
    .slice(0, 10);
  return `leg_${hash}`;
}

export function buildLegacySnippet(legId) {
  return `amadeus://legacy/${legId}`;
}

function stripContextHeaders(raw) {
  let out = String(raw || "");
  for (let i = 0; i < 4; i++) {
    const next = out.replace(AMADEUS_CTX_BLOCK_RE, "").replace(WS_CONTEXT_PREFIX_RE, "");
    if (next === out) break;
    out = next;
  }
  return out.trim();
}

function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function extractTextBlocks(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const parts = [];
  for (const block of content) {
    if (block && typeof block === "object" && block.type === "text" && typeof block.text === "string") {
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
    if (!block || (block.type !== "toolCall" && block.type !== "tool_use") || typeof block.name !== "string") {
      continue;
    }
    let args = block.arguments ?? block.input ?? block.args ?? {};
    if (typeof args === "string") args = safeJsonParse(args, {});
    const extracted = extractDiffsFromToolCall(block.name, args);
    if (extracted.length) diffs.push(...extracted);
  }
  return diffs;
}

function extractToolExecs(content) {
  if (!Array.isArray(content)) return [];
  const execs = [];
  for (const block of content) {
    if (!block || (block.type !== "toolCall" && block.type !== "tool_use") || typeof block.name !== "string") {
      continue;
    }
    const low = block.name.trim().toLowerCase();
    const isPc = /^(?:mcp_(?:amadeus-pc|pc)_|amadeus_)/.test(low);
    const short = low.replace(/^mcp_(?:amadeus-pc|pc)_/, "").replace(/^amadeus_/, "");
    if (!["exec", "run_command", "bash", "shell", "gateway_exec"].includes(short)) continue;
    let args = block.arguments ?? block.input ?? block.args ?? {};
    if (typeof args === "string") args = safeJsonParse(args, {});
    const cmd = String(args?.CommandLine || args?.command || args?.cmd || "").trim();
    if (!cmd) continue;
    const cwd = String(args?.Cwd || args?.cwd || args?.workdir || "").trim();
    execs.push({
      callId: String(block.id || block.toolCallId || ""),
      command: cmd.slice(0, 1000),
      cmd: cmd.slice(0, 1000),
      cwd: cwd.slice(0, 300),
      target: isPc ? "pc" : "vm",
      exitCode: 0,
      output: "",
    });
  }
  return execs;
}

function attachToolResultToExec(execRec, msgObj) {
  if (!execRec || !msgObj) return;
  if (typeof msgObj.details?.exitCode === "number") {
    execRec.exitCode = msgObj.details.exitCode;
  }
  const rawTxt = extractTextBlocks(msgObj.content).trim();
  if (!rawTxt) return;
  execRec.output = rawTxt.slice(0, 8000);
}

export function createLegacyArchiveReader({ archiveDbPath, userBase } = {}) {
  let db = null;

  function ensureOpen() {
    if (db) return db;
    if (!archiveDbPath || !fs.existsSync(archiveDbPath)) return null;
    try {
      db = new DatabaseSync(archiveDbPath, { open: true, readOnly: true });
      return db;
    } catch {
      db = null;
      return null;
    }
  }

  function normalizeLegacyRefInput(rawRef) {
    const s = String(rawRef || "").trim();
    if (!s) return "";
    const uriMatch = s.match(/amadeus:\/\/legacy\/(leg_[a-f0-9]{10})/i);
    if (uriMatch) return uriMatch[1].toLowerCase();
    const keyMatch = s.match(/^legacy:(leg_[a-f0-9]{10})$/i);
    if (keyMatch) return keyMatch[1].toLowerCase();
    const bareMatch = s.match(/\b(leg_[a-f0-9]{10})\b/i);
    if (bareMatch) return bareMatch[1].toLowerCase();
    return s;
  }

  function formatSessionRow(row, override = null) {
    const owner = String(row.owner);
    const legId = legacyIdForRawKey(owner, row.session_key);
    const uiKey = `legacy:${legId}`;
    const workspace = safeJsonParse(row.workspace_json, { mode: "none" }) || { mode: "none" };
    const rawMeta = safeJsonParse(row.raw_meta_json, {});
    const stPinned = Boolean(rawMeta?.state?.pinned || rawMeta?.agy?.pinned);

    const rawTitle = String(override?.title || row.title || "архивный диалог").trim();
    const cleanTitle = rawTitle.length > 72 ? rawTitle.slice(0, 71).trimEnd() + "…" : rawTitle;

    return {
      key: uiKey,
      rawLegacyKey: row.session_key,
      legacy: true,
      legacyId: legId,
      chatRef: `amadeus://legacy/${legId}`,
      legacyRef: `amadeus://legacy/${legId}`,
      legacySnippet: buildLegacySnippet(legId),
      owner,
      engine: row.source === "agy" ? "agy" : "codex",
      source: row.source === "agy" ? "agy" : "openclaw",
      title: cleanTitle || "архивный диалог",
      model: row.model || "",
      thinkingLevel: row.thinking_level || "medium",
      thinkingOptions: [],
      projectId: override?.projectId !== undefined && override?.projectId !== null
        ? String(override.projectId)
        : String(row.project_id || ""),
      pinned: override?.pinned !== undefined && override?.pinned !== null
        ? Boolean(override.pinned)
        : stPinned,
      autoApprove: false,
      readOnly: true,
      unread: false,
      lastTurnStatus: row.last_turn_status ?? null,
      forkedFrom: null,
      workspace,
      tgLinked: false,
      tgMirrorEnabled: false,
      hasActiveRun: false,
      activeRunId: null,
      activeRunStartedAt: 0,
      pendingQuestion: null,
      contextUsed: 0,
      contextLimit: 0,
      capabilities: LEGACY_CAPABILITIES,
      createdAt: Number(row.created_at || 0),
      updatedAt: Number(row.updated_at || 0),
    };
  }

  function listSessionsForOwner(owner, { overridesMap = new Map() } = {}) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) return [];
    const conn = ensureOpen();
    if (!conn) return [];

    try {
      const rows = conn
        .prepare(
          `SELECT s.*,
             (SELECT CASE WHEN m.role = 'assistant' AND json_valid(m.raw_event_json) THEN
               CASE WHEN json_extract(m.raw_event_json, '$.status') = 'complete'
                      OR coalesce(json_extract(m.raw_event_json, '$.message.stopReason'),
                                  json_extract(m.raw_event_json, '$.stopReason')) = 'stop' THEN 'complete' END
              END FROM legacy_messages m WHERE m.session_key = s.session_key
                AND m.role IN ('user', 'assistant', 'toolResult', 'tool')
              ORDER BY m.id DESC LIMIT 1) AS last_turn_status
           FROM legacy_sessions s
           WHERE s.owner = ?
             AND s.source IN ('agy', 'openclaw')
             AND EXISTS (
               SELECT 1 FROM legacy_messages m
               WHERE m.session_key = s.session_key
                 AND m.role IN ('user', 'assistant')
             )
           ORDER BY s.updated_at DESC`
        )
        .all(ownerStr);

      const out = [];
      for (const r of rows) {
        const legId = legacyIdForRawKey(ownerStr, r.session_key);
        const uiKey = `legacy:${legId}`;
        const ov = overridesMap.get(uiKey) || null;
        if (ov?.hidden) continue;
        out.push(formatSessionRow(r, ov));
      }
      return out;
    } catch {
      return [];
    }
  }

  function findRawSessionForOwner(owner, refOrKey) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) return null;
    const conn = ensureOpen();
    if (!conn) return null;
    const norm = normalizeLegacyRefInput(refOrKey);
    if (!norm) return null;

    try {
      const rows = conn
        .prepare(
          "SELECT * FROM legacy_sessions WHERE owner = ? AND source IN ('agy', 'openclaw')"
        )
        .all(ownerStr);
      for (const r of rows) {
        if (r.session_key === norm) return r;
        if (legacyIdForRawKey(ownerStr, r.session_key) === norm) return r;
      }
    } catch {}
    return null;
  }

  function reconstructMessages(sessionRow, rawRows, { resolveFile = null } = {}) {
    const owner = String(sessionRow.owner || "");
    const workspace = safeJsonParse(sessionRow.workspace_json, { mode: "none" });

    if (sessionRow.source === "agy") {
      const out = [];
      for (const r of rawRows) {
        if (r.role !== "user" && r.role !== "assistant") continue;
        const rawFiles = safeJsonParse(r.files_json, []);
        const files = [];
        if (Array.isArray(rawFiles)) {
          for (const f of rawFiles) {
            if (!f) continue;
            if (f.url && f.name) files.push(f);
            else if ((f.absPath || f.path) && typeof resolveFile === "function") {
              const reg = resolveFile(f.absPath || f.path, { filename: f.name, mime: f.mime });
              if (reg) files.push(reg);
            }
          }
        }
        const tools = safeJsonParse(r.tools_json, []);
        const execs = safeJsonParse(r.execs_json, []);
        const diffs = safeJsonParse(r.diffs_json, []);
        const artifacts = safeJsonParse(r.artifacts_json, []);
        out.push({
          entryId: r.entry_id || `leg_m_${r.id}`,
          role: r.role,
          text: stripContextHeaders(r.text || ""),
          ...(r.model ? { model: r.model } : {}),
          ...(r.thinking_level ? { thinkingLevel: r.thinking_level } : {}),
          ...(tools.length ? { tools } : {}),
          ...(execs.length ? { execs } : {}),
          ...(diffs.length ? { diffs } : {}),
          ...(artifacts.length ? { artifacts } : {}),
          ...(files.length ? { files } : {}),
          timestamp: Number(r.created_at || 0),
        });
      }
      return out;
    }

    // Reconstruct OpenClaw transcript events into clean merged user/assistant turns
    const out = [];
    let pendingTools = [];
    let pendingDiffs = [];
    let pendingExecs = [];
    let pendingExecById = new Map();
    let pendingFiles = [];
    let pendingModel = "";

    const resolveRefs = (refs) => {
      if (typeof resolveFile !== "function" || !refs.length) return [];
      const res = [];
      for (const ref of refs) {
        const reg = resolveFile(ref.path, { filename: ref.filename, mime: ref.mime });
        if (reg) res.push(reg);
      }
      return res;
    };

    const finalizeDiffs = (list) =>
      list.length
        ? enrichDiffEntries(mergeDiffEntries(list), {
            owner,
            workspace,
            ...(userBase ? { userBase } : {}),
          })
        : [];

    for (const r of rawRows) {
      const ev = safeJsonParse(r.raw_event_json, null);
      const m = ev?.message && typeof ev.message === "object" ? ev.message : ev;
      if (!m || typeof m !== "object") continue;
      const role = String(m.role || r.role || "");
      const ts = Number(r.created_at || Date.parse(ev?.timestamp || "") || 0);
      const entryId = String(r.entry_id || ev?.id || `leg_oc_${r.id}`);

      if (role === "user") {
        const rawText = stripContextHeaders(extractTextBlocks(m.content) || r.text || "");
        const { cleanText } = stripMediaDirectives(rawText);
        const uFiles = resolveRefs(extractRawMediaRefsFromMessage(m));
        if (cleanText || uFiles.length) {
          out.push({
            entryId,
            role: "user",
            text: cleanText,
            ...(uFiles.length ? { files: uFiles } : {}),
            timestamp: ts,
          });
        }
        pendingTools = [];
        pendingDiffs = [];
        pendingExecs = [];
        pendingExecById = new Map();
        pendingFiles = [];
        pendingModel = "";
        continue;
      }

      if (role === "toolResult" || role === "tool") {
        const refs = extractRawMediaRefsFromMessage(m);
        if (refs.length) pendingFiles.push(...resolveRefs(refs));
        const callId = String(m.toolCallId || m.tool_call_id || m.id || "");
        const ex = (callId && pendingExecById.get(callId)) || pendingExecs[pendingExecs.length - 1];
        if (ex && !ex.output) attachToolResultToExec(ex, m);
        continue;
      }

      if (role === "assistant") {
        if (typeof m.model === "string" && m.model) pendingModel = m.model;
        pendingTools.push(...extractToolNames(m.content));
        pendingDiffs.push(...extractToolDiffs(m.content));
        for (const ex of extractToolExecs(m.content)) {
          pendingExecs.push(ex);
          if (ex.callId) pendingExecById.set(ex.callId, ex);
        }
        pendingFiles.push(...resolveRefs(extractRawMediaRefsFromMessage(m)));

        const { cleanText } = stripMediaDirectives(extractTextBlocks(m.content));
        if (cleanText) {
          const diffs = finalizeDiffs(pendingDiffs);
          const execs = pendingExecs.slice(0, 20).map(({ callId: _c, ...rest }) => rest);
          out.push({
            entryId,
            role: "assistant",
            text: cleanText,
            ...(pendingModel ? { model: pendingModel } : {}),
            ...(pendingTools.length ? { tools: [...new Set(pendingTools)] } : {}),
            ...(execs.length ? { execs } : {}),
            ...(diffs.length ? { diffs } : {}),
            ...(pendingFiles.length ? { files: pendingFiles } : {}),
            timestamp: ts,
          });
          pendingTools = [];
          pendingDiffs = [];
          pendingExecs = [];
          pendingExecById = new Map();
          pendingFiles = [];
        }
      }
    }

    return out;
  }

  function getSessionAndMessages(
    owner,
    refOrKey,
    { limit = 600, ensureNum = 0, resolveFile = null, overridesMap = new Map() } = {}
  ) {
    const row = findRawSessionForOwner(owner, refOrKey);
    if (!row) return null;
    const conn = ensureOpen();
    if (!conn) return null;

    const legId = legacyIdForRawKey(owner, row.session_key);
    const uiKey = `legacy:${legId}`;
    const ov = overridesMap.get(uiKey) || null;
    if (ov?.hidden) return null;

    const rawRows = conn
      .prepare("SELECT * FROM legacy_messages WHERE session_key = ? ORDER BY id ASC")
      .all(row.session_key);

    const allMessages = reconstructMessages(row, rawRows, { resolveFile }).map((m, i) => ({
      ...m,
      num: i + 1,
    }));
    let lim = Math.max(1, Math.min(2000, Number(limit || 600)));
    const targetNum = Math.floor(Number(ensureNum) || 0);
    if (targetNum > 0 && targetNum <= allMessages.length) {
      const needed = allMessages.length - targetNum + 20;
      if (needed > lim) lim = Math.min(5000, needed);
    }
    let messages;
    if (targetNum > 0 && targetNum <= allMessages.length && allMessages.length - lim >= targetNum) {
      const start = Math.max(0, targetNum - 250);
      messages = allMessages.slice(start, Math.min(allMessages.length, start + 500));
    } else {
      messages = allMessages.length > lim ? allMessages.slice(-lim) : allMessages;
    }

    return {
      session: formatSessionRow(row, ov),
      totalMessages: allMessages.length,
      messages,
      allMessages,
    };
  }

  function readForAgent(owner, { ref = "", query = "", offset = 0, limit = 60 } = {}) {
    if (!ref || !String(ref).trim()) {
      // If no ref passed, list available archived sessions for this owner
      const sessions = listSessionsForOwner(owner);
      return {
        ok: true,
        sessions: sessions.slice(0, 50).map((s) => ({
          ref: s.legacyRef,
          id: s.legacyId,
          title: s.title,
          engine: s.source === "agy" ? "antigravity" : "codex",
          updatedAt: new Date(s.updatedAt).toISOString(),
        })),
      };
    }

    const data = getSessionAndMessages(owner, ref, { limit: 2000 });
    if (!data) {
      return {
        ok: false,
        error: `Архивный диалог "${ref}" не найден или принадлежит другому пользователю`,
      };
    }

    const q = String(query || "").trim().toLowerCase();
    let list = data.allMessages.map((m, idx) => ({
      index: idx,
      role: m.role,
      text: String(m.text || "").slice(0, 6000),
      ...(m.tools?.length ? { tools: m.tools } : {}),
      timestamp: m.timestamp ? new Date(m.timestamp).toISOString() : null,
    }));

    if (q) {
      list = list.filter((m) => m.text.toLowerCase().includes(q));
    }

    const total = list.length;
    const capLimit = Math.max(1, Math.min(120, Number(limit || 60)));
    const start =
      offset !== undefined && offset !== null && Number(offset) >= 0
        ? Math.min(total, Number(offset))
        : Math.max(0, total - capLimit);
    const slice = list.slice(start, start + capLimit);

    return {
      ok: true,
      ref: data.session.legacyRef,
      title: data.session.title,
      engine: data.session.source === "agy" ? "antigravity" : "codex",
      totalMessages: data.totalMessages,
      matchedMessages: total,
      returnedRange: { offset: start, count: slice.length },
      messages: slice,
    };
  }

  function searchDialogs(owner, rawQuery, { overridesMap = new Map() } = {}) {
    const ownerStr = String(owner || "");
    const q = String(rawQuery || "").trim();
    if (!isValidOwner(ownerStr) || !q) return { titleMatches: [], contentMatches: [] };
    const conn = ensureOpen();
    if (!conn) return { titleMatches: [], contentMatches: [] };

    const lowerQ = q.toLowerCase();
    const sessions = listSessionsForOwner(ownerStr, { overridesMap });
    const byRawKey = new Map(sessions.map((s) => [s.rawLegacyKey, s]));

    const titleMatches = sessions
      .filter((s) => s.title.toLowerCase().includes(lowerQ))
      .slice(0, 15)
      .map((s) => ({
        sessionKey: s.key,
        title: s.title,
        source: s.source,
        legacy: true,
        updatedAt: s.updatedAt,
      }));

    const contentMatches = [];
    try {
      const msgHits = conn
        .prepare(
          `SELECT m.session_key, m.entry_id, m.text, m.created_at
           FROM legacy_messages m
           JOIN legacy_sessions s ON s.session_key = m.session_key
           WHERE s.owner = ?
             AND s.source IN ('agy', 'openclaw')
             AND m.role IN ('user', 'assistant')
             AND lower(m.text) LIKE ?
           ORDER BY m.created_at DESC
           LIMIT 40`
        )
        .all(ownerStr, `%${lowerQ}%`);

      const seen = new Set();
      for (const h of msgHits) {
        const sess = byRawKey.get(h.session_key);
        if (!sess || seen.has(sess.key)) continue;
        seen.add(sess.key);
        const clean = stripContextHeaders(h.text || "").replace(/\s+/g, " ").trim();
        const pos = clean.toLowerCase().indexOf(lowerQ);
        const start = pos > 40 ? pos - 40 : 0;
        const snippet =
          (start > 0 ? "…" : "") +
          clean.slice(start, start + 140) +
          (clean.length > start + 140 ? "…" : "");
        contentMatches.push({
          sessionKey: sess.key,
          entryId: h.entry_id || "",
          title: sess.title,
          snippet,
          legacy: true,
          timestamp: Number(h.created_at || sess.updatedAt || 0),
        });
        if (contentMatches.length >= 15) break;
      }
    } catch {}

    return { titleMatches, contentMatches };
  }

  function searchMessages(owner, rawQuery, { role = "", limit = 15, overridesMap = new Map() } = {}) {
    const ownerStr = String(owner || "");
    const q = String(rawQuery || "").trim();
    if (!isValidOwner(ownerStr) || !q) return { matches: [], totalMatches: 0 };
    const conn = ensureOpen();
    if (!conn) return { matches: [], totalMatches: 0 };

    const lowerQ = q.toLowerCase();
    const roleFilter = role === "user" || role === "assistant" ? role : "";
    const cap = Math.max(1, Math.min(50, Math.floor(Number(limit) || 15)));

    const sessions = listSessionsForOwner(ownerStr, { overridesMap });
    if (!sessions.length) return { matches: [], totalMatches: 0 };

    const matches = [];
    let totalMatches = 0;
    for (const sess of sessions) {
      const data = getSessionAndMessages(ownerStr, sess.key, { limit: 5000, overridesMap });
      if (!data?.allMessages?.length) continue;
      const totalMessages = data.allMessages.length;
      for (let i = totalMessages - 1; i >= 0; i--) {
        const m = data.allMessages[i];
        if (roleFilter && m.role !== roleFilter) continue;
        const cleanText = String(m.text || "").trim();
        if (!cleanText || !cleanText.toLowerCase().includes(lowerQ)) continue;
        totalMatches++;
        matches.push({
          ref: `${sess.legacyRef}/${m.num}`,
          chatRef: sess.legacyRef,
          chatTitle: sess.title,
          num: m.num,
          totalMessages,
          role: m.role,
          text: cleanText,
          chars: cleanText.length,
          timestamp: Number(m.timestamp || sess.updatedAt || 0),
          archived: true,
        });
      }
    }

    matches.sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0) || b.num - a.num);
    return { matches: matches.slice(0, cap), totalMatches };
  }

  function close() {
    try {
      db?.close();
    } catch {}
    db = null;
  }

  return {
    listSessionsForOwner,
    getSessionAndMessages,
    readForAgent,
    searchDialogs,
    searchMessages,
    close,
  };
}
