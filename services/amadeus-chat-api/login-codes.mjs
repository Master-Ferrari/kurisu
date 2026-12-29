import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isValidOwner } from "./user-scope.mjs";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 unambiguous chars (no 0/O/1/I)
const CODE_LEN = 8; // 8 Base32 chars = 40 bits pure CSPRNG (1,099,511,627,776 combinations)
const HANDOFF_LEN = 24; // 24 Base32 chars = 120 bits pure CSPRNG (single-use native bridge handoff)
const DEFAULT_TTL_MS = 10 * 60 * 1000; // 10 minutes
const HANDOFF_TTL_MS = 60 * 1000; // 60 seconds
const RETAIN_MS = 24 * 60 * 60 * 1000; // retain expired/revoked entries 24h for audit/cleanup
const DEFAULT_MAX_ATTEMPTS = 5;

export function normalizeLoginCode(raw) {
  return String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

export function formatLoginCode(key) {
  const clean = normalizeLoginCode(key);
  if (clean.length === HANDOFF_LEN) {
    return `${clean.slice(0, 6)}-${clean.slice(6, 12)}-${clean.slice(12, 18)}-${clean.slice(18)}`;
  }
  if (clean.length === CODE_LEN) {
    return `${clean.slice(0, 4)}-${clean.slice(4)}`;
  }
  return clean;
}

export function generateRandomCodeKey(length = CODE_LEN) {
  // 32 divides 256 evenly: byte & 31 has zero modulo bias
  const bytes = crypto.randomBytes(length);
  let out = "";
  for (let i = 0; i < length; i++) {
    out += CODE_ALPHABET[bytes[i] & 31];
  }
  return out;
}

export function hashLoginCodeKey(cleanKey) {
  return crypto
    .createHash("sha256")
    .update(`amadeus-login-code-v2:${cleanKey}`)
    .digest("hex");
}

function constantTimeHexEqual(hexA, hexB) {
  if (typeof hexA !== "string" || typeof hexB !== "string" || hexA.length !== 64 || hexB.length !== 64) {
    return false;
  }
  return crypto.timingSafeEqual(Buffer.from(hexA, "hex"), Buffer.from(hexB, "hex"));
}

export function createLoginCodeStore({
  filePath = null,
  ttlMs = DEFAULT_TTL_MS,
  maxAttempts = DEFAULT_MAX_ATTEMPTS,
  clock = Date.now,
} = {}) {
  /**
   * @type {Array<{
   *   codeHash: string,
   *   codeLen: number,
   *   kind: string,
   *   owner: string,
   *   topic: number,
   *   method: string,
   *   issuedAt: number,
   *   expiresAt: number,
   *   attempts: number,
   *   redeemedAt: number|null,
   *   revokedAt: number|null
   * }>}
   */
  let records = [];

  if (filePath) {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (Array.isArray(raw?.codes)) {
        for (const r of raw.codes) {
          if (!r || typeof r.owner !== "string") continue;
          let codeHash = typeof r.codeHash === "string" && /^[a-f0-9]{64}$/.test(r.codeHash) ? r.codeHash : "";
          let codeLen = Number(r.codeLen) || CODE_LEN;
          // Migrate any pre-v2 in-flight record on disk without keeping plaintext
          if (!codeHash && typeof r.codeKey === "string") {
            const norm = normalizeLoginCode(r.codeKey);
            if (norm.length === CODE_LEN || norm.length === HANDOFF_LEN) {
              codeHash = hashLoginCodeKey(norm);
              codeLen = norm.length;
            }
          }
          if (!codeHash) continue;
          records.push({
            codeHash,
            codeLen,
            kind: typeof r.kind === "string" ? r.kind : "code",
            owner: r.owner,
            topic: Number.isInteger(Number(r.topic)) && Number(r.topic) >= 0 ? Number(r.topic) : 0,
            method: typeof r.method === "string" ? r.method : "telegram",
            issuedAt: Number(r.issuedAt || 0),
            expiresAt: Math.min(Number(r.expiresAt || 0), Number(r.issuedAt || 0) + Math.max(ttlMs, DEFAULT_TTL_MS)),
            attempts: Number(r.attempts || 0),
            redeemedAt: r.redeemedAt ? Number(r.redeemedAt) : null,
            revokedAt: r.revokedAt ? Number(r.revokedAt) : null,
          });
        }
      }
    } catch {}
  }

  function prune(now) {
    const cutoff = now - RETAIN_MS;
    records = records.filter((r) => (r.issuedAt || 0) >= cutoff);
  }

  function persist() {
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify({ version: 2, codes: records }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, filePath);
    } catch {}
  }

  function issue(
    owner,
    topic = 0,
    { issuedAt = null, ttlMs: customTtlMs = null, kind = "code", method = "telegram" } = {}
  ) {
    const ownerStr = String(owner || "").trim();
    if (!isValidOwner(ownerStr)) {
      throw Object.assign(new Error("Некорректный идентификатор пользователя"), { status: 400 });
    }
    const topicNum = Number.isInteger(Number(topic)) && Number(topic) >= 0 ? Number(topic) : 0;
    const now = clock();
    const ts = Number.isFinite(Number(issuedAt)) && issuedAt !== null ? Number(issuedAt) : now;
    const isHandoff = kind === "handoff";
    const keyLen = isHandoff ? HANDOFF_LEN : CODE_LEN;
    const effectiveTtl =
      Number.isFinite(Number(customTtlMs)) && Number(customTtlMs) >= 1000
        ? Math.round(Number(customTtlMs))
        : isHandoff
          ? HANDOFF_TTL_MS
          : ttlMs;
    prune(now);

    // Revoke previous active codes of the same kind for this owner when issuing a fresh active code
    if (!isHandoff && ts + effectiveTtl > now) {
      for (const r of records) {
        if (r.owner === ownerStr && r.kind === kind && !r.redeemedAt && !r.revokedAt) {
          r.revokedAt = now;
        }
      }
    }

    let codeKey = generateRandomCodeKey(keyLen);
    let codeHash = hashLoginCodeKey(codeKey);
    let guard = 0;
    while (records.some((r) => r.codeHash === codeHash) && guard++ < 16) {
      codeKey = generateRandomCodeKey(keyLen);
      codeHash = hashLoginCodeKey(codeKey);
    }

    const rec = {
      codeHash,
      codeLen: keyLen,
      kind,
      owner: ownerStr,
      topic: topicNum,
      method: String(method || "telegram"),
      issuedAt: ts,
      expiresAt: ts + effectiveTtl,
      attempts: 0,
      redeemedAt: null,
      revokedAt: null,
    };
    records.push(rec);
    persist();
    return {
      code: formatLoginCode(codeKey),
      owner: ownerStr,
      topic: topicNum,
      kind,
      method: rec.method,
      issuedAt: ts,
      expiresAt: rec.expiresAt,
    };
  }

  function recordFailedAttempt(targetOwner, now) {
    let changed = false;
    const target = String(targetOwner || "").trim();
    if (target) {
      for (const r of records) {
        if (r.owner === target && r.kind !== "handoff" && !r.redeemedAt && !r.revokedAt && r.expiresAt > now) {
          r.attempts = (r.attempts || 0) + 1;
          if (r.attempts >= maxAttempts) {
            r.revokedAt = now;
          }
          changed = true;
        }
      }
    } else {
      // On targetless 1-step redeem, charge attempts across active human codes so global guessing burns them
      for (const r of records) {
        if (r.kind !== "handoff" && !r.redeemedAt && !r.revokedAt && r.expiresAt > now) {
          r.attempts = (r.attempts || 0) + 1;
          if (r.attempts >= maxAttempts) {
            r.revokedAt = now;
          }
          changed = true;
        }
      }
    }
    if (changed) persist();
  }

  function redeem(rawCode, { targetOwner = "" } = {}) {
    const key = normalizeLoginCode(rawCode);
    const now = clock();
    if (key.length !== CODE_LEN && key.length !== HANDOFF_LEN) {
      recordFailedAttempt(targetOwner, now);
      throw Object.assign(new Error("Неверный или устаревший код"), { status: 410 });
    }
    for (const c of key) {
      if (!CODE_ALPHABET.includes(c)) {
        recordFailedAttempt(targetOwner, now);
        throw Object.assign(new Error("Неверный или устаревший код"), { status: 410 });
      }
    }
    const wantHash = hashLoginCodeKey(key);
    const target = String(targetOwner || "").trim();
    let matched = null;
    for (let i = records.length - 1; i >= 0; i--) {
      const r = records[i];
      if (constantTimeHexEqual(r.codeHash, wantHash)) {
        matched = r;
        break;
      }
    }
    if (
      !matched ||
      (target && matched.owner !== target) ||
      matched.revokedAt ||
      matched.redeemedAt ||
      now > matched.expiresAt ||
      (matched.attempts || 0) >= maxAttempts
    ) {
      recordFailedAttempt(target, now);
      throw Object.assign(new Error("Код недействителен или устарел"), { status: 410 });
    }
    matched.redeemedAt = now;
    persist();
    return {
      ok: true,
      owner: matched.owner,
      topic: matched.topic,
      kind: matched.kind,
      method: matched.method || "telegram",
    };
  }

  function revokeOwnerCodes(owner) {
    const ownerStr = String(owner || "").trim();
    if (!ownerStr) return;
    const now = clock();
    let changed = false;
    for (const r of records) {
      if (r.owner === ownerStr && !r.redeemedAt && !r.revokedAt) {
        r.revokedAt = now;
        changed = true;
      }
    }
    if (changed) persist();
  }

  return { issue, redeem, revokeOwnerCodes };
}
