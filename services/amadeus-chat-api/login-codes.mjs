import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { isValidOwner } from "./user-scope.mjs";

const CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789"; // 32 unambiguous chars (no 0/O/1/I)
const CODE_LEN = 8;
const DEFAULT_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const RETAIN_MS = 7 * 24 * 60 * 60 * 1000; // keep expired/revoked entries 7d for clear error reporting
const REUSE_GRACE_MS = 5 * 60 * 1000; // allow immediate retry within 5 min if network blipped

export function normalizeLoginCode(raw) {
  return String(raw || "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

export function formatLoginCode(key) {
  return `${key.slice(0, 4)}-${key.slice(4)}`;
}

function generateCodeKey() {
  const bytes = crypto.randomBytes(CODE_LEN);
  let out = "";
  for (let i = 0; i < CODE_LEN; i++) {
    out += CODE_ALPHABET[bytes[i] & 31];
  }
  return out;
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

  function issue(owner, topic = 0) {
    const ownerStr = String(owner || "").trim();
    if (!isValidOwner(ownerStr)) {
      throw Object.assign(new Error("Invalid Telegram user"), { status: 400 });
    }
    const topicNum = Number.isInteger(Number(topic)) && Number(topic) >= 0 ? Number(topic) : 0;
    const now = clock();
    prune(now);

    // Revoke any previous active codes for this owner when regenerating
    for (const r of records) {
      if (r.owner === ownerStr && !r.redeemedAt && !r.revokedAt) {
        r.revokedAt = now;
      }
    }

    let codeKey = generateCodeKey();
    let guard = 0;
    while (records.some((r) => r.codeKey === codeKey) && guard++ < 16) {
      codeKey = generateCodeKey();
    }

    const rec = {
      codeKey,
      owner: ownerStr,
      topic: topicNum,
      issuedAt: now,
      expiresAt: now + ttlMs,
      redeemedAt: null,
      revokedAt: null,
    };
    records.push(rec);
    persist();
    return {
      code: formatLoginCode(codeKey),
      owner: ownerStr,
      topic: topicNum,
      expiresAt: rec.expiresAt,
    };
  }

  function redeem(rawCode) {
    const key = normalizeLoginCode(rawCode);
    if (key.length !== CODE_LEN) {
      throw Object.assign(new Error("Неверный код"), { status: 403 });
    }
    const now = clock();
    let rec = null;
    for (let i = records.length - 1; i >= 0; i--) {
      if (records[i].codeKey === key) {
        rec = records[i];
        break;
      }
    }
    if (!rec) {
      throw Object.assign(new Error("Неверный код"), { status: 403 });
    }
    if (rec.revokedAt) {
      throw Object.assign(new Error("Код устарел — используй новый код из Telegram"), { status: 410 });
    }
    if (now > rec.expiresAt) {
      throw Object.assign(new Error("Код просрочился — нажми «Перегенерировать код» в Telegram"), { status: 410 });
    }
    if (rec.redeemedAt && now - rec.redeemedAt > REUSE_GRACE_MS) {
      throw Object.assign(new Error("Код уже использован — перегенерируй его в Telegram"), { status: 410 });
    }
    if (!rec.redeemedAt) {
      rec.redeemedAt = now;
      persist();
    }
    return {
      ok: true,
      owner: rec.owner,
      topic: rec.topic,
    };
  }

  return { issue, redeem };
}
