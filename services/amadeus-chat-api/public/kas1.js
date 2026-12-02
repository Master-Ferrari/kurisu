(() => {
  // Exact 16-color violet -> magenta -> rose -> cream ramp from original Amadeus intro.hpp
  const DEFAULT_INK_RGB = [
    [101, 57, 112], [117, 65, 126], [135, 69, 136], [155, 73, 144],
    [176, 76, 150], [199, 79, 156], [220, 88, 158], [239, 98, 162],
    [252, 114, 168], [255, 131, 170], [255, 150, 174], [255, 170, 180],
    [255, 188, 186], [255, 210, 201], [255, 228, 217], [255, 241, 231],
  ];

  let activeInkRgb = DEFAULT_INK_RGB;
  let activeCloudRgb = [168, 92, 154];
  let activeDivRgb = [210, 136, 184];
  let activeCloudScale = 0.24;
  let activeDivBase = 0.14;
  let activeDivSpan = 0.18;
  let activeLight = false;

  function parseHexRgb(hex) {
    const clean = String(hex || "").replace(/^#/, "");
    if (clean.length !== 6) return [200, 200, 200];
    return [
      parseInt(clean.slice(0, 2), 16) || 0,
      parseInt(clean.slice(2, 4), 16) || 0,
      parseInt(clean.slice(4, 6), 16) || 0,
    ];
  }

  function buildRampFromStops(stops) {
    if (!Array.isArray(stops) || stops.length < 2) return DEFAULT_INK_RGB;
    const rgbs = stops.map((s) => (Array.isArray(s) ? s : parseHexRgb(s)));
    const out = [];
    for (let i = 0; i < 16; i++) {
      const t = (i / 15) * (rgbs.length - 1);
      const idx = Math.min(rgbs.length - 2, Math.floor(t));
      const f = t - idx;
      const a = rgbs[idx];
      const b = rgbs[idx + 1];
      out.push([
        Math.round(a[0] + (b[0] - a[0]) * f),
        Math.round(a[1] + (b[1] - a[1]) * f),
        Math.round(a[2] + (b[2] - a[2]) * f),
      ]);
    }
    return out;
  }

  function setTheme(cfg) {
    if (!cfg) {
      activeInkRgb = DEFAULT_INK_RGB;
      activeCloudRgb = [168, 92, 154];
      activeDivRgb = [210, 136, 184];
      activeCloudScale = 0.24;
      activeDivBase = 0.14;
      activeDivSpan = 0.18;
      return;
    }
    if (Array.isArray(cfg.inkRgb) && cfg.inkRgb.length === 16) {
      activeInkRgb = cfg.inkRgb;
    } else if (Array.isArray(cfg.rampStops) && cfg.rampStops.length >= 2) {
      activeInkRgb = buildRampFromStops(cfg.rampStops);
    } else {
      activeInkRgb = DEFAULT_INK_RGB;
    }
    activeCloudRgb = cfg.cloudHex ? parseHexRgb(cfg.cloudHex) : [168, 92, 154];
    activeDivRgb = cfg.divHex ? parseHexRgb(cfg.divHex) : [210, 136, 184];
    activeCloudScale = cfg.light ? 0.18 : 0.24;
    activeDivBase = cfg.light ? 0.16 : 0.14;
    activeDivSpan = cfg.light ? 0.18 : 0.18;
    activeLight = Boolean(cfg.light);
  }

  // Exact Garrett Gunnell (AcerolaFX) 14-glyph table baked into kurisu.kasc:
  //   0..9  : Luminance ramp  ' ' '.' ':' 'c' 'o' 'P' 'O' '?' '@' '█'
  //   10..13: Sobel edge dirs '|' '_' '\' '/' (diagonals flip cleanly when mirrored)
  const ACEROLA_MIRROR = [" ", ".", ":", "c", "o", "P", "O", "?", "@", "█", "|", "_", "/", "\\"];
  const ACEROLA_DIRECT = [" ", ".", ":", "c", "o", "P", "O", "?", "@", "█", "|", "_", "\\", "/"];

  let loadedReelPromise = null;
  let cachedReel = null;
  let occupiedMask = new Uint8Array(0);

  function ease(t) {
    const x = Math.max(0, Math.min(1, t));
    return x * x * (3 - 2 * x);
  }

  function lattice(x, y) {
    let n = (Math.imul(x | 0, 0x8da6b343) ^ Math.imul(y | 0, 0xd8163841)) >>> 0;
    n ^= n >>> 16;
    n = Math.imul(n, 0x7feb352d) >>> 0;
    n ^= n >>> 15;
    return (n >>> 8) / 16777215;
  }

  function noise(x, y) {
    const ix = Math.floor(x);
    const iy = Math.floor(y);
    const tx = ease(x - ix);
    const ty = ease(y - iy);
    const a = lattice(ix, iy) * (1 - tx) + lattice(ix + 1, iy) * tx;
    const b = lattice(ix, iy + 1) * (1 - tx) + lattice(ix + 1, iy + 1) * tx;
    return a * (1 - ty) + b * ty;
  }

  function reelEdge(distance, along, seed, t) {
    const width = 5.5;
    const displacement = 2.8;
    if (distance <= 0) return 0;
    if (distance >= width + displacement) return 1;
    const inset = displacement * noise(along * 0.085 + t, seed + 0.63 * t);
    return ease((distance - inset) / width);
  }

  async function loadReel() {
    if (loadedReelPromise) return loadedReelPromise;
    loadedReelPromise = (async () => {
      const res = await fetch("/app/assets/kurisu.kasc");
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const buf = new Uint8Array(await res.arrayBuffer());
      const header = 10 + 14 * 8;
      if (buf.length < header || buf[0] !== 75 || buf[1] !== 65 || buf[2] !== 83 || buf[3] !== 49) {
        throw new Error("Invalid KAS1 file");
      }
      const word = (off) => buf[off] | (buf[off + 1] << 8);
      const cols = word(4);
      const rows = word(6);
      const count = word(8);
      const frameSize = cols * rows + 2;
      const ends = new Uint32Array(count);
      let t = 0;
      for (let f = 0; f < count; f++) {
        t += Math.max(1, word(header + f * frameSize));
        ends[f] = t;
      }

      cachedReel = { buf, header, cols, rows, count, frameSize, ends, totalMs: t };
      return cachedReel;
    })();
    return loadedReelPromise;
  }

  function frameOffset(reel, ms) {
    const target = ((ms % reel.totalMs) + reel.totalMs) % reel.totalMs;
    let lo = 0;
    let hi = reel.count - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (reel.ends[mid] <= target) lo = mid + 1;
      else hi = mid;
    }
    return reel.header + lo * reel.frameSize + 2;
  }

  /**
   * Renders the Splash Screen AcerolaFX ASCII clip:
   * - Expands from clipLeftCol (vertical border of big 'A') to the right edge of the window
   * - Never clips against the top edge (constrained by Math.min(availPxW, availPxH))
   * - Horizontally centered within [clipLeftCol .. cols] on wide screens
   * - Automatically hidden if resulting width < minDrawCols (80% of logo width)
   */
  function drawSplash(ctx, fm, nowMs, opts = {}) {
    const reel = cachedReel;
    const cw = fm.cellWidth;
    const ch = fm.cellHeight;
    const cols = fm.columns;
    const rows = fm.rows;
    const topRow = opts.topRow ?? 1;
    const bottomRow = opts.bottomRow ?? rows - 1;
    const videoTopRow = opts.videoTopRow ?? topRow;
    const videoBottomRow = opts.videoBottomRow ?? bottomRow;
    const clipLeftCol = Math.max(0, Math.min(cols, opts.clipLeftCol ?? Math.floor(cols * 0.45)));
    const minDrawCols = opts.minDrawCols ?? 75;
    const minDrawRows = opts.minDrawRows ?? 12;
    const mirror = opts.mirror !== false;
    const table = mirror ? ACEROLA_MIRROR : ACEROLA_DIRECT;

    const seconds = nowMs * 0.001;
    const edgeTime = nowMs * 0.00018;

    ctx.save();
    ctx.font = `${fm.fontSize}px ${fm.fontFamily}`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";

    // Dynamic per-cell mask: cells occupied by a visible video glyph suppress background 0/1 & divergence chars
    const totalCells = cols * rows;
    if (occupiedMask.length < totalCells) {
      occupiedMask = new Uint8Array(totalCells);
    } else {
      occupiedMask.fill(0, 0, totalCells);
    }

    // 1. AcerolaFX ASCII clip (drawn first to record exact non-space occupied cells dynamically per frame)
    if (reel && cols > clipLeftCol) {
      const availCols = cols - clipLeftCol;
      const availRows = Math.max(1, videoBottomRow - videoTopRow);
      const sidePx = Math.min(availCols * cw, availRows * ch);
      const drawCols = Math.floor(sidePx / cw);
      const drawRows = Math.floor(sidePx / ch);

      // Hide video cleanly if it would be smaller than minimum threshold
      if (drawCols >= minDrawCols && drawRows >= minDrawRows) {
        // Center horizontally in [clipLeftCol .. cols] when wide screen has extra horizontal room
        const offX = clipLeftCol + Math.floor((availCols - drawCols) / 2);
        // Never clip against top edge (offY >= videoTopRow), vertically centered cleanly
        const offY = videoTopRow + Math.floor((availRows - drawRows) / 2);

        const frameOff = frameOffset(reel, Math.floor(nowMs));
        for (let r = 0; r < drawRows; r++) {
          const y = offY + r;
          if (y < videoTopRow || y >= videoBottomRow) continue;
          const sy = Math.min(reel.rows - 1, Math.floor(((r + 0.5) / drawRows) * reel.rows));
          const rowBase = frameOff + sy * reel.cols;
          const py = (y + 0.5) * ch;
          const maskRow = y * cols;

          for (let c = 0; c < drawCols; c++) {
            const x = offX + c;
            if (x < clipLeftCol || x >= cols) continue;
            let sx = Math.min(reel.cols - 1, Math.floor(((c + 0.5) / drawCols) * reel.cols));
            if (mirror) sx = reel.cols - 1 - sx;
            const byte = reel.buf[rowBase + sx];
            const rawGlyphIdx = byte & 15;
            if (rawGlyphIdx >= 14) continue;
            // On light themes, invert luminance glyphs (0..9 -> 9..0) & ink ramp so ink draws shadows instead of a photo-negative
            const glyphIdx = activeLight && rawGlyphIdx < 10 ? 9 - rawGlyphIdx : rawGlyphIdx;
            if (glyphIdx === 0 || glyphIdx >= 14) continue;
            const chGlyph = table[glyphIdx];
            if (!chGlyph || chGlyph === " ") continue;

            const alpha =
              reelEdge(c + 0.5, r + 0.5, 17, edgeTime) *
              reelEdge(drawCols - (c + 0.5), r + 0.5, 109, edgeTime) *
              reelEdge(r + 0.5, c + 0.5, 43, edgeTime) *
              reelEdge(drawRows - (r + 0.5), c + 0.5, 79, edgeTime);
            if (alpha < 0.05) continue;

            occupiedMask[maskRow + x] = 1;

            const rampIdx = activeLight ? 15 - (byte >> 4) : (byte >> 4);
            const rgb = activeInkRgb[rampIdx] || activeInkRgb[15];
            ctx.fillStyle = alpha > 0.96
              ? `rgb(${rgb[0]},${rgb[1]},${rgb[2]})`
              : `rgba(${rgb[0]},${rgb[1]},${rgb[2]},${alpha.toFixed(3)})`;
            ctx.fillText(chGlyph, x * cw, py, cw);
          }
        }
      }
    }

    // 2. Subtle 0/1 binary cloud grain (only in cells NOT occupied by a visible video glyph)
    for (let y = topRow; y < bottomRow; y++) {
      const py = (y + 0.5) * ch;
      const edgeFadeY = ease((bottomRow - y) / 4);
      const maskRow = y * cols;
      for (let x = 0; x < cols; x += 2) {
        if (occupiedMask[maskRow + x]) continue;
        const cloud = noise(x * 0.055 + seconds * 0.032, y * 0.055 - seconds * 0.021);
        if (cloud < 0.48) continue;
        const speck = lattice(x * 7 + 13, y * 11 + Math.floor(seconds * 1.4));
        const val = ease((0.45 * cloud + 0.55 * speck - 0.54) / 0.34);
        const alpha = activeCloudScale * val * edgeFadeY;
        if (alpha < 0.04) continue;
        ctx.fillStyle = `rgba(${activeCloudRgb[0]},${activeCloudRgb[1]},${activeCloudRgb[2]},${alpha.toFixed(3)})`;
        ctx.fillText(speck > 0.5 ? "1" : "0", x * cw, py, cw);
      }
    }

    // 3. Floating Steins;Gate divergence numbers (0.XXXXXX) — per-cell masked against video glyphs
    const slotW = 18;
    const slotH = 5;
    for (let row = topRow + 1; row < bottomRow - 2; row += slotH) {
      for (let col = 2; col + 8 < cols - 2; col += slotW) {
        const slot = Math.floor(row / slotH) * 251 + Math.floor(col / slotW);
        const period = 2.4 + 1.8 * lattice(slot, 19);
        const clock = seconds / period + lattice(slot, 29);
        const cycle = Math.floor(clock);
        const phase = clock - cycle;
        const env = ease(phase / 0.14) * ease((0.7 - phase) / 0.18);
        if (env <= 0.02) continue;

        const gx = col + Math.floor(lattice(slot, cycle + 47) * Math.max(1, Math.min(slotW, cols - col - 2) - 8));
        const gy = row + Math.floor(lattice(slot, cycle + 71) * Math.max(1, Math.min(slotH, bottomRow - row - 1) - 1));
        const tick = Math.floor(seconds * (7 + 4 * lattice(slot, 107)));
        const frac = String(1 + Math.floor(999998 * lattice(slot + 137, tick))).padStart(6, "0");
        const label = "0." + frac;
        const alpha = (activeDivBase + activeDivSpan * lattice(slot, cycle + 97)) * env;
        ctx.fillStyle = `rgba(${activeDivRgb[0]},${activeDivRgb[1]},${activeDivRgb[2]},${alpha.toFixed(3)})`;
        const py = (gy + 0.5) * ch;
        const maskRow = gy * cols;
        for (let i = 0; i < 8; i++) {
          const cx = gx + i;
          if (cx >= 0 && cx < cols && occupiedMask[maskRow + cx]) continue;
          ctx.fillText(label[i], cx * cw, py, cw);
        }
      }
    }

    ctx.restore();
  }

  window.AmadeusKAS1 = {
    loadReel,
    drawSplash,
    setTheme,
    isLoaded: () => Boolean(cachedReel),
  };
})();
