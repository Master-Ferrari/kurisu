import { DEFAULT_FONT_SIZE, PALETTE } from './constants.js';

const MERMAID_CDN_URLS = [
  'https://cdn.jsdelivr.net/npm/mermaid@11/dist/mermaid.esm.min.mjs',
  'https://unpkg.com/mermaid@11/dist/mermaid.esm.min.mjs',
];

let mermaidLibPromise = null;
let renderSeq = 0;
let lastThemeSig = '';
let activeFontSize = DEFAULT_FONT_SIZE;
let activeFontFamily = '"IBM Plex Mono", "PT Mono", monospace';

export function setMermaidFontMetrics(fontSize, fontFamily) {
  if (Number.isFinite(fontSize) && fontSize > 0) activeFontSize = fontSize;
  if (typeof fontFamily === 'string' && fontFamily.trim()) activeFontFamily = fontFamily;
}

/** @type {Map<string, { status: 'loading'|'ready'|'error', dataUrl?: string, width?: number, height?: number, error?: string }>} */
const diagramCache = new Map();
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
    PALETTE.codeBg || '',
    PALETTE.foreground || '',
    PALETTE.positive || '',
    PALETTE.line || '',
    PALETTE.amber || '',
    PALETTE.green || '',
  ].join('|');
}

async function loadMermaidLib() {
  if (!mermaidLibPromise) {
    mermaidLibPromise = (async () => {
      let lastErr = null;
      for (const url of MERMAID_CDN_URLS) {
        try {
          const mod = await import(/* @vite-ignore */ url);
          const lib = mod?.default || mod;
          if (lib && typeof lib.render === 'function') return lib;
        } catch (err) {
          lastErr = err;
        }
      }
      mermaidLibPromise = null;
      throw lastErr || new Error('не удалось загрузить mermaid');
    })();
  }
  return mermaidLibPromise;
}

function configureMermaidForPalette(mermaid, themeSig) {
  if (lastThemeSig === themeSig) return;
  lastThemeSig = themeSig;
  const isLight = PALETTE.scheme === 'light';
  const bg = PALETTE.codeBg || PALETTE.background || (isLight ? '#f4f0fa' : '#1b142d');
  const fg = PALETTE.foreground || (isLight ? '#1f172e' : '#e6dff2');
  const accent = PALETTE.positive || '#ff6b98';
  const line = PALETTE.line || (isLight ? '#8e7fa6' : '#6c5a8a');
  const muted = PALETTE.muted || (isLight ? '#5f5275' : '#b2a5be');
  const cardBg = PALETTE.cardBg || bg;

  mermaid.initialize({
    startOnLoad: false,
    securityLevel: 'strict',
    htmlLabels: false,
    flowchart: { htmlLabels: false, useMaxWidth: true, curve: 'basis' },
    class: { htmlLabels: false },
    sequence: { useMaxWidth: true },
    theme: 'base',
    themeVariables: {
      darkMode: !isLight,
      background: bg,
      fontFamily: activeFontFamily,
      fontSize: `${activeFontSize}px`,
      primaryColor: cardBg,
      primaryTextColor: fg,
      primaryBorderColor: accent,
      secondaryColor: bg,
      secondaryTextColor: fg,
      secondaryBorderColor: line,
      tertiaryColor: bg,
      tertiaryTextColor: fg,
      tertiaryBorderColor: line,
      lineColor: line,
      textColor: fg,
      mainBkg: cardBg,
      nodeBorder: accent,
      clusterBkg: bg,
      clusterBorder: line,
      edgeLabelBackground: bg,
      actorBkg: cardBg,
      actorBorder: accent,
      actorTextColor: fg,
      actorLineColor: line,
      signalColor: fg,
      signalTextColor: fg,
      labelBoxBkgColor: cardBg,
      labelBoxBorderColor: line,
      labelTextColor: fg,
      noteBkgColor: bg,
      noteBorderColor: PALETTE.amber || accent,
      noteTextColor: fg,
      stateBkg: cardBg,
      stateLabelColor: fg,
      attributeBackgroundColorEven: bg,
      attributeBackgroundColorOdd: cardBg,
      xyChart: {
        backgroundColor: bg,
        titleColor: fg,
        xAxisLabelColor: muted,
        yAxisLabelColor: muted,
        xAxisLineColor: line,
        yAxisLineColor: line,
        plotColorPalette: `${accent},${PALETTE.green || '#5cd69a'},${PALETTE.amber || '#f2c14e'}`,
      },
    },
  });
}

function parseSvgDimensions(svgText) {
  const vb = svgText.match(/viewBox=["']\s*[-0-9.]+\s+[-0-9.]+\s+([0-9.]+)\s+([0-9.]+)\s*["']/i);
  if (vb) {
    const w = parseFloat(vb[1]);
    const h = parseFloat(vb[2]);
    if (w > 0 && h > 0) return { width: w, height: h };
  }
  const wm = svgText.match(/\bwidth=["']([0-9.]+)(?:px)?["']/i);
  const hm = svgText.match(/\bheight=["']([0-9.]+)(?:px)?["']/i);
  const w = wm ? parseFloat(wm[1]) : 640;
  const h = hm ? parseFloat(hm[1]) : 360;
  return { width: w > 0 ? w : 640, height: h > 0 ? h : 360 };
}

function prepareSvgDataUrl(rawSvg) {
  let svg = String(rawSvg || '').trim();
  if (!svg) throw new Error('пустой svg');
  if (!/\bxmlns=/.test(svg)) {
    svg = svg.replace('<svg', '<svg xmlns="http://www.w3.org/2000/svg"');
  }
  // Ensure explicit pixel dimensions from viewBox so <img> renders sharply across WebViews
  const dims = parseSvgDimensions(svg);
  if (!/\bwidth=/.test(svg.slice(0, 300))) {
    svg = svg.replace('<svg', `<svg width="${Math.ceil(dims.width)}"`);
  }
  if (!/\bheight=/.test(svg.slice(0, 300))) {
    svg = svg.replace('<svg', `<svg height="${Math.ceil(dims.height)}"`);
  }
  const bg = PALETTE.codeBg || PALETTE.background || '#1b142d';
  svg = svg.replace(/(<svg[^>]*>)/i, `$1<rect width="100%" height="100%" fill="${bg}"/>`);
  return {
    dataUrl: `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`,
    width: dims.width,
    height: dims.height,
  };
}

export function isMermaidCodeShown(blockKey) {
  return showCodeKeys.has(blockKey);
}

export function toggleMermaidCodeShown(blockKey) {
  if (showCodeKeys.has(blockKey)) showCodeKeys.delete(blockKey);
  else showCodeKeys.add(blockKey);
}

export function getOrRenderMermaid(code, onReady) {
  const clean = String(code || '').trim();
  if (!clean) return { status: 'error', error: 'пустая диаграмма' };
  const themeSig = currentThemeSig();
  const cacheKey = `${hashStr(themeSig)}:${hashStr(clean)}`;
  const cached = diagramCache.get(cacheKey);
  if (cached) return cached;

  const entry = { status: 'loading' };
  if (diagramCache.size > 60) {
    const firstKey = diagramCache.keys().next().value;
    if (firstKey) diagramCache.delete(firstKey);
  }
  diagramCache.set(cacheKey, entry);

  (async () => {
    try {
      const mermaid = await loadMermaidLib();
      configureMermaidForPalette(mermaid, themeSig);
      const uid = `am_mmd_${++renderSeq}_${Date.now().toString(36)}`;
      const res = await mermaid.render(uid, clean);
      // Clean up any temporary Mermaid container left in DOM
      try {
        document.getElementById(`d${uid}`)?.remove();
        document.getElementById(uid)?.remove();
      } catch {}
      const prepared = prepareSvgDataUrl(res?.svg || '');
      diagramCache.set(cacheKey, {
        status: 'ready',
        dataUrl: prepared.dataUrl,
        width: prepared.width,
        height: prepared.height,
      });
    } catch (err) {
      const msg = String(err?.message || err || 'ошибка рендера').replace(/\s+/g, ' ').trim().slice(0, 120);
      diagramCache.set(cacheKey, { status: 'error', error: msg });
    } finally {
      try {
        onReady?.();
      } catch {}
    }
  })();

  return entry;
}
