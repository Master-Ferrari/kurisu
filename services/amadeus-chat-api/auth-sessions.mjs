import crypto from "node:crypto";
import { isValidOwner } from "./user-scope.mjs";

const APP_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const ADMIN_SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const PAGE_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const DESKTOP_SESSION_TTL_MS = 180 * 24 * 60 * 60 * 1000;
const TOUCH_INTERVAL_MS = 5 * 60 * 1000;
const VALID_SCOPES = new Set(["app", "admin", "page", "desktop"]);

export function describeSessionLabel(userAgent = "", scope = "app") {
  const ua = String(userAgent || "").toLowerCase();
  if (scope === "desktop" || ua.includes("amadeus/2.0")) {
    if (ua.includes("macintosh") || ua.includes("darwin") || ua.includes("mac os")) return "desktop · macos";
    if (ua.includes("linux")) return "desktop · linux";
    return "desktop";
  }
  if (ua.includes("amadeusandroid") || ua.includes("android")) return "android";
  if (ua.includes("amadeusios") || ua.includes("iphone") || ua.includes("ipad")) return "ios";
  if (scope === "admin") return "панель управления";
  if (scope === "page") return "amadeus pages";
  if (ua.includes("edg/")) return "web · edge";
  if (ua.includes("firefox/")) return "web · firefox";
  if (ua.includes("chrome/") || ua.includes("crios/")) return "web · chrome";
  if (ua.includes("safari/")) return "web · safari";
  return "web";
}

function maskIpHint(rawIp) {
  const ip = String(rawIp || "").trim().toLowerCase();
  if (!ip || ip === "unknown") return "";
  if (ip === "127.0.0.1" || ip === "::1") return "local";
  const v4 = /^(\d{1,3}\.\d{1,3}\.\d{1,3})\.\d{1,3}$/.exec(ip);
  if (v4) return `${v4[1]}.*`;
  if (ip.includes(":")) {
    const parts = ip.split(":").filter(Boolean).slice(0, 3);
    return parts.length ? `${parts.join(":")}::*` : "";
  }
  return "";
}

function defaultTtlForScope(scope) {
  if (scope === "admin") return ADMIN_SESSION_TTL_MS;
  if (scope === "page") return PAGE_SESSION_TTL_MS;
  if (scope === "desktop") return DESKTOP_SESSION_TTL_MS;
  return APP_SESSION_TTL_MS;
}

export function createAuthSessionStore({ rawDb, clock = Date.now } = {}) {
  if (!rawDb) throw new Error("rawDb is required for createAuthSessionStore");

  rawDb.exec(`
    CREATE TABLE IF NOT EXISTS auth_sessions (
      slot_num INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL UNIQUE,
      user_id TEXT NOT NULL,
      scope TEXT NOT NULL CHECK (scope IN ('app', 'admin', 'page', 'desktop')),
      method TEXT NOT NULL DEFAULT '',
      label TEXT NOT NULL DEFAULT '',
      ip_hint TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_auth_sessions_user
      ON auth_sessions(user_id, created_at DESC);

    CREATE TABLE IF NOT EXISTS auth_revocations (
      user_id TEXT PRIMARY KEY,
      min_issued_at INTEGER NOT NULL DEFAULT 0,
      updated_at INTEGER NOT NULL
    ) STRICT;
  `);

  const insertSessionStmt = rawDb.prepare(`
    INSERT INTO auth_sessions (session_id, user_id, scope, method, label, ip_hint, created_at, last_seen_at, expires_at, revoked_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL)
    RETURNING slot_num
  `);
  const touchSessionStmt = rawDb.prepare(`
    UPDATE auth_sessions SET last_seen_at = ? WHERE session_id = ? AND revoked_at IS NULL
  `);
  const revokeOneStmt = rawDb.prepare(`
    UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND session_id = ? AND revoked_at IS NULL
  `);
  const revokeBySlotStmt = rawDb.prepare(`
    UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND slot_num = ? AND revoked_at IS NULL
  `);
  const revokeAllStmt = rawDb.prepare(`
    UPDATE auth_sessions SET revoked_at = ?
    WHERE user_id = ? AND revoked_at IS NULL AND (? = '' OR session_id <> ?)
  `);
  const upsertMinIssuedStmt = rawDb.prepare(`
    INSERT INTO auth_revocations (user_id, min_issued_at, updated_at)
    VALUES (?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET
      min_issued_at = MAX(auth_revocations.min_issued_at, excluded.min_issued_at),
      updated_at = excluded.updated_at
  `);
  const pruneExpiredStmt = rawDb.prepare(`
    DELETE FROM auth_sessions WHERE expires_at < ? OR (revoked_at IS NOT NULL AND revoked_at < ?)
  `);

  /** @type {Map<string, object>} */
  const sessionsById = new Map();
  /** @type {Map<number, object>} */
  const sessionsBySlot = new Map();
  /** @type {Map<string, number>} */
  const minIssuedByUser = new Map();

  function reloadCache() {
    sessionsById.clear();
    sessionsBySlot.clear();
    minIssuedByUser.clear();
    for (const row of rawDb.prepare("SELECT user_id, min_issued_at FROM auth_revocations").all()) {
      minIssuedByUser.set(String(row.user_id), Number(row.min_issued_at || 0));
    }
    const cutoff = clock() - 30 * 24 * 60 * 60 * 1000;
    for (const row of rawDb.prepare("SELECT * FROM auth_sessions WHERE expires_at >= ?").all(cutoff)) {
      const rec = {
        slotNum: Number(row.slot_num),
        sessionId: String(row.session_id),
        userId: String(row.user_id),
        scope: String(row.scope),
        method: String(row.method || ""),
        label: String(row.label || ""),
        ipHint: String(row.ip_hint || ""),
        createdAt: Number(row.created_at),
        lastSeenAt: Number(row.last_seen_at),
        expiresAt: Number(row.expires_at),
        revokedAt: row.revoked_at === null ? null : Number(row.revoked_at),
      };
      sessionsById.set(rec.sessionId, rec);
      sessionsBySlot.set(rec.slotNum, rec);
    }
  }

  reloadCache();

  function pruneOld() {
    const now = clock();
    const cutoff = now - 30 * 24 * 60 * 60 * 1000;
    try {
      pruneExpiredStmt.run(cutoff, cutoff);
    } catch {}
    for (const [sid, rec] of sessionsById) {
      if (rec.expiresAt < cutoff || (rec.revokedAt !== null && rec.revokedAt < cutoff)) {
        sessionsById.delete(sid);
        sessionsBySlot.delete(rec.slotNum);
      }
    }
  }

  function createSession({
    userId,
    scope = "app",
    method = "",
    label = "",
    userAgent = "",
    ip = "",
    ttlMs = null,
  }) {
    const uid = String(userId || "").trim();
    if (!isValidOwner(uid)) {
      throw Object.assign(new Error("Invalid session owner"), { status: 400 });
    }
    const sc = VALID_SCOPES.has(scope) ? scope : "app";
    const now = clock();
    const effectiveTtl =
      Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 1000 ? Math.round(Number(ttlMs)) : defaultTtlForScope(sc);
    const sessionId = "s_" + crypto.randomBytes(16).toString("hex");
    const cleanLabel = String(label || describeSessionLabel(userAgent, sc)).trim().slice(0, 64);
    const cleanMethod = String(method || "").trim().slice(0, 24);
    const ipHint = maskIpHint(ip);
    const expiresAt = now + effectiveTtl;
    const inserted = insertSessionStmt.get(
      sessionId,
      uid,
      sc,
      cleanMethod,
      cleanLabel,
      ipHint,
      now,
      now,
      expiresAt
    );
    const slotNum = Number(inserted.slot_num);
    const rec = {
      slotNum,
      sessionId,
      userId: uid,
      scope: sc,
      method: cleanMethod,
      label: cleanLabel,
      ipHint,
      createdAt: now,
      lastSeenAt: now,
      expiresAt,
      revokedAt: null,
    };
    sessionsById.set(sessionId, rec);
    sessionsBySlot.set(slotNum, rec);
    if (sessionsById.size % 128 === 0) pruneOld();
    return { ...rec };
  }

  function scopeMatches(recordScope, requestedScope) {
    if (!requestedScope) return true;
    if (requestedScope === "app") return recordScope === "app" || recordScope === "desktop";
    if (requestedScope === "admin") return recordScope === "admin" || recordScope === "app" || recordScope === "desktop";
    if (requestedScope === "page") return recordScope === "page";
    if (requestedScope === "desktop") return recordScope === "desktop" || recordScope === "app";
    return recordScope === requestedScope;
  }

  function maybeTouch(rec, now) {
    if (now - rec.lastSeenAt < TOUCH_INTERVAL_MS) return;
    rec.lastSeenAt = now;
    try {
      touchSessionStmt.run(now, rec.sessionId);
    } catch {}
  }

  function validateSession({ userId, sessionId = "", issuedAtMs = 0, scope = "" }) {
    const uid = String(userId || "").trim();
    if (!isValidOwner(uid)) return false;
    const minIssued = minIssuedByUser.get(uid) || 0;
    const sid = String(sessionId || "").trim();

    // Legacy v1 stateless cookies (sessionId === "" or "0") remain valid until the user revokes all sessions
    if (!sid || sid === "0") {
      if (minIssued <= 0) return true;
      return Number.isFinite(Number(issuedAtMs)) && Number(issuedAtMs) > 0 && Number(issuedAtMs) >= minIssued;
    }

    const rec = sessionsById.get(sid);
    if (!rec) return false;
    const now = clock();
    if (rec.userId !== uid) return false;
    if (rec.revokedAt !== null) return false;
    if (rec.expiresAt <= now) return false;
    if (minIssued > 0 && rec.createdAt < minIssued) return false;
    if (!scopeMatches(rec.scope, scope)) return false;
    maybeTouch(rec, now);
    return true;
  }

  function validateInviteSlot({ userId, slotNum }) {
    const uid = String(userId || "").trim();
    if (!isValidOwner(uid)) return false;
    const minIssued = minIssuedByUser.get(uid) || 0;
    const slot = Number(slotNum);
    if (!Number.isInteger(slot) || slot < 0) return false;
    if (slot === 0) {
      return minIssued <= 0;
    }
    const rec = sessionsBySlot.get(slot);
    if (!rec) return false;
    const now = clock();
    if (rec.userId !== uid) return false;
    if (rec.revokedAt !== null) return false;
    if (rec.expiresAt <= now) return false;
    if (minIssued > 0 && rec.createdAt < minIssued) return false;
    maybeTouch(rec, now);
    return true;
  }

  function getSessionBySlot(userId, slotNum) {
    const uid = String(userId || "").trim();
    const slot = Number(slotNum);
    if (!validateInviteSlot({ userId: uid, slotNum: slot }) || slot === 0) return null;
    const rec = sessionsBySlot.get(slot);
    return rec ? { ...rec } : null;
  }

  function listUserSessions(userId, currentSessionId = "") {
    const uid = String(userId || "").trim();
    const now = clock();
    const minIssued = minIssuedByUser.get(uid) || 0;
    const out = [];
    for (const rec of sessionsById.values()) {
      if (rec.userId !== uid) continue;
      if (rec.revokedAt !== null || rec.expiresAt <= now) continue;
      if (minIssued > 0 && rec.createdAt < minIssued) continue;
      out.push({
        sessionId: rec.sessionId,
        slotNum: rec.slotNum,
        scope: rec.scope,
        method: rec.method,
        label: rec.label || rec.scope,
        ipHint: rec.ipHint,
        createdAt: rec.createdAt,
        lastSeenAt: rec.lastSeenAt,
        expiresAt: rec.expiresAt,
        current: Boolean(currentSessionId && rec.sessionId === currentSessionId),
      });
    }
    out.sort((a, b) => Number(b.current) - Number(a.current) || b.lastSeenAt - a.lastSeenAt);
    return out;
  }

  function revokeSession(userId, sessionId) {
    const uid = String(userId || "").trim();
    const sid = String(sessionId || "").trim();
    if (!isValidOwner(uid) || !sid) return false;
    const now = clock();
    const res = revokeOneStmt.run(now, uid, sid);
    const rec = sessionsById.get(sid);
    if (rec && rec.userId === uid && rec.revokedAt === null) {
      rec.revokedAt = now;
    }
    return Number(res?.changes || 0) > 0;
  }

  function revokeBySlot(userId, slotNum) {
    const uid = String(userId || "").trim();
    const slot = Number(slotNum);
    if (!isValidOwner(uid) || !Number.isInteger(slot) || slot < 1) return false;
    const now = clock();
    const res = revokeBySlotStmt.run(now, uid, slot);
    const rec = sessionsBySlot.get(slot);
    if (rec && rec.userId === uid && rec.revokedAt === null) {
      rec.revokedAt = now;
    }
    return Number(res?.changes || 0) > 0;
  }

  function revokeAllUserSessions(userId, { exceptSessionId = "" } = {}) {
    const uid = String(userId || "").trim();
    if (!isValidOwner(uid)) return { revokedCount: 0, minIssuedAt: 0 };
    const now = clock();
    const keepSid = String(exceptSessionId || "").trim();
    const keepRec = keepSid ? sessionsById.get(keepSid) : null;
    const res = revokeAllStmt.run(now, uid, keepSid, keepSid);
    for (const rec of sessionsById.values()) {
      if (rec.userId === uid && rec.sessionId !== keepSid && rec.revokedAt === null) {
        rec.revokedAt = now;
      }
    }
    // Also bump min_issued_at to invalidate any pre-existing legacy v1 cookies/invites!
    // If exceptSessionId is kept, ensure keepRec.createdAt is >= minIssuedAt by refreshing its createdAt/minIssuedAt safely.
    const minTs = now + 1;
    upsertMinIssuedStmt.run(uid, minTs, now);
    minIssuedByUser.set(uid, Math.max(minIssuedByUser.get(uid) || 0, minTs));
    if (keepRec && keepRec.userId === uid && keepRec.revokedAt === null) {
      keepRec.createdAt = minTs;
      keepRec.lastSeenAt = minTs;
      rawDb
        .prepare("UPDATE auth_sessions SET created_at = ?, last_seen_at = ? WHERE session_id = ?")
        .run(minTs, minTs, keepSid);
    }
    return {
      revokedCount: Number(res?.changes || 0),
      minIssuedAt: minIssuedByUser.get(uid) || minTs,
    };
  }

  function getRevocationSnapshot() {
    const now = clock();
    const minIssued = {};
    for (const [uid, ts] of minIssuedByUser) {
      if (ts > 0) minIssued[uid] = ts;
    }
    const revokedSids = [];
    const revokedSlots = [];
    for (const rec of sessionsById.values()) {
      if (rec.revokedAt !== null && rec.expiresAt > now) {
        revokedSids.push(rec.sessionId);
        revokedSlots.push(rec.slotNum);
      }
    }
    return { minIssued, revokedSids, revokedSlots };
  }

  return {
    createSession,
    validateSession,
    validateInviteSlot,
    getSessionBySlot,
    listUserSessions,
    revokeSession,
    revokeBySlot,
    revokeAllUserSessions,
    getRevocationSnapshot,
  };
}
