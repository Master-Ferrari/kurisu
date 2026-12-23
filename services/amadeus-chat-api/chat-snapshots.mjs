import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import { readJsonBody, sendJson } from "./routes/helpers.mjs";

import { allowedHostnames, isLanEnabled, isPrivateOrLocalHost, publicOrigin } from "./public-origin.mjs";

function resolveDefaultOrigin() {
  try {
    return publicOrigin();
  } catch {
    return "https://amadeus.master-ferrari.com";
  }
}

const ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const ID_LENGTH = 16;
const ID_RE = /^[a-z0-9]{16}$/;
const FILE_ID_RE = /^[a-z0-9_-]{1,32}$/i;
const MAX_SNAPSHOTS_PER_OWNER = 200;
const MAX_ARTIFACT_BYTES = 256 * 1024;
const BLOCKED_BASENAME_RE =
  /^(openclaw\.json.*|\.env.*|id_rsa.*|id_ed25519.*|.*\.(key|pem|p12|pfx)|authorized_keys|shadow|passwd)$/i;
const BLOCKED_SEGMENT_RE =
  /(?:^|\/)(\.ssh|\.gnupg|\.system_generated|credentials|secrets?)(?:\/|$)/i;

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

export function isValidSnapshotId(id) {
  return typeof id === "string" && ID_RE.test(id);
}

export function parseSnapshotRef(rawRef, origin = undefined) {
  const s = String(rawRef || "").trim();
  if (!s) return null;
  const effectiveOrigin = origin || resolveDefaultOrigin();
  let match = s.match(
    /^(?:amadeus:\/\/snapshot\/|\/snapshots\/)([a-z0-9]{16})(?:\/([^/?#\s]+)|#(?:msg-?)?([^/?#\s]+))?\/?$/i
  );
  if (!match && /^(?:https?:\/\/)?[^/\s]+\/snapshots\//i.test(s)) {
    const candidate = /^https?:\/\//i.test(s) ? s : `https://${s}`;
    try {
      const u = new URL(candidate);
      const host = u.hostname.toLowerCase();
      const allowed = allowedHostnames();
      allowed.add("amadeus.master-ferrari.com");
      try {
        allowed.add(new URL(effectiveOrigin).hostname.toLowerCase());
      } catch {}
      const hostAllowed =
        allowed.has(host) || (isLanEnabled() && isPrivateOrLocalHost(host));
      if (!u.username && !u.password && hostAllowed && !u.search) {
        const pathMatch = (u.pathname + u.hash).match(
          /^\/snapshots\/([a-z0-9]{16})(?:\/([^/?#\s]+)|#(?:msg-?)?([^/?#\s]+))?\/?$/i
        );
        if (pathMatch) match = pathMatch;
      }
    } catch {}
  }
  if (match) {
    const snapshotId = match[1].toLowerCase();
    const tail = match[2] !== undefined ? match[2] : match[3];
    const baseRef = `${effectiveOrigin}/snapshots/${snapshotId}`;
    if (tail !== undefined) {
      if (!/^[1-9]\d*$/.test(tail)) {
        return {
          raw: s,
          baseRef,
          messageNum: null,
          isLegacy: false,
          isSnapshot: true,
          snapshotId,
          invalidMessageNum: true,
        };
      }
      return {
        raw: s,
        baseRef,
        messageNum: Number(tail),
        isLegacy: false,
        isSnapshot: true,
        snapshotId,
        invalidMessageNum: false,
      };
    }
    return {
      raw: s,
      baseRef,
      messageNum: null,
      isLegacy: false,
      isSnapshot: true,
      snapshotId,
      invalidMessageNum: false,
    };
  }
  if (/\/snapshots\/[a-z0-9_-]+/i.test(s) || /^amadeus:\/\/snapshot\//i.test(s)) {
    return {
      raw: s,
      baseRef: s,
      messageNum: null,
      isLegacy: false,
      isSnapshot: true,
      snapshotId: "",
      invalidMessageNum: false,
    };
  }
  return null;
}

export function generateSnapshotId() {
  // Unbiased rejection sampling over 36 chars (36 * 7 = 252 <= 256).
  let out = "";
  while (out.length < ID_LENGTH) {
    const bytes = crypto.randomBytes(32);
    for (let i = 0; i < bytes.length && out.length < ID_LENGTH; i++) {
      const b = bytes[i];
      if (b < 252) out += ID_ALPHABET[b % 36];
    }
  }
  return out;
}

function isBlockedSecretPath(realPath) {
  if (typeof realPath !== "string" || !realPath) return true;
  const normalized = realPath.replace(/\\/g, "/");
  const base = path.basename(realPath);
  return BLOCKED_BASENAME_RE.test(base) || BLOCKED_SEGMENT_RE.test(normalized);
}

function escapeHtml(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function makeOgDescription(snapshot) {
  const count = Number(snapshot?.messageCount || snapshot?.messages?.length || 0);
  const firstText = (Array.isArray(snapshot?.messages) ? snapshot.messages : [])
    .map((m) => String(m?.text || "").replace(/\s+/g, " ").trim())
    .find(Boolean) || "";
  const prefix = `снапшот диалога Amadeus · сообщений: ${count}`;
  if (!firstText) return prefix;
  const snippet = firstText.length > 140 ? firstText.slice(0, 139) + "…" : firstText;
  return `${prefix} — ${snippet}`;
}

function renderSnapshotHtml({ id, title, description, assetVersion = "" }) {
  const v = assetVersion ? `?v=${encodeURIComponent(assetVersion)}` : "";
  const safeTitle = escapeHtml(title || "снапшот");
  const safeDesc = escapeHtml(description || "снапшот диалога Amadeus");
  const safeId = escapeHtml(id);
  return `<!doctype html>
<html lang="ru">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover" />
    <meta name="theme-color" content="#130e20" />
    <meta name="robots" content="noindex, nofollow" />
    <meta property="og:type" content="article" />
    <meta property="og:site_name" content="Amadeus" />
    <meta property="og:title" content="${safeTitle}" />
    <meta property="og:description" content="${safeDesc}" />
    <title>${safeTitle} · Amadeus</title>
    <link rel="icon" type="image/png" sizes="192x192" href="/app/assets/icon-192.png" />
    <link rel="stylesheet" href="/app/framemono/style.css${v}" />
    <link rel="stylesheet" href="/app/styles.css${v}" />
  </head>
  <body>
    <div id="surface" data-snapshot-id="${safeId}"></div>
    <script type="module" src="/app/snapshot.js${v}"></script>
  </body>
</html>`;
}

function renderNotFoundHtml(assetVersion = "") {
  const v = assetVersion ? `?v=${encodeURIComponent(assetVersion)}` : "";
  return `<!doctype html>
<html lang="ru">
  <head>
    <meta charset="utf-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no, viewport-fit=cover" />
    <meta name="theme-color" content="#130e20" />
    <meta name="robots" content="noindex, nofollow" />
    <title>снапшот не найден · Amadeus</title>
    <link rel="icon" type="image/png" sizes="192x192" href="/app/assets/icon-192.png" />
    <link rel="stylesheet" href="/app/framemono/style.css${v}" />
    <link rel="stylesheet" href="/app/styles.css${v}" />
  </head>
  <body>
    <div id="surface" data-snapshot-error="ссылка недействительна или снапшот был отозван автором."></div>
    <script type="module" src="/app/snapshot.js${v}"></script>
  </body>
</html>`;
}

export function createChatSnapshots({
  db,
  mediaStore,
  origin = undefined,
  assetVersion = "",
  maxPerOwner = MAX_SNAPSHOTS_PER_OWNER,
  clock = Date.now,
}) {
  const currentOrigin = () => origin || resolveDefaultOrigin();
  const rawDb = db.rawDb;
  rawDb.exec(`
    CREATE TABLE IF NOT EXISTS chat_snapshots (
      id TEXT PRIMARY KEY,
      session_key TEXT NOT NULL REFERENCES sessions(session_key) ON DELETE CASCADE,
      owner TEXT NOT NULL,
      title TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      engine TEXT NOT NULL DEFAULT '',
      message_count INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL,
      created_at INTEGER NOT NULL
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_chat_snapshots_owner_created
      ON chat_snapshots(owner, created_at DESC);

    CREATE INDEX IF NOT EXISTS idx_chat_snapshots_session_created
      ON chat_snapshots(session_key, created_at DESC);

    CREATE TABLE IF NOT EXISTS chat_snapshot_media (
      snapshot_id TEXT NOT NULL REFERENCES chat_snapshots(id) ON DELETE CASCADE,
      file_id TEXT NOT NULL,
      real_path TEXT NOT NULL,
      name TEXT NOT NULL,
      mime TEXT NOT NULL,
      kind TEXT NOT NULL,
      size INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (snapshot_id, file_id)
    ) STRICT;
  `);

  const describe = (row) => ({
    id: row.id,
    sessionKey: row.session_key,
    title: row.title,
    model: row.model || "",
    engine: row.engine || "",
    messageCount: Number(row.message_count || 0),
    createdAt: Number(row.created_at || 0),
    url: `${currentOrigin()}/snapshots/${row.id}`,
  });

  function countBySessionForOwner(owner) {
    const rows = rawDb
      .prepare("SELECT session_key, COUNT(*) AS cnt FROM chat_snapshots WHERE owner = ? GROUP BY session_key")
      .all(String(owner || ""));
    const map = new Map();
    for (const r of rows) map.set(r.session_key, Number(r.cnt || 0));
    return map;
  }

  function countForSession(owner, sessionKey) {
    const row = rawDb
      .prepare("SELECT COUNT(*) AS cnt FROM chat_snapshots WHERE owner = ? AND session_key = ?")
      .get(String(owner || ""), String(sessionKey || ""));
    return Number(row?.cnt || 0);
  }

  function list(owner, { sessionKey = "" } = {}) {
    const ownerStr = String(owner || "");
    const sk = String(sessionKey || "").trim();
    const rows = sk
      ? rawDb
          .prepare(
            `SELECT id, session_key, title, model, engine, message_count, created_at
             FROM chat_snapshots
             WHERE owner = ? AND session_key = ?
             ORDER BY created_at DESC, rowid DESC`
          )
          .all(ownerStr, sk)
      : rawDb
          .prepare(
            `SELECT id, session_key, title, model, engine, message_count, created_at
             FROM chat_snapshots
             WHERE owner = ?
             ORDER BY created_at DESC, rowid DESC`
          )
          .all(ownerStr);
    return rows.map(describe);
  }

  function buildSnapshotData(ownerStr, sess, id, { agentId = "main", existingMediaByRealPath = null } = {}) {
    const resolveFile = (absPath, opts) =>
      mediaStore?.registerFile ? mediaStore.registerFile(ownerStr, agentId, absPath, opts) : null;
    const rawMessages = db.listMessages(sess.key, {
      limit: 2000,
      includeStreaming: false,
      resolveFile,
    });
    const visible = rawMessages.filter((m) => m && m.kind !== "context" && m.status !== "streaming");
    if (!visible.length) fail(400, "в диалоге пока нет сообщений");

    const mediaByRealPath = new Map();
    const usedFileIds = new Set();
    const mediaRows = [];
    let msgNum = 0;

    const sanitizedMessages = visible.map((m) => {
      const isCompaction = m.kind === "compaction" && m.role === "system";
      const num = !isCompaction ? ++msgNum : 0;

      const tools = Array.isArray(m.tools)
        ? m.tools.map((t) => String(t || "").trim()).filter(Boolean).slice(0, 64)
        : [];

      const steps = Array.isArray(m.steps)
        ? m.steps
            .filter((st) => st && typeof st === "object" && String(st.title || "").trim())
            .slice(0, 64)
            .map((st) => ({
              title: String(st.title || "").trim().slice(0, 200),
              status: String(st.status || "done").trim().slice(0, 24),
            }))
        : [];

      const artifacts = Array.isArray(m.artifacts)
        ? m.artifacts
            .filter((a) => a && typeof a === "object" && typeof a.content === "string" && a.content.length > 0)
            .slice(0, 6)
            .map((a) => {
              const content =
                Buffer.byteLength(a.content, "utf8") > MAX_ARTIFACT_BYTES
                  ? a.content.slice(0, MAX_ARTIFACT_BYTES)
                  : a.content;
              return {
                name: String(a.name || "artifact.md").slice(0, 160),
                title: String(a.title || a.name || "artifact.md").slice(0, 160),
                size: Number(a.size || Buffer.byteLength(content, "utf8")),
                content,
              };
            })
        : [];

      const files = [];
      if (Array.isArray(m.files)) {
        for (const f of m.files) {
          if (!f || typeof f !== "object") continue;
          if (f.missing) {
            files.push({ name: String(f.name || "без имени").slice(0, 160), missing: true });
            continue;
          }
          const entry = f.token && mediaStore?.getForOwner ? mediaStore.getForOwner(f.token, ownerStr) : null;
          if (!entry || !entry.realPath || isBlockedSecretPath(entry.realPath)) continue;
          let rec = mediaByRealPath.get(entry.realPath);
          if (!rec) {
            let fileId = "";
            const reused = existingMediaByRealPath?.get(entry.realPath);
            if (reused && FILE_ID_RE.test(reused) && !usedFileIds.has(reused)) {
              fileId = reused;
            } else {
              do {
                fileId = crypto.randomBytes(6).toString("hex");
              } while (usedFileIds.has(fileId));
            }
            usedFileIds.add(fileId);
            rec = {
              fileId,
              realPath: entry.realPath,
              name: String(entry.name || "file").slice(0, 200),
              mime: String(entry.mime || "application/octet-stream").slice(0, 120),
              kind: String(entry.kind || "file").slice(0, 24),
              size: Number(entry.size || 0),
            };
            mediaByRealPath.set(entry.realPath, rec);
            mediaRows.push(rec);
          }
          files.push({
            id: rec.fileId,
            name: rec.name,
            mime: rec.mime,
            kind: rec.kind,
            size: rec.size,
            url: `/snapshots/${id}/media/${rec.fileId}`,
            downloadUrl: `/snapshots/${id}/media/${rec.fileId}?download=1`,
          });
        }
      }

      const originSafe =
        m.role === "user" && m.origin?.source === "agent"
          ? { source: "agent", ...(m.origin.role ? { role: String(m.origin.role) } : {}) }
          : null;

      return {
        ...(num > 0 ? { num } : {}),
        role: m.role === "user" || m.role === "assistant" || m.role === "system" ? m.role : "assistant",
        kind: String(m.kind || "chat"),
        text: String(m.text || ""),
        ...(m.model ? { model: String(m.model) } : {}),
        ...(m.status && m.status !== "complete" ? { status: String(m.status) } : {}),
        ...(tools.length ? { tools } : {}),
        ...(steps.length ? { steps } : {}),
        ...(artifacts.length ? { artifacts } : {}),
        ...(files.length ? { files } : {}),
        ...(originSafe ? { origin: originSafe } : {}),
        timestamp: Number(m.timestamp || 0),
        ...(m.editedAt ? { editedAt: Number(m.editedAt) } : {}),
      };
    });

    const createdAt = clock();
    const cleanTitle = String(sess.title || "диалог").trim().slice(0, 120) || "диалог";
    const payload = {
      id,
      title: cleanTitle,
      model: String(sess.model || "").trim(),
      engine: String(sess.engine || "").trim(),
      createdAt,
      messageCount: sanitizedMessages.length,
      messages: sanitizedMessages,
    };
    const payloadJson = JSON.stringify(payload);
    return { cleanTitle, payload, payloadJson, mediaRows, createdAt };
  }

  function create(owner, sessionKey, { agentId = "main" } = {}) {
    const ownerStr = String(owner || "");
    const sk = String(sessionKey || "").trim();
    if (!sk) fail(400, "не указан диалог");
    const sess = db.getSession(sk, ownerStr);
    if (!sess) fail(404, "диалог не найден");

    const countRow = rawDb
      .prepare("SELECT COUNT(*) AS n FROM chat_snapshots WHERE owner = ?")
      .get(ownerStr);
    if (Number(countRow?.n || 0) >= maxPerOwner) {
      fail(409, `достигнут лимит в ${maxPerOwner} снапшотов`);
    }

    let id = "";
    for (let attempt = 0; attempt < 8; attempt++) {
      const candidate = generateSnapshotId();
      const exists = rawDb.prepare("SELECT 1 FROM chat_snapshots WHERE id = ?").get(candidate);
      if (!exists) {
        id = candidate;
        break;
      }
    }
    if (!id) fail(500, "не удалось создать идентификатор снапшота");

    const { cleanTitle, payload, payloadJson, mediaRows, createdAt } = buildSnapshotData(ownerStr, sess, id, {
      agentId,
    });

    rawDb.exec("BEGIN IMMEDIATE");
    try {
      rawDb
        .prepare(
          `INSERT INTO chat_snapshots (
            id, session_key, owner, title, model, engine, message_count, payload_json, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          id,
          sess.key,
          ownerStr,
          cleanTitle,
          payload.model,
          payload.engine,
          payload.messageCount,
          payloadJson,
          createdAt
        );
      if (mediaRows.length) {
        const insMedia = rawDb.prepare(
          `INSERT INTO chat_snapshot_media (snapshot_id, file_id, real_path, name, mime, kind, size)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        );
        for (const rec of mediaRows) {
          insMedia.run(id, rec.fileId, rec.realPath, rec.name, rec.mime, rec.kind, rec.size);
        }
      }
      rawDb.exec("COMMIT");
    } catch (err) {
      rawDb.exec("ROLLBACK");
      throw err;
    }

    const row = rawDb
      .prepare(
        `SELECT id, session_key, title, model, engine, message_count, created_at
         FROM chat_snapshots WHERE id = ?`
      )
      .get(id);
    return { ok: true, snapshot: describe(row) };
  }

  function update(owner, id, { agentId = "main" } = {}) {
    const ownerStr = String(owner || "");
    const cleanId = String(id || "").trim();
    if (!isValidSnapshotId(cleanId)) fail(404, "снапшот не найден");
    const existing = rawDb
      .prepare("SELECT id, session_key FROM chat_snapshots WHERE id = ? AND owner = ?")
      .get(cleanId, ownerStr);
    if (!existing) fail(404, "снапшот не найден");
    const sess = db.getSession(existing.session_key, ownerStr);
    if (!sess) fail(404, "диалог не найден");

    const prevMediaRows = rawDb
      .prepare("SELECT file_id, real_path FROM chat_snapshot_media WHERE snapshot_id = ?")
      .all(cleanId);
    const existingMediaByRealPath = new Map();
    for (const r of prevMediaRows) {
      if (r.real_path && r.file_id && !existingMediaByRealPath.has(r.real_path)) {
        existingMediaByRealPath.set(r.real_path, r.file_id);
      }
    }

    const { cleanTitle, payload, payloadJson, mediaRows, createdAt } = buildSnapshotData(ownerStr, sess, cleanId, {
      agentId,
      existingMediaByRealPath,
    });

    rawDb.exec("BEGIN IMMEDIATE");
    try {
      const info = rawDb
        .prepare(
          `UPDATE chat_snapshots
           SET title = ?, model = ?, engine = ?, message_count = ?, payload_json = ?, created_at = ?
           WHERE id = ? AND owner = ?`
        )
        .run(
          cleanTitle,
          payload.model,
          payload.engine,
          payload.messageCount,
          payloadJson,
          createdAt,
          cleanId,
          ownerStr
        );
      if (!info?.changes) fail(404, "снапшот не найден");
      rawDb.prepare("DELETE FROM chat_snapshot_media WHERE snapshot_id = ?").run(cleanId);
      if (mediaRows.length) {
        const insMedia = rawDb.prepare(
          `INSERT INTO chat_snapshot_media (snapshot_id, file_id, real_path, name, mime, kind, size)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        );
        for (const rec of mediaRows) {
          insMedia.run(cleanId, rec.fileId, rec.realPath, rec.name, rec.mime, rec.kind, rec.size);
        }
      }
      rawDb.exec("COMMIT");
    } catch (err) {
      rawDb.exec("ROLLBACK");
      throw err;
    }

    const row = rawDb
      .prepare(
        `SELECT id, session_key, title, model, engine, message_count, created_at
         FROM chat_snapshots WHERE id = ?`
      )
      .get(cleanId);
    return { ok: true, snapshot: describe(row) };
  }

  function revoke(owner, id) {
    const ownerStr = String(owner || "");
    const cleanId = String(id || "").trim();
    if (!isValidSnapshotId(cleanId)) fail(404, "снапшот не найден");
    const existing = rawDb
      .prepare("SELECT session_key FROM chat_snapshots WHERE id = ? AND owner = ?")
      .get(cleanId, ownerStr);
    if (!existing) fail(404, "снапшот не найден");
    rawDb.prepare("DELETE FROM chat_snapshots WHERE id = ? AND owner = ?").run(cleanId, ownerStr);
    return { ok: true, deleted: true, id: cleanId, sessionKey: existing.session_key };
  }

  function getPublic(id) {
    if (!isValidSnapshotId(id)) return null;
    const row = rawDb
      .prepare("SELECT payload_json FROM chat_snapshots WHERE id = ?")
      .get(id);
    if (!row) return null;
    try {
      return JSON.parse(row.payload_json);
    } catch {
      return null;
    }
  }

  function loadForAgent(snapshotId) {
    const snap = getPublic(snapshotId);
    if (!snap) return null;
    const ref = `${currentOrigin()}/snapshots/${snap.id}`;
    const activeModel =
      String(snap.model || "snapshot").replace(/^(?:agy|codex|openai-codex|antigravity|claude|anthropic)\//i, "") || "snapshot";
    const chatSummary = {
      ref,
      snapshotId: snap.id,
      title: snap.title || "снапшот",
      activeModel,
      readOnly: true,
      isSnapshot: true,
      state: "snapshot_readonly",
      ...(snap.createdAt ? { createdAt: Number(snap.createdAt) } : {}),
    };
    const rawList = Array.isArray(snap.messages) ? snap.messages : [];
    const allMessages = [];
    let seqNum = 0;
    for (const m of rawList) {
      if (!m || m.kind === "context") continue;
      if (m.kind === "compaction" && m.role === "system") continue;
      const num = Number.isSafeInteger(m.num) && m.num > 0 ? m.num : ++seqNum;
      if (num > seqNum) seqNum = num;
      const txt = String(m.text || "").trim();
      const files =
        Array.isArray(m.files) && m.files.length
          ? m.files.map((f) => ({
              name: String(f.name || "file"),
              ...(f.kind ? { kind: String(f.kind) } : {}),
              ...(f.size ? { size: Number(f.size) } : {}),
              ...(f.missing ? { missing: true } : {}),
            }))
          : undefined;
      const artifacts =
        Array.isArray(m.artifacts) && m.artifacts.length
          ? m.artifacts.map((a) => ({
              name: String(a.name || "artifact.md"),
              ...(a.title ? { title: String(a.title) } : {}),
              ...(a.size ? { size: Number(a.size) } : {}),
            }))
          : undefined;
      allMessages.push({
        num,
        cursorVal: num,
        role: m.role,
        text: txt,
        chars: txt.length,
        ...(m.tools?.length ? { tools: m.tools } : {}),
        ...(files ? { files } : {}),
        ...(artifacts ? { artifacts } : {}),
        timestamp: Number(m.timestamp || 0),
      });
    }
    return { chatSummary, allMessages };
  }

  async function api(req, res, owner, { agentId = "main", pathname, urlObj, eventBus = null } = {}) {
    if (req.method === "GET" && pathname === "/app/api/snapshots") {
      const sessionKey = String(urlObj?.searchParams?.get("sessionKey") || "").trim();
      sendJson(res, 200, { ok: true, snapshots: list(owner, { sessionKey }) });
      return true;
    }
    if (req.method === "POST" && pathname === "/app/api/snapshots") {
      const body = await readJsonBody(req);
      const result = create(owner, body?.sessionKey, { agentId });
      eventBus?.broadcast(owner, "sessions", {
        action: "snapshots",
        sessionKey: result.snapshot.sessionKey,
      });
      sendJson(res, 200, result);
      return true;
    }
    if (req.method === "POST" && pathname === "/app/api/snapshots/update") {
      const body = await readJsonBody(req);
      const result = update(owner, body?.id, { agentId });
      eventBus?.broadcast(owner, "sessions", {
        action: "snapshots",
        sessionKey: result.snapshot.sessionKey,
      });
      sendJson(res, 200, result);
      return true;
    }
    if (req.method === "POST" && pathname === "/app/api/snapshots/revoke") {
      const body = await readJsonBody(req);
      const result = revoke(owner, body?.id);
      eventBus?.broadcast(owner, "sessions", {
        action: "snapshots",
        sessionKey: result.sessionKey,
      });
      sendJson(res, 200, result);
      return true;
    }
    sendJson(res, 404, { error: "Неизвестный маршрут снапшотов" });
    return true;
  }

  async function serve(req, res, pathname, urlObj) {
    if (!pathname.startsWith("/snapshots/")) return false;
    if (!["GET", "HEAD"].includes(req.method)) return false;

    const baseHeaders = {
      "Cache-Control": "private, no-store",
      "Referrer-Policy": "no-referrer",
      "X-Content-Type-Options": "nosniff",
      "X-Robots-Tag": "noindex, nofollow",
      "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=(), usb=()",
    };

    const pageMatch = /^\/snapshots\/([^/]+)\/?$/.exec(pathname);
    if (pageMatch) {
      const id = pageMatch[1];
      const snapshot = getPublic(id);
      if (!snapshot) {
        const html = renderNotFoundHtml(assetVersion);
        res.writeHead(404, {
          ...baseHeaders,
          "Cross-Origin-Opener-Policy": "same-origin",
          "Content-Type": "text/html; charset=utf-8",
          "Content-Security-Policy":
            "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'",
        });
        res.end(req.method === "HEAD" ? undefined : html);
        return true;
      }
      const html = renderSnapshotHtml({
        id,
        title: snapshot.title,
        description: makeOgDescription(snapshot),
        assetVersion,
      });
      res.writeHead(200, {
        ...baseHeaders,
        "Cross-Origin-Opener-Policy": "same-origin",
        "Content-Type": "text/html; charset=utf-8",
        "Content-Security-Policy":
          "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'",
      });
      res.end(req.method === "HEAD" ? undefined : html);
      return true;
    }

    const dataMatch = /^\/snapshots\/([a-z0-9]{16})\/data$/.exec(pathname);
    if (dataMatch) {
      const snapshot = getPublic(dataMatch[1]);
      if (!snapshot) {
        res.writeHead(404, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8" });
        res.end(req.method === "HEAD" ? undefined : JSON.stringify({ error: "снапшот не найден или отозван" }));
        return true;
      }
      res.writeHead(200, { ...baseHeaders, "Content-Type": "application/json; charset=utf-8" });
      res.end(req.method === "HEAD" ? undefined : JSON.stringify({ ok: true, snapshot }));
      return true;
    }

    const mediaMatch = /^\/snapshots\/([a-z0-9]{16})\/media\/([a-z0-9_-]{1,32})$/i.exec(pathname);
    if (mediaMatch) {
      const [, id, fileId] = mediaMatch;
      if (!FILE_ID_RE.test(fileId)) {
        res.writeHead(404, baseHeaders).end();
        return true;
      }
      const entry = rawDb
        .prepare(
          `SELECT real_path, name, mime, kind, size
           FROM chat_snapshot_media
           WHERE snapshot_id = ? AND file_id = ?`
        )
        .get(id, fileId);
      if (!entry || isBlockedSecretPath(entry.real_path)) {
        res.writeHead(404, baseHeaders).end();
        return true;
      }
      let stat;
      try {
        stat = await fsp.stat(entry.real_path);
        if (!stat.isFile()) throw new Error("not a file");
      } catch {
        res.writeHead(404, baseHeaders).end();
        return true;
      }
      const mime = String(entry.mime || "application/octet-stream");
      const isSvg = /^image\/svg\+xml/i.test(mime);
      const inlineAllowed =
        !isSvg && (entry.kind === "image" || entry.kind === "video" || entry.kind === "audio");
      const forceDownload = urlObj?.searchParams?.get("download") === "1" || !inlineAllowed;
      const safeAscii = String(entry.name || "file").replace(/[^\x20-\x7e]/g, "_").replace(/["\\]/g, "_");
      const encodedName = encodeURIComponent(String(entry.name || "file"));
      const disposition = `${forceDownload ? "attachment" : "inline"}; filename="${safeAscii}"; filename*=UTF-8''${encodedName}`;

      const rangeHeader = !forceDownload && req.method === "GET" ? String(req.headers.range || "") : "";
      const mRange = rangeHeader.match(/^bytes=(\d*)-(\d*)$/);
      if (mRange && stat.size > 0) {
        let start = mRange[1] ? Number(mRange[1]) : 0;
        let end = mRange[2] ? Number(mRange[2]) : stat.size - 1;
        if (!mRange[1] && mRange[2]) {
          start = Math.max(0, stat.size - Number(mRange[2]));
          end = stat.size - 1;
        }
        if (start >= stat.size || start > end) {
          res.writeHead(416, { ...baseHeaders, "Content-Range": `bytes */${stat.size}` }).end();
          return true;
        }
        end = Math.min(stat.size - 1, end);
        res.writeHead(206, {
          ...baseHeaders,
          "Content-Type": mime,
          "Content-Range": `bytes ${start}-${end}/${stat.size}`,
          "Accept-Ranges": "bytes",
          "Content-Length": String(end - start + 1),
          "Content-Disposition": disposition,
        });
        const stream = fs.createReadStream(entry.real_path, { start, end });
        stream.on("error", () => {
          try {
            res.destroy();
          } catch {}
        });
        stream.pipe(res);
        return true;
      }

      res.writeHead(200, {
        ...baseHeaders,
        "Content-Type": mime,
        "Content-Length": String(stat.size),
        "Accept-Ranges": "bytes",
        "Content-Disposition": disposition,
      });
      if (req.method === "HEAD") {
        res.end();
        return true;
      }
      const stream = fs.createReadStream(entry.real_path);
      stream.on("error", () => {
        try {
          res.destroy();
        } catch {}
      });
      stream.pipe(res);
      return true;
    }

    res.writeHead(404, {
      ...baseHeaders,
      "Cross-Origin-Opener-Policy": "same-origin",
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; media-src 'self' blob:; connect-src 'self'",
    });
    res.end(req.method === "HEAD" ? undefined : renderNotFoundHtml(assetVersion));
    return true;
  }

  return {
    create,
    update,
    list,
    revoke,
    getPublic,
    parseRef: (rawRef) => parseSnapshotRef(rawRef, origin),
    loadForAgent,
    countBySessionForOwner,
    countForSession,
    api,
    serve,
  };
}
