import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { normalizeSessionMcps, normalizeWorkspaceSpec } from "./sandbox.mjs";
import { DEFAULT_PROMPT_HASHES, DEFAULT_PROMPT_TEMPLATES, hashPromptTemplate, normalizePromptTemplates } from "./public/modules/prompt-templates.js";
import { isValidOwner } from "./user-scope.mjs";

export { normalizeSessionMcps, normalizeWorkspaceSpec };

export function normalizeEngine(engine) {
  if (engine === "agy") return "agy";
  if (engine === "claude") return "claude";
  return "codex";
}

export const ENGINE_CAPABILITIES = Object.freeze({
  claude: Object.freeze({
    fork: false,
    rewind: false,
    compact: true,
    thinking: true,
    modelSwitch: true,
    workspace: true,
    autoApprove: true,
    readOnly: true,
    telegramSync: true,
  }),
  codex: Object.freeze({
    fork: true,
    rewind: true,
    compact: true,
    thinking: true,
    modelSwitch: true,
    workspace: true,
    autoApprove: true,
    readOnly: true,
    telegramSync: true,
  }),
  agy: Object.freeze({
    fork: false,
    rewind: false,
    compact: true,
    thinking: true,
    modelSwitch: true,
    workspace: true,
    autoApprove: true,
    readOnly: true,
    telegramSync: true,
  }),
});

export function capabilitiesForEngine(engine) {
  return ENGINE_CAPABILITIES[normalizeEngine(engine)];
}

function safeJsonParse(raw, fallback) {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function isV3SessionKey(key) {
  return typeof key === "string" && /^v3:(?:codex|agy|claude):[1-9]\d{0,18}:[a-z0-9_-]+$/i.test(key);
}

export function createAmadeusDb({ dbPath }) {
  if (!dbPath) throw new Error("dbPath is required for createAmadeusDb");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true, mode: 0o700 });

  const db = new DatabaseSync(dbPath);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA synchronous = NORMAL;
    PRAGMA foreign_keys = ON;
    PRAGMA busy_timeout = 5000;

    CREATE TABLE IF NOT EXISTS sessions (
      session_key TEXT PRIMARY KEY,
      owner TEXT NOT NULL,
      engine TEXT NOT NULL CHECK (engine IN ('codex', 'agy', 'claude')),
      title TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      thinking_level TEXT NOT NULL DEFAULT 'medium',
      project_id TEXT NOT NULL DEFAULT '',
      pinned INTEGER NOT NULL DEFAULT 0,
      auto_approve INTEGER NOT NULL DEFAULT 0,
      read_only INTEGER NOT NULL DEFAULT 0,
      unread INTEGER NOT NULL DEFAULT 0,
      forked_from TEXT,
      transferred_from TEXT, pending_transfer_json TEXT,
      workspace_json TEXT NOT NULL DEFAULT '{"mode":"none"}',
      mcps_json TEXT NOT NULL DEFAULT '[]',
      engine_thread_id TEXT NOT NULL DEFAULT '',
      engine_cwd TEXT NOT NULL DEFAULT '',
      tg_thread_id INTEGER,
      tg_mirror_enabled INTEGER NOT NULL DEFAULT 0,
      context_used INTEGER NOT NULL DEFAULT 0,
      context_limit INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_sessions_owner_updated
      ON sessions(owner, pinned DESC, updated_at DESC);

    CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_owner_tg_thread
      ON sessions(owner, tg_thread_id)
      WHERE tg_thread_id IS NOT NULL AND tg_thread_id > 0;

    CREATE TABLE IF NOT EXISTS messages (
      seq INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id TEXT NOT NULL UNIQUE,
      session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
      owner TEXT NOT NULL,
      role TEXT NOT NULL CHECK (role IN ('user', 'assistant', 'system')),
      kind TEXT NOT NULL DEFAULT 'chat',
      text TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      thinking_level TEXT NOT NULL DEFAULT '',
      engine_turn_id TEXT NOT NULL DEFAULT '',
      tools_json TEXT NOT NULL DEFAULT '[]',
      steps_json TEXT NOT NULL DEFAULT '[]',
      execs_json TEXT NOT NULL DEFAULT '[]',
      diffs_json TEXT NOT NULL DEFAULT '[]',
      artifacts_json TEXT NOT NULL DEFAULT '[]',
      files_json TEXT NOT NULL DEFAULT '[]',
      origin_json TEXT,
      status TEXT NOT NULL DEFAULT 'complete' CHECK (status IN ('streaming', 'complete', 'aborted', 'error')),
      created_at INTEGER NOT NULL,
      edited_at INTEGER
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_messages_session_seq
      ON messages(session_key, seq ASC);

    CREATE INDEX IF NOT EXISTS idx_messages_owner_created
      ON messages(owner, created_at DESC);

    CREATE VIRTUAL TABLE IF NOT EXISTS messages_fts USING fts5(
      text,
      session_key UNINDEXED,
      owner UNINDEXED,
      entry_id UNINDEXED,
      tokenize = 'unicode61 remove_diacritics 2'
    );

    CREATE TRIGGER IF NOT EXISTS trg_messages_ai AFTER INSERT ON messages BEGIN
      INSERT INTO messages_fts(rowid, text, session_key, owner, entry_id)
      VALUES (new.seq, new.text, new.session_key, new.owner, new.entry_id);
    END;

    CREATE TRIGGER IF NOT EXISTS trg_messages_ad AFTER DELETE ON messages BEGIN
      DELETE FROM messages_fts WHERE rowid = old.seq;
    END;

    CREATE TRIGGER IF NOT EXISTS trg_messages_au AFTER UPDATE OF text ON messages BEGIN
      DELETE FROM messages_fts WHERE rowid = old.seq;
      INSERT INTO messages_fts(rowid, text, session_key, owner, entry_id)
      VALUES (new.seq, new.text, new.session_key, new.owner, new.entry_id);
    END;

    CREATE TABLE IF NOT EXISTS tg_message_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      entry_id TEXT NOT NULL REFERENCES messages(entry_id) ON DELETE CASCADE,
      session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
      owner TEXT NOT NULL,
      tg_thread_id INTEGER NOT NULL,
      tg_message_id INTEGER NOT NULL,
      direction TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
      created_at INTEGER NOT NULL,
      UNIQUE(owner, tg_thread_id, tg_message_id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_tg_links_entry
      ON tg_message_links(entry_id);
    CREATE INDEX IF NOT EXISTS idx_tg_links_session
      ON tg_message_links(session_key, id ASC);

    CREATE TABLE IF NOT EXISTS queued_turns (
      position INTEGER PRIMARY KEY AUTOINCREMENT,
      id TEXT NOT NULL UNIQUE,
      session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
      payload TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      error TEXT NOT NULL DEFAULT ''
    ) STRICT;

    CREATE TABLE IF NOT EXISTS chat_waits (
      id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
      owner TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('chats', 'timer')),
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      fire_at INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_chat_waits_session
      ON chat_waits(session_key, created_at ASC);

    CREATE INDEX IF NOT EXISTS idx_chat_waits_owner
      ON chat_waits(owner, created_at ASC);

    CREATE TABLE IF NOT EXISTS session_project_visits (
      session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
      project_id TEXT NOT NULL,
      PRIMARY KEY (session_key, project_id)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS session_drafts (
      owner TEXT NOT NULL,
      session_key TEXT NOT NULL,
      draft_text TEXT NOT NULL DEFAULT '',
      attachments_json TEXT NOT NULL DEFAULT '[]',
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner, session_key)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS legacy_session_overrides (
      owner TEXT NOT NULL,
      legacy_key TEXT NOT NULL,
      title TEXT,
      project_id TEXT,
      pinned INTEGER,
      hidden INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner, legacy_key)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS agent_read_cursors (
      owner TEXT NOT NULL,
      caller_key TEXT NOT NULL,
      target_ref TEXT NOT NULL,
      last_cursor INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (owner, caller_key, target_ref)
    ) STRICT;

    CREATE TABLE IF NOT EXISTS tg_users (
      owner TEXT PRIMARY KEY,
      username TEXT NOT NULL DEFAULT '',
      first_name TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS tg_kv (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS mcp_builtin_policy (
      owner TEXT NOT NULL,
      name TEXT NOT NULL,
      disabled INTEGER NOT NULL DEFAULT 1,
      PRIMARY KEY(owner, name)
    );

    CREATE TABLE IF NOT EXISTS mcp_descriptions (
      owner TEXT NOT NULL,
      source TEXT NOT NULL,
      name TEXT NOT NULL,
      description TEXT NOT NULL,
      PRIMARY KEY(owner, source, name)
    );

    CREATE TABLE IF NOT EXISTS user_prefs (
      owner TEXT PRIMARY KEY,
      help_seen_id INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS app_settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL DEFAULT '',
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS usage_ledger (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      owner TEXT NOT NULL,
      session_key TEXT NOT NULL DEFAULT '',
      run_id TEXT NOT NULL UNIQUE,
      engine TEXT NOT NULL CHECK (engine IN ('codex', 'agy', 'claude')),
      model TEXT NOT NULL DEFAULT '',
      thinking_level TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT 'web',
      status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'complete', 'aborted', 'error')),
      context_used INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      tool_calls INTEGER NOT NULL DEFAULT 0,
      units REAL NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      finished_at INTEGER NOT NULL DEFAULT 0
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_usage_ledger_owner_time
      ON usage_ledger(owner, created_at DESC);

    CREATE TABLE IF NOT EXISTS session_subagents (
      session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
      id TEXT NOT NULL,
      external_id TEXT NOT NULL DEFAULT '',
      parent_id TEXT NOT NULL DEFAULT '',
      engine TEXT NOT NULL CHECK (engine IN ('codex', 'agy', 'claude')),
      role TEXT NOT NULL DEFAULT '',
      type_name TEXT NOT NULL DEFAULT '',
      model TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL DEFAULT 'running' CHECK (status IN ('running', 'done', 'errored', 'stopped')),
      status_exact INTEGER NOT NULL DEFAULT 1,
      task_preview TEXT NOT NULL DEFAULT '',
      last_message TEXT NOT NULL DEFAULT '',
      started_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      ended_at INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (session_key, id)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_session_subagents_session_status
      ON session_subagents(session_key, status, started_at DESC);
  `);

  if (!db.prepare("PRAGMA table_info(messages)").all().some(column => column.name === "steps_json")) {
    db.exec("ALTER TABLE messages ADD COLUMN steps_json TEXT NOT NULL DEFAULT '[]'");
  }

  if (!db.prepare("PRAGMA table_info(messages)").all().some(column => column.name === "prompt_context_json")) {
    db.exec("ALTER TABLE messages ADD COLUMN prompt_context_json TEXT");
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_messages_prompt_context ON messages(session_key, seq DESC)
    WHERE prompt_context_json IS NOT NULL`);

  if (!db.prepare("PRAGMA table_info(sessions)").all().some(column => column.name === "node_id")) {
    db.exec("ALTER TABLE sessions ADD COLUMN node_id TEXT NOT NULL DEFAULT 'nd1'");
  }
  if (!db.prepare("PRAGMA table_info(usage_ledger)").all().some(column => column.name === "node_id")) {
    db.exec(`
      ALTER TABLE usage_ledger ADD COLUMN node_id TEXT NOT NULL DEFAULT '';
      UPDATE usage_ledger
      SET node_id = COALESCE(
        (SELECT NULLIF(s.node_id, '') FROM sessions s WHERE s.session_key = usage_ledger.session_key),
        'nd1'
      )
      WHERE node_id = '';
    `);
  }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_usage_ledger_node_time ON usage_ledger(node_id, engine, created_at ASC)`);
  db.exec(`CREATE INDEX IF NOT EXISTS idx_sessions_node_thread ON sessions(owner,node_id,engine,engine_thread_id);
    CREATE TRIGGER IF NOT EXISTS immutable_session_route BEFORE UPDATE OF engine,node_id ON sessions
    WHEN NEW.engine <> OLD.engine OR NEW.node_id <> OLD.node_id
    BEGIN SELECT RAISE(ABORT, 'immutable session route'); END`);

  if (!db.prepare("PRAGMA table_info(sessions)").all().some(column => column.name === "context_measured_at")) {
    db.exec("ALTER TABLE sessions ADD COLUMN context_measured_at INTEGER NOT NULL DEFAULT 0");
  }

  if (!db.prepare("PRAGMA table_info(sessions)").all().some(column => column.name === "context_invalidated_at")) {
    db.exec("ALTER TABLE sessions ADD COLUMN context_invalidated_at INTEGER NOT NULL DEFAULT 0");
  }

  if (!db.prepare("PRAGMA table_info(sessions)").all().some(column => column.name === "mcps_json")) {
    db.exec("ALTER TABLE sessions ADD COLUMN mcps_json TEXT NOT NULL DEFAULT '[]'");
  }

  if (!db.prepare("PRAGMA table_info(sessions)").all().some(column => column.name === "transferred_from")) {
    db.exec("ALTER TABLE sessions ADD COLUMN transferred_from TEXT");
  }
  if (!db.prepare("PRAGMA table_info(sessions)").all().some(column => column.name === "pending_transfer_json")) {
    db.exec("ALTER TABLE sessions ADD COLUMN pending_transfer_json TEXT");
  }

  if (!db.prepare("PRAGMA table_info(session_drafts)").all().some(column => column.name === "attachments_json")) {
    db.exec("ALTER TABLE session_drafts ADD COLUMN attachments_json TEXT NOT NULL DEFAULT '[]'");
  }

  if (!db.prepare("PRAGMA table_info(user_prefs)").all().some(column => column.name === "prompt_templates_json")) {
    db.exec("ALTER TABLE user_prefs ADD COLUMN prompt_templates_json TEXT");
  }

  function getDefaultPromptTemplates() {
    const row = db
      .prepare("SELECT value FROM app_settings WHERE key = ?")
      .get("prompt_templates_defaults");
    const parsed = row?.value ? safeJsonParse(row.value, null) : null;
    if (!parsed || typeof parsed !== "object") {
      return {
        start: DEFAULT_PROMPT_TEMPLATES.start,
        step: DEFAULT_PROMPT_TEMPLATES.step,
      };
    }
    const normalized = normalizePromptTemplates(parsed, { defaults: DEFAULT_PROMPT_TEMPLATES });
    return {
      start: normalized.start,
      step: normalized.step,
    };
  }

  function setDefaultPromptTemplates(raw) {
    if (raw === null) {
      db.prepare("DELETE FROM app_settings WHERE key = ?").run("prompt_templates_defaults");
      return getDefaultPromptTemplates();
    }
    const current = getDefaultPromptTemplates();
    const merged = raw && typeof raw === "object"
      ? {
          start: typeof raw.start === "string" ? raw.start : current.start,
          step: typeof raw.step === "string" ? raw.step : current.step,
        }
      : current;
    const normalized = normalizePromptTemplates(merged, { defaults: DEFAULT_PROMPT_TEMPLATES });
    const next = {};
    for (const slot of ["start", "step"]) {
      if (normalized.customSlots[slot]) {
        next[slot] = normalized[slot];
      }
    }
    if (Object.keys(next).length > 0) {
      db.prepare(`
        INSERT INTO app_settings (key, value, updated_at)
        VALUES (?, ?, ?)
        ON CONFLICT(key) DO UPDATE SET
          value = excluded.value,
          updated_at = excluded.updated_at
      `).run("prompt_templates_defaults", JSON.stringify(next), Date.now());
    } else {
      db.prepare("DELETE FROM app_settings WHERE key = ?").run("prompt_templates_defaults");
    }
    return {
      start: normalized.start,
      step: normalized.step,
    };
  }

  // Backfill per-slot default base hashes and drop unchanged default slots in legacy prompt_templates_json rows
  const activeMigrationDefaults = getDefaultPromptTemplates();
  const activeMigrationDefaultHashes = {
    start: hashPromptTemplate(activeMigrationDefaults.start),
    step: hashPromptTemplate(activeMigrationDefaults.step),
  };
  for (const row of db.prepare("SELECT owner, prompt_templates_json FROM user_prefs WHERE prompt_templates_json IS NOT NULL").all()) {
    const parsed = safeJsonParse(row.prompt_templates_json, null);
    if (!parsed || typeof parsed !== "object") continue;
    const hasStart = typeof parsed.start === "string";
    const hasStep = typeof parsed.step === "string";
    const needsMigration =
      (hasStart && (parsed.start === activeMigrationDefaults.start || typeof parsed.startBaseHash !== "string" || !parsed.startBaseHash)) ||
      (hasStep && (parsed.step === activeMigrationDefaults.step || typeof parsed.stepBaseHash !== "string" || !parsed.stepBaseHash));
    if (!needsMigration) continue;
    const next = {};
    if (hasStart && parsed.start !== activeMigrationDefaults.start) {
      next.start = parsed.start;
      next.startBaseHash =
        typeof parsed.startBaseHash === "string" && parsed.startBaseHash.trim()
          ? parsed.startBaseHash.trim().slice(0, 64)
          : activeMigrationDefaultHashes.start;
    }
    if (hasStep && parsed.step !== activeMigrationDefaults.step) {
      next.step = parsed.step;
      next.stepBaseHash =
        typeof parsed.stepBaseHash === "string" && parsed.stepBaseHash.trim()
          ? parsed.stepBaseHash.trim().slice(0, 64)
          : activeMigrationDefaultHashes.step;
    }
    const nextJson = Object.keys(next).length ? JSON.stringify(next) : null;
    db.prepare("UPDATE user_prefs SET prompt_templates_json = ? WHERE owner = ?").run(nextJson, row.owner);
  }

  if (!db.prepare("PRAGMA table_info(sessions)").all().some(column => column.name === "read_intro_words")) {
    db.exec(`BEGIN;
      ALTER TABLE sessions ADD COLUMN read_intro_words INTEGER NOT NULL DEFAULT 1;
      INSERT OR IGNORE INTO session_project_visits
        SELECT session_key, project_id FROM sessions s WHERE project_id != ''
          AND EXISTS (SELECT 1 FROM messages m WHERE m.session_key = s.session_key AND m.role = 'user');
      COMMIT;`);
  }

  function beginProjectVisit(sessionKey, projectId) {
    return db.prepare("INSERT OR IGNORE INTO session_project_visits (session_key, project_id) VALUES (?, ?)")
      .run(sessionKey, projectId).changes > 0;
  }

  function getDisabledBuiltinMcps(owner) {
    const ownerStr = String(owner || "");
    if (!ownerStr) return [];
    return db
      .prepare("SELECT name FROM mcp_builtin_policy WHERE owner = ? AND disabled = 1 ORDER BY name ASC")
      .all(ownerStr)
      .map((r) => String(r.name || "").trim().toLowerCase())
      .filter(Boolean);
  }

  function setBuiltinMcpAllowed(owner, name, allowed) {
    const ownerStr = String(owner || "");
    const clean = String(name || "").trim().toLowerCase();
    if (!ownerStr || !clean) return getDisabledBuiltinMcps(ownerStr);
    if (allowed) {
      db.prepare("DELETE FROM mcp_builtin_policy WHERE owner = ? AND name = ?").run(ownerStr, clean);
    } else {
      db.prepare("INSERT OR REPLACE INTO mcp_builtin_policy (owner, name, disabled) VALUES (?, ?, 1)").run(ownerStr, clean);
    }
    return getDisabledBuiltinMcps(ownerStr);
  }

  function getMcpDescriptions(owner) {
    const rows = db.prepare("SELECT source, name, description FROM mcp_descriptions WHERE owner = ?").all(owner);
    return Object.fromEntries(rows.map(r => [r.source + "/" + r.name, r.description]));
  }

  function saveMcpDescription(owner, source, name, description, previousName) {
    db.exec("BEGIN IMMEDIATE");
    try {
      if (previousName && previousName !== name) {
        db.prepare("DELETE FROM mcp_descriptions WHERE owner = ? AND source = ? AND name = ?")
          .run(owner, source, previousName);
      }
      if (description) {
        db.prepare("INSERT OR REPLACE INTO mcp_descriptions VALUES (?, ?, ?, ?)")
          .run(owner, source, name, description);
      } else {
        db.prepare("DELETE FROM mcp_descriptions WHERE owner = ? AND source = ? AND name = ?")
          .run(owner, source, name);
      }
      db.exec("COMMIT");
    } catch (error) {
      db.exec("ROLLBACK");
      throw error;
    }
  }

  function getHelpSeenId(owner) {
    const ownerStr = String(owner || "");
    if (!ownerStr) return 0;
    const row = db.prepare("SELECT help_seen_id FROM user_prefs WHERE owner = ?").get(ownerStr);
    return Number(row?.help_seen_id || 0);
  }

  function markHelpSeen(owner, seenId) {
    const ownerStr = String(owner || "");
    const next = Math.max(0, Math.floor(Number(seenId) || 0));
    if (!ownerStr) return 0;
    const now = Date.now();
    db.prepare(`
      INSERT INTO user_prefs (owner, help_seen_id, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(owner) DO UPDATE SET
        help_seen_id = MAX(user_prefs.help_seen_id, excluded.help_seen_id),
        updated_at = excluded.updated_at
    `).run(ownerStr, next, now);
    return getHelpSeenId(ownerStr);
  }

  function getPromptTemplates(owner) {
    const ownerStr = String(owner || "");
    const defaults = getDefaultPromptTemplates();
    if (!ownerStr) return normalizePromptTemplates(null, { defaults });
    const row = db
      .prepare("SELECT prompt_templates_json FROM user_prefs WHERE owner = ?")
      .get(ownerStr);
    const parsed = row?.prompt_templates_json
      ? safeJsonParse(row.prompt_templates_json, null)
      : null;
    return normalizePromptTemplates(parsed, { defaults });
  }

  function setPromptTemplates(owner, raw) {
    const ownerStr = String(owner || "");
    const defaults = getDefaultPromptTemplates();
    const defaultHashes = {
      start: hashPromptTemplate(defaults.start),
      step: hashPromptTemplate(defaults.step),
    };
    if (!ownerStr) return normalizePromptTemplates(null, { defaults });
    let stored = null;
    if (raw && typeof raw === "object") {
      const prevRow = db
        .prepare("SELECT prompt_templates_json FROM user_prefs WHERE owner = ?")
        .get(ownerStr);
      const prevParsed = prevRow?.prompt_templates_json
        ? safeJsonParse(prevRow.prompt_templates_json, null)
        : null;
      const incoming = normalizePromptTemplates(raw, { defaults });
      const next = {};
      for (const slot of ["start", "step"]) {
        if (!incoming.customSlots[slot]) continue;
        next[slot] = incoming[slot];
        const explicitHashRaw = raw[`${slot}BaseHash`] ?? raw.baseHashes?.[slot];
        const explicitHash = typeof explicitHashRaw === "string" ? explicitHashRaw.trim().slice(0, 64) : "";
        const prevHashRaw = prevParsed && typeof prevParsed[slot] === "string" ? prevParsed[`${slot}BaseHash`] : "";
        const prevHash = typeof prevHashRaw === "string" ? prevHashRaw.trim().slice(0, 64) : "";
        next[`${slot}BaseHash`] = explicitHash || prevHash || defaultHashes[slot];
      }
      stored = Object.keys(next).length ? next : null;
    }
    const normalized = normalizePromptTemplates(stored, { defaults });
    const jsonVal = normalized.isCustom
      ? JSON.stringify(stored)
      : null;
    const now = Date.now();
    db.prepare(`
      INSERT INTO user_prefs (owner, help_seen_id, prompt_templates_json, updated_at)
      VALUES (?, 0, ?, ?)
      ON CONFLICT(owner) DO UPDATE SET
        prompt_templates_json = excluded.prompt_templates_json,
        updated_at = excluded.updated_at
    `).run(ownerStr, jsonVal, now);
    return normalized;
  }

  function getPromptContext(sessionKey) {
    const row = db.prepare(`SELECT prompt_context_json, status FROM messages
      WHERE session_key = ? AND prompt_context_json IS NOT NULL ORDER BY seq DESC LIMIT 1`).get(sessionKey);
    // An interrupted turn may have delivered only part of the new context. Send it again.
    return row?.status === "complete" ? safeJsonParse(row.prompt_context_json, null) : null;
  }

  function clearPromptContext(sessionKey) {
    db.prepare("UPDATE messages SET prompt_context_json = NULL WHERE session_key = ? AND prompt_context_json IS NOT NULL").run(sessionKey);
  }

  // Recover any stale streaming messages from an abrupt process crash/restart
  function recoverInterruptedTurns() {
    const stale = db
      .prepare("SELECT seq, text FROM messages WHERE status = 'streaming'")
      .all();
    const now = Date.now();
    db.prepare(
      "UPDATE session_subagents SET status = 'stopped', updated_at = ?, ended_at = CASE WHEN ended_at > 0 THEN ended_at ELSE ? END WHERE status = 'running'"
    ).run(now, now);
    if (!stale.length) return 0;
    const upd = db.prepare(
      "UPDATE messages SET status = 'aborted', text = ?, edited_at = ? WHERE seq = ?"
    );
    for (const row of stale) {
      const base = String(row.text || "").trim();
      const nextText = base
        ? `${base}\n\n_(прервано при перезапуске сервиса)_`
        : "_(ответ прерван при перезапуске сервиса)_";
      upd.run(nextText, now, row.seq);
    }
    return stale.length;
  }
  recoverInterruptedTurns();

  function normalizeTgThreadId(raw) {
    if (raw === null || raw === undefined || raw === "") return null;
    const n = Number(raw);
    return Number.isInteger(n) && n >= 0 ? n : null;
  }

  function hydrateSession(row) {
    if (!row) return null;
    const engine = normalizeEngine(row.engine);
    const workspace = normalizeWorkspaceSpec(safeJsonParse(row.workspace_json, { mode: "none" }));
    const mcps = normalizeSessionMcps(safeJsonParse(row.mcps_json, []));
    const tgTid = normalizeTgThreadId(row.tg_thread_id);
    const tgLinked = tgTid !== null;
    const shortId = String(row.session_key || "").split(":").pop() || "";
    return {
      key: row.session_key,
      chatRef: shortId ? `amadeus://chat/${shortId}` : `amadeus://chat/${row.session_key}`,
      owner: row.owner,
      engine,
      nodeId: row.node_id,
      // Match UI engine/source identifier ('agy' vs 'codex')
      source: engine,
      // Empty storage distinguishes auto naming from a literal "новый диалог".
      title: row.title || "новый диалог",
      autoTitle: !row.title,
      model: row.model || "",
      thinkingLevel: row.thinking_level || "medium",
      projectId: row.project_id || "",
      pinned: Boolean(row.pinned),
      autoApprove: Boolean(row.auto_approve),
      readOnly: Boolean(row.read_only),
      readIntroWords: Boolean(row.read_intro_words),
      unread: Boolean(row.unread),
      lastTurnStatus: row.last_turn_status ?? null,
      forkedFrom: row.forked_from || null,
      transferredFrom: row.transferred_from || null,
      pendingTransfer: safeJsonParse(row.pending_transfer_json, null),
      workspace,
      mcps,
      engineThreadId: row.engine_thread_id || "",
      engineCwd: row.engine_cwd || "",
      tgThreadId: tgTid,
      tgLinked,
      tgMirrorEnabled: tgLinked && Boolean(row.tg_mirror_enabled),
      contextUsed: row.context_measured_at || row.context_used > 0 ? Number(row.context_used) : null,
      contextMeasuredAt: Number(row.context_measured_at || 0),
      contextInvalidatedAt: Number(row.context_invalidated_at || 0),
      contextLimit: Number(row.context_limit || 0),
      inputTokens: Number(row.input_tokens || 0),
      outputTokens: Number(row.output_tokens || 0),
      capabilities: capabilitiesForEngine(engine),
      createdAt: Number(row.created_at || 0),
      updatedAt: Number(row.updated_at || 0),
    };
  }

  function hydrateMessage(row, { resolveFile = null } = {}) {
    if (!row) return null;
    const rawFiles = safeJsonParse(row.files_json, []);
    const files = [];
    if (Array.isArray(rawFiles)) {
      for (const f of rawFiles) {
        if (!f || typeof f !== "object") continue;
        if (f.absPath && typeof resolveFile === "function") {
          const resolved = resolveFile(f.absPath, { filename: f.name, mime: f.mime });
          if (resolved) {
            files.push({ ...f, ...resolved });
            continue;
          }
        }
        if (f.url && f.name) {
          files.push(f);
        }
      }
    }
    const steps = safeJsonParse(row.steps_json, []);
    const tools = safeJsonParse(row.tools_json, []);
    const execs = safeJsonParse(row.execs_json, []);
    const diffs = safeJsonParse(row.diffs_json, []);
    const rawArtifacts = safeJsonParse(row.artifacts_json, []);
    const artifacts = Array.isArray(rawArtifacts)
      ? rawArtifacts.map((a) => {
          if (a && typeof a === "object" && a.path && typeof resolveFile === "function") {
            const resolved = resolveFile(a.path, { filename: a.name });
            if (resolved) {
              return {
                ...a,
                token: resolved.token,
                url: resolved.url,
                downloadUrl: resolved.downloadUrl,
              };
            }
          }
          return a;
        })
      : [];
    const origin = safeJsonParse(row.origin_json, null);

    return {
      seq: Number(row.seq),
      ...(row.msg_num !== undefined && row.msg_num !== null ? { num: Number(row.msg_num) } : {}),
      entryId: row.entry_id,
      role: row.role,
      kind: row.kind || "chat",
      text: row.text || "",
      model: row.model || "",
      thinkingLevel: row.thinking_level || "",
      engineTurnId: row.engine_turn_id || "",
      ...(steps.length ? { steps } : {}),
      status: row.status || "complete",
      ...(tools.length ? { tools } : {}),
      ...(execs.length ? { execs } : {}),
      ...(diffs.length ? { diffs } : {}),
      ...(artifacts.length ? { artifacts } : {}),
      ...(files.length ? { files } : {}),
      ...(origin ? { origin } : {}),
      timestamp: Number(row.created_at || 0),
      ...(row.edited_at ? { editedAt: Number(row.edited_at) } : {}),
    };
  }

  // Keep sidebar links independent of chat history, including legacy dialogs.
  db.exec(`
    CREATE TABLE IF NOT EXISTS session_branches (
      owner TEXT NOT NULL,
      child TEXT NOT NULL,
      parent TEXT NOT NULL CHECK (parent <> child),
      muted INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (owner, child)
    );
    CREATE INDEX IF NOT EXISTS idx_branch_parent ON session_branches(owner, parent);
    CREATE TRIGGER IF NOT EXISTS clear_session_branches AFTER DELETE ON sessions
    BEGIN
      DELETE FROM session_branches WHERE owner = OLD.owner AND (child = OLD.session_key OR parent = OLD.session_key);
    END;
  `);

  if (!db.prepare("PRAGMA table_info(session_branches)").all().some((col) => col.name === "muted")) {
    db.exec("ALTER TABLE session_branches ADD COLUMN muted INTEGER NOT NULL DEFAULT 0");
  }

  function migrateEngineCheckConstraint(tableName) {
    const row = db
      .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?")
      .get(tableName);
    if (!row?.sql || row.sql.includes("'claude'")) return;
    const nextSql = row.sql.replace(
      /CHECK\s*\(\s*engine\s+IN\s*\(\s*'codex'\s*,\s*'agy'\s*\)\s*\)/i,
      "CHECK (engine IN ('codex', 'agy', 'claude'))"
    );
    if (nextSql === row.sql) return;
    const tmpName = `${tableName}_v3_engine_mig`;
    const createTmpSql = nextSql.replace(
      new RegExp(`^\\s*CREATE\\s+TABLE\\s+(?:IF\\s+NOT\\s+EXISTS\\s+)?["'\`\\[]?${tableName}["'\`\\]]?`, "i"),
      `CREATE TABLE "${tmpName}"`
    );
    if (createTmpSql === nextSql) return;
    const cols = db
      .prepare(`PRAGMA table_info("${tableName}")`)
      .all()
      .map((c) => `"${c.name}"`)
      .join(", ");
    const extras = db
      .prepare(
        "SELECT sql FROM sqlite_master WHERE tbl_name = ? AND type IN ('index', 'trigger') AND sql IS NOT NULL"
      )
      .all(tableName)
      .map((r) => r.sql);
    db.exec("PRAGMA foreign_keys = OFF;");
    try {
      db.exec("BEGIN IMMEDIATE;");
      db.exec(`DROP TABLE IF EXISTS "${tmpName}";`);
      db.exec(createTmpSql);
      db.exec(`INSERT INTO "${tmpName}" (${cols}) SELECT ${cols} FROM "${tableName}";`);
      db.exec(`DROP TABLE "${tableName}";`);
      db.exec(`ALTER TABLE "${tmpName}" RENAME TO "${tableName}";`);
      for (const extraSql of extras) {
        db.exec(extraSql);
      }
      db.exec("COMMIT;");
    } catch (err) {
      try {
        db.exec("ROLLBACK;");
      } catch {}
      throw err;
    } finally {
      db.exec("PRAGMA foreign_keys = ON;");
    }
  }
  for (const tbl of ["sessions", "usage_ledger", "session_subagents"]) {
    migrateEngineCheckConstraint(tbl);
  }

  function sessionBranches(owner) {
    return new Map(
      db
        .prepare("SELECT child, parent, muted FROM session_branches WHERE owner = ?")
        .all(String(owner))
        .map((row) => [row.child, { parentKey: row.parent, muted: Boolean(row.muted) }])
    );
  }

  function getSessionBranch(owner, key) {
    const row = db
      .prepare("SELECT parent, muted FROM session_branches WHERE owner = ? AND child = ?")
      .get(String(owner), String(key));
    return row ? { parentKey: row.parent, muted: Boolean(row.muted) } : null;
  }

  function sessionParents(owner) {
    return new Map(db.prepare("SELECT child, parent FROM session_branches WHERE owner = ?")
      .all(String(owner)).map(row => [row.child, row.parent]));
  }

  function setSessionParent(owner, key, target, legacyKeys = new Set(), { muted } = {}) {
    owner = String(owner);
    const exists = k => legacyKeys.has(k) || db.prepare("SELECT 1 FROM sessions WHERE owner = ? AND session_key = ?").get(owner, k);
    if (!exists(key) || (target && !exists(target))) {
      throw Object.assign(new Error("диалог не найден"), { status: 404 });
    }
    if (!target) {
      db.prepare("DELETE FROM session_branches WHERE owner = ? AND child = ?").run(owner, key);
      return;
    }
    // Dropping onto a child or asking from it creates a sibling.
    const parent = db.prepare("SELECT parent FROM session_branches WHERE owner = ? AND child = ?").get(owner, target)?.parent || target;
    if (key === target || key === parent ||
        db.prepare("SELECT 1 FROM session_branches WHERE owner = ? AND parent = ?").get(owner, key)) {
      throw Object.assign(new Error("доступен только один уровень подчатов"), { status: 409 });
    }
    // Subchats do not support pinning; clear any previous pin when attaching under a parent.
    db.prepare("UPDATE sessions SET pinned = 0 WHERE owner = ? AND session_key = ? AND pinned != 0").run(owner, key);
    db.prepare("UPDATE legacy_session_overrides SET pinned = 0 WHERE owner = ? AND legacy_key = ? AND pinned = 1").run(owner, key);
    if (typeof muted === "boolean") {
      db.prepare(`INSERT INTO session_branches(owner, child, parent, muted) VALUES (?, ?, ?, ?)
        ON CONFLICT(owner, child) DO UPDATE SET parent = excluded.parent, muted = excluded.muted`).run(owner, key, parent, muted ? 1 : 0);
    } else {
      db.prepare(`INSERT INTO session_branches(owner, child, parent, muted) VALUES (?, ?, ?, 0)
        ON CONFLICT(owner, child) DO UPDATE SET parent = excluded.parent`).run(owner, key, parent);
    }
  }

  function setSessionMuted(owner, key, muted) {
    const res = db
      .prepare("UPDATE session_branches SET muted = ? WHERE owner = ? AND child = ?")
      .run(muted ? 1 : 0, String(owner), String(key));
    return res.changes > 0;
  }

  function createSession(
    owner,
    {
      nodeId = "nd1",
      engine = "codex",
      title = "",
      model = "",
      thinkingLevel = "medium",
      projectId = "",
      workspace = { mode: "none" },
      mcps = [],
      forkedFrom = null,
      transferredFrom = null,
      engineThreadId = "",
      engineCwd = "",
      tgThreadId = null,
      tgMirrorEnabled = false,
      autoApprove = false,
      readOnly = false,
      readIntroWords = true,
    } = {}
  ) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) throw Object.assign(new Error("Invalid owner"), { status: 400 });
    const normEngine = normalizeEngine(engine);
    const id = crypto.randomBytes(8).toString("hex");
    const sessionKey = `v3:${normEngine}:${ownerStr}:${id}`;
    const now = Date.now();
    const cleanTitle = String(title || "").trim().slice(0, 120);
    const cleanWs = normalizeWorkspaceSpec(workspace);
    const cleanMcps = normalizeSessionMcps(mcps);
    const validTgTid = normalizeTgThreadId(tgThreadId);
    if (validTgTid !== null) {
      db.prepare(
        "UPDATE sessions SET tg_thread_id = NULL, tg_mirror_enabled = 0 WHERE owner = ? AND tg_thread_id = ?"
      ).run(ownerStr, validTgTid);
    }

    db.prepare(`
      INSERT INTO sessions (
        session_key, owner, node_id, engine, title, model, thinking_level, project_id,
        pinned, auto_approve, read_only, read_intro_words, unread, forked_from, transferred_from, workspace_json, mcps_json,
        engine_thread_id, engine_cwd, tg_thread_id, tg_mirror_enabled,
        created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      sessionKey,
      ownerStr,
      nodeId,
      normEngine,
      cleanTitle,
      String(model || "").trim().slice(0, 120),
      String(thinkingLevel || "medium").trim().slice(0, 24) || "medium",
      String(projectId || "").trim().slice(0, 60),
      autoApprove ? 1 : 0,
      readOnly ? 1 : 0,
      readIntroWords ? 1 : 0,
      forkedFrom ? String(forkedFrom) : null,
      transferredFrom ? String(transferredFrom) : null,
      JSON.stringify(cleanWs),
      JSON.stringify(cleanMcps),
      String(engineThreadId || ""),
      String(engineCwd || ""),
      validTgTid,
      validTgTid !== null && tgMirrorEnabled ? 1 : 0,
      now,
      now
    );

    return getSession(sessionKey, ownerStr);
  }

  // Use the existing session/seq index to read one conversation entry, including older turns.
  const selectSessions = `SELECT s.*,
    (SELECT CASE WHEN m.role = 'assistant' THEN m.status END FROM messages m
     WHERE m.session_key = s.session_key AND m.role IN ('user', 'assistant')
     ORDER BY m.seq DESC LIMIT 1) AS last_turn_status
    FROM sessions s`;

  function getSession(sessionKey, owner = null) {
    if (!sessionKey) return null;
    const row = owner
      ? db
          .prepare(selectSessions + " WHERE s.session_key = ? AND s.owner = ?")
          .get(String(sessionKey), String(owner))
      : db.prepare(selectSessions + " WHERE s.session_key = ?").get(String(sessionKey));
    return hydrateSession(row);
  }

  function listSessionsForOwner(owner) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) return [];
    const rows = db
      .prepare(
        selectSessions + " WHERE s.owner = ? ORDER BY s.pinned DESC, s.updated_at DESC"
      )
      .all(ownerStr);
    return rows.map(hydrateSession);
  }

  function findSessionByTgThread(owner, tgThreadId) {
    const ownerStr = String(owner || "");
    const tid = normalizeTgThreadId(tgThreadId);
    if (!isValidOwner(ownerStr) || tid === null) return null;
    const row = db
      .prepare(selectSessions + " WHERE s.owner = ? AND s.tg_thread_id = ? ORDER BY s.updated_at DESC LIMIT 1")
      .get(ownerStr, tid);
    return hydrateSession(row);
  }

  function patchSession(sessionKey, owner, patch = {}) {
    const existing = getSession(sessionKey, owner);
    if (!existing) return null;

    const sets = [];
    const vals = [];
    const push = (col, val) => {
      sets.push(`${col} = ?`);
      vals.push(val);
    };

    if (typeof patch.title === "string") {
      const t = patch.title.trim().slice(0, 120);
      if (t) push("title", t);
    }
    if (typeof patch.model === "string") push("model", patch.model.trim().slice(0, 120));
    if (typeof patch.thinkingLevel === "string") {
      push("thinking_level", patch.thinkingLevel.trim().slice(0, 24));
    }
    if (typeof patch.projectId === "string") push("project_id", patch.projectId.trim().slice(0, 60));
    if (patch.pinned !== undefined) push("pinned", patch.pinned ? 1 : 0);
    if (patch.autoApprove !== undefined) push("auto_approve", patch.autoApprove ? 1 : 0);
    if (patch.readOnly !== undefined) push("read_only", patch.readOnly ? 1 : 0);
    if (patch.unread !== undefined) push("unread", patch.unread ? 1 : 0);
    if (patch.workspace !== undefined) {
      push("workspace_json", JSON.stringify(normalizeWorkspaceSpec(patch.workspace)));
    }
    if (patch.mcps !== undefined) {
      push("mcps_json", JSON.stringify(normalizeSessionMcps(patch.mcps)));
    }
    if (typeof patch.engineThreadId === "string") push("engine_thread_id", patch.engineThreadId);
    if (typeof patch.engineCwd === "string") push("engine_cwd", patch.engineCwd);
    if (patch.pendingTransfer !== undefined) {
      push("pending_transfer_json", patch.pendingTransfer ? JSON.stringify(patch.pendingTransfer) : null);
    }
    if (patch.tgThreadId !== undefined) {
      const tid = normalizeTgThreadId(patch.tgThreadId);
      if (tid !== null) {
        // Detach any old session of same owner bound to the same threadId
        db.prepare(
          "UPDATE sessions SET tg_thread_id = NULL, tg_mirror_enabled = 0 WHERE owner = ? AND tg_thread_id = ? AND session_key != ?"
        ).run(existing.owner, tid, existing.key);
      }
      push("tg_thread_id", tid);
    }
    if (patch.telegramMirrorEnabled !== undefined) {
      push("tg_mirror_enabled", patch.telegramMirrorEnabled ? 1 : 0);
    }
    const contextChanged = (patch.engineThreadId !== undefined && patch.engineThreadId !== existing.engineThreadId) ||
      (patch.model !== undefined && patch.model !== existing.model) ||
      (existing.engine === "agy" && patch.thinkingLevel !== undefined && patch.thinkingLevel !== existing.thinkingLevel);
    if (Number.isSafeInteger(patch.contextUsed) && patch.contextUsed >= 0) {
      push("context_used", patch.contextUsed);
      push("context_measured_at", Date.now());
    } else if (patch.contextUsed === null || contextChanged) {
      push("context_used", 0);
      push("context_measured_at", 0);
      push("context_invalidated_at", Date.now());
    }
    if (Number.isSafeInteger(patch.contextLimit) && patch.contextLimit > 0) {
      push("context_limit", patch.contextLimit);
    } else if (contextChanged) {
      push("context_limit", 0);
    }
    if (typeof patch.addInputTokens === "number" && patch.addInputTokens > 0) {
      sets.push("input_tokens = input_tokens + ?");
      vals.push(Math.round(patch.addInputTokens));
    }
    if (typeof patch.addOutputTokens === "number" && patch.addOutputTokens > 0) {
      sets.push("output_tokens = output_tokens + ?");
      vals.push(Math.round(patch.addOutputTokens));
    }
    if (patch.touchUpdatedAt !== false) {
      push("updated_at", Date.now());
    }

    if (sets.length > 0) {
      vals.push(existing.key, existing.owner);
      db.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE session_key = ? AND owner = ?`).run(
        ...vals
      );
    }
    return getSession(existing.key, existing.owner);
  }

  function transferSessionRoute(
    sessionKey,
    owner,
    {
      nodeId,
      engine,
      model = "",
      thinkingLevel = "medium",
      pendingTransfer = null,
      engineThreadId = "",
      engineCwd = "",
      contextUsed = 0,
      contextLimit = 0,
      contextMeasuredAt = 0,
      contextInvalidatedAt = undefined,
    } = {}
  ) {
    const existing = getSession(sessionKey, owner);
    if (!existing) return null;
    const normEngine = engine === "agy" ? "agy" : engine === "claude" ? "claude" : "codex";
    const normNodeId = String(nodeId || "nd1").trim() || "nd1";
    const normModel = String(model || "").trim().slice(0, 120);
    const normThinking = String(thinkingLevel || "medium").trim().slice(0, 24) || "medium";
    const normThreadId = String(engineThreadId || "").trim();
    const normCwd = String(engineCwd || "").trim();
    const normCtxUsed = Math.max(0, Math.round(Number(contextUsed || 0) || 0));
    const normCtxLimit = Math.max(0, Math.round(Number(contextLimit || 0) || 0));
    const normCtxMeasuredAt = Math.max(0, Math.round(Number(contextMeasuredAt || 0) || 0));
    const pendingJson = pendingTransfer ? JSON.stringify(pendingTransfer) : null;
    const now = Date.now();
    const normCtxInvalidatedAt =
      contextInvalidatedAt === undefined ? now : Math.max(0, Math.round(Number(contextInvalidatedAt || 0) || 0));
    db.exec("BEGIN IMMEDIATE");
    try {
      db.exec("DROP TRIGGER IF EXISTS immutable_session_route");
      db.prepare(`
        UPDATE sessions
        SET node_id = ?, engine = ?, model = ?, thinking_level = ?,
            engine_thread_id = ?, engine_cwd = ?,
            context_used = ?, context_limit = ?, context_measured_at = ?, context_invalidated_at = ?,
            pending_transfer_json = ?, updated_at = ?
        WHERE session_key = ? AND owner = ?
      `).run(
        normNodeId,
        normEngine,
        normModel,
        normThinking,
        normThreadId,
        normCwd,
        normCtxUsed,
        normCtxLimit,
        normCtxMeasuredAt,
        normCtxInvalidatedAt,
        pendingJson,
        now,
        existing.key,
        existing.owner
      );
      db.exec(`CREATE TRIGGER IF NOT EXISTS immutable_session_route BEFORE UPDATE OF engine,node_id ON sessions
        WHEN NEW.engine <> OLD.engine OR NEW.node_id <> OLD.node_id
        BEGIN SELECT RAISE(ABORT, 'immutable session route'); END`);
      db.exec("COMMIT");
    } catch (err) {
      try { db.exec("ROLLBACK"); } catch {}
      throw err;
    }
    return getSession(existing.key, existing.owner);
  }

  function markSessionRead(sessionKey, owner, entryId) {
    return db.prepare(`
      UPDATE sessions SET unread = 0 WHERE session_key = ? AND owner = ? AND unread = 1
      AND (? IS NULL
        OR (? = '' AND NOT EXISTS (SELECT 1 FROM messages
          WHERE session_key = sessions.session_key AND status != 'streaming'))
        OR ? = (SELECT entry_id FROM messages
          WHERE session_key = sessions.session_key AND status != 'streaming' ORDER BY seq DESC LIMIT 1))
    `).run(sessionKey, owner, entryId, entryId, entryId).changes > 0;
  }

  function deleteSession(sessionKey, owner) {
    db.prepare("DELETE FROM session_drafts WHERE owner = ? AND session_key = ?").run(
      String(owner),
      String(sessionKey)
    );
    const res = db
      .prepare("DELETE FROM sessions WHERE session_key = ? AND owner = ?")
      .run(String(sessionKey), String(owner));
    return res.changes > 0;
  }

  function clearProjectFromSessions(owner, projectId) {
    const now = Date.now();
    db.prepare(
      "UPDATE sessions SET project_id = '', updated_at = ? WHERE owner = ? AND project_id = ?"
    ).run(now, String(owner), String(projectId));
    db.prepare(
      "UPDATE legacy_session_overrides SET project_id = '', updated_at = ? WHERE owner = ? AND project_id = ?"
    ).run(now, String(owner), String(projectId));
  }

  function deleteSessionsByProject(owner, projectId) {
    const rows = db
      .prepare("SELECT session_key FROM sessions WHERE owner = ? AND project_id = ?")
      .all(String(owner), String(projectId));
    if (!rows.length) return [];
    for (const r of rows) {
      db.prepare("DELETE FROM session_drafts WHERE owner = ? AND session_key = ?").run(
        String(owner),
        r.session_key
      );
    }
    db.prepare("DELETE FROM sessions WHERE owner = ? AND project_id = ?").run(
      String(owner),
      String(projectId)
    );
    return rows.map((r) => r.session_key);
  }

  function appendMessage({
    sessionKey,
    owner,
    entryId = `msg_${crypto.randomBytes(8).toString("hex")}`,
    role = "user",
    kind = "chat",
    text = "",
    model = "",
    thinkingLevel = "",
    engineTurnId = "",
    tools = [],
    execs = [],
    diffs = [],
    artifacts = [],
    files = [],
    origin = null,
    status = "complete",
    createdAt = Date.now(),
  }) {
    const info = db
      .prepare(`
        INSERT INTO messages (
          entry_id, session_key, owner, role, kind, text, model, thinking_level,
          engine_turn_id, tools_json, execs_json, diffs_json, artifacts_json,
          files_json, origin_json, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      `)
      .run(
        entryId,
        sessionKey,
        owner,
        role,
        kind,
        String(text || ""),
        String(model || ""),
        String(thinkingLevel || ""),
        String(engineTurnId || ""),
        JSON.stringify(tools || []),
        JSON.stringify(execs || []),
        JSON.stringify(diffs || []),
        JSON.stringify(artifacts || []),
        JSON.stringify(files || []),
        origin ? JSON.stringify(origin) : null,
        status,
        createdAt
      );

    db.prepare("UPDATE sessions SET updated_at = ? WHERE session_key = ?").run(
      createdAt,
      sessionKey
    );

    return getMessageBySeq(Number(info.lastInsertRowid));
  }

  /**
   * Inserts a completed message and moves an active streaming placeholder after it
   * (preserving the placeholder's entry_id and all fields while giving it a higher seq),
   * so chronological history order stays accurate once the running turn finishes.
   */
  function insertMessageBeforeStreaming(
    streamingEntryId,
    {
      sessionKey,
      owner,
      entryId = `msg_${crypto.randomBytes(8).toString("hex")}`,
      role = "user",
      kind = "chat",
      text = "",
      model = "",
      thinkingLevel = "",
      engineTurnId = "",
      tools = [],
      execs = [],
      diffs = [],
      artifacts = [],
      files = [],
      origin = null,
      status = "complete",
      createdAt = Date.now(),
    }
  ) {
    let insertedSeq = 0;
    db.exec("BEGIN IMMEDIATE");
    try {
      const info = db
        .prepare(`
          INSERT INTO messages (
            entry_id, session_key, owner, role, kind, text, model, thinking_level,
            engine_turn_id, tools_json, execs_json, diffs_json, artifacts_json,
            files_json, origin_json, status, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `)
        .run(
          entryId,
          sessionKey,
          owner,
          role,
          kind,
          String(text || ""),
          String(model || ""),
          String(thinkingLevel || ""),
          String(engineTurnId || ""),
          JSON.stringify(tools || []),
          JSON.stringify(execs || []),
          JSON.stringify(diffs || []),
          JSON.stringify(artifacts || []),
          JSON.stringify(files || []),
          origin ? JSON.stringify(origin) : null,
          status,
          createdAt
        );
      insertedSeq = Number(info.lastInsertRowid);

      if (streamingEntryId) {
        const sr = db
          .prepare(
            "SELECT * FROM messages WHERE entry_id = ? AND session_key = ? AND status = 'streaming'"
          )
          .get(String(streamingEntryId), String(sessionKey));
        if (sr) {
          db.prepare("DELETE FROM messages WHERE seq = ?").run(sr.seq);
          db.prepare(`
            INSERT INTO messages (
              entry_id, session_key, owner, role, kind, text, model, thinking_level,
              engine_turn_id, prompt_context_json, tools_json, steps_json, execs_json,
              diffs_json, artifacts_json, files_json, origin_json, status, created_at, edited_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          `).run(
            sr.entry_id,
            sr.session_key,
            sr.owner,
            sr.role,
            sr.kind,
            sr.text,
            sr.model,
            sr.thinking_level,
            sr.engine_turn_id,
            sr.prompt_context_json ?? null,
            sr.tools_json,
            sr.steps_json,
            sr.execs_json,
            sr.diffs_json,
            sr.artifacts_json,
            sr.files_json,
            sr.origin_json,
            sr.status,
            sr.created_at,
            sr.edited_at ?? null
          );
        }
      }

      db.prepare("UPDATE sessions SET updated_at = ? WHERE session_key = ?").run(
        createdAt,
        sessionKey
      );
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    const saved = getMessageBySeq(insertedSeq);
    if (!saved) return null;
    const num = getMessageNum(sessionKey, saved.entryId);
    return num ? { ...saved, num } : saved;
  }

  function updateMessage(entryId, patch = {}) {
    const sets = [];
    const vals = [];
    const push = (col, val) => {
      sets.push(`${col} = ?`);
      vals.push(val);
    };

    if (patch.role !== undefined) push("role", patch.role);
    if (patch.kind !== undefined) push("kind", patch.kind);
    if (patch.text !== undefined) push("text", String(patch.text || ""));
    if (patch.model !== undefined) push("model", String(patch.model || ""));
    if (patch.thinkingLevel !== undefined) push("thinking_level", String(patch.thinkingLevel || ""));
    if (patch.engineTurnId !== undefined) push("engine_turn_id", String(patch.engineTurnId || ""));
    if (patch.promptContext !== undefined) push("prompt_context_json", JSON.stringify(patch.promptContext));
    if (patch.steps !== undefined) push("steps_json", JSON.stringify(patch.steps || []));
    if (patch.tools !== undefined) push("tools_json", JSON.stringify(patch.tools || []));
    if (patch.execs !== undefined) push("execs_json", JSON.stringify(patch.execs || []));
    if (patch.diffs !== undefined) push("diffs_json", JSON.stringify(patch.diffs || []));
    if (patch.artifacts !== undefined) push("artifacts_json", JSON.stringify(patch.artifacts || []));
    if (patch.files !== undefined) push("files_json", JSON.stringify(patch.files || []));
    if (patch.origin !== undefined) push("origin_json", patch.origin ? JSON.stringify(patch.origin) : null);
    if (patch.status !== undefined) push("status", String(patch.status));
    if (Number.isFinite(patch.createdAt) && patch.createdAt > 0) push("created_at", Math.round(patch.createdAt));
    if (patch.editedAt !== undefined) push("edited_at", patch.editedAt ? Number(patch.editedAt) : null);

    if (!sets.length) return getMessage(entryId);
    vals.push(String(entryId));
    db.prepare(`UPDATE messages SET ${sets.join(", ")} WHERE entry_id = ?`).run(...vals);
    return getMessage(entryId);
  }

  function getMessageBySeq(seq, opts = {}) {
    const row = db.prepare("SELECT * FROM messages WHERE seq = ?").get(Number(seq));
    return hydrateMessage(row, opts);
  }

  function getMessage(entryId, opts = {}) {
    const row = db.prepare("SELECT * FROM messages WHERE entry_id = ?").get(String(entryId || ""));
    return hydrateMessage(row, opts);
  }

  function getLastMessage(sessionKey, { includeStreaming = true, resolveFile = null } = {}) {
    const sk = String(sessionKey || "");
    if (!sk) return null;
    const row = db
      .prepare(
        `SELECT * FROM messages
         WHERE session_key = ? AND kind != 'context' AND (? = 1 OR status != 'streaming')
         ORDER BY seq DESC LIMIT 1`
      )
      .get(sk, includeStreaming ? 1 : 0);
    return hydrateMessage(row, { resolveFile });
  }

  function getMessageNum(sessionKey, entryId) {
    if (!sessionKey || !entryId) return null;
    const target = db
      .prepare(
        `SELECT seq, role, kind, status FROM messages
         WHERE session_key = ? AND entry_id = ?`
      )
      .get(String(sessionKey), String(entryId));
    if (
      !target ||
      (target.role !== "user" && target.role !== "assistant") ||
      target.kind === "context" ||
      target.status === "streaming"
    ) {
      return null;
    }
    const row = db
      .prepare(
        `SELECT COUNT(*) AS cnt FROM messages
         WHERE session_key = ?
           AND role IN ('user', 'assistant')
           AND kind != 'context'
           AND status != 'streaming'
           AND seq <= ?`
      )
      .get(String(sessionKey), Number(target.seq));
    return Number(row?.cnt || 0) || null;
  }

  function listMessages(
    sessionKey,
    { limit = 600, includeStreaming = false, resolveFile = null, ensureNum = 0 } = {}
  ) {
    const sk = String(sessionKey);
    let lim = Math.max(1, Math.min(2000, Number(limit || 600)));
    const targetNum = Math.floor(Number(ensureNum) || 0);
    const numberedCte = `
      WITH numbered AS (
        SELECT m.*,
          CASE
            WHEN m.role IN ('user', 'assistant') AND m.kind != 'context' AND m.status != 'streaming'
            THEN SUM(CASE WHEN m.role IN ('user', 'assistant') AND m.kind != 'context' AND m.status != 'streaming' THEN 1 ELSE 0 END)
                 OVER (ORDER BY m.seq ASC ROWS BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW)
            ELSE NULL
          END AS msg_num
        FROM messages m
        WHERE m.session_key = ?
      )
    `;

    if (targetNum > 0) {
      const targetRow = db
        .prepare(`${numberedCte} SELECT seq, msg_num FROM numbered WHERE msg_num = ? LIMIT 1`)
        .get(sk, targetNum);
      if (targetRow) {
        const tailRow = db
          .prepare(
            `SELECT COUNT(*) AS cnt FROM messages
             WHERE session_key = ? AND (? = 1 OR status != 'streaming') AND seq >= ?`
          )
          .get(sk, includeStreaming ? 1 : 0, Number(targetRow.seq));
        const needed = Number(tailRow?.cnt || 0) + 20;
        if (needed > lim && needed <= 5000) {
          lim = needed;
        } else if (needed > 5000) {
          const rows = db
            .prepare(
              `${numberedCte}
               SELECT * FROM numbered
               WHERE (? = 1 OR status != 'streaming')
                 AND msg_num IS NOT NULL
                 AND msg_num BETWEEN ? AND ?
               ORDER BY seq ASC`
            )
            .all(sk, includeStreaming ? 1 : 0, Math.max(1, targetNum - 250), targetNum + 250);
          return rows.map((r) => hydrateMessage(r, { resolveFile }));
        }
      }
    }

    const rows = db
      .prepare(
        `${numberedCte}
         SELECT * FROM (
           SELECT * FROM numbered
           WHERE (? = 1 OR status != 'streaming')
           ORDER BY seq DESC
           LIMIT ?
         ) ORDER BY seq ASC`
      )
      .all(sk, includeStreaming ? 1 : 0, lim);
    return rows.map((r) => hydrateMessage(r, { resolveFile }));
  }

  function listRawMessageRows(sessionKey) {
    return db
      .prepare("SELECT * FROM messages WHERE session_key = ? ORDER BY seq ASC")
      .all(String(sessionKey));
  }

  /**
   * Rewinds a session at `targetEntryId` (inclusive: deletes `targetEntryId` and everything after it,
   * returning the user text of `targetEntryId` for composer restoration plus affected `entryId`s & `beforeTurnId`).
   */
  function rewindMessagesFromEntry(sessionKey, targetEntryId) {
    const rows = listRawMessageRows(sessionKey);
    const idx = rows.findIndex((r) => r.entry_id === String(targetEntryId));
    if (idx < 0) return null;

    const targetRow = rows[idx];
    const removedRows = rows.slice(idx);
    const removedEntryIds = removedRows.map((r) => r.entry_id);
    const tgRows = db
      .prepare(
        `SELECT tg_thread_id, tg_message_id FROM tg_message_links
         WHERE session_key = ? AND entry_id IN (${removedEntryIds.map(() => "?").join(",")})`
      )
      .all(sessionKey, ...removedEntryIds);

    // Find the earliest Codex turnId at or after idx for native thread/revert
    let beforeTurnId = "";
    for (const r of removedRows) {
      if (r.engine_turn_id) {
        beforeTurnId = r.engine_turn_id;
        break;
      }
    }

    db.prepare("DELETE FROM messages WHERE session_key = ? AND seq >= ?").run(
      sessionKey,
      targetRow.seq
    );
    db.prepare("UPDATE sessions SET updated_at = ? WHERE session_key = ?").run(
      Date.now(),
      sessionKey
    );

    return {
      editorText: targetRow.role === "user" ? String(targetRow.text || "") : "",
      editorFiles:
        targetRow.role === "user"
          ? safeJsonParse(targetRow.files_json, []).filter((f) => f && typeof f === "object")
          : [],
      removedEntryIds,
      beforeTurnId,
      tgMessagesToDelete: tgRows.map((r) => ({
        tgThreadId: Number(r.tg_thread_id),
        tgMessageId: Number(r.tg_message_id),
      })),
    };
  }

  /**
   * Copies messages strictly before `uptoEntryId` (if `uptoEntryId` is a user message we want to fork from
   * before re-editing, or inclusive if assistant message) into `newSessionKey`.
   * Matches existing Amadeus UI Divergence UX: clicking Divergence on user message copies prior messages
   * and returns `editorText = targetRow.text`; clicking on assistant message copies up to and including it.
   */
  function copyMessagesForFork(sourceSessionKey, newSessionKey, newOwner, targetEntryId) {
    const rows = listRawMessageRows(sourceSessionKey).filter((r) => r.status !== "streaming");
    const idx = rows.findIndex((r) => r.entry_id === String(targetEntryId));
    if (idx < 0) return null;

    const targetRow = rows[idx];
    const isUserTarget = targetRow.role === "user";
    const sliceEnd = isUserTarget ? idx : idx + 1;
    const prefixRows = rows.slice(0, sliceEnd);

    // Find last engine_turn_id inside retained prefixRows for Codex `thread/fork`
    let lastTurnId = "";
    for (let i = prefixRows.length - 1; i >= 0; i--) {
      if (prefixRows[i].engine_turn_id) {
        lastTurnId = prefixRows[i].engine_turn_id;
        break;
      }
    }

    const ins = db.prepare(`
      INSERT INTO messages (
        entry_id, session_key, owner, role, kind, text, model, thinking_level,
        engine_turn_id, tools_json, execs_json, diffs_json, artifacts_json,
        steps_json, files_json, origin_json, status, created_at, edited_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    db.exec("BEGIN IMMEDIATE");
    try {
      for (const r of prefixRows) {
        const newEntryId = `msg_${crypto.randomBytes(8).toString("hex")}`;
        ins.run(
          newEntryId,
          newSessionKey,
          newOwner,
          r.role,
          r.kind,
          r.text,
          r.model,
          r.thinking_level,
          r.engine_turn_id,
          r.tools_json,
          r.execs_json,
          r.diffs_json,
          r.artifacts_json,
          r.steps_json,
          r.files_json,
          r.origin_json,
          r.status === "streaming" ? "complete" : r.status,
          r.created_at,
          r.edited_at
        );
      }
      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    return {
      editorText: isUserTarget ? String(targetRow.text || "") : "",
      editorFiles: isUserTarget
        ? safeJsonParse(targetRow.files_json, []).filter((f) => f && typeof f === "object")
        : [],
      lastTurnId,
      copiedCount: prefixRows.length,
    };
  }

  function deleteMessage(entryId) {
    const id = String(entryId || "").trim();
    if (!id) return false;
    return db.prepare("DELETE FROM messages WHERE entry_id = ?").run(id).changes > 0;
  }

  // Telegram relational link helpers
  function recordTgLink({ entryId, sessionKey, owner, tgThreadId, tgMessageId, direction }) {
    const tid = normalizeTgThreadId(tgThreadId);
    if (!entryId || tid === null || !tgMessageId) return;
    db.prepare(`
      INSERT OR IGNORE INTO tg_message_links (
        entry_id, session_key, owner, tg_thread_id, tg_message_id, direction, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run(
      String(entryId),
      String(sessionKey),
      String(owner),
      tid,
      Number(tgMessageId),
      direction === "inbound" ? "inbound" : "outbound",
      Date.now()
    );
  }

  function hasTgMessageId(owner, tgThreadId, tgMessageId) {
    const tid = normalizeTgThreadId(tgThreadId);
    if (!tgMessageId || tid === null) return false;
    const row = db
      .prepare(
         `SELECT 1 AS ok FROM tg_message_links WHERE owner = ? AND tg_thread_id = ? AND tg_message_id = ?
         UNION ALL
         SELECT 1 FROM queued_turns q JOIN sessions s ON s.session_key = q.session_key
         WHERE s.owner = ? AND s.tg_thread_id = ? AND json_extract(q.payload, '$.inboundTgMessageId') = ?
         LIMIT 1`
      )
      .get(String(owner), tid, Number(tgMessageId), String(owner), tid, Number(tgMessageId));
    return Boolean(row?.ok);
  }

  function upsertTgUser(owner, { username = undefined, firstName = "" } = {}) {
    const ownerStr = String(owner || "").trim();
    if (!isValidOwner(ownerStr)) return;
    const hasExplicitUsername = username !== undefined && username !== null;
    const cleanUser = hasExplicitUsername ? String(username).trim().replace(/^@+/, "") : "";
    const cleanFirst = String(firstName || "").trim().slice(0, 120);
    const now = Date.now();
    if (cleanUser) {
      db.prepare("UPDATE tg_users SET username = '', updated_at = ? WHERE lower(username) = lower(?) AND owner <> ?")
        .run(now, cleanUser, ownerStr);
    }
    db.prepare(`
      INSERT INTO tg_users (owner, username, first_name, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(owner) DO UPDATE SET
        username = CASE
          WHEN ? = 1 THEN excluded.username
          WHEN excluded.username != '' THEN excluded.username
          ELSE tg_users.username
        END,
        first_name = CASE WHEN excluded.first_name != '' THEN excluded.first_name ELSE tg_users.first_name END,
        updated_at = excluded.updated_at
    `).run(ownerStr, cleanUser, cleanFirst, now, hasExplicitUsername ? 1 : 0);
  }

  function getTgUser(owner) {
    const ownerStr = String(owner || "").trim();
    if (!isValidOwner(ownerStr)) return null;
    const row = db
      .prepare("SELECT owner, username, first_name, updated_at FROM tg_users WHERE owner = ?")
      .get(ownerStr);
    if (!row) return null;
    return {
      owner: row.owner,
      username: row.username ? `@${row.username}` : "",
      firstName: row.first_name || "",
      updatedAt: Number(row.updated_at || 0),
    };
  }

  function findOwnerByTgUsername(rawHandle) {
    const clean = String(rawHandle || "").trim().replace(/^@+/, "").toLowerCase();
    if (!clean) return null;
    const row = db
      .prepare("SELECT owner FROM tg_users WHERE lower(username) = ? ORDER BY updated_at DESC LIMIT 1")
      .get(clean);
    return row?.owner ? String(row.owner) : null;
  }

  function getTgKv(key) {
    const row = db.prepare("SELECT value FROM tg_kv WHERE key = ?").get(String(key || ""));
    return row ? String(row.value) : null;
  }

  function setTgKv(key, value) {
    db.prepare(`
      INSERT INTO tg_kv (key, value, updated_at)
      VALUES (?, ?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at
    `).run(String(key || ""), String(value ?? ""), Date.now());
  }

  function hasTgLinkForEntry(entryId, tgThreadId) {
    const row = db
      .prepare("SELECT 1 AS ok FROM tg_message_links WHERE entry_id = ? AND tg_thread_id = ? LIMIT 1")
      .get(String(entryId), Number(tgThreadId));
    return Boolean(row?.ok);
  }

  function listUnsyncedMessagesForTg(sessionKey, tgThreadId, { resolveFile = null } = {}) {
    const rows = db
      .prepare(
        `SELECT m.* FROM messages m
         WHERE m.session_key = ?
           AND m.status = 'complete'
           AND m.kind = 'chat'
           AND NOT EXISTS (
             SELECT 1 FROM tg_message_links l
             WHERE l.entry_id = m.entry_id AND l.tg_thread_id = ?
           )
         ORDER BY m.seq ASC`
      )
      .all(String(sessionKey), Number(tgThreadId));
    return rows.map((r) => hydrateMessage(r, { resolveFile }));
  }

  function searchDialogs(owner, rawQuery, { selfChatHistory = [] } = {}) {
    const ownerStr = String(owner || "");
    const q = String(rawQuery || "").trim();
    if (!isValidOwner(ownerStr) || !q) {
      return { titleMatches: [], contentMatches: [] };
    }
    const lowerQ = q.toLowerCase();

    const sessions = listSessionsForOwner(ownerStr);
    const titleByKey = new Map(sessions.map((s) => [s.key, s.title]));
    const titleMatches = sessions
      .filter((s) => s.title.toLowerCase().includes(lowerQ))
      .slice(0, 25)
      .map((s) => ({
        sessionKey: s.key,
        title: s.title,
        source: s.source,
        updatedAt: s.updatedAt,
      }));

    // Build safe FTS5 token query + fallback LIKE for punctuation/substrings
    const ftsTokens = q
      .replace(/[^\p{L}\p{N}_]+/gu, " ")
      .trim()
      .split(/\s+/)
      .filter(Boolean)
      .slice(0, 8);

    let msgRows = [];
    if (ftsTokens.length > 0) {
      const ftsExpr = ftsTokens.map((t) => `"${t.replace(/"/g, '""')}"*`).join(" AND ");
      try {
        msgRows = db
          .prepare(
            `SELECT m.session_key, m.entry_id, m.text, m.created_at
             FROM messages_fts f
             JOIN messages m ON m.seq = f.rowid
             WHERE f.messages_fts MATCH ? AND m.owner = ?
             ORDER BY m.created_at DESC
             LIMIT 40`
          )
          .all(ftsExpr, ownerStr);
      } catch {
        msgRows = [];
      }
    }
    if (!msgRows.length) {
      msgRows = db
        .prepare(
          `SELECT session_key, entry_id, text, created_at
           FROM messages
           WHERE owner = ? AND lower(text) LIKE ?
           ORDER BY created_at DESC
           LIMIT 40`
        )
        .all(ownerStr, `%${lowerQ}%`);
    }

    const contentMatches = [];
    const seenSessions = new Set();
    for (const r of msgRows) {
      if (seenSessions.has(r.session_key)) continue;
      seenSessions.add(r.session_key);
      const text = String(r.text || "").replace(/\s+/g, " ").trim();
      const pos = text.toLowerCase().indexOf(lowerQ);
      const start = pos > 40 ? pos - 40 : 0;
      const snippet = (start > 0 ? "…" : "") + text.slice(start, start + 140) + (text.length > start + 140 ? "…" : "");
      contentMatches.push({
        sessionKey: r.session_key,
        entryId: r.entry_id,
        title: titleByKey.get(r.session_key) || "диалог",
        snippet,
        timestamp: Number(r.created_at || 0),
      });
      if (contentMatches.length >= 25) break;
    }

    // Also include self-chat matches if provided
    if (Array.isArray(selfChatHistory)) {
      for (let i = selfChatHistory.length - 1; i >= 0; i--) {
        const m = selfChatHistory[i];
        const t = String(m?.text || "");
        if (t.toLowerCase().includes(lowerQ)) {
          contentMatches.push({
            sessionKey: `self:${ownerStr}`,
            entryId: m.entryId,
            title: "избранное / заметки",
            snippet: t.replace(/\s+/g, " ").trim().slice(0, 140),
            timestamp: Number(m.timestamp || 0),
          });
          break;
        }
      }
    }

    return { titleMatches, contentMatches };
  }

  function getOwnerUsageStats(owner) {
    const ownerStr = String(owner || "");
    const sessStats = db
      .prepare(
        `SELECT
           COUNT(*) AS sessionsCount,
           SUM(CASE WHEN engine = 'agy' THEN 1 ELSE 0 END) AS agySessionsCount,
           SUM(CASE WHEN engine = 'claude' THEN 1 ELSE 0 END) AS claudeSessionsCount,
           COALESCE(SUM(input_tokens), 0) AS inputTokens,
           COALESCE(SUM(output_tokens), 0) AS outputTokens,
           COALESCE(MAX(updated_at), 0) AS lastActiveAt
         FROM sessions
         WHERE owner = ?`
      )
      .get(ownerStr);

    const msgStats = db
      .prepare(
        `SELECT
           COUNT(*) AS messagesCount,
           SUM(CASE WHEN s.engine = 'agy' THEN 1 ELSE 0 END) AS agyMessagesCount,
           SUM(CASE WHEN s.engine = 'claude' THEN 1 ELSE 0 END) AS claudeMessagesCount
         FROM messages m
         JOIN sessions s ON s.session_key = m.session_key
         WHERE m.owner = ?`
      )
      .get(ownerStr);

    const inputTokens = Number(sessStats?.inputTokens || 0);
    const outputTokens = Number(sessStats?.outputTokens || 0);
    return {
      totalTokens: inputTokens + outputTokens,
      inputTokens,
      outputTokens,
      sessionsCount: Number(sessStats?.sessionsCount || 0),
      messagesCount: Number(msgStats?.messagesCount || 0),
      agySessionsCount: Number(sessStats?.agySessionsCount || 0),
      agyMessagesCount: Number(msgStats?.agyMessagesCount || 0),
      claudeSessionsCount: Number(sessStats?.claudeSessionsCount || 0),
      claudeMessagesCount: Number(msgStats?.claudeMessagesCount || 0),
      lastActiveAt: Number(sessStats?.lastActiveAt || 0),
    };
  }

  function getAllOwnersUsageStats() {
    const map = new Map();
    const getBucket = (owner) => {
      const key = String(owner || "");
      let b = map.get(key);
      if (!b) {
        b = {
          sessionsCount: 0,
          messagesCount: 0,
          inputTokens: 0,
          outputTokens: 0,
          totalTokens: 0,
          lastActiveAt: 0,
        };
        map.set(key, b);
      }
      return b;
    };

    const sessRows = db
      .prepare(
        `SELECT
           owner,
           COUNT(*) AS sessionsCount,
           COALESCE(SUM(input_tokens), 0) AS inputTokens,
           COALESCE(SUM(output_tokens), 0) AS outputTokens,
           COALESCE(MAX(updated_at), 0) AS lastActiveAt
         FROM sessions
         GROUP BY owner`
      )
      .all();
    for (const r of sessRows) {
      if (!r?.owner) continue;
      const b = getBucket(r.owner);
      b.sessionsCount = Number(r.sessionsCount || 0);
      b.inputTokens = Number(r.inputTokens || 0);
      b.outputTokens = Number(r.outputTokens || 0);
      b.totalTokens = b.inputTokens + b.outputTokens;
      b.lastActiveAt = Math.max(b.lastActiveAt, Number(r.lastActiveAt || 0));
    }

    const msgRows = db
      .prepare(
        `SELECT owner, COUNT(*) AS messagesCount, COALESCE(MAX(created_at), 0) AS lastMsgAt
         FROM messages
         GROUP BY owner`
      )
      .all();
    for (const r of msgRows) {
      if (!r?.owner) continue;
      const b = getBucket(r.owner);
      b.messagesCount = Number(r.messagesCount || 0);
      b.lastActiveAt = Math.max(b.lastActiveAt, Number(r.lastMsgAt || 0));
    }

    return map;
  }

  function getOwnerUsageStatsSince(owner, sinceMs) {
    const ownerStr = String(owner || "");
    const cutoff = Math.max(0, Math.floor(Number(sinceMs) || 0));
    if (!ownerStr) {
      return { sessionsCount: 0, messagesCount: 0, inputTokens: 0, outputTokens: 0, totalTokens: 0, lastActiveAt: 0 };
    }
    const ledger = db
      .prepare(
        `SELECT
           COUNT(DISTINCT NULLIF(session_key, '')) AS sessionsCount,
           COALESCE(SUM(input_tokens), 0) AS inputTokens,
           COALESCE(SUM(output_tokens), 0) AS outputTokens,
           COALESCE(MAX(created_at), 0) AS lastActiveAt
         FROM usage_ledger
         WHERE owner = ? AND created_at >= ?`
      )
      .get(ownerStr, cutoff);
    const msgs = db
      .prepare(
        `SELECT
           COUNT(*) AS messagesCount,
           COUNT(DISTINCT session_key) AS msgSessionsCount,
           COALESCE(MAX(created_at), 0) AS lastMsgAt
         FROM messages
         WHERE owner = ? AND created_at >= ?`
      )
      .get(ownerStr, cutoff);
    const inputTokens = Number(ledger?.inputTokens || 0);
    const outputTokens = Number(ledger?.outputTokens || 0);
    return {
      sessionsCount: Math.max(Number(ledger?.sessionsCount || 0), Number(msgs?.msgSessionsCount || 0)),
      messagesCount: Number(msgs?.messagesCount || 0),
      inputTokens,
      outputTokens,
      totalTokens: inputTokens + outputTokens,
      lastActiveAt: Math.max(Number(ledger?.lastActiveAt || 0), Number(msgs?.lastMsgAt || 0)),
    };
  }

  function normalizeStoredDraftAttachments(rawList) {
    if (!Array.isArray(rawList)) return [];
    const out = [];
    const seen = new Set();
    for (const item of rawList) {
      if (!item || typeof item !== "object") continue;
      const absPath = typeof item.absPath === "string" ? item.absPath.trim() : "";
      const relPath = typeof item.relPath === "string" ? item.relPath.trim() : "";
      if (!absPath && !relPath) continue;
      const dedupeKey = absPath || relPath;
      if (seen.has(dedupeKey)) continue;
      seen.add(dedupeKey);
      out.push({
        id: typeof item.id === "string" ? item.id.trim().slice(0, 80) : "",
        absPath: absPath.slice(0, 1024),
        relPath: relPath.slice(0, 512),
        name: typeof item.name === "string" ? item.name.trim().slice(0, 260) : "",
        mime: typeof item.mime === "string" ? item.mime.trim().slice(0, 120) : "",
        kind: typeof item.kind === "string" ? item.kind.trim().slice(0, 32) : "",
        size: Number.isFinite(Number(item.size)) && Number(item.size) > 0 ? Math.floor(Number(item.size)) : 0,
      });
      if (out.length >= 64) break;
    }
    return out;
  }

  function getDraftState(owner, sessionKey) {
    if (!owner || !sessionKey) return { text: "", attachments: [] };
    const row = db
      .prepare("SELECT draft_text, attachments_json FROM session_drafts WHERE owner = ? AND session_key = ?")
      .get(String(owner), String(sessionKey));
    const text = row?.draft_text ? String(row.draft_text) : "";
    const attachments = normalizeStoredDraftAttachments(safeJsonParse(row?.attachments_json, []));
    return { text, attachments };
  }

  function getAllDraftStatesForOwner(owner) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) return {};
    const rows = db
      .prepare("SELECT session_key, draft_text, attachments_json FROM session_drafts WHERE owner = ?")
      .all(ownerStr);
    const out = {};
    for (const r of rows) {
      const text = r.draft_text ? String(r.draft_text) : "";
      const attachments = normalizeStoredDraftAttachments(safeJsonParse(r.attachments_json, []));
      if (text || attachments.length) {
        out[r.session_key] = { text, attachments };
      }
    }
    return out;
  }

  function setDraftState(owner, sessionKey, { text, attachments } = {}) {
    const ownerStr = String(owner || "");
    const keyStr = String(sessionKey || "").trim();
    if (!isValidOwner(ownerStr) || !keyStr) return { text: "", attachments: [] };
    const prev = text === undefined || attachments === undefined ? getDraftState(ownerStr, keyStr) : null;
    const nextText = text === undefined ? prev.text : String(text ?? "").slice(0, 65_536);
    const nextAttachments =
      attachments === undefined ? prev.attachments : normalizeStoredDraftAttachments(attachments);
    if (!nextText && !nextAttachments.length) {
      db.prepare("DELETE FROM session_drafts WHERE owner = ? AND session_key = ?").run(
        ownerStr,
        keyStr
      );
      return { text: "", attachments: [] };
    }
    db.prepare(`
      INSERT INTO session_drafts (owner, session_key, draft_text, attachments_json, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner, session_key) DO UPDATE SET
        draft_text = excluded.draft_text,
        attachments_json = excluded.attachments_json,
        updated_at = excluded.updated_at
    `).run(ownerStr, keyStr, nextText, JSON.stringify(nextAttachments), Date.now());
    return { text: nextText, attachments: nextAttachments };
  }

  function clearDraft(owner, sessionKey) {
    const ownerStr = String(owner || "");
    const keyStr = String(sessionKey || "").trim();
    if (!isValidOwner(ownerStr) || !keyStr) return;
    db.prepare("DELETE FROM session_drafts WHERE owner = ? AND session_key = ?").run(
      ownerStr,
      keyStr
    );
  }

  function getDraft(owner, sessionKey) {
    if (!owner || !sessionKey) return "";
    const row = db
      .prepare("SELECT draft_text FROM session_drafts WHERE owner = ? AND session_key = ?")
      .get(String(owner), String(sessionKey));
    return row?.draft_text ? String(row.draft_text) : "";
  }

  function getAllDraftsForOwner(owner) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) return {};
    const rows = db
      .prepare("SELECT session_key, draft_text FROM session_drafts WHERE owner = ?")
      .all(ownerStr);
    const out = {};
    for (const r of rows) {
      if (r.draft_text) out[r.session_key] = r.draft_text;
    }
    return out;
  }

  function setDraft(owner, sessionKey, draftText) {
    const ownerStr = String(owner || "");
    const keyStr = String(sessionKey || "").trim();
    if (!isValidOwner(ownerStr) || !keyStr) return "";
    const text = String(draftText ?? "").slice(0, 65_536);
    if (!text && !getDraftState(ownerStr, keyStr).attachments.length) {
      db.prepare("DELETE FROM session_drafts WHERE owner = ? AND session_key = ?").run(
        ownerStr,
        keyStr
      );
      return "";
    }
    db.prepare(`
      INSERT INTO session_drafts (owner, session_key, draft_text, updated_at)
      VALUES (?, ?, ?, ?)
      ON CONFLICT(owner, session_key) DO UPDATE SET
        draft_text = excluded.draft_text,
        updated_at = excluded.updated_at
    `).run(ownerStr, keyStr, text, Date.now());
    return text;
  }

  function getLegacyOverridesMap(owner) {
    const ownerStr = String(owner || "");
    const map = new Map();
    if (!isValidOwner(ownerStr)) return map;
    const rows = db
      .prepare("SELECT * FROM legacy_session_overrides WHERE owner = ?")
      .all(ownerStr);
    for (const r of rows) {
      map.set(r.legacy_key, {
        title: r.title ?? undefined,
        projectId: r.project_id ?? undefined,
        pinned: r.pinned === null || r.pinned === undefined ? undefined : Boolean(r.pinned),
        hidden: Boolean(r.hidden),
      });
    }
    return map;
  }

  function upsertLegacyOverride(owner, legacyKey, patch = {}) {
    const ownerStr = String(owner || "");
    const keyStr = String(legacyKey || "").trim();
    if (!isValidOwner(ownerStr) || !keyStr) return null;
    const prev = db
      .prepare("SELECT * FROM legacy_session_overrides WHERE owner = ? AND legacy_key = ?")
      .get(ownerStr, keyStr);
    const nextTitle =
      typeof patch.title === "string" ? patch.title.trim().slice(0, 120) : prev?.title ?? null;
    const nextProj =
      typeof patch.projectId === "string" ? patch.projectId.trim().slice(0, 60) : prev?.project_id ?? null;
    const nextPinned =
      typeof patch.pinned === "boolean" ? (patch.pinned ? 1 : 0) : prev?.pinned ?? null;
    const nextHidden =
      typeof patch.hidden === "boolean" ? (patch.hidden ? 1 : 0) : prev?.hidden ?? 0;

    db.prepare(`
      INSERT INTO legacy_session_overrides (owner, legacy_key, title, project_id, pinned, hidden, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(owner, legacy_key) DO UPDATE SET
        title = excluded.title,
        project_id = excluded.project_id,
        pinned = excluded.pinned,
        hidden = excluded.hidden,
        updated_at = excluded.updated_at
    `).run(ownerStr, keyStr, nextTitle, nextProj, nextPinned, nextHidden, Date.now());
    if (nextHidden) {
      db.prepare("DELETE FROM session_branches WHERE owner = ? AND (child = ? OR parent = ?)").run(ownerStr, keyStr, keyStr);
    }
    return getLegacyOverridesMap(ownerStr).get(keyStr) || null;
  }

  function normalizeV3ChatRef(rawRef) {
    const s = String(rawRef || "").trim();
    if (!s) return "";
    const uriMatch = s.match(/amadeus:\/\/chat\/([a-f0-9]{8,32})/i);
    if (uriMatch) return uriMatch[1].toLowerCase();
    const keyMatch = s.match(/^v3:(?:codex|agy|claude):\d+:([a-f0-9]{8,32})$/i);
    if (keyMatch) return keyMatch[1].toLowerCase();
    const bareMatch = s.match(/\b([a-f0-9]{16})\b/i);
    if (bareMatch) return bareMatch[1].toLowerCase();
    return s;
  }

  function readChatForAgent(owner, { ref = "", query = "", offset = null, limit = 60 } = {}) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) {
      return { ok: false, error: "Invalid owner" };
    }
    const sessions = listSessionsForOwner(ownerStr);
    const normId = normalizeV3ChatRef(ref);
    if (!normId) {
      return {
        ok: true,
        dialogs: sessions.slice(0, 50).map((s) => ({
          ref: s.chatRef,
          title: s.title,
          engine: s.engine,
          updatedAt: s.updatedAt,
        })),
      };
    }

    const matched = sessions.find(
      (s) =>
        s.key === ref ||
        s.chatRef.toLowerCase() === `amadeus://chat/${normId}` ||
        s.key.toLowerCase().endsWith(`:${normId}`)
    );
    if (!matched) {
      return { ok: false, error: `Dialog not found or access denied: ${ref}` };
    }

    const allRows = db
      .prepare(
        `SELECT entry_id, role, text, tools_json, execs_json, diffs_json, status, created_at
         FROM messages
         WHERE session_key = ? AND role IN ('user', 'assistant')
         ORDER BY seq ASC`
      )
      .all(matched.key);

    let items = [];
    for (const r of allRows) {
      if (r.status === "streaming" && !String(r.text || "").trim()) continue;
      const tools = safeJsonParse(r.tools_json, []);
      const execs = safeJsonParse(r.execs_json, []);
      const diffs = safeJsonParse(r.diffs_json, []);
      const cleanText = String(r.text || "").trim();
      if (!cleanText && !tools.length && !execs.length && !diffs.length) continue;
      items.push({
        role: r.role,
        text: cleanText.length > 8000 ? cleanText.slice(0, 8000) + "\n…[truncated]" : cleanText,
        ...(tools.length ? { tools } : {}),
        ...(execs.length
          ? {
              execs: execs.slice(0, 10).map((e) => ({
                cmd: e.command || e.cmd || "",
                exitCode: e.exitCode ?? 0,
              })),
            }
          : {}),
        ...(diffs.length ? { changedFiles: diffs.map((d) => d.path).filter(Boolean) } : {}),
        timestamp: Number(r.created_at || 0),
      });
    }

    const q = String(query || "").trim().toLowerCase();
    if (q) {
      items = items.filter((m) => m.text.toLowerCase().includes(q));
    }

    const totalMessages = items.length;
    const clampedLimit = Math.max(1, Math.min(120, Number(limit) || 60));
    const start =
      offset !== null && offset !== undefined && Number.isFinite(Number(offset))
        ? Math.max(0, Math.min(totalMessages, Math.floor(Number(offset))))
        : Math.max(0, totalMessages - clampedLimit);
    const slice = items.slice(start, start + clampedLimit);

    return {
      ok: true,
      ref: matched.chatRef,
      title: matched.title,
      engine: matched.engine,
      model: matched.model,
      totalMessages,
      offset: start,
      returnedCount: slice.length,
      hasMoreBefore: start > 0,
      hasMoreAfter: start + slice.length < totalMessages,
      messages: slice,
    };
  }

  function getAgentReadCursor(owner, callerKey, targetRef) {
    if (!owner || !callerKey || !targetRef) return 0;
    const row = db
      .prepare(
        "SELECT last_cursor FROM agent_read_cursors WHERE owner = ? AND caller_key = ? AND target_ref = ?"
      )
      .get(String(owner), String(callerKey), String(targetRef));
    return Number(row?.last_cursor || 0);
  }

  function setAgentReadCursor(owner, callerKey, targetRef, cursorVal) {
    if (!owner || !callerKey || !targetRef) return;
    const val = Math.max(0, Math.floor(Number(cursorVal) || 0));
    db.prepare(`
      INSERT INTO agent_read_cursors (owner, caller_key, target_ref, last_cursor, updated_at)
      VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(owner, caller_key, target_ref) DO UPDATE SET
        last_cursor = excluded.last_cursor,
        updated_at = excluded.updated_at
    `).run(String(owner), String(callerKey), String(targetRef), val, Date.now());
  }

  function resolveSessionByAgentRef(owner, rawRef) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) return null;
    const normId = normalizeV3ChatRef(rawRef);
    if (!normId) return null;
    const sessions = listSessionsForOwner(ownerStr);
    return (
      sessions.find(
        (s) =>
          s.key === rawRef ||
          s.chatRef.toLowerCase() === `amadeus://chat/${normId}` ||
          s.key.toLowerCase().endsWith(`:${normId}`)
      ) || null
    );
  }

  function getAgentMessagesForSession(sessionKey) {
    const allRows = db
      .prepare(
        `SELECT seq, entry_id, role, kind, text, tools_json, execs_json, diffs_json, files_json, artifacts_json, origin_json, status, created_at
         FROM messages
         WHERE session_key = ? AND role IN ('user', 'assistant') AND kind != 'context' AND status != 'streaming'
         ORDER BY seq ASC`
      )
      .all(String(sessionKey || ""));

    const out = [];
    for (let i = 0; i < allRows.length; i++) {
      const r = allRows[i];
      const num = i + 1;
      const tools = safeJsonParse(r.tools_json, []);
      const execs = safeJsonParse(r.execs_json, []);
      const diffs = safeJsonParse(r.diffs_json, []);
      const files = safeJsonParse(r.files_json, []);
      const artifacts = safeJsonParse(r.artifacts_json, []);
      const origin = safeJsonParse(r.origin_json, null);
      const cleanText = String(r.text || "").trim();
      if (!cleanText && !tools.length && !execs.length && !diffs.length && !files.length && !artifacts.length) continue;
      out.push({
        num,
        cursorVal: Number(r.seq),
        role: r.role,
        ...(origin?.source === "agent"
          ? {
              fromAgentChat: origin.chatRef || origin.sessionTitle || "@kurisu",
            }
          : {}),
        text: cleanText,
        chars: cleanText.length,
        ...(tools.length ? { tools } : {}),
        ...(execs.length
          ? {
              execs: execs.slice(0, 10).map((e) => ({
                cmd: e.command || e.cmd || "",
                exitCode: e.exitCode ?? 0,
              })),
            }
          : {}),
        ...(diffs.length ? { changedFiles: diffs.map((d) => d.path).filter(Boolean) } : {}),
        ...(r.status && r.status !== "complete" ? { status: r.status } : {}),
        timestamp: Number(r.created_at || 0),
      });
    }
    return out;
  }

  function searchMessagesForOwner(owner, rawQuery, { role = "", limit = 15 } = {}) {
    const ownerStr = String(owner || "");
    const q = String(rawQuery || "").trim();
    if (!isValidOwner(ownerStr) || !q) return { matches: [], totalMatches: 0 };
    const lowerQ = q.toLowerCase();
    const roleFilter = role === "user" || role === "assistant" ? role : "";
    const cap = Math.max(1, Math.min(50, Math.floor(Number(limit) || 15)));

    const sessions = listSessionsForOwner(ownerStr);
    const sessionByKey = new Map(sessions.map((s) => [s.key, s]));
    if (!sessionByKey.size) return { matches: [], totalMatches: 0 };

    const allRows = roleFilter
      ? db
          .prepare(
            `SELECT seq, session_key, entry_id, role, text, origin_json, created_at
             FROM messages
             WHERE owner = ? AND role = ? AND kind != 'context' AND status != 'streaming'
             ORDER BY created_at DESC, seq DESC`
          )
          .all(ownerStr, roleFilter)
      : db
          .prepare(
            `SELECT seq, session_key, entry_id, role, text, origin_json, created_at
             FROM messages
             WHERE owner = ? AND role IN ('user', 'assistant') AND kind != 'context' AND status != 'streaming'
             ORDER BY created_at DESC, seq DESC`
          )
          .all(ownerStr);

    const hits = [];
    let totalMatches = 0;
    for (const r of allRows) {
      const sess = sessionByKey.get(r.session_key);
      if (!sess) continue;
      const cleanText = String(r.text || "").trim();
      if (!cleanText || !cleanText.toLowerCase().includes(lowerQ)) continue;
      totalMatches++;
      if (hits.length < cap) hits.push({ r, sess, cleanText });
    }

    const totalBySession = new Map();
    const countTotalStmt = db.prepare(
      `SELECT COUNT(*) AS cnt FROM messages
       WHERE session_key = ? AND role IN ('user', 'assistant') AND kind != 'context' AND status != 'streaming'`
    );
    const countNumStmt = db.prepare(
      `SELECT COUNT(*) AS cnt FROM messages
       WHERE session_key = ? AND role IN ('user', 'assistant') AND kind != 'context' AND status != 'streaming' AND seq <= ?`
    );

    const matches = hits.map(({ r, sess, cleanText }) => {
      let totalMessages = totalBySession.get(sess.key);
      if (totalMessages === undefined) {
        totalMessages = Number(countTotalStmt.get(sess.key)?.cnt || 0);
        totalBySession.set(sess.key, totalMessages);
      }
      const num = Number(countNumStmt.get(sess.key, Number(r.seq))?.cnt || 0);
      const origin = safeJsonParse(r.origin_json, null);
      return {
        ref: `${sess.chatRef}/${num}`,
        chatRef: sess.chatRef,
        chatTitle: sess.title,
        num,
        totalMessages,
        role: r.role,
        ...(origin?.source === "agent"
          ? { fromAgentChat: origin.chatRef || origin.sessionTitle || "@kurisu" }
          : {}),
        text: cleanText,
        chars: cleanText.length,
        timestamp: Number(r.created_at || 0),
      };
    });

    return { matches, totalMatches };
  }

  function insertUsageLedger({
    owner,
    sessionKey = "",
    nodeId = "",
    runId,
    engine = "codex",
    model = "",
    thinkingLevel = "",
    source = "web",
    status = "running",
    contextUsed = 0,
    inputTokens = 0,
    outputTokens = 0,
    toolCalls = 0,
    units = 0,
    createdAt = Date.now(),
    finishedAt = 0,
  }) {
    if (!owner || !runId) return;
    const cleanNodeId = String(nodeId || "").trim() || "nd1";
    db.prepare(
      `INSERT INTO usage_ledger (
         owner, session_key, node_id, run_id, engine, model, thinking_level, source, status,
         context_used, input_tokens, output_tokens, tool_calls, units, created_at, finished_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(run_id) DO UPDATE SET
         node_id = CASE WHEN usage_ledger.node_id = '' THEN excluded.node_id ELSE usage_ledger.node_id END,
         status = excluded.status,
         context_used = excluded.context_used,
         input_tokens = excluded.input_tokens,
         output_tokens = excluded.output_tokens,
         tool_calls = excluded.tool_calls,
         units = excluded.units,
         finished_at = excluded.finished_at`
    ).run(
      String(owner),
      String(sessionKey || ""),
      cleanNodeId,
      String(runId),
      normalizeEngine(engine),
      String(model || ""),
      String(thinkingLevel || ""),
      String(source || "web"),
      ["running", "complete", "aborted", "error"].includes(status) ? status : "running",
      Math.max(0, Math.floor(Number(contextUsed) || 0)),
      Math.max(0, Math.floor(Number(inputTokens) || 0)),
      Math.max(0, Math.floor(Number(outputTokens) || 0)),
      Math.max(0, Math.floor(Number(toolCalls) || 0)),
      Number.isFinite(Number(units)) ? Number(units) : 0,
      Math.floor(Number(createdAt) || Date.now()),
      Math.max(0, Math.floor(Number(finishedAt) || 0))
    );
  }

  function updateUsageLedger(runId, patch = {}) {
    if (!runId) return;
    const sets = [];
    const params = [];
    if (patch.status && ["running", "complete", "aborted", "error"].includes(patch.status)) {
      sets.push("status = ?");
      params.push(patch.status);
    }
    if (patch.contextUsed !== undefined) {
      sets.push("context_used = ?");
      params.push(Math.max(0, Math.floor(Number(patch.contextUsed) || 0)));
    }
    if (patch.inputTokens !== undefined) {
      sets.push("input_tokens = ?");
      params.push(Math.max(0, Math.floor(Number(patch.inputTokens) || 0)));
    }
    if (patch.outputTokens !== undefined) {
      sets.push("output_tokens = ?");
      params.push(Math.max(0, Math.floor(Number(patch.outputTokens) || 0)));
    }
    if (patch.toolCalls !== undefined) {
      sets.push("tool_calls = ?");
      params.push(Math.max(0, Math.floor(Number(patch.toolCalls) || 0)));
    }
    if (patch.units !== undefined && Number.isFinite(Number(patch.units))) {
      sets.push("units = ?");
      params.push(Number(patch.units));
    }
    if (patch.finishedAt !== undefined) {
      sets.push("finished_at = ?");
      params.push(Math.max(0, Math.floor(Number(patch.finishedAt) || 0)));
    }
    if (!sets.length) return;
    params.push(String(runId));
    db.prepare(`UPDATE usage_ledger SET ${sets.join(", ")} WHERE run_id = ?`).run(...params);
  }

  function listUsageLedgerSince(owner, sinceMs) {
    const ownerStr = String(owner || "");
    if (!ownerStr) return [];
    const rows = db
      .prepare(
        `SELECT id, owner, session_key, run_id, engine, model, thinking_level, source, status,
                context_used, input_tokens, output_tokens, tool_calls, units, created_at, finished_at
         FROM usage_ledger
         WHERE owner = ? AND created_at >= ?
         ORDER BY created_at ASC`
      )
      .all(ownerStr, Math.floor(Number(sinceMs) || 0));
    return rows.map((r) => ({
      id: Number(r.id),
      owner: r.owner,
      sessionKey: r.session_key,
      runId: r.run_id,
      engine: r.engine,
      model: r.model,
      thinkingLevel: r.thinking_level,
      source: r.source,
      status: r.status,
      contextUsed: Number(r.context_used || 0),
      inputTokens: Number(r.input_tokens || 0),
      outputTokens: Number(r.output_tokens || 0),
      toolCalls: Number(r.tool_calls || 0),
      units: Number(r.units || 0),
      createdAt: Number(r.created_at || 0),
      finishedAt: Number(r.finished_at || 0),
    }));
  }

  function listNodeUsageLedgerSince(nodeId, sinceMs, untilMs = Date.now()) {
    const id = String(nodeId || "").trim();
    if (!id) return [];
    const from = Math.max(0, Math.floor(Number(sinceMs) || 0));
    const to = Math.max(from, Math.floor(Number(untilMs) || Date.now()));
    const rows = db
      .prepare(
        `SELECT u.owner, u.engine, u.model, u.units, u.created_at
         FROM usage_ledger u
         LEFT JOIN sessions s ON s.session_key = u.session_key
         WHERE COALESCE(NULLIF(u.node_id, ''), NULLIF(s.node_id, ''), 'nd1') = ?
           AND u.created_at >= ?
           AND u.created_at <= ?
           AND u.units > 0
         ORDER BY u.created_at ASC`
      )
      .all(id, from, to);
    return rows.map((r) => ({
      owner: String(r.owner || ""),
      engine: normalizeEngine(r.engine),
      model: String(r.model || ""),
      units: Number(r.units || 0),
      createdAt: Number(r.created_at || 0),
    }));
  }

  const VALID_SUBAGENT_STATUSES = new Set(["running", "done", "errored", "stopped"]);

  function rowToSubagent(r) {
    if (!r) return null;
    return {
      id: String(r.id),
      externalId: String(r.external_id || ""),
      parentId: String(r.parent_id || ""),
      engine: String(r.engine || "codex"),
      role: String(r.role || ""),
      typeName: String(r.type_name || ""),
      model: String(r.model || ""),
      status: VALID_SUBAGENT_STATUSES.has(r.status) ? r.status : "stopped",
      statusExact: Boolean(r.status_exact),
      taskPreview: String(r.task_preview || ""),
      lastMessage: String(r.last_message || ""),
      startedAt: Number(r.started_at || 0),
      updatedAt: Number(r.updated_at || 0),
      endedAt: Number(r.ended_at || 0),
    };
  }

  function cleanOneLine(val, maxLen = 160) {
    return String(val || "").replace(/\s+/g, " ").trim().slice(0, maxLen);
  }

  function upsertSessionSubagent(sessionKey, patch = {}) {
    const sk = String(sessionKey || "").trim();
    if (!sk) return null;
    const rawId = String(patch.id || patch.externalId || "").trim().slice(0, 160);
    const rawExt = String(patch.externalId || "").trim().slice(0, 160);
    if (!rawId) return null;

    let existing = db
      .prepare("SELECT * FROM session_subagents WHERE session_key = ? AND id = ?")
      .get(sk, rawId);
    if (!existing && rawExt) {
      existing = db
        .prepare("SELECT * FROM session_subagents WHERE session_key = ? AND external_id = ?")
        .get(sk, rawExt);
    }

    const now = Number.isFinite(Number(patch.now)) ? Math.floor(Number(patch.now)) : Date.now();
    const id = existing ? existing.id : rawId;
    const engine = patch.engine ? normalizeEngine(patch.engine) : existing?.engine ? normalizeEngine(existing.engine) : "codex";
    const externalId = rawExt || existing?.external_id || "";
    const parentId = String(patch.parentId || "").trim().slice(0, 160) || existing?.parent_id || "";
    const role = cleanOneLine(patch.role, 80) || existing?.role || "";
    const typeName = cleanOneLine(patch.typeName, 64) || existing?.type_name || "";
    const model = cleanOneLine(patch.model, 80) || existing?.model || "";
    const status = VALID_SUBAGENT_STATUSES.has(patch.status)
      ? patch.status
      : existing?.status || "running";
    const statusExact =
      patch.statusExact !== undefined
        ? (patch.statusExact ? 1 : 0)
        : existing
          ? Number(existing.status_exact)
          : engine === "codex" || engine === "claude"
            ? 1
            : 0;
    const taskPreview = cleanOneLine(patch.taskPreview, 180) || existing?.task_preview || "";
    const lastMessage =
      patch.lastMessage !== undefined && patch.lastMessage !== null
        ? cleanOneLine(patch.lastMessage, 200)
        : existing?.last_message || "";
    const startedAt = existing
      ? Number(existing.started_at || now)
      : Number.isFinite(Number(patch.startedAt)) && Number(patch.startedAt) > 0
        ? Math.floor(Number(patch.startedAt))
        : now;
    const updatedAt = Math.max(now, Number(existing?.updated_at || 0));
    const endedAt =
      status === "running"
        ? 0
        : Number(patch.endedAt) > 0
          ? Math.floor(Number(patch.endedAt))
          : Number(existing?.ended_at || 0) || now;

    if (existing) {
      db.prepare(
        `UPDATE session_subagents
         SET external_id = ?, parent_id = ?, engine = ?, role = ?, type_name = ?, model = ?,
             status = ?, status_exact = ?, task_preview = ?, last_message = ?,
             updated_at = ?, ended_at = ?
         WHERE session_key = ? AND id = ?`
      ).run(
        externalId,
        parentId,
        engine,
        role,
        typeName,
        model,
        status,
        statusExact,
        taskPreview,
        lastMessage,
        updatedAt,
        endedAt,
        sk,
        id
      );
    } else {
      const sessExists = db.prepare("SELECT 1 FROM sessions WHERE session_key = ?").get(sk);
      if (!sessExists) return null;
      db.prepare(
        `INSERT INTO session_subagents
         (session_key, id, external_id, parent_id, engine, role, type_name, model,
          status, status_exact, task_preview, last_message, started_at, updated_at, ended_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      ).run(
        sk,
        id,
        externalId,
        parentId,
        engine,
        role,
        typeName,
        model,
        status,
        statusExact,
        taskPreview,
        lastMessage,
        startedAt,
        updatedAt,
        endedAt
      );
    }

    return rowToSubagent(
      db.prepare("SELECT * FROM session_subagents WHERE session_key = ? AND id = ?").get(sk, id)
    );
  }

  function listSessionSubagents(sessionKey) {
    const sk = String(sessionKey || "").trim();
    if (!sk) return [];
    const rows = db
      .prepare(
        `SELECT * FROM session_subagents
         WHERE session_key = ?
         ORDER BY CASE WHEN status = 'running' THEN 0 ELSE 1 END ASC,
                  started_at DESC,
                  updated_at DESC`
      )
      .all(sk);
    return rows.map(rowToSubagent);
  }

  function getSessionSubagentSummary(sessionKey) {
    const sk = String(sessionKey || "").trim();
    if (!sk) return { active: 0, total: 0 };
    const row = db
      .prepare(
        `SELECT COUNT(*) AS total,
                SUM(CASE WHEN status = 'running' THEN 1 ELSE 0 END) AS active
         FROM session_subagents
         WHERE session_key = ?`
      )
      .get(sk);
    return {
      active: Number(row?.active || 0),
      total: Number(row?.total || 0),
    };
  }

  function getSubagentSummariesForOwner(owner) {
    const ownerStr = String(owner || "");
    const map = new Map();
    if (!ownerStr) return map;
    const rows = db
      .prepare(
        `SELECT ss.session_key,
                COUNT(*) AS total,
                SUM(CASE WHEN ss.status = 'running' THEN 1 ELSE 0 END) AS active
         FROM session_subagents ss
         JOIN sessions s ON s.session_key = ss.session_key
         WHERE s.owner = ?
         GROUP BY ss.session_key`
      )
      .all(ownerStr);
    for (const r of rows) {
      map.set(String(r.session_key), {
        active: Number(r.active || 0),
        total: Number(r.total || 0),
      });
    }
    return map;
  }

  function settleRunningSubagents(sessionKey, finalStatus = "done", { engine = null, now = Date.now() } = {}) {
    const sk = String(sessionKey || "").trim();
    if (!sk) return 0;
    const targetStatus = VALID_SUBAGENT_STATUSES.has(finalStatus) && finalStatus !== "running"
      ? finalStatus
      : "stopped";
    const ts = Math.floor(Number(now) || Date.now());
    if (engine === "codex" || engine === "agy" || engine === "claude") {
      return db
        .prepare(
          `UPDATE session_subagents
           SET status = ?, updated_at = ?, ended_at = CASE WHEN ended_at > 0 THEN ended_at ELSE ? END
           WHERE session_key = ? AND engine = ? AND status = 'running'`
        )
        .run(targetStatus, ts, ts, sk, engine).changes;
    }
    return db
      .prepare(
        `UPDATE session_subagents
         SET status = ?, updated_at = ?, ended_at = CASE WHEN ended_at > 0 THEN ended_at ELSE ? END
         WHERE session_key = ? AND status = 'running'`
      )
      .run(targetStatus, ts, ts, sk).changes;
  }

  function reconcileStaleRunningSubagents(activeSessionKeys = [], now = Date.now()) {
    const ts = Math.floor(Number(now) || Date.now());
    const activeSet = new Set((Array.isArray(activeSessionKeys) ? activeSessionKeys : []).map(String));
    const rows = db
      .prepare("SELECT DISTINCT session_key FROM session_subagents WHERE status = 'running'")
      .all();
    let changed = 0;
    for (const r of rows) {
      const sk = String(r.session_key || "");
      if (!sk || activeSet.has(sk)) continue;
      changed += settleRunningSubagents(sk, "stopped", { now: ts });
    }
    return changed;
  }

  function findSessionByEngineThreadId(owner, engineThreadId, engine = null, nodeId = "nd1") {
    const ownerStr = String(owner || "");
    const tid = String(engineThreadId || "").trim();
    if (!ownerStr || !tid) return null;
    const row = engine
      ? db
          .prepare("SELECT * FROM sessions WHERE owner = ? AND engine = ? AND engine_thread_id = ? AND node_id = ? LIMIT 1")
          .get(ownerStr, engine, tid, nodeId)
      : db
          .prepare("SELECT * FROM sessions WHERE owner = ? AND engine_thread_id = ? AND node_id = ? LIMIT 1")
          .get(ownerStr, tid, nodeId);
    return row ? hydrateSession(row) : null;
  }

  function findSessionKeyBySubagentExternalId(owner, externalId) {
    const ownerStr = String(owner || "");
    const ext = String(externalId || "").trim();
    if (!ownerStr || !ext) return null;
    const row = db
      .prepare(
        `SELECT ss.session_key
         FROM session_subagents ss
         JOIN sessions s ON s.session_key = ss.session_key
         WHERE s.owner = ? AND (ss.external_id = ? OR ss.id = ?)
         LIMIT 1`
      )
      .get(ownerStr, ext, ext);
    return row ? String(row.session_key) : null;
  }

  function close() {
    try {
      db.close();
    } catch {}
  }

  return {
    rawDb: db,
    beginProjectVisit,
    getDisabledBuiltinMcps,
    setBuiltinMcpAllowed,
    getMcpDescriptions,
    saveMcpDescription,
    getHelpSeenId,
    markHelpSeen,
    getDefaultPromptTemplates,
    setDefaultPromptTemplates,
    getPromptTemplates,
    setPromptTemplates,
    getPromptContext,
    clearPromptContext,
    createSession,
    sessionBranches,
    getSessionBranch,
    sessionParents,
    setSessionMuted,
    setSessionParent,
    getSession,
    listSessionsForOwner,
    findSessionByTgThread,
    patchSession,
    transferSessionRoute,
    deleteSession,
    markSessionRead,
    clearProjectFromSessions,
    deleteSessionsByProject,
    appendMessage,
    insertMessageBeforeStreaming,
    updateMessage,
    deleteMessage,
    getMessage,
    getLastMessage,
    getMessageBySeq,
    getMessageNum,
    listMessages,
    rewindMessagesFromEntry,
    copyMessagesForFork,
    recordTgLink,
    hasTgMessageId,
    hasTgLinkForEntry,
    listUnsyncedMessagesForTg,
    upsertTgUser,
    getTgUser,
    findOwnerByTgUsername,
    getTgKv,
    setTgKv,
    searchDialogs,
    getOwnerUsageStats,
    getAllOwnersUsageStats,
    getOwnerUsageStatsSince,
    listNodeUsageLedgerSince,
    getDraft,
    getDraftState,
    getAllDraftStatesForOwner,
    setDraftState,
    clearDraft,
    getAllDraftsForOwner,
    setDraft,
    getLegacyOverridesMap,
    upsertLegacyOverride,
    getAgentReadCursor,
    setAgentReadCursor,
    resolveSessionByAgentRef,
    getAgentMessagesForSession,
    searchMessagesForOwner,
    readChatForAgent,
    insertUsageLedger,
    updateUsageLedger,
    listUsageLedgerSince,
    upsertSessionSubagent,
    listSessionSubagents,
    getSessionSubagentSummary,
    getSubagentSummariesForOwner,
    settleRunningSubagents,
    reconcileStaleRunningSubagents,
    findSessionByEngineThreadId,
    findSessionKeyBySubagentExternalId,
    createBackupSnapshot(destPath) {
      const safePath = path.resolve(destPath);
      fs.rmSync(safePath, { force: true });
      const escaped = safePath.replace(/'/g, "''");
      db.exec(`VACUUM INTO '${escaped}'`);
      return safePath;
    },
    close,
  };
}
