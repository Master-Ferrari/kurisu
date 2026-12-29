import assert from "node:assert/strict";
import crypto from "node:crypto";
import { test } from "node:test";

import {
  RECOVERY_CODE_ALPHABET,
  buildOtpAuthUri,
  computeTotp,
  decodeBase32,
  decryptTotpSecret,
  encodeBase32,
  encryptTotpSecret,
  formatRecoveryCode,
  generateRecoveryCodes,
  generateTotpSecret,
  hashRecoveryCode,
  normalizeRecoveryCode,
  verifyRecoveryCode,
  verifyTotpCode,
} from "./totp.mjs";

import { encodeQrMatrix, renderQrMonoLines } from "./public/modules/qr-mono.js";

// Official ISO/IEC 18004 Annex C Format Information table (index = (ecBits << 3) | mask)
const ISO_FORMAT_TABLE = [
  0x5412, 0x5125, 0x5e7c, 0x5b4b, 0x45f9, 0x40ce, 0x4f97, 0x4aa0, // M (00), masks 0..7
  0x77c4, 0x72f3, 0x7daa, 0x789d, 0x662f, 0x6318, 0x6c41, 0x6976, // L (01), masks 0..7
  0x1689, 0x13be, 0x1ce7, 0x19d0, 0x0762, 0x0255, 0x0d0c, 0x083b, // H (10), masks 0..7
  0x355f, 0x3068, 0x3f31, 0x3a06, 0x24b4, 0x2183, 0x2eda, 0x2bed, // Q (11), masks 0..7
];

// Official ISO/IEC 18004 Annex D Version Information table for versions 7..10
const ISO_VERSION_TABLE = {
  7: 0x07c94,
  8: 0x085bc,
  9: 0x09a99,
  10: 0x0a4d3,
};

const TOTAL_CW = [0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346];
const ALIGN_TABLE = [
  [],
  [],
  [6, 18],
  [6, 22],
  [6, 26],
  [6, 30],
  [6, 34],
  [6, 22, 38],
  [6, 24, 42],
  [6, 26, 46],
  [6, 28, 50],
];
const EC_PER_BLOCK = {
  L: [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
  M: [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26],
  Q: [0, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24],
  H: [0, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28],
};
const BLOCK_COUNTS = {
  L: [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
  M: [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5],
  Q: [0, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8],
  H: [0, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8],
};

// Independent GF(256) multiply for Reed-Solomon syndrome verification
function gfMulVerify(a, b) {
  let res = 0;
  let aa = a;
  let bb = b;
  while (bb > 0) {
    if (bb & 1) res ^= aa;
    aa <<= 1;
    if (aa & 0x100) aa ^= 0x11d;
    bb >>>= 1;
  }
  return res;
}

function gfPowAlpha(exp) {
  let x = 1;
  for (let i = 0; i < exp; i++) {
    x = gfMulVerify(x, 2);
  }
  return x;
}

function unpackMonoLinesToMatrix(lines, { quiet = 1, invert = false } = {}) {
  assert.ok(Array.isArray(lines) && lines.length > 0);
  const width = [...lines[0]].length;
  for (const line of lines) {
    assert.equal([...line].length, width, "All QR mono lines must have identical character width");
    assert.match(line, /^[█▀▄ ]+$/, "QR mono lines must use only half-block Unicode glyphs");
  }

  const size = width - quiet * 2;
  assert.equal(lines.length, Math.ceil((size + quiet * 2) / 2));

  function readModuleOn(px, py) {
    const ch = [...lines[py >>> 1]][px];
    const isBottom = (py & 1) === 1;
    if (ch === "█") return true;
    if (ch === " ") return false;
    if (ch === "▀") return !isBottom;
    if (ch === "▄") return isBottom;
    throw new Error(`Unexpected glyph: ${ch}`);
  }

  // Verify quiet zone modules are all light (false after de-inverting)
  const paddedSize = size + quiet * 2;
  for (let py = 0; py < paddedSize; py++) {
    for (let px = 0; px < paddedSize; px++) {
      const inside =
        px >= quiet && px < quiet + size && py >= quiet && py < quiet + size;
      if (!inside) {
        const on = readModuleOn(px, py);
        const isDark = invert ? !on : on;
        assert.equal(isDark, false, `Quiet zone module (${px},${py}) must be light`);
      }
    }
  }

  const matrix = [];
  for (let y = 0; y < size; y++) {
    const row = [];
    for (let x = 0; x < size; x++) {
      const on = readModuleOn(x + quiet, y + quiet);
      row.push(invert ? !on : on);
    }
    matrix.push(row);
  }
  return matrix;
}

// Independent ISO/IEC 18004 QR matrix inspector & decoder
function verifyAndDecodeQrMatrix(matrix) {
  const size = matrix.length;
  assert.equal((size - 17) % 4, 0, "Invalid QR matrix dimension");
  const version = (size - 17) / 4;
  assert.ok(version >= 1 && version <= 10);
  for (const row of matrix) {
    assert.equal(row.length, size);
    for (const cell of row) assert.equal(typeof cell, "boolean");
  }

  const reserved = Array.from({ length: size }, () => new Array(size).fill(false));
  const mark = (x, y) => {
    assert.equal(reserved[y][x], false, `Collision on function module (${x},${y})`);
    reserved[y][x] = true;
  };

  // Check 3 finder patterns + 1-module white separators
  const checkFinder = (fx, fy) => {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const x = fx + dx;
        const y = fy + dy;
        if (x < 0 || x >= size || y < 0 || y >= size) continue;
        mark(x, y);
        if (dx >= 0 && dx < 7 && dy >= 0 && dy < 7) {
          const expected = Math.max(Math.abs(dx - 3), Math.abs(dy - 3)) !== 2;
          assert.equal(matrix[y][x], expected, `Finder mismatch at (${x},${y})`);
        } else {
          assert.equal(matrix[y][x], false, `Separator must be light at (${x},${y})`);
        }
      }
    }
  };
  checkFinder(0, 0);
  checkFinder(size - 7, 0);
  checkFinder(0, size - 7);

  // Check alignment patterns first (may coincide with timing row/col 6 on v7..10)
  const coords = ALIGN_TABLE[version];
  for (let iy = 0; iy < coords.length; iy++) {
    for (let ix = 0; ix < coords.length; ix++) {
      if (
        (ix === 0 && iy === 0) ||
        (ix === coords.length - 1 && iy === 0) ||
        (ix === 0 && iy === coords.length - 1)
      ) {
        continue;
      }
      const cx = coords[ix];
      const cy = coords[iy];
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const x = cx + dx;
          const y = cy + dy;
          mark(x, y);
          const expected = Math.max(Math.abs(dx), Math.abs(dy)) !== 1;
          assert.equal(matrix[y][x], expected, `Alignment mismatch at (${x},${y})`);
        }
      }
    }
  }

  // Check timing lines (row 6 and col 6)
  for (let i = 8; i <= size - 9; i++) {
    const expected = i % 2 === 0;
    assert.equal(matrix[6][i], expected, `Horizontal timing mismatch at x=${i}`);
    assert.equal(matrix[i][6], expected, `Vertical timing mismatch at y=${i}`);
    if (!reserved[6][i]) mark(i, 6);
    if (!reserved[i][6]) mark(6, i);
  }

  // Dark module
  assert.equal(matrix[4 * version + 9][8], true, "Dark module must be dark");
  mark(8, 4 * version + 9);

  // Read & verify both copies of Format Information
  let format1 = 0;
  for (let i = 0; i <= 5; i++) {
    mark(8, i);
    if (matrix[i][8]) format1 |= 1 << i;
  }
  mark(8, 7);
  if (matrix[7][8]) format1 |= 1 << 6;
  mark(8, 8);
  if (matrix[8][8]) format1 |= 1 << 7;
  mark(7, 8);
  if (matrix[8][7]) format1 |= 1 << 8;
  for (let i = 9; i < 15; i++) {
    mark(14 - i, 8);
    if (matrix[8][14 - i]) format1 |= 1 << i;
  }

  let format2 = 0;
  for (let i = 0; i < 8; i++) {
    mark(size - 1 - i, 8);
    if (matrix[8][size - 1 - i]) format2 |= 1 << i;
  }
  for (let i = 8; i < 15; i++) {
    mark(8, size - 15 + i);
    if (matrix[size - 15 + i][8]) format2 |= 1 << i;
  }

  assert.equal(format1, format2, "Both Format Info copies must match");
  const formatIdx = ISO_FORMAT_TABLE.indexOf(format1);
  assert.notEqual(formatIdx, -1, `Format bits 0x${format1.toString(16)} not in ISO Annex C table`);
  const ecBits = formatIdx >>> 3;
  const mask = formatIdx & 7;
  const ec = ["M", "L", "H", "Q"][ecBits];

  // Read & verify both copies of Version Information (versions 7..10)
  if (version >= 7) {
    let ver1 = 0;
    let ver2 = 0;
    for (let i = 0; i < 18; i++) {
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      mark(b, a);
      mark(a, b);
      if (matrix[a][b]) ver1 |= 1 << i;
      if (matrix[b][a]) ver2 |= 1 << i;
    }
    assert.equal(ver1, ver2, "Both Version Info copies must match");
    assert.equal(ver1, ISO_VERSION_TABLE[version], `Version info mismatch for v${version}`);
  }

  // Unmask & extract zigzag bitstream
  const maskFn = (x, y) => {
    switch (mask) {
      case 0:
        return (y + x) % 2 === 0;
      case 1:
        return y % 2 === 0;
      case 2:
        return x % 3 === 0;
      case 3:
        return (y + x) % 3 === 0;
      case 4:
        return (Math.floor(y / 2) + Math.floor(x / 3)) % 2 === 0;
      case 5:
        return ((y * x) % 2) + ((y * x) % 3) === 0;
      case 6:
        return (((y * x) % 2) + ((y * x) % 3)) % 2 === 0;
      case 7:
        return (((y + x) % 2) + ((y * x) % 3)) % 2 === 0;
      default:
        throw new Error(`Invalid mask ${mask}`);
    }
  };

  const rawBits = [];
  let upward = true;
  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let s = 0; s < size; s++) {
      const y = upward ? size - 1 - s : s;
      for (let dx = 0; dx < 2; dx++) {
        const x = right - dx;
        if (reserved[y][x]) continue;
        const unmasked = maskFn(x, y) ? !matrix[y][x] : matrix[y][x];
        rawBits.push(unmasked ? 1 : 0);
      }
    }
    upward = !upward;
  }

  const totalCw = TOTAL_CW[version];
  assert.ok(rawBits.length >= totalCw * 8);
  // Remainder bits must all be 0
  for (let i = totalCw * 8; i < rawBits.length; i++) {
    assert.equal(rawBits[i], 0, "Remainder bits must be zero");
  }

  const codewords = new Uint8Array(totalCw);
  for (let i = 0; i < totalCw; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) b = (b << 1) | rawBits[i * 8 + j];
    codewords[i] = b;
  }

  // De-interleave blocks and verify Reed-Solomon syndromes over GF(256)
  const ecPerBlock = EC_PER_BLOCK[ec][version];
  const numBlocks = BLOCK_COUNTS[ec][version];
  const numLong = totalCw % numBlocks;
  const numShort = numBlocks - numLong;
  const shortDataLen = Math.floor(totalCw / numBlocks) - ecPerBlock;
  const maxDataLen = shortDataLen + (numLong > 0 ? 1 : 0);

  const dataBlocks = Array.from({ length: numBlocks }, (_, b) =>
    new Uint8Array(shortDataLen + (b < numShort ? 0 : 1))
  );
  const ecBlocks = Array.from({ length: numBlocks }, () => new Uint8Array(ecPerBlock));

  let pos = 0;
  for (let col = 0; col < maxDataLen; col++) {
    for (let b = 0; b < numBlocks; b++) {
      if (col < dataBlocks[b].length) dataBlocks[b][col] = codewords[pos++];
    }
  }
  for (let col = 0; col < ecPerBlock; col++) {
    for (let b = 0; b < numBlocks; b++) {
      ecBlocks[b][col] = codewords[pos++];
    }
  }
  assert.equal(pos, totalCw);

  // Verify every Reed-Solomon block has 0 syndrome at alpha^0 .. alpha^(ecPerBlock - 1)
  const allData = [];
  for (let b = 0; b < numBlocks; b++) {
    const fullBlock = new Uint8Array(dataBlocks[b].length + ecPerBlock);
    fullBlock.set(dataBlocks[b], 0);
    fullBlock.set(ecBlocks[b], dataBlocks[b].length);
    for (let r = 0; r < ecPerBlock; r++) {
      const root = gfPowAlpha(r);
      let syn = 0;
      for (let k = 0; k < fullBlock.length; k++) {
        syn = gfMulVerify(syn, root) ^ fullBlock[k];
      }
      assert.equal(syn, 0, `Non-zero RS syndrome at block ${b}, root alpha^${r}`);
    }
    for (const byte of dataBlocks[b]) allData.push(byte);
  }

  // Parse Byte mode payload
  const dataBits = [];
  for (const byte of allData) {
    for (let j = 7; j >= 0; j--) dataBits.push((byte >>> j) & 1);
  }
  let bitCursor = 0;
  const readBits = (n) => {
    let v = 0;
    for (let i = 0; i < n; i++) v = (v << 1) | dataBits[bitCursor++];
    return v;
  };

  const mode = readBits(4);
  assert.equal(mode, 0b0100, "Expected Byte mode indicator 0100");
  const countBits = version <= 9 ? 8 : 16;
  const byteLen = readBits(countBits);
  const payload = new Uint8Array(byteLen);
  for (let i = 0; i < byteLen; i++) {
    payload[i] = readBits(8);
  }

  // Verify terminator & pad bytes 0xEC / 0x11
  const termLen = Math.min(4, dataBits.length - bitCursor);
  assert.equal(readBits(termLen), 0);
  const rem = (8 - (bitCursor % 8)) % 8;
  if (rem > 0) assert.equal(readBits(rem), 0);
  let padIdx = 0;
  while (bitCursor < dataBits.length) {
    assert.equal(readBits(8), padIdx % 2 === 0 ? 0xec : 0x11);
    padIdx++;
  }

  return {
    version,
    ec,
    mask,
    text: new TextDecoder("utf-8", { fatal: true }).decode(payload),
  };
}

test("RFC 4648 Base32 encodeBase32 / decodeBase32 vectors and validation", () => {
  const vectors = [
    ["", ""],
    ["f", "MY"],
    ["fo", "MZXQ"],
    ["foo", "MZXW6"],
    ["foob", "MZXW6YQ"],
    ["fooba", "MZXW6YTB"],
    ["foobar", "MZXW6YTBOI"],
  ];

  for (const [plain, expectedB32] of vectors) {
    assert.equal(encodeBase32(Buffer.from(plain, "utf8")), expectedB32);
    assert.equal(decodeBase32(expectedB32).toString("utf8"), plain);
  }

  // Case-insensitive + ignores spaces, hyphens, and '=' padding
  assert.equal(decodeBase32("mzxw-6ytb oi======").toString("utf8"), "foobar");
  assert.equal(decodeBase32("  ===  ").length, 0);

  for (let len = 1; len <= 40; len++) {
    const rnd = crypto.randomBytes(len);
    assert.deepEqual(decodeBase32(encodeBase32(rnd)), rnd);
  }

  for (const invalid of ["0123", "ABCD8", "ABCD1", "ABC_DEF", "JBSW!3DP", "КУРИСУ"]) {
    assert.throws(
      () => decodeBase32(invalid),
      (err) => err instanceof Error && err.status === 400
    );
  }
  assert.throws(
    () => decodeBase32(null),
    (err) => err instanceof Error && err.status === 400
  );
});

test("RFC 4226 and RFC 6238 official SHA1 TOTP test vectors", () => {
  const rfcSecretAscii = "12345678901234567890";
  const rfcSecretBase32 = encodeBase32(Buffer.from(rfcSecretAscii, "ascii"));
  assert.equal(rfcSecretBase32, "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");

  // RFC 4226 Appendix D (steps 0..9, 6 digits)
  const rfc4226Expected = [
    "755224",
    "287082",
    "359152",
    "969429",
    "338314",
    "254676",
    "287922",
    "162583",
    "399871",
    "520489",
  ];
  for (let step = 0; step < rfc4226Expected.length; step++) {
    assert.equal(
      computeTotp(rfcSecretBase32, { timestampMs: step * 30_000, periodSec: 30, digits: 6 }),
      rfc4226Expected[step],
      `RFC 4226 mismatch at step ${step}`
    );
  }

  // RFC 6238 Appendix B (SHA1, 8 digits, period 30s)
  const rfc6238Vectors = [
    [59, "94287082"],
    [1111111109, "07081804"],
    [1111111111, "14050471"],
    [1234567890, "89005924"],
    [2000000000, "69279037"],
    [20000000000, "65353130"],
  ];
  for (const [sec, expected] of rfc6238Vectors) {
    assert.equal(
      computeTotp(rfcSecretBase32, { timestampMs: sec * 1000, periodSec: 30, digits: 8 }),
      expected,
      `RFC 6238 mismatch at T=${sec}s`
    );
  }
});

test("verifyTotpCode window ±1, replay protection, clock_skew diagnostics, and invalid inputs", () => {
  const { secretBase32, secretBytes } = generateTotpSecret();
  assert.equal(secretBytes.length, 20);
  assert.equal(secretBase32.length, 32);

  const nowMs = 1_750_000_005_000;
  const currentStep = Math.floor(nowMs / 30_000);

  const codePrev = computeTotp(secretBase32, { timestampMs: nowMs, stepOffset: -1 });
  const codeCurr = computeTotp(secretBase32, { timestampMs: nowMs, stepOffset: 0 });
  const codeNext = computeTotp(secretBase32, { timestampMs: nowMs, stepOffset: 1 });

  // Exact step + formatting spaces/hyphens
  const formattedCode = `${codeCurr.slice(0, 3)}-${codeCurr.slice(3)}`;
  assert.deepEqual(verifyTotpCode(secretBase32, ` ${formattedCode} `, { timestampMs: nowMs }), {
    ok: true,
    step: currentStep,
    deltaSteps: 0,
  });

  // ±1 window
  assert.deepEqual(verifyTotpCode(secretBase32, codePrev, { timestampMs: nowMs }), {
    ok: true,
    step: currentStep - 1,
    deltaSteps: -1,
  });
  assert.deepEqual(verifyTotpCode(secretBase32, codeNext, { timestampMs: nowMs }), {
    ok: true,
    step: currentStep + 1,
    deltaSteps: 1,
  });

  // Replay protection via lastUsedStep
  assert.deepEqual(
    verifyTotpCode(secretBase32, codeCurr, { timestampMs: nowMs, lastUsedStep: currentStep }),
    { ok: false, reason: "replay" }
  );
  assert.deepEqual(
    verifyTotpCode(secretBase32, codePrev, { timestampMs: nowMs, lastUsedStep: currentStep }),
    { ok: false, reason: "replay" }
  );
  assert.deepEqual(
    verifyTotpCode(secretBase32, codeNext, { timestampMs: nowMs, lastUsedStep: currentStep }),
    { ok: true, step: currentStep + 1, deltaSteps: 1 }
  );

  // Clock skew detection within ±10 steps (outside ±1)
  const codePlus4 = computeTotp(secretBase32, { timestampMs: nowMs, stepOffset: 4 });
  assert.deepEqual(verifyTotpCode(secretBase32, codePlus4, { timestampMs: nowMs }), {
    ok: false,
    reason: "clock_skew",
    skewSec: 120,
  });

  const codeMinus7 = computeTotp(secretBase32, { timestampMs: nowMs, stepOffset: -7 });
  assert.deepEqual(verifyTotpCode(secretBase32, codeMinus7, { timestampMs: nowMs }), {
    ok: false,
    reason: "clock_skew",
    skewSec: -210,
  });

  // Outside ±10 steps -> invalid
  const codePlus12 = computeTotp(secretBase32, { timestampMs: nowMs, stepOffset: 12 });
  if (
    codePlus12 !== codePrev &&
    codePlus12 !== codeCurr &&
    codePlus12 !== codeNext
  ) {
    const res12 = verifyTotpCode(secretBase32, codePlus12, { timestampMs: nowMs });
    assert.equal(res12.ok, false);
    if (res12.reason !== "clock_skew") {
      assert.equal(res12.reason, "invalid");
    }
  }

  // Garbage inputs rejected cleanly
  for (const garbage of ["", "12345", "1234567", "12ab56", "---", "00000x", null, undefined, 123456]) {
    assert.deepEqual(verifyTotpCode(secretBase32, garbage, { timestampMs: nowMs }), {
      ok: false,
      reason: "invalid",
    });
  }
});

test("buildOtpAuthUri formats standard otpauth://totp URI with normalized handle", () => {
  const uri = buildOtpAuthUri({
    secretBase32: "jbsw y3dp-ehpk 3pxp",
    handle: "@kurisu",
  });
  assert.equal(
    uri,
    "otpauth://totp/Amadeus:kurisu?secret=JBSWY3DPEHPK3PXP&issuer=Amadeus&algorithm=SHA1&digits=6&period=30"
  );

  const customUri = buildOtpAuthUri({
    secretBase32: "JBSWY3DPEHPK3PXP",
    handle: "@makise.kurisu+lab@fg204",
    issuer: "Amadeus Lab",
    digits: 8,
    periodSec: 60,
  });
  assert.equal(
    customUri,
    "otpauth://totp/Amadeus%20Lab:makise.kurisu%2Blab%40fg204?secret=JBSWY3DPEHPK3PXP&issuer=Amadeus%20Lab&algorithm=SHA1&digits=8&period=60"
  );
});

test("encryptTotpSecret and decryptTotpSecret round-trip and tamper rejection", () => {
  const { secretBase32 } = generateTotpSecret();
  const masterKey = "super-secret-master-key-for-amadeus-core";

  const enc1 = encryptTotpSecret(secretBase32, masterKey);
  const enc2 = encryptTotpSecret(secretBase32, masterKey);
  assert.notEqual(enc1, enc2, "Random GCM IV must make ciphertexts distinct");
  assert.match(enc1, /^v1\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/);

  assert.equal(decryptTotpSecret(enc1, masterKey), secretBase32);
  assert.equal(decryptTotpSecret(enc2, Buffer.from(masterKey, "utf8")), secretBase32);

  // Wrong master key
  assert.throws(() => decryptTotpSecret(enc1, "wrong-master-key"));

  const [ver, iv, tag, ct] = enc1.split(".");
  const flipChar = (s) => (s[0] === "A" ? "B" : "A") + s.slice(1);

  // Tampered auth tag, ciphertext, IV, or version
  assert.throws(() => decryptTotpSecret(`${ver}.${iv}.${flipChar(tag)}.${ct}`, masterKey));
  assert.throws(() => decryptTotpSecret(`${ver}.${iv}.${tag}.${flipChar(ct)}`, masterKey));
  assert.throws(() => decryptTotpSecret(`${ver}.${flipChar(iv)}.${tag}.${ct}`, masterKey));
  assert.throws(() => decryptTotpSecret(`v2.${iv}.${tag}.${ct}`, masterKey));
  assert.throws(() => decryptTotpSecret("malformed", masterKey));
});

test("generateRecoveryCodes, hashRecoveryCode, and verifyRecoveryCode", () => {
  assert.equal(RECOVERY_CODE_ALPHABET.length, 32);
  for (const ambiguous of ["0", "O", "1", "I"]) {
    assert.equal(RECOVERY_CODE_ALPHABET.includes(ambiguous), false);
  }

  assert.equal(normalizeRecoveryCode(" abcd-2345 efgh "), "ABCD2345EFGH");
  assert.equal(formatRecoveryCode("abcd 2345 efgh"), "ABCD-2345-EFGH");

  const { codes, hashes } = generateRecoveryCodes(8);
  assert.equal(codes.length, 8);
  assert.equal(hashes.length, 8);
  assert.equal(new Set(codes).size, 8);

  const salts = new Set();
  for (let i = 0; i < codes.length; i++) {
    assert.match(codes[i], /^[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}-[ABCDEFGHJKLMNPQRSTUVWXYZ23456789]{4}$/);
    assert.match(hashes[i], /^v1:[0-9a-f]{32}:[0-9a-f]{64}$/);
    salts.add(hashes[i].split(":")[1]);

    // Exact, lowercase, without dashes, and with extra spaces
    assert.equal(verifyRecoveryCode(codes[i], hashes[i]), true);
    assert.equal(verifyRecoveryCode(codes[i].toLowerCase().replace(/-/g, " "), hashes[i]), true);

    // Cross-code rejection
    const otherIdx = (i + 1) % codes.length;
    assert.equal(verifyRecoveryCode(codes[i], hashes[otherIdx]), false);
  }
  assert.equal(salts.size, 8, "Each recovery code must use a distinct 16-byte salt");

  // Malformed inputs return false without throwing
  assert.equal(verifyRecoveryCode("", hashes[0]), false);
  assert.equal(verifyRecoveryCode(codes[0], "v1:bad:hash"), false);
  assert.equal(verifyRecoveryCode(null, hashes[0]), false);
});

test("encodeQrMatrix & renderQrMonoLines end-to-end verification for otpauth, invites, and versions 1..10", () => {
  const otpUri = buildOtpAuthUri({
    secretBase32: "JBSWY3DPEHPK3PXP",
    handle: "kurisu",
  });
  const inviteUrl =
    "http://100.84.12.9:24881/app/#inv_7Kx9mP2vQ4nL8wR3tY6zB5cF1hJ4dG8s1234567890ab";
  const longInviteUrl =
    "https://amadeus.example.org/app/#inv_" + "9Km2Pv4Qn8Lw3Rt6Yz5Bc1Fh4Jd8Gs7X".repeat(4);

  const payloads = [
    "",
    "ok",
    "Курису · Amadeus",
    otpUri,
    inviteUrl,
    longInviteUrl,
    "A".repeat(270), // Max-range v10-L payload (~270 bytes)
  ];

  for (const payload of payloads) {
    for (const ecLevel of ["L", "M"]) {
      const byteLen = new TextEncoder().encode(payload).length;
      if (ecLevel === "M" && byteLen > 213) continue; // v10-M max capacity is 213 bytes

      const qr = encodeQrMatrix(payload, { ecLevel });
      assert.equal(qr.size, 17 + 4 * qr.version);
      const decoded = verifyAndDecodeQrMatrix(qr.matrix);
      assert.equal(decoded.version, qr.version);
      assert.equal(decoded.ec, ecLevel);
      assert.equal(decoded.text, payload);

      // Verify renderQrMonoLines packing (normal & inverted) reconstructs exact QR matrix
      for (const invert of [false, true]) {
        const lines = renderQrMonoLines(payload, { ecLevel, quiet: 1, invert });
        const unpacked = unpackMonoLinesToMatrix(lines, { quiet: 1, invert });
        assert.deepEqual(unpacked, qr.matrix);
        assert.equal(verifyAndDecodeQrMatrix(unpacked).text, payload);
      }
    }
  }

  // Explicitly verify compact FrameMono dimensions for otpauth & invite QR codes
  const otpQr = encodeQrMatrix(otpUri, { ecLevel: "L" });
  const otpLines = renderQrMonoLines(otpUri, { ecLevel: "L", quiet: 1 });
  assert.ok(otpQr.version >= 4 && otpQr.version <= 6);
  assert.ok(otpLines.length >= 18 && otpLines.length <= 23);
  assert.ok([...otpLines[0]].length <= 55);

  const invQr = encodeQrMatrix(inviteUrl, { ecLevel: "L" });
  const invLines = renderQrMonoLines(inviteUrl, { ecLevel: "L", quiet: 1 });
  assert.ok(invQr.version >= 4 && invQr.version <= 6);
  assert.ok(invLines.length >= 18 && invLines.length <= 23);
  assert.ok([...invLines[0]].length <= 55);

  // Explicitly exercise every single version 1..10 at both L and M via minVersion
  for (let v = 1; v <= 10; v++) {
    for (const ecLevel of ["L", "M"]) {
      const sample = `v${v}-${ecLevel}-Amadeus`;
      const qr = encodeQrMatrix(sample, { ecLevel, minVersion: v });
      assert.equal(qr.version, v);
      assert.equal(qr.size, 17 + 4 * v);
      const decoded = verifyAndDecodeQrMatrix(qr.matrix);
      assert.equal(decoded.version, v);
      assert.equal(decoded.ec, ecLevel);
      assert.equal(decoded.text, sample);
    }
  }

  // Overflow beyond v10 capacity throws 400 error
  assert.throws(
    () => encodeQrMatrix("X".repeat(272), { ecLevel: "L" }),
    (err) => err instanceof Error && err.status === 400
  );
  assert.throws(
    () => encodeQrMatrix("test", { ecLevel: "INVALID" }),
    (err) => err instanceof Error && err.status === 400
  );
});
