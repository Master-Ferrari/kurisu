import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_OPENCLAW_DIR =
  process.env.OPENCLAW_STATE_DIR || "/home/nv1c56f5f39540/.openclaw";

export function shortenTopicTitle(raw, maxLen = 48) {
  if (typeof raw !== "string") return "";
  let s = raw.replace(/\s+/g, " ").trim();
  if (!s) return "";
  // Prefer the first concise clause before a sentence stop if the summary is multi-sentence
  const firstSent = s.split(/(?<=[.!?])\s+/)[0] || s;
  if (firstSent.length >= 10 && firstSent.length <= maxLen + 8) {
    s = firstSent;
  }
  s = s.replace(/[.]+$/, "").trim();
  if (s.length <= maxLen) return s;
  const cut = s.slice(0, maxLen - 1);
  const lastSpace = cut.lastIndexOf(" ");
  return (lastSpace > maxLen * 0.55 ? cut.slice(0, lastSpace) : cut).trimEnd() + "…";
}

const GENERIC_TOPIC_NAMES = new Set(["new chat", "новый чат", "general", "основной", "chat"]);

function isGenericImplicitTopic(name, isImplicit) {
  if (!name) return true;
  if (!isImplicit) return false;
  return GENERIC_TOPIC_NAMES.has(name.trim().toLowerCase());
}

function readTelegramTopicNamesFromDb(sqlitePath, owner) {
  const byThreadId = new Map();
  if (!fs.existsSync(sqlitePath)) return byThreadId;
  let db;
  try {
    db = new DatabaseSync(sqlitePath, { open: true, readOnly: true });
    const rows = db
      .prepare(
        `SELECT value_json, created_at
         FROM plugin_state_entries
         WHERE plugin_id = 'telegram'
           AND namespace = 'telegram.message-cache'
           AND entry_key LIKE ?
           AND (value_json LIKE '%forum_topic_created%' OR value_json LIKE '%forum_topic_edited%')
         ORDER BY created_at ASC`
      )
      .all(`%:${owner}:%`);

    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.value_json);
        const msg = parsed?.sourceMessage;
        const tid = msg?.message_thread_id;
        if (!tid) continue;
        const edited = msg?.forum_topic_edited?.name;
        const created = msg?.forum_topic_created?.name;
        const createdImplicit = Boolean(msg?.forum_topic_created?.is_name_implicit);
        let name = "";
        if (typeof edited === "string" && edited.trim()) {
          name = edited.trim();
        } else if (typeof created === "string" && created.trim() && !isGenericImplicitTopic(created, createdImplicit)) {
          name = created.trim();
        }
        if (name) {
          byThreadId.set(String(tid), shortenTopicTitle(name, 56));
        }
      } catch {}
    }
  } catch {
    // Database locked or absent in unit tests — degrade gracefully
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return byThreadId;
}

function readActivitySummariesFromAgentDb(sqlitePath, owner, outMap) {
  if (!fs.existsSync(sqlitePath)) return;
  let db;
  try {
    db = new DatabaseSync(sqlitePath, { open: true, readOnly: true });
    const rows = db
      .prepare(
        `SELECT session_key, label, display_name, entry_json
         FROM session_nodes
         WHERE session_key LIKE ?`
      )
      .all(`%:direct:${owner}%`);

    for (const row of rows) {
      const explicit = row.label || row.display_name;
      if (explicit && typeof explicit === "string" && explicit.trim()) {
        outMap.set(row.session_key, shortenTopicTitle(explicit, 56));
        continue;
      }
      if (!row.entry_json) continue;
      try {
        const ej = JSON.parse(row.entry_json);
        const summary = ej?.activitySummary?.text;
        if (typeof summary === "string" && summary.trim()) {
          outMap.set(row.session_key, shortenTopicTitle(summary, 52));
        }
      } catch {}
    }
  } catch {
    // Graceful fallback
  } finally {
    try {
      db?.close();
    } catch {}
  }
}

export function createTopicTitleResolver({ openclawDir = DEFAULT_OPENCLAW_DIR, ttlMs = 5000 } = {}) {
  const cache = new Map();
  return function resolve(owner) {
    const now = Date.now();
    const hit = cache.get(owner);
    if (hit && now - hit.at < ttlMs) return hit.data;

    const mainDb = path.join(openclawDir, "state", "openclaw.sqlite");
    const byThreadId = readTelegramTopicNamesFromDb(mainDb, owner);
    const bySessionKey = new Map();
    for (const agent of ["admin", "main"]) {
      const agentDb = path.join(openclawDir, "agents", agent, "agent", "openclaw-agent.sqlite");
      readActivitySummariesFromAgentDb(agentDb, owner, bySessionKey);
    }

    const data = { byThreadId, bySessionKey };
    cache.set(owner, { at: now, data });
    return data;
  };
}

export function readTelegramUsernameFromDb(owner, { openclawDir = DEFAULT_OPENCLAW_DIR } = {}) {
  const sqlitePath = path.join(openclawDir, "state", "openclaw.sqlite");
  if (!fs.existsSync(sqlitePath)) return "";
  let db;
  try {
    db = new DatabaseSync(sqlitePath, { open: true, readOnly: true });
    const row = db
      .prepare(
        `SELECT value_json
         FROM plugin_state_entries
         WHERE plugin_id = 'telegram'
           AND namespace = 'telegram.message-cache'
           AND entry_key LIKE ?
         ORDER BY created_at DESC
         LIMIT 1`
      )
      .get(`%:${owner}:%`);
    if (row?.value_json) {
      const msg = JSON.parse(row.value_json)?.sourceMessage;
      const uname = msg?.chat?.username || (!msg?.from?.is_bot ? msg?.from?.username : "");
      if (typeof uname === "string" && uname.trim()) {
        return "@" + uname.trim().replace(/^@+/, "");
      }
      const fname = msg?.chat?.first_name || (!msg?.from?.is_bot ? msg?.from?.first_name : "");
      if (typeof fname === "string" && fname.trim()) {
        return fname.trim();
      }
    }
  } catch {
    // Graceful fallback
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return "";
}
