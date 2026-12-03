import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import zlib from "node:zlib";
import { DatabaseSync } from "node:sqlite";

const DEFAULT_OPENCLAW_DIR =
  process.env.OPENCLAW_STATE_DIR || "/home/nv1c56f5f39540/.openclaw";

function safeJsonParse(raw, fallback = null) {
  if (typeof raw !== "string" || !raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function extractOwnerFromKey(sessionKey) {
  if (typeof sessionKey !== "string") return "";
  const selfMatch = sessionKey.match(/^self:([1-9]\d{0,18})$/);
  if (selfMatch) return selfMatch[1];
  const agyMatch = sessionKey.match(/^agy:([1-9]\d{0,18}):/);
  if (agyMatch) return agyMatch[1];
  const ocMatch = sessionKey.match(/:direct:([1-9]\d{0,18})(?::|$)/);
  if (ocMatch) return ocMatch[1];
  return "";
}

function extractTextFromEventPayload(ev) {
  if (!ev || typeof ev !== "object") return "";
  const msg = ev.message && typeof ev.message === "object" ? ev.message : ev;
  if (typeof msg.text === "string" && msg.text) return msg.text;
  if (typeof msg.content === "string") return msg.content;
  if (Array.isArray(msg.content)) {
    const parts = [];
    for (const part of msg.content) {
      if (!part || typeof part !== "object") continue;
      if (typeof part.text === "string" && part.text) parts.push(part.text);
      else if (part.type === "toolCall" || part.type === "tool_use") {
        parts.push(`[tool:${part.name || "call"}]`);
      }
    }
    return parts.join("\n");
  }
  return "";
}

/**
 * Archives all legacy v2 Amadeus & OpenClaw sessions, messages, raw JSON stores,
 * projects, self-chats, and subagents into a standalone SQLite database
 * (`amadeus-legacy-archive.db`) without modifying or deleting any source files.
 */
export function runLegacyArchive({
  dataDir,
  openclawDir = DEFAULT_OPENCLAW_DIR,
  archiveDbPath = path.join(dataDir, "amadeus-legacy-archive.db"),
  force = false,
} = {}) {
  if (!dataDir) throw new Error("dataDir is required for runLegacyArchive");
  fs.mkdirSync(path.dirname(archiveDbPath), { recursive: true, mode: 0o700 });

  const db = new DatabaseSync(archiveDbPath);
  try {
    db.exec(`
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      PRAGMA busy_timeout = 5000;

      CREATE TABLE IF NOT EXISTS archive_meta (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS raw_snapshots (
        name TEXT PRIMARY KEY,
        content TEXT NOT NULL,
        size_bytes INTEGER NOT NULL,
        archived_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS legacy_projects (
        id TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        name TEXT NOT NULL,
        defaults_json TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS legacy_sessions (
        session_key TEXT PRIMARY KEY,
        owner TEXT NOT NULL,
        source TEXT NOT NULL,
        agent_id TEXT NOT NULL,
        title TEXT NOT NULL,
        model TEXT NOT NULL,
        thinking_level TEXT NOT NULL,
        project_id TEXT NOT NULL,
        workspace_json TEXT NOT NULL,
        tg_mirror_json TEXT NOT NULL,
        engine_conversation_id TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        raw_meta_json TEXT NOT NULL
      ) STRICT;

      CREATE TABLE IF NOT EXISTS legacy_messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        session_key TEXT NOT NULL,
        window_id TEXT NOT NULL DEFAULT '',
        seq INTEGER NOT NULL,
        entry_id TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL,
        text TEXT NOT NULL DEFAULT '',
        model TEXT NOT NULL DEFAULT '',
        thinking_level TEXT NOT NULL DEFAULT '',
        tools_json TEXT NOT NULL DEFAULT '[]',
        execs_json TEXT NOT NULL DEFAULT '[]',
        diffs_json TEXT NOT NULL DEFAULT '[]',
        artifacts_json TEXT NOT NULL DEFAULT '[]',
        files_json TEXT NOT NULL DEFAULT '[]',
        raw_event_json TEXT NOT NULL DEFAULT '{}',
        created_at INTEGER NOT NULL DEFAULT 0,
        UNIQUE(session_key, window_id, seq)
      ) STRICT;

      CREATE INDEX IF NOT EXISTS idx_legacy_sessions_owner
        ON legacy_sessions(owner, updated_at DESC);
      CREATE INDEX IF NOT EXISTS idx_legacy_messages_session
        ON legacy_messages(session_key, id ASC);
    `);

    const existingDone = db
      .prepare("SELECT value FROM archive_meta WHERE key = 'migration_v3_completed_at'")
      .get();
    if (existingDone && !force) {
      const stats = safeJsonParse(
        db.prepare("SELECT value FROM archive_meta WHERE key = 'migration_v3_stats'").get()?.value,
        {}
      );
      return { skipped: true, archiveDbPath, stats };
    }

    const now = Date.now();
    const counts = {
      rawFiles: 0,
      projects: 0,
      agySessions: 0,
      agyMessages: 0,
      openclawSessions: 0,
      openclawEvents: 0,
      selfChatOwners: 0,
      selfChatMessages: 0,
      subagents: 0,
    };

    const insertRaw = db.prepare(`
      INSERT OR REPLACE INTO raw_snapshots (name, content, size_bytes, archived_at)
      VALUES (?, ?, ?, ?)
    `);
    const insertProject = db.prepare(`
      INSERT OR REPLACE INTO legacy_projects (id, owner, name, defaults_json, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?)
    `);
    const insertSession = db.prepare(`
      INSERT OR REPLACE INTO legacy_sessions (
        session_key, owner, source, agent_id, title, model, thinking_level,
        project_id, workspace_json, tg_mirror_json, engine_conversation_id,
        created_at, updated_at, raw_meta_json
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertMessage = db.prepare(`
      INSERT OR REPLACE INTO legacy_messages (
        session_key, window_id, seq, entry_id, role, text, model, thinking_level,
        tools_json, execs_json, diffs_json, artifacts_json, files_json,
        raw_event_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const insertMeta = db.prepare(`
      INSERT OR REPLACE INTO archive_meta (key, value) VALUES (?, ?)
    `);

    // 1. Snapshot all JSON files in dataDir (excluding tokens/codes/secrets)
    const jsonFilesToSnapshot = [
      "state.json",
      "agy-sessions.json",
      "self-chat.json",
      "projects.json",
      "subagents.json",
      "artifacts.json",
    ];
    if (fs.existsSync(dataDir)) {
      for (const entry of fs.readdirSync(dataDir)) {
        if (entry.startsWith("agy-sessions.json.bak") || entry.startsWith("agy-relink-")) {
          jsonFilesToSnapshot.push(entry);
        }
      }
    }

    const parsedFiles = {};
    db.exec("BEGIN IMMEDIATE");
    try {
      for (const fname of jsonFilesToSnapshot) {
        const full = path.join(dataDir, fname);
        if (!fs.existsSync(full)) continue;
        try {
          const stat = fs.statSync(full);
          if (!stat.isFile()) continue;
          const content = fs.readFileSync(full, "utf8");
          insertRaw.run(fname, content, Buffer.byteLength(content, "utf8"), now);
          parsedFiles[fname] = safeJsonParse(content, null);
          counts.rawFiles += 1;
        } catch {}
      }

      const stateSessions = parsedFiles["state.json"]?.sessions || {};

      // 2. Projects
      const projectsList = parsedFiles["projects.json"]?.projects;
      if (Array.isArray(projectsList)) {
        for (const p of projectsList) {
          if (!p || !p.id) continue;
          insertProject.run(
            String(p.id),
            String(p.owner || ""),
            String(p.name || "проект"),
            JSON.stringify(p.defaults || {}),
            Number(p.createdAt || now),
            Number(p.updatedAt || p.createdAt || now)
          );
          counts.projects += 1;
        }
      }

      // 3. AGY sessions & messages
      const agySessions = parsedFiles["agy-sessions.json"]?.sessions;
      if (agySessions && typeof agySessions === "object") {
        for (const [sessionKey, s] of Object.entries(agySessions)) {
          if (!s || typeof s !== "object") continue;
          const stMeta = stateSessions[sessionKey] || {};
          const owner = String(s.owner || stMeta.owner || extractOwnerFromKey(sessionKey));
          const { messages, ...metaWithoutMessages } = s;
          insertSession.run(
            sessionKey,
            owner,
            "agy",
            "agy",
            String(s.title || stMeta.title || "AGY Chat"),
            String(s.model || ""),
            String(s.thinkingLevel || ""),
            String(s.projectId || stMeta.projectId || ""),
            JSON.stringify(s.workspace || stMeta.workspace || { mode: "none" }),
            JSON.stringify(stMeta.telegramMirror || {}),
            String(s.conversationId || ""),
            Number(s.createdAt || now),
            Number(s.updatedAt || s.createdAt || now),
            JSON.stringify({ agy: metaWithoutMessages, state: stMeta })
          );
          counts.agySessions += 1;

          if (Array.isArray(messages)) {
            messages.forEach((m, idx) => {
              if (!m || typeof m !== "object") return;
              insertMessage.run(
                sessionKey,
                "agy",
                idx + 1,
                String(m.entryId || m.id || `agy_${idx + 1}`),
                String(m.role || "assistant"),
                String(m.text || ""),
                String(m.model || ""),
                String(m.thinkingLevel || ""),
                JSON.stringify(m.tools || []),
                JSON.stringify(m.execs || []),
                JSON.stringify(m.diffs || []),
                JSON.stringify(m.artifacts || []),
                JSON.stringify(m.files || m.filePaths || []),
                JSON.stringify(m),
                Number(m.timestamp || s.updatedAt || now)
              );
              counts.agyMessages += 1;
            });
          }
        }
      }

      // 4. Self-chat notes
      const selfOwners = parsedFiles["self-chat.json"]?.owners;
      if (selfOwners && typeof selfOwners === "object") {
        for (const [owner, list] of Object.entries(selfOwners)) {
          if (!Array.isArray(list) || !list.length) continue;
          const sessionKey = `self:${owner}`;
          const firstTs = Number(list[0]?.timestamp || now);
          const lastTs = Number(list[list.length - 1]?.timestamp || now);
          insertSession.run(
            sessionKey,
            String(owner),
            "self",
            "self",
            "личные заметки",
            "",
            "",
            "",
            JSON.stringify({ mode: "none" }),
            JSON.stringify({}),
            "",
            firstTs,
            lastTs,
            JSON.stringify({ messageCount: list.length })
          );
          counts.selfChatOwners += 1;

          list.forEach((m, idx) => {
            if (!m || typeof m !== "object") return;
            insertMessage.run(
              sessionKey,
              "self",
              idx + 1,
              String(m.id || `sc_${idx + 1}`),
              String(m.role || "user"),
              String(m.text || ""),
              "",
              "",
              "[]",
              "[]",
              "[]",
              "[]",
              JSON.stringify(m.filePaths || []),
              JSON.stringify(m),
              Number(m.timestamp || now)
            );
            counts.selfChatMessages += 1;
          });
        }
      }

      // 5. Subagents archive
      const subItems = parsedFiles["subagents.json"]?.items || parsedFiles["subagents.json"]?.subagents;
      const subArray = Array.isArray(subItems)
        ? subItems
        : subItems && typeof subItems === "object"
          ? Object.values(subItems)
          : [];
      for (const sub of subArray) {
        if (!sub || typeof sub !== "object" || !sub.id) continue;
        const sk = `subagent:${sub.id}`;
        const { messages: subMsgs, ...subMeta } = sub;
        insertSession.run(
          sk,
          String(sub.owner || extractOwnerFromKey(sub.parentSessionKey || "")),
          "subagent",
          String(sub.engine || "subagent"),
          String(sub.role || sub.preset || sub.id),
          String(sub.model || ""),
          "",
          "",
          JSON.stringify({ mode: "none" }),
          "{}",
          String(sub.conversationId || sub.childSessionKey || ""),
          Number(sub.createdAt || now),
          Number(sub.updatedAt || sub.createdAt || now),
          JSON.stringify(subMeta)
        );
        counts.subagents += 1;
        if (Array.isArray(subMsgs)) {
          subMsgs.forEach((m, idx) => {
            if (!m || typeof m !== "object") return;
            insertMessage.run(
              sk,
              "subagent",
              idx + 1,
              String(m.entryId || m.id || `sub_${idx + 1}`),
              String(m.role || "assistant"),
              String(m.text || ""),
              "",
              "",
              JSON.stringify(m.tools || []),
              "[]",
              "[]",
              "[]",
              "[]",
              JSON.stringify(m),
              Number(m.timestamp || sub.updatedAt || now)
            );
          });
        }
      }

      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }

    // 6. OpenClaw SQLite databases (read-only extraction of all sessions & transcript events)
    const topicNamesByOwnerAndThread = new Map();
    const mainOcDbPath = path.join(openclawDir, "state", "openclaw.sqlite");
    if (fs.existsSync(mainOcDbPath)) {
      let mainDb;
      try {
        mainDb = new DatabaseSync(mainOcDbPath, { open: true, readOnly: true });
        const rows = mainDb
          .prepare(
            `SELECT entry_key, value_json
             FROM plugin_state_entries
             WHERE plugin_id = 'telegram'
               AND namespace = 'telegram.message-cache'
               AND (value_json LIKE '%forum_topic_created%' OR value_json LIKE '%forum_topic_edited%')
             ORDER BY created_at ASC`
          )
          .all();
        for (const r of rows) {
          const parsed = safeJsonParse(r.value_json, null);
          const msg = parsed?.sourceMessage;
          const tid = msg?.message_thread_id;
          const chatId = msg?.chat?.id;
          const name = msg?.forum_topic_edited?.name || msg?.forum_topic_created?.name;
          if (tid && chatId && typeof name === "string" && name.trim()) {
            topicNamesByOwnerAndThread.set(`${chatId}:${tid}`, name.trim());
          }
        }
      } catch {
        // Ignore if unavailable
      } finally {
        try {
          mainDb?.close();
        } catch {}
      }
    }

    const stateSessions = parsedFiles["state.json"]?.sessions || {};
    for (const agentId of ["main", "admin", "admin_safe", "exec"]) {
      const agentDbPath = path.join(openclawDir, "agents", agentId, "agent", "openclaw-agent.sqlite");
      if (!fs.existsSync(agentDbPath)) continue;
      let ocDb;
      try {
        ocDb = new DatabaseSync(agentDbPath, { open: true, readOnly: true });
        const nodes = ocDb.prepare("SELECT * FROM session_nodes").all();
        const windowsStmt = ocDb.prepare(
          "SELECT * FROM session_windows WHERE session_key = ? ORDER BY created_at ASC"
        );
        const eventsStmt = ocDb.prepare(
          `SELECT session_id, seq, event_json, event_zstd, message_role, created_at
           FROM transcript_events
           WHERE session_id = ?
           ORDER BY seq ASC`
        );

        db.exec("BEGIN IMMEDIATE");
        try {
          for (const node of nodes) {
            const sessionKey = String(node.session_key || "");
            if (!sessionKey) continue;
            const stMeta = stateSessions[sessionKey] || {};
            const owner = String(
              stMeta.owner || node.owner_actor_id || extractOwnerFromKey(sessionKey) || ""
            );
            const thMatch = sessionKey.match(/:thread:\d+:(\d+)$/);
            const nativeThreadId = thMatch ? thMatch[1] : "";
            const topicTitle =
              owner && nativeThreadId
                ? topicNamesByOwnerAndThread.get(`${owner}:${nativeThreadId}`) || ""
                : "";
            const entryObj = safeJsonParse(node.entry_json, {});
            const title = String(
              stMeta.title ||
                node.label ||
                node.display_name ||
                topicTitle ||
                entryObj?.activitySummary?.text ||
                sessionKey
            );

            const windows = windowsStmt.all(sessionKey);
            const lastWin = windows[windows.length - 1] || {};
            insertSession.run(
              sessionKey,
              owner,
              "openclaw",
              agentId,
              title,
              String(lastWin.model || entryObj?.model || ""),
              String(stMeta.thinkingLevel || entryObj?.thinkingLevel || ""),
              String(stMeta.projectId || node.project_id || ""),
              JSON.stringify(stMeta.workspace || { mode: "none" }),
              JSON.stringify(
                stMeta.telegramMirror ||
                  (nativeThreadId ? { threadId: Number(nativeThreadId), native: true } : {})
              ),
              String(node.current_session_id || ""),
              Number(node.created_at || node.session_started_at || now),
              Number(node.updated_at || now),
              JSON.stringify({ node, windows, state: stMeta })
            );
            counts.openclawSessions += 1;

            for (const win of windows) {
              const winId = String(win.session_id || "");
              if (!winId) continue;
              const evRows = eventsStmt.all(winId);
              for (const evRow of evRows) {
                let rawJson = evRow.event_json;
                if (!rawJson && evRow.event_zstd) {
                  try {
                    rawJson = zlib.zstdDecompressSync(evRow.event_zstd).toString("utf8");
                  } catch {
                    rawJson = JSON.stringify({ zstdDecodeError: true });
                  }
                }
                const evObj = safeJsonParse(rawJson, {});
                const role = String(
                  evRow.message_role || evObj?.message?.role || evObj?.role || evObj?.type || "event"
                );
                const text = extractTextFromEventPayload(evObj);
                const entryId = String(
                  evObj?.__openclaw?.id || evObj?.id || evObj?.message?.id || `${winId}:${evRow.seq}`
                );
                insertMessage.run(
                  sessionKey,
                  winId,
                  Number(evRow.seq || 0),
                  entryId,
                  role,
                  text,
                  String(evObj?.model || win.model || ""),
                  "",
                  "[]",
                  "[]",
                  "[]",
                  "[]",
                  "[]",
                  String(rawJson || "{}"),
                  Number(evRow.created_at || win.updated_at || now)
                );
                counts.openclawEvents += 1;
              }
            }
          }
          db.exec("COMMIT");
        } catch (innerErr) {
          db.exec("ROLLBACK");
          throw innerErr;
        }
      } catch {
        // Degrade gracefully if an agent DB is locked or absent
      } finally {
        try {
          ocDb?.close();
        } catch {}
      }
    }

    insertMeta.run("migration_v3_completed_at", String(now));
    insertMeta.run("migration_v3_stats", JSON.stringify(counts));

    return { skipped: false, archiveDbPath, stats: counts };
  } finally {
    try {
      db.close();
    } catch {}
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dataDir =
    process.env.AMADEUS_DATA_DIR || "/home/nv1c56f5f39540/.local/share/amadeus-chat-api";
  const result = runLegacyArchive({
    dataDir,
    force: process.argv.includes("--force"),
  });
  console.log(JSON.stringify(result, null, 2));
}
