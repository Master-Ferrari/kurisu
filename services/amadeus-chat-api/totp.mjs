import crypto from "node:crypto";

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_LOOKUP = (() => {
  const table = new Int8Array(128).fill(-1);
  for (let i = 0; i < BASE32_ALPHABET.length; i++) {
    const upper = BASE32_ALPHABET.charCodeAt(i);
    table[upper] = i;
    const lower = BASE32_ALPHABET.toLowerCase().charCodeAt(i);
    table[lower] = i;
  }
  return table;
})();

export const RECOVERY_CODE_ALPHABET = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const RECOVERY_CODE_LEN = 12;
const TOTP_KDF_CONTEXT = "amadeus-totp-secret-v1";

function badRequest(message) {
  return Object.assign(new Error(message), { status: 400, statusCode: 400 });
}

export function encodeBase32(buf) {
  let bytes;
  if (Buffer.isBuffer(buf) || buf instanceof Uint8Array) {
    bytes = buf;
  } else if (typeof buf === "string") {
    bytes = Buffer.from(buf, "utf8");
  } else {
    throw badRequest("Expected Buffer, Uint8Array, or string for Base32 encoding");
  }
  if (bytes.length === 0) return "";

  let out = "";
  let bits = 0;
  let value = 0;
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      out += BASE32_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += BASE32_ALPHABET[(value << (5 - bits)) & 31];
  }
  return out;
}

export function decodeBase32(raw) {
  if (typeof raw !== "string") {
    throw badRequest("Base32 input must be a string");
  }
  const clean = raw.replace(/[\s\-=]+/g, "");
  if (clean.length === 0) return Buffer.alloc(0);

  const out = [];
  let bits = 0;
  let value = 0;
  for (let i = 0; i < clean.length; i++) {
    const code = clean.charCodeAt(i);
    const digit = code < 128 ? BASE32_LOOKUP[code] : -1;
    if (digit < 0) {
      throw badRequest(`Invalid Base32 character: "${clean[i]}"`);
    }
    value = (value << 5) | digit;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 0xff);
      bits -= 8;
    }
  }
  return Buffer.from(out);
}

export function generateTotpSecret(byteLength = 20) {
  if (!Number.isInteger(byteLength) || byteLength < 10 || byteLength > 128) {
    throw badRequest("TOTP secret byteLength must be an integer between 10 and 128");
  }
  const secretBytes = crypto.randomBytes(byteLength);
  const secretBase32 = encodeBase32(secretBytes);
  return { secretBase32, secretBytes };
}

function decodeSecretKey(secretBase32) {
  const keyBytes =
    Buffer.isBuffer(secretBase32) || secretBase32 instanceof Uint8Array
      ? Buffer.from(secretBase32)
      : decodeBase32(secretBase32);
  if (keyBytes.length === 0) {
    throw badRequest("TOTP secret must not be empty");
  }
  return keyBytes;
}

function validateTotpParams(periodSec, digits) {
  if (!Number.isFinite(periodSec) || periodSec <= 0) {
    throw badRequest("periodSec must be a positive number");
  }
  if (!Number.isInteger(digits) || digits < 4 || digits > 10) {
    throw badRequest("digits must be an integer between 4 and 10");
  }
}

function computeHotpStep(keyBytes, step, digits) {
  if (!Number.isInteger(step) || step < 0) {
    throw badRequest("TOTP time step must be a non-negative integer");
  }
  const counterBuf = Buffer.alloc(8);
  counterBuf.writeBigUInt64BE(BigInt(step), 0);

  const hmac = crypto.createHmac("sha1", keyBytes).update(counterBuf).digest();
  const offset = hmac[hmac.length - 1] & 0x0f;
  const binary =
    (((hmac[offset] & 0x7f) << 24) |
      ((hmac[offset + 1] & 0xff) << 16) |
      ((hmac[offset + 2] & 0xff) << 8) |
      (hmac[offset + 3] & 0xff)) >>>
    0;
  const otp = binary % 10 ** digits;
  return String(otp).padStart(digits, "0");
}

export function computeTotp(
  secretBase32,
  { timestampMs = Date.now(), periodSec = 30, digits = 6, stepOffset = 0 } = {}
) {
  const keyBytes = decodeSecretKey(secretBase32);
  validateTotpParams(periodSec, digits);
  if (!Number.isFinite(timestampMs)) {
    throw badRequest("timestampMs must be a finite number");
  }
  if (!Number.isInteger(stepOffset)) {
    throw badRequest("stepOffset must be an integer");
  }
  const currentStep = Math.floor(timestampMs / (periodSec * 1000));
  return computeHotpStep(keyBytes, currentStep + stepOffset, digits);
}

function buildOrderedDeltas(minAbs, maxAbs) {
  const deltas = [];
  for (let abs = minAbs; abs <= maxAbs; abs++) {
    if (abs === 0) {
      deltas.push(0);
    } else {
      deltas.push(-abs, abs);
    }
  }
  return deltas;
}

export function verifyTotpCode(
  secretBase32,
  rawCode,
  { timestampMs = Date.now(), periodSec = 30, digits = 6, window = 1, lastUsedStep = null } = {}
) {
  const keyBytes = decodeSecretKey(secretBase32);
  validateTotpParams(periodSec, digits);
  if (!Number.isFinite(timestampMs)) {
    throw badRequest("timestampMs must be a finite number");
  }
  if (!Number.isInteger(window) || window < 0 || window > 100) {
    throw badRequest("window must be an integer between 0 and 100");
  }

  if (typeof rawCode !== "string") {
    return { ok: false, reason: "invalid" };
  }
  const cleanCode = rawCode.replace(/[\s\-]+/g, "");
  if (cleanCode.length !== digits || !/^\d+$/.test(cleanCode)) {
    return { ok: false, reason: "invalid" };
  }

  const codeBuf = Buffer.from(cleanCode, "ascii");
  const currentStep = Math.floor(timestampMs / (periodSec * 1000));

  let matchedStep = null;
  for (const delta of buildOrderedDeltas(0, window)) {
    const step = currentStep + delta;
    if (step < 0) continue;
    const candidateBuf = Buffer.from(computeHotpStep(keyBytes, step, digits), "ascii");
    if (crypto.timingSafeEqual(codeBuf, candidateBuf) && matchedStep === null) {
      matchedStep = step;
    }
  }

  if (matchedStep !== null) {
    if (Number.isInteger(lastUsedStep) && matchedStep <= lastUsedStep) {
      return { ok: false, reason: "replay" };
    }
    return {
      ok: true,
      step: matchedStep,
      deltaSteps: matchedStep - currentStep,
    };
  }

  const extendedWindow = 10;
  if (window < extendedWindow) {
    let skewStep = null;
    for (const delta of buildOrderedDeltas(window + 1, extendedWindow)) {
      const step = currentStep + delta;
      if (step < 0) continue;
      const candidateBuf = Buffer.from(computeHotpStep(keyBytes, step, digits), "ascii");
      if (crypto.timingSafeEqual(codeBuf, candidateBuf) && skewStep === null) {
        skewStep = step;
      }
    }
    if (skewStep !== null) {
      return {
        ok: false,
        reason: "clock_skew",
        skewSec: (skewStep - currentStep) * periodSec,
      };
    }
  }

  return { ok: false, reason: "invalid" };
}

export function buildOtpAuthUri({
  secretBase32,
  handle,
  issuer = "Amadeus",
  digits = 6,
  periodSec = 30,
} = {}) {
  const secretBytes = decodeBase32(secretBase32);
  if (secretBytes.length === 0) {
    throw badRequest("TOTP secret must not be empty");
  }
  validateTotpParams(periodSec, digits);
  if (!Number.isInteger(periodSec)) {
    throw badRequest("periodSec must be an integer");
  }

  const cleanSecret = encodeBase32(secretBytes);
  const cleanHandle = String(handle ?? "")
    .trim()
    .replace(/^@+/, "")
    .trim();
  if (!cleanHandle) {
    throw badRequest("TOTP account handle is required");
  }
  const cleanIssuer = String(issuer ?? "")
    .trim()
    .replace(/:/g, "");
  if (!cleanIssuer) {
    throw badRequest("TOTP issuer is required");
  }

  const label = `${encodeURIComponent(cleanIssuer)}:${encodeURIComponent(cleanHandle)}`;
  const query = [
    `secret=${encodeURIComponent(cleanSecret)}`,
    `issuer=${encodeURIComponent(cleanIssuer)}`,
    "algorithm=SHA1",
    `digits=${digits}`,
    `period=${periodSec}`,
  ].join("&");

  return `otpauth://totp/${label}?${query}`;
}

function deriveTotpEncryptionKey(masterKey) {
  let keyBytes;
  if (Buffer.isBuffer(masterKey) || masterKey instanceof Uint8Array) {
    keyBytes = Buffer.from(masterKey);
  } else if (typeof masterKey === "string") {
    keyBytes = Buffer.from(masterKey, "utf8");
  } else {
    throw badRequest("masterKey must be a non-empty string or Buffer");
  }
  if (keyBytes.length === 0) {
    throw badRequest("masterKey must not be empty");
  }
  const derived = crypto.hkdfSync(
    "sha256",
    keyBytes,
    Buffer.alloc(0),
    Buffer.from(TOTP_KDF_CONTEXT, "utf8"),
    32
  );
  return Buffer.from(derived);
}

function decodeStrictBase64Url(segment, label) {
  if (typeof segment !== "string" || !/^[A-Za-z0-9_-]+$/.test(segment)) {
    throw badRequest(`Invalid encrypted TOTP ${label}`);
  }
  const buf = Buffer.from(segment, "base64url");
  if (buf.toString("base64url") !== segment) {
    throw badRequest(`Non-canonical Base64URL in encrypted TOTP ${label}`);
  }
  return buf;
}

export function encryptTotpSecret(secretBase32, masterKey) {
  const secretBytes = decodeBase32(secretBase32);
  if (secretBytes.length === 0) {
    throw badRequest("TOTP secret must not be empty");
  }
  const aesKey = deriveTotpEncryptionKey(masterKey);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", aesKey, iv, { authTagLength: 16 });
  cipher.setAAD(Buffer.from(TOTP_KDF_CONTEXT, "utf8"));
  const ct = Buffer.concat([cipher.update(Buffer.from(secretBase32, "utf8")), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `v1.${iv.toString("base64url")}.${tag.toString("base64url")}.${ct.toString("base64url")}`;
}

export function decryptTotpSecret(payload, masterKey) {
  if (typeof payload !== "string") {
    throw badRequest("Encrypted TOTP payload must be a string");
  }
  const parts = payload.split(".");
  if (parts.length !== 4 || parts[0] !== "v1") {
    throw badRequest("Unsupported encrypted TOTP payload format");
  }
  const aesKey = deriveTotpEncryptionKey(masterKey);
  const iv = decodeStrictBase64Url(parts[1], "iv");
  const tag = decodeStrictBase64Url(parts[2], "tag");
  const ct = decodeStrictBase64Url(parts[3], "ciphertext");
  if (iv.length !== 12 || tag.length !== 16 || ct.length === 0) {
    throw badRequest("Invalid encrypted TOTP payload lengths");
  }

  const decipher = crypto.createDecipheriv("aes-256-gcm", aesKey, iv, { authTagLength: 16 });
  decipher.setAAD(Buffer.from(TOTP_KDF_CONTEXT, "utf8"));
  decipher.setAuthTag(tag);
  const plain = Buffer.concat([decipher.update(ct), decipher.final()]).toString("utf8");
  if (decodeBase32(plain).length === 0) {
    throw badRequest("Decrypted TOTP secret is empty");
  }
  return plain;
}

export function normalizeRecoveryCode(raw) {
  return String(raw ?? "")
    .toUpperCase()
    .replace(/[^A-Z0-9]/g, "");
}

export function formatRecoveryCode(clean) {
  const norm = normalizeRecoveryCode(clean);
  if (norm.length !== RECOVERY_CODE_LEN) {
    throw badRequest(`Recovery code must be ${RECOVERY_CODE_LEN} alphanumeric characters`);
  }
  return `${norm.slice(0, 4)}-${norm.slice(4, 8)}-${norm.slice(8, 12)}`;
}

export function hashRecoveryCode(rawCode, saltHex = crypto.randomBytes(16).toString("hex")) {
  const clean = normalizeRecoveryCode(rawCode);
  if (!clean) {
    throw badRequest("Recovery code must not be empty");
  }
  if (typeof saltHex !== "string" || !/^[0-9a-fA-F]{32}$/.test(saltHex)) {
    throw badRequest("saltHex must be a 32-character (16-byte) hex string");
  }
  const cleanSalt = saltHex.toLowerCase();
  const digest = crypto
    .createHash("sha256")
    .update(`${cleanSalt}:${clean}`, "utf8")
    .digest("hex");
  return `v1:${cleanSalt}:${digest}`;
}

export function verifyRecoveryCode(rawCode, storedHash) {
  if (typeof rawCode !== "string" || typeof storedHash !== "string") {
    return false;
  }
  const clean = normalizeRecoveryCode(rawCode);
  if (!clean) return false;

  const parts = storedHash.split(":");
  if (parts.length !== 3 || parts[0] !== "v1") return false;
  const [, saltHex, digestHex] = parts;
  if (!/^[0-9a-fA-F]{32}$/.test(saltHex) || !/^[0-9a-fA-F]{64}$/.test(digestHex)) {
    return false;
  }

  const expectedHash = hashRecoveryCode(clean, saltHex.toLowerCase());
  const expectedDigest = Buffer.from(expectedHash.slice(36), "hex");
  const actualDigest = Buffer.from(digestHex.toLowerCase(), "hex");
  return crypto.timingSafeEqual(expectedDigest, actualDigest);
}

export function generateRecoveryCodes(count = 8) {
  if (!Number.isInteger(count) || count < 1 || count > 64) {
    throw badRequest("Recovery code count must be an integer between 1 and 64");
  }
  const codes = [];
  const hashes = [];
  const seen = new Set();

  while (codes.length < count) {
    const rnd = crypto.randomBytes(RECOVERY_CODE_LEN);
    let raw = "";
    for (let i = 0; i < RECOVERY_CODE_LEN; i++) {
      raw += RECOVERY_CODE_ALPHABET[rnd[i] & 31];
    }
    if (seen.has(raw)) continue;
    seen.add(raw);
    const formatted = formatRecoveryCode(raw);
    const saltHex = crypto.randomBytes(16).toString("hex");
    codes.push(formatted);
    hashes.push(hashRecoveryCode(raw, saltHex));
  }

  return { codes, hashes };
}
