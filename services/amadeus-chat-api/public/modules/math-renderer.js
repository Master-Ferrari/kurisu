import { CELL_H, CELL_W, DEFAULT_FONT_SIZE, FONT_SIZE, PALETTE } from './constants.js';

const MATHJAX_CDN_URLS = [
  'https://cdn.jsdelivr.net/npm/mathjax@3/es5/tex-svg.js',
  'https://unpkg.com/mathjax@3/es5/tex-svg.js',
];

let mathJaxLibPromise = null;
let activeFontSize = DEFAULT_FONT_SIZE;
let activeFontFamily = '"IBM Plex Mono", "PT Mono", monospace';
let activeCellWidth = Math.max(6, Math.round(CELL_W * (DEFAULT_FONT_SIZE / FONT_SIZE)));
let activeCellHeight = Math.max(10, Math.round(CELL_H * (DEFAULT_FONT_SIZE / FONT_SIZE)));

export function setMathFontMetrics(fontSize, fontFamily, cellWidth = 0, cellHeight = 0) {
  if (Number.isFinite(fontSize) && fontSize > 0) {
    activeFontSize = fontSize;
    const ratio = fontSize / FONT_SIZE;
    activeCellWidth = Number.isFinite(cellWidth) && cellWidth > 0 ? cellWidth : Math.max(6, Math.round(CELL_W * ratio));
    activeCellHeight = Number.isFinite(cellHeight) && cellHeight > 0 ? cellHeight : Math.max(10, Math.round(CELL_H * ratio));
  }
  if (typeof fontFamily === 'string' && fontFamily.trim()) activeFontFamily = fontFamily;
}

export function getMathCellMetrics() {
  return {
    fontSize: activeFontSize,
    fontFamily: activeFontFamily,
    cellWidth: activeCellWidth,
    cellHeight: activeCellHeight,
  };
}

/** @type {Map<string, { status: 'loading'|'ready'|'error', dataUrl?: string, width?: number, height?: number, error?: string }>} */
const formulaCache = new Map();
const showCodeKeys = new Set();

function hashStr(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0).toString(36);
}

function currentThemeSig() {
  return [
    activeFontSize,
    activeFontFamily,
    PALETTE.scheme || 'dark',
    PALETTE.background || '',
    PALETTE.foreground || '',
    PALETTE.negative || '',
  ].join('|');
}

function loadScript(url) {
  return new Promise((resolve, reject) => {
    if (typeof document === 'undefined') {
      reject(new Error('нет dom окружения для mathjax'));
      return;
    }
    const script = document.createElement('script');
    script.async = true;
    script.src = url;
    script.onload = () => resolve(script);
    script.onerror = () => {
      try { script.remove(); } catch {}
      reject(new Error(`не удалось загрузить ${url}`));
    };
    (document.head || document.documentElement).appendChild(script);
  });
}

export function createMathJaxConfig() {
  return {
    loader: {
      load: ['[tex]/textmacros', '[tex]/boldsymbol'],
    },
    startup: { typeset: false },
    tex: {
      packages: { '[+]': ['ams', 'boldsymbol', 'newcommand', 'textmacros'] },
    },
    svg: {
      fontCache: 'local',
      mtextInheritFont: false,
      merrorInheritFont: false,
      unknownFamily: '"IBM Plex Mono", "Segoe UI", "DejaVu Sans", system-ui, sans-serif',
    },
  };
}

async function loadMathJaxLib() {
  if (typeof window !== 'undefined' && typeof window.MathJax?.tex2svg === 'function') {
    return window.MathJax;
  }
  if (!mathJaxLibPromise) {
    mathJaxLibPromise = (async () => {
      if (typeof window === 'undefined') throw new Error('нет dom окружения для mathjax');
      let lastErr = null;
      for (const url of MATHJAX_CDN_URLS) {
        try {
          if (!window.MathJax || typeof window.MathJax.tex2svg !== 'function') {
            window.MathJax = createMathJaxConfig();
          }
          await loadScript(url);
          if (window.MathJax?.startup?.promise) {
            await window.MathJax.startup.promise;
          }
          if (typeof window.MathJax?.tex2svg === 'function') {
            return window.MathJax;
          }
          throw new Error('mathjax загружен без tex2svg');
        } catch (err) {
          lastErr = err;
          try { delete window.MathJax; } catch {}
        }
      }
      mathJaxLibPromise = null;
      throw lastErr || new Error('не удалось загрузить mathjax');
    })();
  }
  return mathJaxLibPromise;
}

export function prepareMathSvgDataUrl(
  rawSvg,
  {
    fontSize = activeFontSize,
    bg = PALETTE.background || '#1b142d',
    fg = PALETTE.foreground || '#e6dff2',
    negColor = PALETTE.negative || '#ff6b98',
  } = {}
) {
  let svg = String(rawSvg || '').trim();
  if (!svg || !svg.includes('<svg')) throw new Error('пустой svg');

  if (!/\bxmlns=/.test(svg)) {
    svg = svg.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  if (!/\bxmlns:xlink=/.test(svg) && svg.includes('xlink:href')) {
    svg = svg.replace('<svg', '<svg xmlns:xlink="http://www.w3.org/1999/xlink"');
  }

  const vbM = svg.match(/viewBox=["']\s*([-0-9.]+)\s+([-0-9.]+)\s+([0-9.]+)\s+([0-9.]+)\s*["']/i);
  const minX = vbM ? parseFloat(vbM[1]) : 0;
  const minY = vbM ? parseFloat(vbM[2]) : -1000;
  const vbW = vbM ? parseFloat(vbM[3]) : 4000;
  const vbH = vbM ? parseFloat(vbM[4]) : 1200;

  // MathJax SVG uses 1000 viewBox units per 1em. Scale slightly above body fontSize for crisp display math.
  const mathEmPx = Math.max(12, Number(fontSize || DEFAULT_FONT_SIZE) * 1.15);
  const pxPerUnit = mathEmPx / 1000;
  const padXPx = 12;
  const padYPx = 8;
  const padXU = Math.round(padXPx / pxPerUnit);
  const padYU = Math.round(padYPx / pxPerUnit);

  const vx = Math.round(minX - padXU);
  const vy = Math.round(minY - padYU);
  const vw = Math.max(100, Math.round(vbW + padXU * 2));
  const vh = Math.max(100, Math.round(vbH + padYU * 2));

  const widthPx = Math.max(24, Math.ceil(vw * pxPerUnit));
  const heightPx = Math.max(24, Math.ceil(vh * pxPerUnit));

  // Replace opening <svg ...> attributes with explicit px dimensions, padded viewBox, and theme foreground color.
  svg = svg.replace(/<svg\b[^>]*>/i, (openTag) => {
    let tag = openTag
      .replace(/\s+width=["'][^"']*["']/gi, '')
      .replace(/\s+height=["'][^"']*["']/gi, '')
      .replace(/\s+viewBox=["'][^"']*["']/gi, '')
      .replace(/\s+style=["'][^"']*["']/gi, '');
    return tag.replace(
      />$/,
      ` width="${widthPx}" height="${heightPx}" viewBox="${vx} ${vy} ${vw} ${vh}" style="color:${fg}">`
    );
  });

  // Standalone data:image/svg+xml does not inherit page CSS color, so bake theme ink directly.
  svg = svg.replace(/currentColor/g, fg);
  // Restyle MathJax merror highlights (default yellow/red) to fit Amadeus theme.
  svg = svg.replace(/fill="yellow"/gi, `fill="${bg}"`);
  svg = svg.replace(/fill="red"/gi, `fill="${negColor}"`);
  svg = svg.replace(/stroke="red"/gi, `stroke="${negColor}"`);

  // Paint solid background across the padded viewBox.
  svg = svg.replace(/(<svg\b[^>]*>)/i, `$1<rect x="${vx}" y="${vy}" width="${vw}" height="${vh}" fill="${bg}"/>`);

  return {
    dataUrl: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
    width: widthPx,
    height: heightPx,
  };
}

export function computeMathImageCells(svgWidthPx, svgHeightPx, maxCols, { cellWidth = activeCellWidth, cellHeight = activeCellHeight } = {}) {
  const cw = Math.max(6, Number(cellWidth || CELL_W));
  const ch = Math.max(10, Number(cellHeight || CELL_H));
  const availCols = Math.max(6, Number(maxCols || 40));
  const wPx = Math.max(24, Number(svgWidthPx || 120));
  const hPx = Math.max(24, Number(svgHeightPx || 36));
  const maxPxW = availCols * cw;

  const scale = wPx > maxPxW ? maxPxW / wPx : 1;
  const imgW = Math.min(availCols, Math.max(4, Math.ceil((wPx * scale) / cw)));
  const imgH = Math.max(2, Math.min(18, Math.ceil((hPx * scale) / ch)));
  return { imgW, imgH };
}

function renderTexSync(mathJax, tex) {
  const container = mathJax.tex2svg(tex, { display: true });
  const svgEl = container?.querySelector ? container.querySelector('svg') : null;
  if (!svgEl) throw new Error('mathjax не вернул svg');
  const merrorEl = svgEl.querySelector?.('[data-mml-node="merror"]');
  const merrorTitle = merrorEl?.getAttribute?.('title') || '';
  const allMmlChildren = svgEl.querySelectorAll?.('[data-mml-node]');
  // If the entire formula failed to parse (only math + merror), surface clean syntax error.
  if (merrorEl && allMmlChildren && allMmlChildren.length <= 3) {
    throw new Error(merrorTitle || 'ошибка синтаксиса latex');
  }
  const prepared = prepareMathSvgDataUrl(svgEl.outerHTML);
  return {
    status: 'ready',
    dataUrl: prepared.dataUrl,
    width: prepared.width,
    height: prepared.height,
  };
}

export function isMathCodeShown(blockKey) {
  return showCodeKeys.has(blockKey);
}

export function toggleMathCodeShown(blockKey) {
  if (showCodeKeys.has(blockKey)) showCodeKeys.delete(blockKey);
  else showCodeKeys.add(blockKey);
}

export function getOrRenderMath(tex, onReady) {
  const clean = String(tex || '').trim();
  if (!clean) return { status: 'error', error: 'пустая формула' };
  const themeSig = currentThemeSig();
  const cacheKey = `${hashStr(themeSig)}:${hashStr(clean)}`;
  const cached = formulaCache.get(cacheKey);
  if (cached) return cached;

  if (formulaCache.size > 120) {
    const firstKey = formulaCache.keys().next().value;
    if (firstKey) formulaCache.delete(firstKey);
  }

  // Fast synchronous path once MathJax is already loaded — zero loading flicker!
  if (typeof window !== 'undefined' && typeof window.MathJax?.tex2svg === 'function') {
    try {
      const ready = renderTexSync(window.MathJax, clean);
      formulaCache.set(cacheKey, ready);
      return ready;
    } catch (err) {
      const msg = String(err?.message || err || 'ошибка рендера').replace(/\s+/g, ' ').trim().slice(0, 120);
      const errEntry = { status: 'error', error: msg };
      formulaCache.set(cacheKey, errEntry);
      return errEntry;
    }
  }

  const entry = { status: 'loading' };
  formulaCache.set(cacheKey, entry);

  (async () => {
    try {
      const mathJax = await loadMathJaxLib();
      const ready = renderTexSync(mathJax, clean);
      formulaCache.set(cacheKey, ready);
    } catch (err) {
      const msg = String(err?.message || err || 'ошибка рендера').replace(/\s+/g, ' ').trim().slice(0, 120);
      formulaCache.set(cacheKey, { status: 'error', error: msg });
    } finally {
      try {
        onReady?.();
      } catch {}
    }
  })();

  return entry;
}
