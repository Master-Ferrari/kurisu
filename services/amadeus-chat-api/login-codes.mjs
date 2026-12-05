import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isValidOwner } from "./user-scope.mjs";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 unambiguous chars (no 0/O/1/I)
const CODE_LEN = 8;
const TIME_EPOCH_MS = Date.UTC(2023, 0, 1, 0, 0, 0);
const TIME_BUCKET_MS = 5 * 60 * 1000; // 5-minute buckets; 20 bits covers ~10 years (2023-2033)
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const RETAIN_MS = 7 * 24 * 60 * 60 * 1000; // keep expired/revoked entries 7d
const REUSE_GRACE_MS = 5 * 60 * 1000; // allow immediate retry within 5 min if network blipped

export function normalizeLoginCode(raw) {
  return String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

export function formatLoginCode(key) {
  return `${key.slice(0, 4)}-${key.slice(4)}`;
}

function encodeBase32_20(num) {
  let n = num & 0xfffff;
  let out = "";
  for (let i = 3; i >= 0; i--) {
    out = CODE_ALPHABET[n & 31] + out;
    n >>>= 5;
  }
  return out;
}

function decodeBase32_20(str4) {
  if (typeof str4 !== "string" || str4.length !== 4) return -1;
  let n = 0;
  for (let i = 0; i < 4; i++) {
    const idx = CODE_ALPHABET.indexOf(str4[i]);
    if (idx < 0) return -1;
    n = (n << 5) | idx;
  }
  return n;
}

function timeMask20(rand20) {
  return (
    crypto
      .createHash("sha256")
      .update(`amadeus-login-ts-v1:${rand20}`)
      .digest()
      .readUInt32BE(0) & 0xfffff
  );
}

/** Encode a 20-bit masked timestamp + 20-bit random nonce directly inside an 8-char XXXX-XXXX code */
export function encodeLoginCodeKey(issuedAtMs) {
  const bucket20 = Math.max(0, Math.floor((issuedAtMs - TIME_EPOCH_MS) / TIME_BUCKET_MS)) & 0xfffff;
  const rand20 = crypto.randomInt(0, 0x100000);
  const maskedTime20 = (bucket20 ^ timeMask20(rand20)) & 0xfffff;
  return encodeBase32_20(maskedTime20) + encodeBase32_20(rand20);
}

/** Decode the embedded issuedAt timestamp (ms) directly from an XXXX-XXXX login code */
export function decodeLoginCodeTimestamp(rawCode) {
  const key = normalizeLoginCode(rawCode);
  if (key.length !== CODE_LEN) return null;
  const maskedTime20 = decodeBase32_20(key.slice(0, 4));
  const rand20 = decodeBase32_20(key.slice(4, 8));
  if (maskedTime20 < 0 || rand20 < 0) return null;
  const bucket20 = (maskedTime20 ^ timeMask20(rand20)) & 0xfffff;
  return TIME_EPOCH_MS + bucket20 * TIME_BUCKET_MS;
}

export function createLoginCodeStore({
  filePath = null,
  ttlMs = DEFAULT_TTL_MS,
  clock = Date.now,
} = {}) {
  /** @type {Array<{codeKey: string, owner: string, topic: number, issuedAt: number, expiresAt: number, redeemedAt: number|null, revokedAt: number|null}>} */
  let records = [];

  if (filePath) {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (Array.isArray(raw?.codes)) {
        records = raw.codes.filter(
          (r) => r && typeof r.codeKey === "string" && typeof r.owner === "string"
        );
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
      fs.writeFileSync(tmp, JSON.stringify({ codes: records }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, filePath);
    } catch {}
  }

  function issue(owner, topic = 0, { issuedAt = null, controllerChallenge = null } = {}) {
    const ownerStr = String(owner || "").trim();
    if (!isValidOwner(ownerStr)) {
      throw Object.assign(new Error("Invalid Telegram user"), { status: 400 });
    }
    const topicNum = Number.isInteger(Number(topic)) && Number(topic) >= 0 ? Number(topic) : 0;
    const now = clock();
    const ts = Number.isFinite(Number(issuedAt)) && issuedAt !== null ? Number(issuedAt) : now;
    prune(now);

    // Revoke any previous active codes for this owner when issuing a fresh active code
    if (ts + ttlMs > now) {
      for (const r of records) {
        if (r.owner === ownerStr && !r.redeemedAt && !r.revokedAt) {
          r.revokedAt = now;
        }
      }
    }

    let codeKey = encodeLoginCodeKey(ts);
    let guard = 0;
    while (records.some((r) => r.codeKey === codeKey) && guard++ < 16) {
      codeKey = encodeLoginCodeKey(ts);
    }

    const rec = {
      codeKey,
      controllerChallenge,
      owner: ownerStr,
      topic: topicNum,
      issuedAt: ts,
      expiresAt: ts + ttlMs,
      redeemedAt: null,
      revokedAt: null,
    };
    records.push(rec);
    persist();
    return {
      code: formatLoginCode(codeKey),
      owner: ownerStr,
      topic: topicNum,
      issuedAt: ts,
      expiresAt: rec.expiresAt,
    };
  }

  function redeem(rawCode, challenge = null) {
    const key = normalizeLoginCode(rawCode);
    const embeddedTs = decodeLoginCodeTimestamp(key);
    const now = clock();
    if (key.length !== CODE_LEN || embeddedTs === null) {
      throw Object.assign(new Error("Код устарел"), { status: 410 });
    }
    // Check timestamp embedded right inside the code first
    if (now - embeddedTs > ttlMs + TIME_BUCKET_MS || embeddedTs > now + TIME_BUCKET_MS) {
      throw Object.assign(new Error("Код устарел"), { status: 410 });
    }
    let rec = null;
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i].codeKey === key) {
        rec = records[i];
        break;
      }
    }
    if (!rec || rec.revokedAt || now > rec.expiresAt) {
      throw Object.assign(new Error("Код устарел"), { status: 410 });
    }
    if (rec.redeemedAt && now - rec.redeemedAt > REUSE_GRACE_MS) {
      throw Object.assign(new Error("Код устарел"), { status: 410 });
    }
    const telegramLogin = typeof challenge === 'string' && challenge.length === 64 && rec.controllerChallenge === challenge;
    if (!telegramLogin && rec.controllerChallenge) { delete rec.controllerChallenge; persist(); }
    if (!rec.redeemedAt) {
      rec.redeemedAt = now;
      persist();
    }
    return {
      ok: true,
      owner: rec.owner,
      topic: rec.topic,
      ...(telegramLogin ? { telegramLogin: true } : {}),
    };
  }

  return { issue, redeem };
}
