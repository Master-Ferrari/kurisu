import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { formatLoginCode, generateRandomCodeKey, hashLoginCodeKey, normalizeLoginCode } from "./login-codes.mjs";
import {
  buildOtpAuthUri,
  decryptTotpSecret,
  encryptTotpSecret,
  generateRecoveryCodes,
  generateTotpSecret,
  verifyRecoveryCode,
  verifyTotpCode,
} from "./totp.mjs";
import { isValidOwner } from "./user-scope.mjs";

export const HANDLE_RE = /^[a-zA-Z0-9_]{3,32}$/;
export const INVITE_TOKEN_RE = /^inv_[A-Za-z0-9_-]{43}$/;

const RESERVED_HANDLES = new Set([
  "app",
  "admin",
  "internal",
  "api",
  "auth",
  "health",
  "device",
  "enroll",
  "assets",
  "web-assets",
  "snapshots",
  "dist",
  "downloads",
  "static",
  "help",
  "cdn-cgi",
  "console",
  "plugins",
  "_page-api",
  "_page-sdk",
  "_page-frame",
  "_page-assets",
  "kurisu",
  "system",
  "root",
  "anon",
  "anonymous",
  "null",
  "undefined",
]);

const DEFAULT_INVITE_TTL_MS = 24 * 60 * 60 * 1000;
const CHALLENGE_TTL_MS = 10 * 60 * 1000;
const MAX_CHALLENGE_ATTEMPTS = 5;
const MAX_TOTP_ATTEMPTS = 5;
const TOTP_LOCKOUT_MS = 5 * 60 * 1000;
const SIMPLE_EMAIL_RE = /^[^\s@<>,"'\\\x00-\x1f\x7f]{1,64}@[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/i;

function errWithStatus(status, message, extra = {}) {
  return Object.assign(new Error(message), { status, ...extra });
}

function atomicSecretFile(filePath, generateFn) {
  if (!filePath) return generateFn();
  if (fs.existsSync(filePath)) {
    const existing = fs.readFileSync(filePath, "utf8").trim();
    if (existing) return existing;
  }
  const val = generateFn();
  fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, val + "\n", { mode: 0o600 });
  fs.renameSync(tmp, filePath);
  return val;
}

function hashInviteToken(token) {
  return crypto.createHash("sha256").update(`amadeus-user-invite-v1:${token}`).digest("hex");
}

function constantTimeHexEqual(a, b) {
  if (typeof a !== "string" || typeof b !== "string" || a.length !== 64 || b.length !== 64) return false;
  return crypto.timingSafeEqual(Buffer.from(a, "hex"), Buffer.from(b, "hex"));
}

export function cleanHandleInput(raw) {
  return String(raw || "").trim().replace(/^@+/, "");
}

export function parseHandleSyntax(raw) {
  const clean = cleanHandleInput(raw);
  if (!clean || !HANDLE_RE.test(clean)) {
    return {
      ok: false,
      error: "введи ник (3–32 символа: латиница, цифры или _)",
    };
  }
  if (/^\d+$/.test(clean)) {
    return {
      ok: false,
      error: "ник не может состоять только из цифр",
    };
  }
  const norm = clean.toLowerCase();
  if (RESERVED_HANDLES.has(norm) || norm.startsWith("_page")) {
    return {
      ok: false,
      error: "этот ник зарезервирован системой",
    };
  }
  return { ok: true, handle: clean, handleNorm: norm };
}

export function maskEmailForDisplay(email) {
  const clean = String(email || "").trim().toLowerCase();
  const at = clean.indexOf("@");
  if (at <= 0) return "";
  const local = clean.slice(0, at);
  const domain = clean.slice(at + 1);
  if (local.length <= 2) return `${local[0] || "*"}***@${domain}`;
  return `${local.slice(0, 2)}***@${domain}`;
}

export function normalizeAccountEmail(raw) {
  const s = String(raw || "").trim().toLowerCase();
  if (!s || s.length > 254 || !SIMPLE_EMAIL_RE.test(s)) return "";
  return s;
}

export function createAuthAccountsStore({
  rawDb,
  stateDir = null,
  coreIdPath = null,
  totpKeyPath = null,
  clock = Date.now,
} = {}) {
  if (!rawDb) throw new Error("rawDb is required for createAuthAccountsStore");

  const resolvedCoreIdPath =
    coreIdPath || (stateDir ? path.join(stateDir, "core_id") : null);
  const resolvedTotpKeyPath =
    totpKeyPath || (stateDir ? path.join(stateDir, "totp_master_key") : null);

  const coreId = atomicSecretFile(
    resolvedCoreIdPath,
    () => "core_" + crypto.randomBytes(16).toString("hex")
  );
  const totpMasterKey = atomicSecretFile(
    resolvedTotpKeyPath,
    () => crypto.randomBytes(32).toString("hex")
  );

  rawDb.exec(`
    CREATE TABLE IF NOT EXISTS auth_users (
      user_id TEXT PRIMARY KEY,
      handle TEXT NOT NULL DEFAULT '',
      handle_norm TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE UNIQUE INDEX IF NOT EXISTS idx_auth_users_handle_norm
      ON auth_users(handle_norm)
      WHERE handle_norm <> '';

    CREATE TABLE IF NOT EXISTS auth_identities (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('telegram', 'email')),
      value_norm TEXT NOT NULL,
      display_value TEXT NOT NULL DEFAULT '',
      verified_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      UNIQUE(kind, value_norm),
      UNIQUE(user_id, kind)
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_auth_identities_user
      ON auth_identities(user_id);

    CREATE TABLE IF NOT EXISTS auth_totp (
      user_id TEXT PRIMARY KEY,
      secret_enc TEXT NOT NULL DEFAULT '',
      pending_secret_enc TEXT NOT NULL DEFAULT '',
      confirmed_at INTEGER,
      last_used_step INTEGER,
      failed_attempts INTEGER NOT NULL DEFAULT 0,
      locked_until INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    ) STRICT;

    CREATE TABLE IF NOT EXISTS auth_recovery_codes (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      user_id TEXT NOT NULL,
      code_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      used_at INTEGER
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_auth_recovery_user
      ON auth_recovery_codes(user_id);

    CREATE TABLE IF NOT EXISTS auth_invites (
      invite_id TEXT PRIMARY KEY,
      token_hash TEXT NOT NULL UNIQUE,
      preset_json TEXT NOT NULL DEFAULT '{}',
      created_by TEXT NOT NULL DEFAULT 'system',
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      redeemed_by TEXT,
      redeemed_at INTEGER,
      revoked_at INTEGER,
      pending_state_json TEXT NOT NULL DEFAULT '{}'
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_auth_invites_created
      ON auth_invites(created_at DESC);

    CREATE TABLE IF NOT EXISTS auth_challenges (
      challenge_id TEXT PRIMARY KEY,
      purpose TEXT NOT NULL CHECK (purpose IN ('login', 'invite', 'bind')),
      method TEXT NOT NULL CHECK (method IN ('email', 'telegram')),
      target_norm TEXT NOT NULL,
      user_id TEXT NOT NULL DEFAULT '',
      invite_id TEXT NOT NULL DEFAULT '',
      handle_draft TEXT NOT NULL DEFAULT '',
      code_hash TEXT NOT NULL,
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      consumed_at INTEGER
    ) STRICT;

    CREATE INDEX IF NOT EXISTS idx_auth_challenges_expires
      ON auth_challenges(expires_at);
  `);

  function ensureUserRow(userId, { preferredHandle = "" } = {}) {
    const uid = String(userId || "").trim();
    if (!isValidOwner(uid)) throw errWithStatus(400, "некорректный идентификатор пользователя");
    const existing = rawDb.prepare("SELECT * FROM auth_users WHERE user_id = ?").get(uid);
    const now = clock();
    if (!existing) {
      let handle = "";
      let handleNorm = "";
      if (preferredHandle) {
        const parsed = parseHandleSyntax(preferredHandle);
        if (parsed.ok && !findUserIdByHandle(parsed.handleNorm)) {
          handle = parsed.handle;
          handleNorm = parsed.handleNorm;
        }
      }
      rawDb
        .prepare(
          "INSERT INTO auth_users (user_id, handle, handle_norm, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
        )
        .run(uid, handle, handleNorm, now, now);
      return { userId: uid, handle, handleNorm };
    }
    if (!existing.handle && preferredHandle) {
      const parsed = parseHandleSyntax(preferredHandle);
      if (parsed.ok && !findUserIdByHandle(parsed.handleNorm)) {
        rawDb
          .prepare("UPDATE auth_users SET handle = ?, handle_norm = ?, updated_at = ? WHERE user_id = ?")
          .run(parsed.handle, parsed.handleNorm, now, uid);
        return { userId: uid, handle: parsed.handle, handleNorm: parsed.handleNorm };
      }
    }
    return {
      userId: uid,
      handle: String(existing.handle || ""),
      handleNorm: String(existing.handle_norm || ""),
    };
  }

  function findUserIdByHandle(rawHandle) {
    const norm = cleanHandleInput(rawHandle).toLowerCase();
    if (!norm) return null;
    const row = rawDb.prepare("SELECT user_id FROM auth_users WHERE handle_norm = ?").get(norm);
    return row?.user_id ? String(row.user_id) : null;
  }

  function getHandle(userId) {
    const uid = String(userId || "").trim();
    if (!isValidOwner(uid)) return "";
    const row = rawDb.prepare("SELECT handle FROM auth_users WHERE user_id = ?").get(uid);
    return row?.handle ? String(row.handle) : "";
  }

  function validateHandleAvailable(rawHandle, { excludeUserId = "" } = {}) {
    const parsed = parseHandleSyntax(rawHandle);
    if (!parsed.ok) throw errWithStatus(400, parsed.error);
    const owner = findUserIdByHandle(parsed.handleNorm);
    if (owner && owner !== String(excludeUserId || "")) {
      throw errWithStatus(409, `ник @${parsed.handle} уже занят`);
    }
    return parsed;
  }

  function setHandle(userId, rawHandle) {
    const uid = String(userId || "").trim();
    if (!isValidOwner(uid)) throw errWithStatus(400, "некорректный идентификатор пользователя");
    const parsed = validateHandleAvailable(rawHandle, { excludeUserId: uid });
    ensureUserRow(uid);
    const now = clock();
    rawDb
      .prepare("UPDATE auth_users SET handle = ?, handle_norm = ?, updated_at = ? WHERE user_id = ?")
      .run(parsed.handle, parsed.handleNorm, now, uid);
    return { userId: uid, handle: parsed.handle, atHandle: `@${parsed.handle}` };
  }

  function generateAmadeusUserId(existingIdsSet = null) {
    // 16-digit positive integer in [10^15, 8.999... * 10^15] <= Number.MAX_SAFE_INTEGER (9_007_199_254_740_991).
    // Split into two CSPRNG draws so each span stays well within Node's 48-bit crypto.randomInt limit.
    for (let guard = 0; guard < 64; guard++) {
      const hi = crypto.randomInt(1_000_000, 9_000_000);
      const lo = crypto.randomInt(0, 1_000_000_000);
      const candidate = String(hi * 1_000_000_000 + lo);
      if (existingIdsSet && existingIdsSet.has(candidate)) continue;
      const inUsers = rawDb.prepare("SELECT 1 FROM auth_users WHERE user_id = ?").get(candidate);
      const inTg = rawDb
        .prepare("SELECT 1 FROM auth_identities WHERE kind = 'telegram' AND value_norm = ?")
        .get(candidate);
      if (!inUsers && !inTg) return candidate;
    }
    throw errWithStatus(500, "не удалось сгенерировать идентификатор пользователя");
  }

  function syncLegacyTelegramUsers({ allowList = [], getSavedUsername = () => "" } = {}) {
    const now = clock();
    for (const rawId of allowList) {
      const uid = String(rawId || "").trim();
      if (!isValidOwner(uid)) continue;
      const savedUsername = String(getSavedUsername(uid) || "").trim();
      ensureUserRow(uid, { preferredHandle: savedUsername });
      // Legacy accounts whose ID is a real Telegram ID (< 10^13) and have no other auth methods yet
      if (uid.length <= 13) {
        const hasAnyIdentity = rawDb
          .prepare("SELECT 1 FROM auth_identities WHERE user_id = ? LIMIT 1")
          .get(uid);
        const hasTotp = rawDb
          .prepare("SELECT 1 FROM auth_totp WHERE user_id = ? AND confirmed_at IS NOT NULL")
          .get(uid);
        const tgTaken = rawDb
          .prepare("SELECT user_id FROM auth_identities WHERE kind = 'telegram' AND value_norm = ?")
          .get(uid);
        if (!hasAnyIdentity && !hasTotp && !tgTaken) {
          const disp = savedUsername ? (savedUsername.startsWith("@") ? savedUsername : `@${savedUsername}`) : "";
          rawDb
            .prepare(
              `INSERT OR IGNORE INTO auth_identities (user_id, kind, value_norm, display_value, verified_at, created_at)
               VALUES (?, 'telegram', ?, ?, ?, ?)`
            )
            .run(uid, uid, disp, now, now);
        }
      }
    }
  }

  function findUserIdByTelegramId(rawTgId) {
    const tgId = String(rawTgId || "").trim();
    if (!/^[1-9]\d{4,14}$/.test(tgId)) return null;
    const row = rawDb
      .prepare("SELECT user_id FROM auth_identities WHERE kind = 'telegram' AND value_norm = ?")
      .get(tgId);
    if (row?.user_id) return String(row.user_id);
    return null;
  }

  function getTelegramIdForUser(userId) {
    const uid = String(userId || "").trim();
    if (!isValidOwner(uid)) return "";
    const row = rawDb
      .prepare("SELECT value_norm FROM auth_identities WHERE user_id = ? AND kind = 'telegram'")
      .get(uid);
    if (row?.value_norm) return String(row.value_norm);
    // Fallback for unmigrated legacy Telegram IDs (< 10^13) only if user has no non-TG methods yet
    if (uid.length <= 13) {
      const hasTotp = rawDb
        .prepare("SELECT 1 FROM auth_totp WHERE user_id = ? AND confirmed_at IS NOT NULL")
        .get(uid);
      const hasEmail = rawDb
        .prepare("SELECT 1 FROM auth_identities WHERE user_id = ? AND kind = 'email'")
        .get(uid);
      if (!hasTotp && !hasEmail) return uid;
    }
    return "";
  }

  function findUserIdByEmail(rawEmail) {
    const norm = normalizeAccountEmail(rawEmail);
    if (!norm) return null;
    const row = rawDb
      .prepare("SELECT user_id FROM auth_identities WHERE kind = 'email' AND value_norm = ?")
      .get(norm);
    return row?.user_id ? String(row.user_id) : null;
  }

  function getEmailForUser(userId) {
    const uid = String(userId || "").trim();
    if (!isValidOwner(uid)) return "";
    const row = rawDb
      .prepare("SELECT value_norm FROM auth_identities WHERE user_id = ? AND kind = 'email'")
      .get(uid);
    return row?.value_norm ? String(row.value_norm) : "";
  }

  function linkTelegram(userId, rawTgId, { tgUsername = "" } = {}) {
    const uid = String(userId || "").trim();
    const tgId = String(rawTgId || "").trim();
    if (!isValidOwner(uid) || !/^[1-9]\d{4,14}$/.test(tgId)) {
      throw errWithStatus(400, "некорректный идентификатор Telegram");
    }
    const existingOwner = findUserIdByTelegramId(tgId);
    if (existingOwner && existingOwner !== uid) {
      throw errWithStatus(409, "этот аккаунт Telegram уже привязан к другому пользователю");
    }
    ensureUserRow(uid, { preferredHandle: tgUsername });
    const now = clock();
    const disp = tgUsername ? `@${String(tgUsername).trim().replace(/^@+/, "")}` : "";
    rawDb
      .prepare(
        `INSERT INTO auth_identities (user_id, kind, value_norm, display_value, verified_at, created_at)
         VALUES (?, 'telegram', ?, ?, ?, ?)
         ON CONFLICT(user_id, kind) DO UPDATE SET
           value_norm = excluded.value_norm,
           display_value = CASE WHEN excluded.display_value <> '' THEN excluded.display_value ELSE auth_identities.display_value END,
           verified_at = excluded.verified_at`
      )
      .run(uid, tgId, disp, now, now);
    return { userId: uid, telegramId: tgId };
  }

  function linkEmail(userId, rawEmail) {
    const uid = String(userId || "").trim();
    const emailNorm = normalizeAccountEmail(rawEmail);
    if (!isValidOwner(uid) || !emailNorm) {
      throw errWithStatus(400, "некорректный адрес почты");
    }
    const existingOwner = findUserIdByEmail(emailNorm);
    if (existingOwner && existingOwner !== uid) {
      throw errWithStatus(409, "эта почта уже привязана к другому пользователю");
    }
    ensureUserRow(uid);
    const now = clock();
    rawDb
      .prepare(
        `INSERT INTO auth_identities (user_id, kind, value_norm, display_value, verified_at, created_at)
         VALUES (?, 'email', ?, ?, ?, ?)
         ON CONFLICT(user_id, kind) DO UPDATE SET
           value_norm = excluded.value_norm,
           display_value = excluded.display_value,
           verified_at = excluded.verified_at`
      )
      .run(uid, emailNorm, emailNorm, now, now);
    return { userId: uid, email: emailNorm };
  }

  function countRemainingRecoveryCodes(userId) {
    const row = rawDb
      .prepare("SELECT COUNT(*) AS cnt FROM auth_recovery_codes WHERE user_id = ? AND used_at IS NULL")
      .get(String(userId || ""));
    return Number(row?.cnt || 0);
  }

  function replaceRecoveryCodes(userId) {
    const uid = String(userId || "");
    const { codes, hashes } = generateRecoveryCodes(8);
    const now = clock();
    rawDb.prepare("DELETE FROM auth_recovery_codes WHERE user_id = ?").run(uid);
    const ins = rawDb.prepare(
      "INSERT INTO auth_recovery_codes (user_id, code_hash, created_at, used_at) VALUES (?, ?, ?, NULL)"
    );
    for (const h of hashes) {
      ins.run(uid, h, now);
    }
    return codes;
  }

  function getUserAuthProfile(userId, { tgUsernameFallback = "" } = {}) {
    const uid = String(userId || "").trim();
    if (!isValidOwner(uid)) return null;
    const uRow = rawDb.prepare("SELECT * FROM auth_users WHERE user_id = ?").get(uid);
    const handle = uRow?.handle ? String(uRow.handle) : "";
    const tgRow = rawDb
      .prepare("SELECT value_norm, display_value, verified_at FROM auth_identities WHERE user_id = ? AND kind = 'telegram'")
      .get(uid);
    const emailRow = rawDb
      .prepare("SELECT value_norm, verified_at FROM auth_identities WHERE user_id = ? AND kind = 'email'")
      .get(uid);
    const totpRow = rawDb
      .prepare("SELECT confirmed_at FROM auth_totp WHERE user_id = ? AND confirmed_at IS NOT NULL")
      .get(uid);

    const legacyTg = !tgRow && !emailRow && !totpRow && uid.length <= 13 ? uid : "";
    const telegramId = tgRow?.value_norm ? String(tgRow.value_norm) : legacyTg;
    const telegramLinked = Boolean(telegramId);
    const emailAddr = emailRow?.value_norm ? String(emailRow.value_norm) : "";
    const emailLinked = Boolean(emailAddr);
    const totpLinked = Boolean(totpRow?.confirmed_at);
    const recoveryCodesLeft = totpLinked ? countRemainingRecoveryCodes(uid) : 0;
    const linkedCount = Number(totpLinked) + Number(emailLinked) + Number(telegramLinked);

    return {
      userId: uid,
      handle,
      atHandle: handle ? `@${handle}` : "",
      linkedCount,
      methods: {
        totp: {
          linked: totpLinked,
          confirmedAt: totpRow?.confirmed_at ? Number(totpRow.confirmed_at) : null,
          recoveryCodesLeft,
        },
        email: {
          linked: emailLinked,
          masked: emailAddr ? maskEmailForDisplay(emailAddr) : "",
          verifiedAt: emailRow?.verified_at ? Number(emailRow.verified_at) : null,
        },
        telegram: {
          linked: telegramLinked,
          telegramId: telegramId || "",
          username: tgRow?.display_value || tgUsernameFallback || "",
        },
      },
    };
  }

  function beginUserTotpSetup(userId) {
    const uid = String(userId || "").trim();
    if (!isValidOwner(uid)) throw errWithStatus(400, "некорректный пользователь");
    const u = ensureUserRow(uid);
    const labelHandle = u.handle || `user_${uid.slice(-6)}`;
    const { secretBase32 } = generateTotpSecret(20);
    const enc = encryptTotpSecret(secretBase32, totpMasterKey);
    const now = clock();
    rawDb
      .prepare(
        `INSERT INTO auth_totp (user_id, secret_enc, pending_secret_enc, confirmed_at, last_used_step, failed_attempts, locked_until, created_at, updated_at)
         VALUES (?, '', ?, NULL, NULL, 0, 0, ?, ?)
         ON CONFLICT(user_id) DO UPDATE SET
           pending_secret_enc = excluded.pending_secret_enc,
           updated_at = excluded.updated_at`
      )
      .run(uid, enc, now, now);
    return {
      secret: secretBase32,
      otpauthUri: buildOtpAuthUri({ secretBase32, handle: labelHandle }),
      handle: u.handle,
    };
  }

  function confirmUserTotpSetup(userId, rawCode, { rawHandle = "" } = {}) {
    const uid = String(userId || "").trim();
    if (!isValidOwner(uid)) throw errWithStatus(400, "некорректный пользователь");
    if (rawHandle) {
      setHandle(uid, rawHandle);
    } else if (!getHandle(uid)) {
      throw errWithStatus(400, "для аутентификатора сначала укажи ник");
    }
    const row = rawDb.prepare("SELECT * FROM auth_totp WHERE user_id = ?").get(uid);
    if (!row?.pending_secret_enc) {
      throw errWithStatus(400, "сначала начни привязку аутентификатора");
    }
    const now = clock();
    const secretBase32 = decryptTotpSecret(row.pending_secret_enc, totpMasterKey);
    const check = verifyTotpCode(secretBase32, rawCode, { timestampMs: now, window: 1 });
    if (!check.ok) {
      if (check.reason === "clock_skew") {
        throw errWithStatus(
          400,
          `код не подошёл — часы устройства расходятся с сервером примерно на ${Math.abs(check.skewSec)} сек`
        );
      }
      throw errWithStatus(400, "неверный 6-значный код из аутентификатора");
    }
    rawDb
      .prepare(
        `UPDATE auth_totp
         SET secret_enc = pending_secret_enc,
             pending_secret_enc = '',
             confirmed_at = ?,
             last_used_step = ?,
             failed_attempts = 0,
             locked_until = 0,
             updated_at = ?
         WHERE user_id = ?`
      )
      .run(now, check.step, now, uid);
    const recoveryCodes = replaceRecoveryCodes(uid);
    return {
      ok: true,
      handle: getHandle(uid),
      recoveryCodes,
    };
  }

  function verifyUserTotp(userId, rawCode) {
    const uid = String(userId || "").trim();
    const row = isValidOwner(uid)
      ? rawDb.prepare("SELECT * FROM auth_totp WHERE user_id = ? AND confirmed_at IS NOT NULL").get(uid)
      : null;
    if (!row || !row.secret_enc) {
      throw errWithStatus(401, "неверный ник или код из аутентификатора");
    }
    const now = clock();
    if (Number(row.locked_until || 0) > now) {
      const waitSec = Math.max(1, Math.ceil((Number(row.locked_until) - now) / 1000));
      throw errWithStatus(429, `слишком много неверных попыток — подожди ${waitSec} сек`);
    }
    const secretBase32 = decryptTotpSecret(row.secret_enc, totpMasterKey);
    const lastUsedStep = row.last_used_step === null ? null : Number(row.last_used_step);
    const check = verifyTotpCode(secretBase32, rawCode, {
      timestampMs: now,
      window: 1,
      lastUsedStep,
    });
    if (!check.ok) {
      if (check.reason === "replay") {
        throw errWithStatus(409, "этот код уже был использован — дождись следующего кода в приложении");
      }
      const attempts = Number(row.failed_attempts || 0) + 1;
      const lockUntil = attempts >= MAX_TOTP_ATTEMPTS ? now + TOTP_LOCKOUT_MS : 0;
      rawDb
        .prepare("UPDATE auth_totp SET failed_attempts = ?, locked_until = ?, updated_at = ? WHERE user_id = ?")
        .run(lockUntil ? 0 : attempts, lockUntil, now, uid);
      if (check.reason === "clock_skew") {
        throw errWithStatus(
          401,
          `код не подошёл — проверь синхронизацию времени на устройстве (расхождение ~${Math.abs(check.skewSec)} сек)`
        );
      }
      throw errWithStatus(401, "неверный ник или код из аутентификатора");
    }
    rawDb
      .prepare("UPDATE auth_totp SET last_used_step = ?, failed_attempts = 0, locked_until = 0, updated_at = ? WHERE user_id = ?")
      .run(check.step, now, uid);
    return { ok: true, userId: uid, step: check.step };
  }

  function verifyUserRecoveryCode(userId, rawCode) {
    const uid = String(userId || "").trim();
    const totpRow = isValidOwner(uid)
      ? rawDb.prepare("SELECT * FROM auth_totp WHERE user_id = ? AND confirmed_at IS NOT NULL").get(uid)
      : null;
    if (!totpRow) {
      throw errWithStatus(401, "неверный ник или резервный код");
    }
    const now = clock();
    if (Number(totpRow.locked_until || 0) > now) {
      const waitSec = Math.max(1, Math.ceil((Number(totpRow.locked_until) - now) / 1000));
      throw errWithStatus(429, `слишком много неверных попыток — подожди ${waitSec} сек`);
    }
    const rows = rawDb
      .prepare("SELECT id, code_hash FROM auth_recovery_codes WHERE user_id = ? AND used_at IS NULL")
      .all(uid);
    let matchedId = null;
    for (const r of rows) {
      if (verifyRecoveryCode(rawCode, String(r.code_hash))) {
        matchedId = Number(r.id);
        break;
      }
    }
    if (matchedId === null) {
      const attempts = Number(totpRow.failed_attempts || 0) + 1;
      const lockUntil = attempts >= MAX_TOTP_ATTEMPTS ? now + TOTP_LOCKOUT_MS : 0;
      rawDb
        .prepare("UPDATE auth_totp SET failed_attempts = ?, locked_until = ?, updated_at = ? WHERE user_id = ?")
        .run(lockUntil ? 0 : attempts, lockUntil, now, uid);
      throw errWithStatus(401, "неверный или уже использованный резервный код");
    }
    rawDb.prepare("UPDATE auth_recovery_codes SET used_at = ? WHERE id = ?").run(now, matchedId);
    rawDb
      .prepare("UPDATE auth_totp SET failed_attempts = 0, locked_until = 0, updated_at = ? WHERE user_id = ?")
      .run(now, uid);
    return {
      ok: true,
      userId: uid,
      remainingRecoveryCodes: countRemainingRecoveryCodes(uid),
    };
  }

  function regenerateUserRecoveryCodes(userId) {
    const uid = String(userId || "").trim();
    const totpRow = isValidOwner(uid)
      ? rawDb.prepare("SELECT 1 FROM auth_totp WHERE user_id = ? AND confirmed_at IS NOT NULL").get(uid)
      : null;
    if (!totpRow) {
      throw errWithStatus(400, "сначала подключи аутентификатор");
    }
    return { ok: true, recoveryCodes: replaceRecoveryCodes(uid) };
  }

  function unlinkUserMethod(userId, kind) {
    const uid = String(userId || "").trim();
    if (!["totp", "email", "telegram"].includes(kind)) {
      throw errWithStatus(400, "неизвестный способ входа");
    }
    const profile = getUserAuthProfile(uid);
    if (!profile || !profile.methods[kind]?.linked) {
      throw errWithStatus(404, "этот способ входа не привязан");
    }
    if (profile.linkedCount <= 1) {
      throw errWithStatus(400, "нельзя отвязать единственный способ входа — сначала привяжи другой");
    }
    // Materialize legacy telegram link if needed before removing a different method, or vice versa
    if (kind === "totp") {
      rawDb.prepare("DELETE FROM auth_totp WHERE user_id = ?").run(uid);
      rawDb.prepare("DELETE FROM auth_recovery_codes WHERE user_id = ?").run(uid);
    } else {
      rawDb.prepare("DELETE FROM auth_identities WHERE user_id = ? AND kind = ?").run(uid, kind);
    }
    return getUserAuthProfile(uid);
  }

  // --- User Onboarding Invites (#inv_<43-char-base64url>) ---

  function issueInvite({ actorOwner = "system", preset = {}, ttlMs = DEFAULT_INVITE_TTL_MS } = {}) {
    const now = clock();
    const effectiveTtl =
      Number.isFinite(Number(ttlMs)) && Number(ttlMs) >= 60_000 && Number(ttlMs) <= 30 * 24 * 60 * 60 * 1000
        ? Math.round(Number(ttlMs))
        : DEFAULT_INVITE_TTL_MS;
    const inviteId = "uinv_" + crypto.randomBytes(6).toString("hex");
    const token = "inv_" + crypto.randomBytes(32).toString("base64url");
    const tokenHash = hashInviteToken(token);
    const cleanPreset = {
      admin: Boolean(preset?.admin),
      ...(preset?.exec !== undefined ? { exec: Boolean(preset.exec) } : {}),
      ...(preset?.codex !== undefined ? { codex: Boolean(preset.codex) } : {}),
      ...(preset?.agy !== undefined ? { agy: Boolean(preset.agy) } : {}),
      ...(preset?.claude !== undefined ? { claude: Boolean(preset.claude) } : {}),
      ...(Number.isFinite(Number(preset?.quotaMb)) ? { quotaMb: Math.round(Number(preset.quotaMb)) } : {}),
      ...(preset?.limits && typeof preset.limits === "object" ? { limits: preset.limits } : {}),
      note: typeof preset?.note === "string" ? preset.note.trim().slice(0, 80) : "",
      bootstrapOwner: Boolean(preset?.bootstrapOwner),
    };
    const expiresAt = now + effectiveTtl;
    rawDb
      .prepare(
        `INSERT INTO auth_invites (invite_id, token_hash, preset_json, created_by, created_at, expires_at, pending_state_json)
         VALUES (?, ?, ?, ?, ?, ?, '{}')`
      )
      .run(inviteId, tokenHash, JSON.stringify(cleanPreset), String(actorOwner || "system"), now, expiresAt);
    return {
      inviteId,
      token,
      createdAt: now,
      expiresAt,
      preset: cleanPreset,
    };
  }

  function listInvites() {
    const now = clock();
    const rows = rawDb
      .prepare("SELECT * FROM auth_invites ORDER BY created_at DESC LIMIT 100")
      .all();
    return rows.map((r) => {
      let preset = {};
      try { preset = JSON.parse(r.preset_json || "{}"); } catch {}
      const status = r.revoked_at
        ? "revoked"
        : r.redeemed_at
          ? "redeemed"
          : Number(r.expires_at) <= now
            ? "expired"
            : "active";
      return {
        inviteId: String(r.invite_id),
        status,
        preset,
        createdBy: String(r.created_by || ""),
        createdAt: Number(r.created_at),
        expiresAt: Number(r.expires_at),
        redeemedBy: r.redeemed_by ? String(r.redeemed_by) : null,
        redeemedAt: r.redeemed_at ? Number(r.redeemed_at) : null,
        revokedAt: r.revoked_at ? Number(r.revoked_at) : null,
      };
    });
  }

  function revokeInvite(inviteId) {
    const id = String(inviteId || "").trim();
    if (!id) throw errWithStatus(400, "укажи идентификатор приглашения");
    const now = clock();
    const res = rawDb
      .prepare("UPDATE auth_invites SET revoked_at = ? WHERE invite_id = ? AND redeemed_at IS NULL AND revoked_at IS NULL")
      .run(now, id);
    if (!res?.changes) throw errWithStatus(404, "активное приглашение не найдено");
    return { ok: true, inviteId: id };
  }

  function loadActiveInviteByToken(rawToken) {
    const token = String(rawToken || "").trim().replace(/^#+/, "");
    if (!INVITE_TOKEN_RE.test(token)) {
      throw errWithStatus(400, "некорректный формат приглашения");
    }
    const tokenHash = hashInviteToken(token);
    const row = rawDb.prepare("SELECT * FROM auth_invites WHERE token_hash = ?").get(tokenHash);
    const now = clock();
    if (!row || row.revoked_at) {
      throw errWithStatus(410, "приглашение недействительно или отозвано");
    }
    if (row.redeemed_at) {
      throw errWithStatus(410, "это приглашение уже было использовано");
    }
    if (Number(row.expires_at) <= now) {
      throw errWithStatus(410, "срок действия приглашения истёк");
    }
    let preset = {};
    let pendingState = {};
    try { preset = JSON.parse(row.preset_json || "{}"); } catch {}
    try { pendingState = JSON.parse(row.pending_state_json || "{}"); } catch {}
    return {
      inviteId: String(row.invite_id),
      token,
      expiresAt: Number(row.expires_at),
      preset,
      pendingState,
    };
  }

  function inspectInvite(rawToken) {
    const inv = loadActiveInviteByToken(rawToken);
    return {
      ok: true,
      inviteId: inv.inviteId,
      expiresAt: inv.expiresAt,
      admin: Boolean(inv.preset?.admin),
      note: inv.preset?.note || "",
    };
  }

  function prepareInviteTotp({ token, handle }) {
    const inv = loadActiveInviteByToken(token);
    const parsedHandle = validateHandleAvailable(handle);
    let secretBase32 = "";
    if (inv.pendingState?.totpSecretEnc) {
      try {
        secretBase32 = decryptTotpSecret(inv.pendingState.totpSecretEnc, totpMasterKey);
      } catch {
        secretBase32 = "";
      }
    }
    if (!secretBase32) {
      secretBase32 = generateTotpSecret(20).secretBase32;
      const totpSecretEnc = encryptTotpSecret(secretBase32, totpMasterKey);
      const nextPending = { ...inv.pendingState, totpSecretEnc };
      rawDb
        .prepare("UPDATE auth_invites SET pending_state_json = ? WHERE invite_id = ?")
        .run(JSON.stringify(nextPending), inv.inviteId);
    }
    return {
      ok: true,
      inviteId: inv.inviteId,
      handle: parsedHandle.handle,
      secret: secretBase32,
      otpauthUri: buildOtpAuthUri({ secretBase32, handle: parsedHandle.handle }),
    };
  }

  function completeInviteTotp({ token, handle, code, existingIdsSet = null }) {
    const inv = loadActiveInviteByToken(token);
    const parsedHandle = validateHandleAvailable(handle);
    if (!inv.pendingState?.totpSecretEnc) {
      throw errWithStatus(400, "сначала сгенерируй ключ аутентификатора");
    }
    const now = clock();
    const secretBase32 = decryptTotpSecret(inv.pendingState.totpSecretEnc, totpMasterKey);
    const check = verifyTotpCode(secretBase32, code, { timestampMs: now, window: 1 });
    if (!check.ok) {
      if (check.reason === "clock_skew") {
        throw errWithStatus(
          400,
          `код не подошёл — часы устройства расходятся с сервером примерно на ${Math.abs(check.skewSec)} сек`
        );
      }
      throw errWithStatus(400, "неверный 6-значный код из аутентификатора");
    }

    const userId = generateAmadeusUserId(existingIdsSet);
    const secretEnc = encryptTotpSecret(secretBase32, totpMasterKey);
    let recoveryCodes = [];

    rawDb.exec("BEGIN IMMEDIATE");
    try {
      const freshInv = rawDb
        .prepare("SELECT redeemed_at, revoked_at, expires_at FROM auth_invites WHERE invite_id = ?")
        .get(inv.inviteId);
      if (!freshInv || freshInv.redeemed_at || freshInv.revoked_at || Number(freshInv.expires_at) <= now) {
        throw errWithStatus(410, "приглашение уже использовано или истекло");
      }
      validateHandleAvailable(parsedHandle.handle);
      rawDb
        .prepare(
          "INSERT INTO auth_users (user_id, handle, handle_norm, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
        )
        .run(userId, parsedHandle.handle, parsedHandle.handleNorm, now, now);
      rawDb
        .prepare(
          `INSERT INTO auth_totp (user_id, secret_enc, pending_secret_enc, confirmed_at, last_used_step, failed_attempts, locked_until, created_at, updated_at)
           VALUES (?, ?, '', ?, ?, 0, 0, ?, ?)`
        )
        .run(userId, secretEnc, now, check.step, now, now);
      recoveryCodes = replaceRecoveryCodes(userId);
      rawDb
        .prepare(
          "UPDATE auth_invites SET redeemed_by = ?, redeemed_at = ?, pending_state_json = '{}' WHERE invite_id = ?"
        )
        .run(userId, now, inv.inviteId);
      rawDb.exec("COMMIT");
    } catch (err) {
      try { rawDb.exec("ROLLBACK"); } catch {}
      throw err;
    }

    return {
      ok: true,
      userId,
      handle: parsedHandle.handle,
      preset: inv.preset,
      recoveryCodes,
    };
  }

  // --- Challenges for Email & Telegram (login, invite onboarding, profile bind) ---

  function pruneChallenges(now) {
    try {
      rawDb
        .prepare("DELETE FROM auth_challenges WHERE expires_at < ?")
        .run(now - 24 * 60 * 60 * 1000);
    } catch {}
  }

  function createChallenge({
    purpose,
    method,
    targetNorm,
    userId = "",
    inviteId = "",
    handleDraft = "",
    ttlMs = CHALLENGE_TTL_MS,
  }) {
    const now = clock();
    pruneChallenges(now);
    const challengeId = "ch_" + crypto.randomBytes(12).toString("hex");
    const codeKey = generateRandomCodeKey(8);
    const codeHash = hashLoginCodeKey(codeKey);
    const expiresAt = now + ttlMs;
    rawDb
      .prepare(
        `INSERT INTO auth_challenges (challenge_id, purpose, method, target_norm, user_id, invite_id, handle_draft, code_hash, attempts, created_at, expires_at, consumed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, NULL)`
      )
      .run(
        challengeId,
        purpose,
        method,
        String(targetNorm),
        String(userId || ""),
        String(inviteId || ""),
        String(handleDraft || ""),
        codeHash,
        now,
        expiresAt
      );
    return {
      challengeId,
      code: formatLoginCode(codeKey),
      expiresAt,
    };
  }

  function consumeChallenge(challengeId, rawCode, { expectedPurpose = "", expectedUserId = "", expectedInviteId = "" } = {}) {
    const cid = String(challengeId || "").trim();
    if (!cid) throw errWithStatus(400, "отсутствует идентификатор проверки");
    const row = rawDb.prepare("SELECT * FROM auth_challenges WHERE challenge_id = ?").get(cid);
    const now = clock();
    if (!row || row.consumed_at || Number(row.expires_at) <= now || Number(row.attempts) >= MAX_CHALLENGE_ATTEMPTS) {
      throw errWithStatus(410, "код недействителен или устарел");
    }
    if (expectedPurpose && row.purpose !== expectedPurpose) {
      throw errWithStatus(400, "некорректный контекст кода");
    }
    if (expectedUserId && String(row.user_id) !== String(expectedUserId)) {
      throw errWithStatus(403, "код выпущен для другого пользователя");
    }
    if (expectedInviteId && String(row.invite_id) !== String(expectedInviteId)) {
      throw errWithStatus(403, "код выпущен для другого приглашения");
    }
    const clean = normalizeLoginCode(rawCode);
    const gotHash = clean.length === 8 ? hashLoginCodeKey(clean) : "";
    if (!gotHash || !constantTimeHexEqual(gotHash, String(row.code_hash))) {
      const nextAttempts = Number(row.attempts || 0) + 1;
      rawDb
        .prepare("UPDATE auth_challenges SET attempts = ? WHERE challenge_id = ?")
        .run(nextAttempts, cid);
      if (nextAttempts >= MAX_CHALLENGE_ATTEMPTS) {
        throw errWithStatus(429, "превышено число попыток — запроси новый код");
      }
      throw errWithStatus(401, "неверный код");
    }
    rawDb.prepare("UPDATE auth_challenges SET consumed_at = ? WHERE challenge_id = ?").run(now, cid);
    return {
      challengeId: cid,
      purpose: String(row.purpose),
      method: String(row.method),
      targetNorm: String(row.target_norm),
      userId: String(row.user_id || ""),
      inviteId: String(row.invite_id || ""),
      handleDraft: String(row.handle_draft || ""),
    };
  }

  function startInviteEmail({ token, handle, email }) {
    const inv = loadActiveInviteByToken(token);
    const parsedHandle = validateHandleAvailable(handle);
    const emailNorm = normalizeAccountEmail(email);
    if (!emailNorm) throw errWithStatus(400, "введи корректный адрес почты");
    if (findUserIdByEmail(emailNorm)) {
      throw errWithStatus(409, "эта почта уже привязана к существующему аккаунту");
    }
    const ch = createChallenge({
      purpose: "invite",
      method: "email",
      targetNorm: emailNorm,
      inviteId: inv.inviteId,
      handleDraft: parsedHandle.handle,
    });
    return {
      inviteId: inv.inviteId,
      handle: parsedHandle.handle,
      email: emailNorm,
      ...ch,
    };
  }

  function startInviteTelegram({ token, handle, telegramId }) {
    const inv = loadActiveInviteByToken(token);
    const parsedHandle = validateHandleAvailable(handle);
    const tgId = String(telegramId || "").trim();
    if (!/^[1-9]\d{4,14}$/.test(tgId)) {
      throw errWithStatus(400, "некорректный идентификатор Telegram");
    }
    const existingOwner = findUserIdByTelegramId(tgId);
    if (existingOwner) {
      throw errWithStatus(409, "этот Telegram уже привязан к существующему аккаунту");
    }
    const ch = createChallenge({
      purpose: "invite",
      method: "telegram",
      targetNorm: tgId,
      inviteId: inv.inviteId,
      handleDraft: parsedHandle.handle,
    });
    return {
      inviteId: inv.inviteId,
      handle: parsedHandle.handle,
      telegramId: tgId,
      ...ch,
    };
  }

  function completeInviteChallenge({
    token,
    challengeId,
    code,
    tgUsername = "",
    existingIdsSet = null,
    preferReuseLegacyTgId = false,
  }) {
    const inv = loadActiveInviteByToken(token);
    const ch = consumeChallenge(challengeId, code, {
      expectedPurpose: "invite",
      expectedInviteId: inv.inviteId,
    });
    const parsedHandle = validateHandleAvailable(ch.handleDraft);
    const now = clock();

    let userId = "";
    if (ch.method === "telegram" && preferReuseLegacyTgId && isValidOwner(ch.targetNorm)) {
      const taken = rawDb.prepare("SELECT 1 FROM auth_users WHERE user_id = ?").get(ch.targetNorm);
      if (!taken) userId = ch.targetNorm;
    }
    if (!userId) {
      userId = generateAmadeusUserId(existingIdsSet);
    }

    rawDb.exec("BEGIN IMMEDIATE");
    try {
      const freshInv = rawDb
        .prepare("SELECT redeemed_at, revoked_at, expires_at FROM auth_invites WHERE invite_id = ?")
        .get(inv.inviteId);
      if (!freshInv || freshInv.redeemed_at || freshInv.revoked_at || Number(freshInv.expires_at) <= now) {
        throw errWithStatus(410, "приглашение уже использовано или истекло");
      }
      validateHandleAvailable(parsedHandle.handle);
      if (ch.method === "email" && findUserIdByEmail(ch.targetNorm)) {
        throw errWithStatus(409, "эта почта уже привязана к другому аккаунту");
      }
      if (ch.method === "telegram" && findUserIdByTelegramId(ch.targetNorm)) {
        throw errWithStatus(409, "этот Telegram уже привязан к другому аккаунту");
      }

      rawDb
        .prepare(
          "INSERT INTO auth_users (user_id, handle, handle_norm, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
        )
        .run(userId, parsedHandle.handle, parsedHandle.handleNorm, now, now);

      const disp =
        ch.method === "telegram"
          ? (tgUsername ? `@${String(tgUsername).trim().replace(/^@+/, "")}` : "")
          : ch.targetNorm;
      rawDb
        .prepare(
          `INSERT INTO auth_identities (user_id, kind, value_norm, display_value, verified_at, created_at)
           VALUES (?, ?, ?, ?, ?, ?)`
        )
        .run(userId, ch.method, ch.targetNorm, disp, now, now);

      rawDb
        .prepare(
          "UPDATE auth_invites SET redeemed_by = ?, redeemed_at = ?, pending_state_json = '{}' WHERE invite_id = ?"
        )
        .run(userId, now, inv.inviteId);
      rawDb.exec("COMMIT");
    } catch (err) {
      try { rawDb.exec("ROLLBACK"); } catch {}
      throw err;
    }

    return {
      ok: true,
      userId,
      handle: parsedHandle.handle,
      method: ch.method,
      target: ch.targetNorm,
      preset: inv.preset,
    };
  }

  function startBindChallenge({ userId, method, target }) {
    const uid = String(userId || "").trim();
    if (!isValidOwner(uid)) throw errWithStatus(400, "некорректный пользователь");
    if (method === "email") {
      const emailNorm = normalizeAccountEmail(target);
      if (!emailNorm) throw errWithStatus(400, "введи корректный адрес почты");
      const existing = findUserIdByEmail(emailNorm);
      if (existing && existing !== uid) {
        throw errWithStatus(409, "эта почта уже привязана к другому аккаунту");
      }
      return {
        targetNorm: emailNorm,
        ...createChallenge({ purpose: "bind", method: "email", targetNorm: emailNorm, userId: uid }),
      };
    }
    if (method === "telegram") {
      const tgId = String(target || "").trim();
      if (!/^[1-9]\d{4,14}$/.test(tgId)) {
        throw errWithStatus(400, "некорректный идентификатор Telegram");
      }
      const existing = findUserIdByTelegramId(tgId);
      if (existing && existing !== uid) {
        throw errWithStatus(409, "этот Telegram уже привязан к другому аккаунту");
      }
      return {
        targetNorm: tgId,
        ...createChallenge({ purpose: "bind", method: "telegram", targetNorm: tgId, userId: uid }),
      };
    }
    throw errWithStatus(400, "неизвестный способ привязки");
  }

  function confirmBindChallenge({ userId, challengeId, code, tgUsername = "" }) {
    const uid = String(userId || "").trim();
    const ch = consumeChallenge(challengeId, code, {
      expectedPurpose: "bind",
      expectedUserId: uid,
    });
    if (ch.method === "email") {
      linkEmail(uid, ch.targetNorm);
    } else if (ch.method === "telegram") {
      linkTelegram(uid, ch.targetNorm, { tgUsername });
    }
    return getUserAuthProfile(uid);
  }

  function startEmailLogin(rawTarget, { isAllowedUser = () => true } = {}) {
    const input = String(rawTarget || "").trim();
    if (!input) throw errWithStatus(400, "введи адрес почты или ник");
    let userId = null;
    let email = "";
    const asEmail = normalizeAccountEmail(input);
    if (asEmail) {
      userId = findUserIdByEmail(asEmail);
      email = asEmail;
    } else {
      userId = findUserIdByHandle(input);
      if (userId) email = getEmailForUser(userId);
    }
    if (!userId || !email || !isAllowedUser(userId)) {
      return { found: false, lookedUpByEmail: Boolean(asEmail) };
    }
    const ch = createChallenge({
      purpose: "login",
      method: "email",
      targetNorm: email,
      userId,
    });
    return {
      found: true,
      lookedUpByEmail: Boolean(asEmail),
      userId,
      email,
      maskedEmail: maskEmailForDisplay(email),
      handle: getHandle(userId),
      ...ch,
    };
  }

  function verifyEmailLogin({ challengeId, code, isAllowedUser = () => true }) {
    const ch = consumeChallenge(challengeId, code, { expectedPurpose: "login" });
    if (ch.method !== "email" || !ch.userId || !isAllowedUser(ch.userId)) {
      throw errWithStatus(403, "доступ закрыт");
    }
    return {
      ok: true,
      userId: ch.userId,
      email: ch.targetNorm,
      handle: getHandle(ch.userId),
    };
  }

  return {
    coreId,
    ensureUserRow,
    findUserIdByHandle,
    getHandle,
    validateHandleAvailable,
    setHandle,
    generateAmadeusUserId,
    syncLegacyTelegramUsers,
    findUserIdByTelegramId,
    getTelegramIdForUser,
    findUserIdByEmail,
    getEmailForUser,
    linkTelegram,
    linkEmail,
    getUserAuthProfile,
    beginUserTotpSetup,
    confirmUserTotpSetup,
    verifyUserTotp,
    verifyUserRecoveryCode,
    regenerateUserRecoveryCodes,
    unlinkUserMethod,
    issueInvite,
    listInvites,
    revokeInvite,
    inspectInvite,
    prepareInviteTotp,
    completeInviteTotp,
    startInviteEmail,
    startInviteTelegram,
    completeInviteChallenge,
    startBindChallenge,
    confirmBindChallenge,
    startEmailLogin,
    verifyEmailLogin,
  };
}
