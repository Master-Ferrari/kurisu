(() => {
  // Exact 16-color violet -> magenta -> rose -> cream ramp from original Amadeus intro.hpp
  const INK_HEX = [
    "#653970", "#75417e", "#874588", "#9b4990",
    "#b04c96", "#c74f9c", "#dc589e", "#ef62a2",
    "#fc72a8", "#ff83aa", "#ff96ae", "#ffaab4",
    "#ffbcb9", "#ffd2c9", "#ffe4d9", "#fff1e7",
  ];

  // 14-step ASCII density ramp in PT Mono (all 1-cell glyphs, strict 1:1 grid scale)
  const DENSITY_CHARS = [" ", ".", ":", "-", "=", "+", "*", "x", "#", "%", "&", "$", "@", "#"];

  let loadedReelPromise = null;
  let cachedReel = null;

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

      // Rank the 14 embedded 8x8 KAS1 bitmaps by lit pixel count so the ASCII
      // density ramp matches the original shader's exact luminance ordering.
      const counts = [];
      for (let g = 0; g < 14; g++) {
        let bits = 0;
        for (let y = 0; y < 8; y++) {
          let v = buf[10 + g * 8 + y];
          while (v) {
            bits += v & 1;
            v >>= 1;
          }
        }
        counts.push({ g, bits });
      }
      const ordered = [...counts].sort((a, b) => a.bits - b.bits);
      const glyphToChar = new Array(14).fill(" ");
      ordered.forEach((entry, rank) => {
        glyphToChar[entry.g] = entry.bits === 0 ? " " : DENSITY_CHARS[Math.min(DENSITY_CHARS.length - 1, rank)];
      });

      cachedReel = { buf, header, cols, rows, count, frameSize, ends, totalMs: t, glyphToChar };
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
   * Renders the animated kurisu.kasc frame into a FrameMono canvas rectangle
   * using strict 1:1 character cells of identical PT Mono size.
   */
  function drawToGrid(ctx, fm, rect, nowMs, opts = {}) {
    const reel = cachedReel;
    if (!reel || !rect || rect.width < 4 || rect.height < 4) return;
    const cw = fm.cellWidth;
    const ch = fm.cellHeight;
    const mirror = opts.mirror !== false;
    const alpha = opts.alpha ?? 1;

    // Preserve 1:1 visual aspect ratio on rectangular monospace cells (e.g. 8x14)
    const boxPxW = rect.width * cw;
    const boxPxH = rect.height * ch;
    const sidePx = Math.min(boxPxW, boxPxH);
    const drawCols = Math.max(1, Math.floor(sidePx / cw));
    const drawRows = Math.max(1, Math.floor(sidePx / ch));
    const offX = rect.x + Math.floor((rect.width - drawCols) / 2);
    const offY = rect.y + Math.floor((rect.height - drawRows) / 2);

    const frameOff = frameOffset(reel, Math.floor(nowMs));
    ctx.save();
    ctx.font = `${fm.fontSize}px ${fm.fontFamily}`;
    ctx.textBaseline = "middle";
    ctx.textAlign = "left";
    ctx.globalAlpha = alpha;

    let lastColor = "";
    for (let r = 0; r < drawRows; r++) {
      const sy = Math.min(reel.rows - 1, Math.floor(((r + 0.5) / drawRows) * reel.rows));
      const rowBase = frameOff + sy * reel.cols;
      const py = (offY + r + 0.5) * ch;
      for (let c = 0; c < drawCols; c++) {
        let sx = Math.min(reel.cols - 1, Math.floor(((c + 0.5) / drawCols) * reel.cols));
        if (mirror) sx = reel.cols - 1 - sx;
        const byte = reel.buf[rowBase + sx];
        const glyphIdx = byte & 15;
        if (glyphIdx === 0 || glyphIdx >= 14) continue;
        const chGlyph = reel.glyphToChar[glyphIdx];
        if (!chGlyph || chGlyph === " ") continue;
        const color = INK_HEX[byte >> 4] || INK_HEX[15];
        if (color !== lastColor) {
          ctx.fillStyle = color;
          lastColor = color;
        }
        ctx.fillText(chGlyph, (offX + c) * cw, py, cw);
      }
    }
    ctx.restore();
  }

  window.AmadeusKAS1 = { loadReel, drawToGrid, isLoaded: () => Boolean(cachedReel) };
})();
