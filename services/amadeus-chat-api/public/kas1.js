(() => {
  // Exact 16-color violet -> magenta -> rose -> cream ramp from original Amadeus intro.hpp
  const INK_RGB = [
    [101, 57, 112], [117, 65, 126], [135, 69, 136], [155, 73, 144],
    [176, 76, 150], [199, 79, 156], [220, 88, 158], [239, 98, 162],
    [252, 114, 168], [255, 131, 170], [255, 150, 174], [255, 170, 180],
    [255, 188, 186], [255, 210, 201], [255, 228, 217], [255, 241, 231],
  ];

  let loadedReelPromise = null;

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

      // Pre-render 14 glyphs x 16 ink colors onto an offscreen sprite sheet (14*8 x 16*8)
      const atlas = document.createElement("canvas");
      atlas.width = 14 * 8;
      atlas.height = 16 * 8;
      const actx = atlas.getContext("2d");
      const img = actx.createImageData(atlas.width, atlas.height);
      for (let c = 0; c < 16; c++) {
        const [r, g, b] = INK_RGB[c];
        for (let glyph = 0; glyph < 14; glyph++) {
          for (let y = 0; y < 8; y++) {
            const rowBits = buf[10 + glyph * 8 + y];
            for (let x = 0; x < 8; x++) {
              if (rowBits & (128 >> x)) {
                const px = glyph * 8 + x;
                const py = c * 8 + y;
                const idx = (py * atlas.width + px) * 4;
                img.data[idx] = r;
                img.data[idx + 1] = g;
                img.data[idx + 2] = b;
                img.data[idx + 3] = 255;
              }
            }
          }
        }
      }
      actx.putImageData(img, 0, 0);

      return { buf, header, cols, rows, count, frameSize, ends, totalMs: t, atlas };
    })();
    return loadedReelPromise;
  }

  function frameOffset(reel, ms) {
    const target = ms % reel.totalMs;
    let lo = 0;
    let hi = reel.count - 1;
    while (lo < hi) {
      const mid = (lo + hi) >>> 1;
      if (reel.ends[mid] <= target) lo = mid + 1;
      else hi = mid;
    }
    return reel.header + lo * reel.frameSize + 2;
  }

  function attach(canvas, opts = {}) {
    if (!canvas) return () => {};
    let stopped = false;
    let rafId = 0;
    const mirror = opts.mirror !== false;
    const targetFps = opts.fps || 20;
    const minInterval = 1000 / targetFps;
    let lastDraw = 0;

    loadReel()
      .then((reel) => {
        if (stopped) return;
        const ctx = canvas.getContext("2d");
        ctx.imageSmoothingEnabled = false;

        function draw(now) {
          if (stopped) return;
          rafId = requestAnimationFrame(draw);
          if (document.hidden || now - lastDraw < minInterval) return;
          lastDraw = now;

          const rect = canvas.getBoundingClientRect();
          if (rect.width < 10 || rect.height < 10) return;
          const cw = Math.max(2, Math.floor(rect.width / reel.cols));
          const ch = Math.max(2, Math.floor(rect.height / reel.rows));
          const W = reel.cols * cw;
          const H = reel.rows * ch;
          if (canvas.width !== W || canvas.height !== H) {
            canvas.width = W;
            canvas.height = H;
            ctx.imageSmoothingEnabled = false;
          }

          ctx.fillStyle = "#130e20";
          ctx.fillRect(0, 0, W, H);
          const off = frameOffset(reel, Math.floor(now));
          for (let y = 0; y < reel.rows; y++) {
            const rowBase = off + y * reel.cols;
            for (let x = 0; x < reel.cols; x++) {
              const sx = mirror ? reel.cols - 1 - x : x;
              const byte = reel.buf[rowBase + sx];
              const glyph = byte & 15;
              if (glyph === 0 || glyph >= 14) continue;
              const color = byte >> 4;
              ctx.drawImage(reel.atlas, glyph * 8, color * 8, 8, 8, x * cw, y * ch, cw, ch);
            }
          }
        }
        rafId = requestAnimationFrame(draw);
      })
      .catch(() => {
        // Asset unavailable; fail silently
      });

    return () => {
      stopped = true;
      cancelAnimationFrame(rafId);
    };
  }

  window.AmadeusKAS1 = { attach };
})();
