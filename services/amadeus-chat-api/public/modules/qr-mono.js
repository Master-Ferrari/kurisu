// ISO/IEC 18004 QR Code encoder (Byte mode UTF-8, Versions 1..10, EC levels L/M/Q/H)
// Zero dependencies, works identically in browser and Node.js ES modules.

const MIN_VERSION = 1;
const MAX_VERSION = 10;

// Total codewords (data + EC) for versions 1..10 (index 0 unused)
const TOTAL_CODEWORDS = [0, 26, 44, 70, 100, 134, 172, 196, 242, 292, 346];

// Alignment pattern center coordinate lists for versions 1..10 (ISO/IEC 18004 Table E.1)
const ALIGNMENT_COORDS = [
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

// Format info 2-bit EC indicators (ISO/IEC 18004 Table 12)
const EC_FORMAT_BITS = {
  L: 0b01,
  M: 0b00,
  Q: 0b11,
  H: 0b10,
};

// Error correction codewords per block & number of blocks for versions 1..10 (ISO/IEC 18004 Table 9)
const EC_CODEWORDS_PER_BLOCK = {
  L: [0, 7, 10, 15, 20, 26, 18, 20, 24, 30, 18],
  M: [0, 10, 16, 26, 18, 24, 16, 18, 22, 22, 26],
  Q: [0, 13, 22, 18, 26, 18, 24, 18, 22, 20, 24],
  H: [0, 17, 28, 22, 16, 22, 28, 26, 26, 24, 28],
};

const NUM_EC_BLOCKS = {
  L: [0, 1, 1, 1, 1, 1, 2, 2, 2, 2, 4],
  M: [0, 1, 1, 1, 2, 2, 4, 4, 4, 5, 5],
  Q: [0, 1, 1, 2, 2, 4, 4, 6, 6, 8, 8],
  H: [0, 1, 1, 2, 4, 4, 4, 5, 6, 8, 8],
};

// GF(256) lookup tables with primitive polynomial x^8 + x^4 + x^3 + x^2 + 1 (0x11d)
const GF_EXP = new Uint8Array(512);
const GF_LOG = new Uint8Array(256);
{
  let x = 1;
  for (let i = 0; i < 255; i++) {
    GF_EXP[i] = x;
    GF_EXP[i + 255] = x;
    GF_LOG[x] = i;
    x <<= 1;
    if (x & 0x100) x ^= 0x11d;
  }
}

function gfMul(a, b) {
  if (a === 0 || b === 0) return 0;
  return GF_EXP[GF_LOG[a] + GF_LOG[b]];
}

const RS_GENERATOR_CACHE = new Map();

function getRsGenerator(degree) {
  let cached = RS_GENERATOR_CACHE.get(degree);
  if (cached) return cached;

  let poly = new Uint8Array([1]);
  for (let i = 0; i < degree; i++) {
    const root = GF_EXP[i];
    const next = new Uint8Array(poly.length + 1);
    for (let j = 0; j < poly.length; j++) {
      next[j] ^= poly[j];
      next[j + 1] ^= gfMul(poly[j], root);
    }
    poly = next;
  }
  cached = poly.subarray(1);
  RS_GENERATOR_CACHE.set(degree, cached);
  return cached;
}

function computeRsRemainder(data, degree) {
  const gen = getRsGenerator(degree);
  const rem = new Uint8Array(degree);
  for (let i = 0; i < data.length; i++) {
    const factor = data[i] ^ rem[0];
    rem.copyWithin(0, 1);
    rem[degree - 1] = 0;
    if (factor !== 0) {
      for (let j = 0; j < degree; j++) {
        rem[j] ^= gfMul(gen[j], factor);
      }
    }
  }
  return rem;
}

function qrError(message) {
  return Object.assign(new Error(message), { status: 400, statusCode: 400 });
}

function byteModeCountBits(version) {
  return version <= 9 ? 8 : 16;
}

function getTotalDataCodewords(version, ec) {
  return TOTAL_CODEWORDS[version] - EC_CODEWORDS_PER_BLOCK[ec][version] * NUM_EC_BLOCKS[ec][version];
}

function selectVersion(byteLen, ec, minVersion) {
  for (let v = minVersion; v <= MAX_VERSION; v++) {
    const dataBitsCapacity = getTotalDataCodewords(v, ec) * 8;
    const neededBits = 4 + byteModeCountBits(v) + byteLen * 8;
    if (neededBits <= dataBitsCapacity) return v;
  }
  throw qrError(
    `QR payload too large (${byteLen} UTF-8 bytes) for versions 1..${MAX_VERSION} at EC level ${ec}`
  );
}

function buildDataCodewords(utf8Bytes, version, ec) {
  const totalDataCw = getTotalDataCodewords(version, ec);
  const capacityBits = totalDataCw * 8;
  const bits = [];

  function pushBits(val, len) {
    for (let i = len - 1; i >= 0; i--) {
      bits.push((val >>> i) & 1);
    }
  }

  // Byte mode indicator (0100) + character count + raw UTF-8 bytes
  pushBits(0b0100, 4);
  pushBits(utf8Bytes.length, byteModeCountBits(version));
  for (let i = 0; i < utf8Bytes.length; i++) {
    pushBits(utf8Bytes[i], 8);
  }

  // Terminator (up to 4 zero bits)
  const terminatorLen = Math.min(4, capacityBits - bits.length);
  pushBits(0, terminatorLen);

  // Pad to 8-bit boundary
  const remBits = (8 - (bits.length % 8)) % 8;
  pushBits(0, remBits);

  const out = new Uint8Array(totalDataCw);
  const filledBytes = bits.length >>> 3;
  for (let i = 0; i < filledBytes; i++) {
    let b = 0;
    for (let j = 0; j < 8; j++) {
      b = (b << 1) | bits[i * 8 + j];
    }
    out[i] = b;
  }

  // Alternating pad codewords 0xEC, 0x11
  for (let i = filledBytes; i < totalDataCw; i++) {
    out[i] = (i - filledBytes) % 2 === 0 ? 0xec : 0x11;
  }
  return out;
}

function interleaveCodewords(dataCodewords, version, ec) {
  const totalCw = TOTAL_CODEWORDS[version];
  const ecPerBlock = EC_CODEWORDS_PER_BLOCK[ec][version];
  const numBlocks = NUM_EC_BLOCKS[ec][version];

  const numLongBlocks = totalCw % numBlocks;
  const numShortBlocks = numBlocks - numLongBlocks;
  const shortBlockTotalLen = Math.floor(totalCw / numBlocks);
  const shortDataLen = shortBlockTotalLen - ecPerBlock;

  const dataBlocks = [];
  const ecBlocks = [];
  let offset = 0;
  for (let b = 0; b < numBlocks; b++) {
    const dataLen = shortDataLen + (b < numShortBlocks ? 0 : 1);
    const block = dataCodewords.subarray(offset, offset + dataLen);
    offset += dataLen;
    dataBlocks.push(block);
    ecBlocks.push(computeRsRemainder(block, ecPerBlock));
  }

  const maxDataLen = shortDataLen + (numLongBlocks > 0 ? 1 : 0);
  const result = new Uint8Array(totalCw);
  let pos = 0;

  for (let col = 0; col < maxDataLen; col++) {
    for (let b = 0; b < numBlocks; b++) {
      if (col < dataBlocks[b].length) {
        result[pos++] = dataBlocks[b][col];
      }
    }
  }
  for (let col = 0; col < ecPerBlock; col++) {
    for (let b = 0; b < numBlocks; b++) {
      result[pos++] = ecBlocks[b][col];
    }
  }

  return result;
}

function computeFormatBits(ec, mask) {
  const data = (EC_FORMAT_BITS[ec] << 3) | mask;
  let rem = data << 10;
  for (let i = 14; i >= 10; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x537 << (i - 10);
    }
  }
  return ((data << 10) | rem) ^ 0x5412;
}

function computeVersionBits(version) {
  let rem = version << 12;
  for (let i = 17; i >= 12; i--) {
    if ((rem >>> i) & 1) {
      rem ^= 0x1f25 << (i - 12);
    }
  }
  return (version << 12) | rem;
}

function createFunctionTemplate(version) {
  const size = 17 + 4 * version;
  const modules = Array.from({ length: size }, () => new Array(size).fill(false));
  const isFunction = Array.from({ length: size }, () => new Array(size).fill(false));

  function setFunc(x, y, dark) {
    modules[y][x] = dark;
    isFunction[y][x] = true;
  }

  // 7x7 finder patterns + 1-module white separators at three corners
  function drawFinderWithSeparator(fx, fy) {
    for (let dy = -1; dy <= 7; dy++) {
      for (let dx = -1; dx <= 7; dx++) {
        const x = fx + dx;
        const y = fy + dy;
        if (x < 0 || x >= size || y < 0 || y >= size) continue;
        if (dx >= 0 && dx < 7 && dy >= 0 && dy < 7) {
          const dist = Math.max(Math.abs(dx - 3), Math.abs(dy - 3));
          setFunc(x, y, dist !== 2);
        } else {
          setFunc(x, y, false);
        }
      }
    }
  }

  drawFinderWithSeparator(0, 0);
  drawFinderWithSeparator(size - 7, 0);
  drawFinderWithSeparator(0, size - 7);

  // Timing patterns
  for (let i = 8; i <= size - 9; i++) {
    const dark = i % 2 === 0;
    setFunc(i, 6, dark);
    setFunc(6, i, dark);
  }

  // Alignment patterns (versions 2..10)
  const coords = ALIGNMENT_COORDS[version];
  for (let iy = 0; iy < coords.length; iy++) {
    for (let ix = 0; ix < coords.length; ix++) {
      const isFinderCorner =
        (ix === 0 && iy === 0) ||
        (ix === coords.length - 1 && iy === 0) ||
        (ix === 0 && iy === coords.length - 1);
      if (isFinderCorner) continue;
      const cx = coords[ix];
      const cy = coords[iy];
      for (let dy = -2; dy <= 2; dy++) {
        for (let dx = -2; dx <= 2; dx++) {
          const dist = Math.max(Math.abs(dx), Math.abs(dy));
          setFunc(cx + dx, cy + dy, dist !== 1);
        }
      }
    }
  }

  // Dark module
  setFunc(8, 4 * version + 9, true);

  // Reserve format info modules
  for (let i = 0; i <= 5; i++) setFunc(8, i, false);
  setFunc(8, 7, false);
  setFunc(8, 8, false);
  setFunc(7, 8, false);
  for (let i = 0; i <= 5; i++) setFunc(i, 8, false);
  for (let i = 0; i < 8; i++) setFunc(size - 1 - i, 8, false);
  for (let i = 0; i < 7; i++) setFunc(8, size - 1 - i, false);

  // Draw & reserve version info modules (versions 7..10)
  if (version >= 7) {
    const vBits = computeVersionBits(version);
    for (let i = 0; i < 18; i++) {
      const bit = ((vBits >>> i) & 1) !== 0;
      const a = size - 11 + (i % 3);
      const b = Math.floor(i / 3);
      setFunc(b, a, bit);
      setFunc(a, b, bit);
    }
  }

  return { size, modules, isFunction };
}

function drawFormatBits(matrix, size, ec, mask) {
  const bits = computeFormatBits(ec, mask);

  // Copy 1 (around top-left finder)
  for (let i = 0; i <= 5; i++) matrix[i][8] = ((bits >>> i) & 1) !== 0;
  matrix[7][8] = ((bits >>> 6) & 1) !== 0;
  matrix[8][8] = ((bits >>> 7) & 1) !== 0;
  matrix[8][7] = ((bits >>> 8) & 1) !== 0;
  for (let i = 9; i < 15; i++) matrix[8][14 - i] = ((bits >>> i) & 1) !== 0;

  // Copy 2 (top-right horizontal & bottom-left vertical)
  for (let i = 0; i < 8; i++) matrix[8][size - 1 - i] = ((bits >>> i) & 1) !== 0;
  for (let i = 8; i < 15; i++) matrix[size - 15 + i][8] = ((bits >>> i) & 1) !== 0;
}

function placeZigzagCodewords(modules, isFunction, size, codewords) {
  const totalBits = codewords.length * 8;
  let bitIndex = 0;
  let upward = true;

  for (let right = size - 1; right >= 1; right -= 2) {
    if (right === 6) right = 5;
    for (let step = 0; step < size; step++) {
      const y = upward ? size - 1 - step : step;
      for (let dx = 0; dx < 2; dx++) {
        const x = right - dx;
        if (isFunction[y][x]) continue;
        let dark = false;
        if (bitIndex < totalBits) {
          const byte = codewords[bitIndex >>> 3];
          dark = ((byte >>> (7 - (bitIndex & 7))) & 1) !== 0;
          bitIndex++;
        }
        modules[y][x] = dark;
      }
    }
    upward = !upward;
  }
}

function maskCondition(mask, x, y) {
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
      return false;
  }
}

function buildMaskedCandidate(baseModules, isFunction, size, ec, mask) {
  const matrix = Array.from({ length: size }, (_, y) => {
    const row = new Array(size);
    for (let x = 0; x < size; x++) {
      const val = baseModules[y][x];
      row[x] = !isFunction[y][x] && maskCondition(mask, x, y) ? !val : val;
    }
    return row;
  });
  drawFormatBits(matrix, size, ec, mask);
  return matrix;
}

function computePenaltyScore(matrix, size) {
  let penalty = 0;

  // Rule 1 & Rule 3 across rows
  for (let y = 0; y < size; y++) {
    const row = matrix[y];
    let runColor = row[0];
    let runLen = 1;
    let window11 = row[0] ? 1 : 0;

    for (let x = 1; x < size; x++) {
      const c = row[x];
      if (c === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = c;
        runLen = 1;
      }
      window11 = ((window11 << 1) & 0x7ff) | (c ? 1 : 0);
      if (x >= 10 && (window11 === 0x05d || window11 === 0x5d0)) {
        penalty += 40;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 1 & Rule 3 across columns
  for (let x = 0; x < size; x++) {
    let runColor = matrix[0][x];
    let runLen = 1;
    let window11 = runColor ? 1 : 0;

    for (let y = 1; y < size; y++) {
      const c = matrix[y][x];
      if (c === runColor) {
        runLen++;
      } else {
        if (runLen >= 5) penalty += 3 + (runLen - 5);
        runColor = c;
        runLen = 1;
      }
      window11 = ((window11 << 1) & 0x7ff) | (c ? 1 : 0);
      if (y >= 10 && (window11 === 0x05d || window11 === 0x5d0)) {
        penalty += 40;
      }
    }
    if (runLen >= 5) penalty += 3 + (runLen - 5);
  }

  // Rule 2: 2x2 same-color blocks
  for (let y = 0; y < size - 1; y++) {
    const r0 = matrix[y];
    const r1 = matrix[y + 1];
    for (let x = 0; x < size - 1; x++) {
      const c = r0[x];
      if (c === r0[x + 1] && c === r1[x] && c === r1[x + 1]) {
        penalty += 3;
      }
    }
  }

  // Rule 4: dark/light module balance
  let darkCount = 0;
  for (let y = 0; y < size; y++) {
    const row = matrix[y];
    for (let x = 0; x < size; x++) {
      if (row[x]) darkCount++;
    }
  }
  const total = size * size;
  const k = Math.floor((Math.abs(darkCount * 2 - total) * 10) / total);
  penalty += k * 10;

  return penalty;
}

export function encodeQrMatrix(text, { ecLevel = "L", minVersion = 1 } = {}) {
  if (typeof text !== "string") {
    throw qrError("QR text must be a string");
  }
  const ec = String(ecLevel ?? "L").trim().toUpperCase();
  if (!Object.prototype.hasOwnProperty.call(EC_FORMAT_BITS, ec)) {
    throw qrError(`Unsupported QR error correction level: "${ecLevel}"`);
  }
  if (!Number.isInteger(minVersion) || minVersion < MIN_VERSION || minVersion > MAX_VERSION) {
    throw qrError(`minVersion must be an integer between ${MIN_VERSION} and ${MAX_VERSION}`);
  }

  const utf8Bytes = new TextEncoder().encode(text);
  const version = selectVersion(utf8Bytes.length, ec, minVersion);
  const dataCodewords = buildDataCodewords(utf8Bytes, version, ec);
  const interleaved = interleaveCodewords(dataCodewords, version, ec);

  const { size, modules, isFunction } = createFunctionTemplate(version);
  placeZigzagCodewords(modules, isFunction, size, interleaved);

  let bestMatrix = null;
  let bestScore = Infinity;
  for (let mask = 0; mask < 8; mask++) {
    const candidate = buildMaskedCandidate(modules, isFunction, size, ec, mask);
    const score = computePenaltyScore(candidate, size);
    if (score < bestScore) {
      bestScore = score;
      bestMatrix = candidate;
    }
  }

  return {
    version,
    size,
    matrix: bestMatrix,
  };
}

export function renderQrMonoLines(
  text,
  { ecLevel = "L", quiet = 1, invert = false, minVersion = 1 } = {}
) {
  if (!Number.isInteger(quiet) || quiet < 0 || quiet > 16) {
    throw qrError("quiet margin must be an integer between 0 and 16");
  }
  const { size, matrix } = encodeQrMatrix(text, { ecLevel, minVersion });
  const paddedWidth = size + quiet * 2;
  const paddedHeight = size + quiet * 2;

  function moduleOn(px, py) {
    if (py >= paddedHeight) return false;
    const qx = px - quiet;
    const qy = py - quiet;
    const isDark = qx >= 0 && qx < size && qy >= 0 && qy < size ? matrix[qy][qx] : false;
    return invert ? !isDark : isDark;
  }

  const lines = [];
  for (let py = 0; py < paddedHeight; py += 2) {
    let line = "";
    for (let px = 0; px < paddedWidth; px++) {
      const top = moduleOn(px, py);
      const bottom = moduleOn(px, py + 1);
      if (top && bottom) {
        line += "█";
      } else if (top) {
        line += "▀";
      } else if (bottom) {
        line += "▄";
      } else {
        line += " ";
      }
    }
    lines.push(line);
  }
  return lines;
}
