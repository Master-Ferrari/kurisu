import { FrameMono, fitText, textWidth, wrapWords } from '/app/framemono/index.js';
import {
  CELL_H,
  CELL_W,
  DEFAULT_FONT_SIZE,
  FONT_SIZE,
  MONO_FONTS,
  PALETTE,
  THEMES,
} from './modules/constants.js';
import { formatBytes } from './modules/formatters.js';
import { setMarkdownUiHandlers, setMermaidFontMetrics } from './modules/markdown.js?v=3.0.9';
import { buildMessageItems } from './modules/messages.js?v=3.0.23';

const COOKIE_THEME = 'amadeus_snap_theme';
const COOKIE_GAP = 'amadeus_snap_gap';
const COOKIE_FONT = 'amadeus_snap_font';
const MAX_CHAT_WIDTH = 80;
const PAGE_MARGIN_X = 2;
const PAGE_MARGIN_Y = 2;

function readCookie(name) {
  try {
    const raw = document.cookie || '';
    for (const part of raw.split(';')) {
      const idx = part.indexOf('=');
      if (idx <= 0) continue;
      if (part.slice(0, idx).trim() === name) {
        return decodeURIComponent(part.slice(idx + 1).trim());
      }
    }
  } catch {}
  return null;
}

function writeSnapshotCookie(name, value) {
  try {
    const secure = window.location.protocol === 'https:' ? '; Secure' : '';
    document.cookie = `${name}=${encodeURIComponent(String(value))}; Path=/snapshots; Max-Age=31536000; SameSite=Lax${secure}`;
  } catch {}
}

function activeFont(fontId) {
  return MONO_FONTS.find((f) => f.id === fontId) || MONO_FONTS[0];
}

function activeTheme(themeId) {
  return THEMES.find((t) => t.id === themeId) || THEMES[0];
}

function fontFamilyCss(font) {
  if (!font || font.id === 'pt-mono') return '"PT Mono", monospace';
  return `"${font.family}", "PT Mono", monospace`;
}

function getCellMetrics(fs) {
  if (fs === FONT_SIZE) {
    return { cellWidth: CELL_W, cellHeight: CELL_H, fontSize: FONT_SIZE };
  }
  const ratio = fs / FONT_SIZE;
  return {
    cellWidth: Math.max(6, Math.round(CELL_W * ratio)),
    cellHeight: Math.max(10, Math.round(CELL_H * ratio)),
    fontSize: fs,
  };
}

function framePaletteFromCurrent() {
  return {
    background: PALETTE.background,
    foreground: PALETTE.foreground,
    muted: PALETTE.muted,
    dim: PALETTE.dim,
    line: PALETTE.line,
    light: PALETTE.light,
    negative: PALETTE.negative,
    green: PALETTE.green,
    amber: PALETTE.amber,
    surface: PALETTE.background,
    overlayBg: PALETTE.background,
    hoverBg: PALETTE.background,
    placeholder: PALETTE.placeholder,
    selectionBg: PALETTE.selectionBg,
    scrim: PALETTE.scrim,
    scheme: PALETTE.scheme,
  };
}

function formatSnapshotDate(ts) {
  const n = Number(ts || 0);
  if (!Number.isFinite(n) || n <= 0) return '';
  const d = new Date(n);
  const dd = String(d.getDate()).padStart(2, '0');
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const yyyy = d.getFullYear();
  const hh = String(d.getHours()).padStart(2, '0');
  const mi = String(d.getMinutes()).padStart(2, '0');
  return `${dd}.${mm}.${yyyy} ${hh}:${mi}`;
}

function shortModelName(model) {
  return String(model || '')
    .trim()
    .replace(/^(?:agy|codex|openai-codex|antigravity|openai)\//i, '');
}

async function copyText(text) {
  const value = String(text ?? '');
  if (!value) return false;
  if (navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(value);
      return true;
    } catch {}
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = value;
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    ta.remove();
    return Boolean(ok);
  } catch {
    return false;
  }
}

const surfaceEl = document.getElementById('surface');
const pathMatch = /^\/snapshots\/([a-z0-9]{16})\/?$/i.exec(window.location.pathname || '');
const snapshotId = String(surfaceEl?.dataset?.snapshotId || pathMatch?.[1] || '').trim().toLowerCase();

const savedTheme = activeTheme(readCookie(COOKIE_THEME) || THEMES[0].id);
const savedFont = activeFont(readCookie(COOKIE_FONT) || MONO_FONTS[0].id);
const rawGap = Number(readCookie(COOKIE_GAP));
const savedGap = Number.isInteger(rawGap) && rawGap >= 0 && rawGap <= 4 ? rawGap : 2;

const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
const initialFontSize = isMobile ? 13 : DEFAULT_FONT_SIZE;
const metrics = getCellMetrics(initialFontSize);

const state = {
  snapshotMode: true,
  cols: 120,
  rows: 40,
  fontSize: initialFontSize,
  themeId: savedTheme.id,
  fontId: savedFont.id,
  boxGap: savedGap,
  loadingHistory: true,
  loadingSessions: false,
  activeKey: snapshotId ? `snapshot:${snapshotId}` : '',
  snapshot: null,
  error: '',
  messages: [],
  queuedTurns: [],
  streamingRunId: null,
  streamingText: '',
  streamingSteps: [],
  streamingStatus: '',
  activeTools: [],
  animFrame: 0,
  me: { username: 'автор' },
  copiedCodeKey: '',
  notice: '',
  noticeTimer: null,
  modal: null,
  highlightMsg: null,
  chatSearch: { open: false, query: '', activeIndex: 0 },
  expandedSteps: {},
  _messageRowMap: [],
};

let frame = null;

function applyTheme(themeId, { persist = true, repaint = true } = {}) {
  const theme = activeTheme(themeId);
  state.themeId = theme.id;
  Object.assign(PALETTE, theme.palette);
  if (persist) writeSnapshotCookie(COOKIE_THEME, theme.id);
  document.documentElement.style.setProperty('--app-bg', PALETTE.background);
  document.documentElement.style.setProperty('--app-fg', PALETTE.foreground);
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) themeMeta.setAttribute('content', PALETTE.background);
  if (frame) frame.setPalette(framePaletteFromCurrent());
  if (repaint) draw();
}

function applyFontFamily(fontId, { persist = true, repaint = true } = {}) {
  const font = activeFont(fontId);
  state.fontId = font.id;
  if (persist) writeSnapshotCookie(COOKIE_FONT, font.id);
  const css = fontFamilyCss(font);
  setMermaidFontMetrics(metrics.fontSize, css);
  if (frame) frame.setFontFamily(css);
  if (repaint) draw();
  if (document.fonts?.load) {
    document.fonts
      .load(`${metrics.fontSize}px "${font.family}"`)
      .then(() => {
        if (state.fontId === font.id && frame) frame.repaint();
      })
      .catch(() => {});
  }
}

function toggleBoxGap() {
  state.boxGap = ((Number(state.boxGap) || 0) + 1) % 5;
  writeSnapshotCookie(COOKIE_GAP, String(state.boxGap));
  if (frame) frame.setBoxGap(state.boxGap);
  draw();
}

applyTheme(state.themeId, { persist: false, repaint: false });
setMermaidFontMetrics(metrics.fontSize, fontFamilyCss(activeFont(state.fontId)));

function computeGridSize() {
  const vv = window.visualViewport;
  const rect = surfaceEl?.getBoundingClientRect?.();
  const rawW = vv && vv.width > 0 ? vv.width : rect && rect.width > 0 ? rect.width : window.innerWidth;
  const rawH = vv && vv.height > 0 ? vv.height : rect && rect.height > 0 ? rect.height : window.innerHeight;
  const vw = Math.max(200, Math.floor(rawW || window.innerWidth || 800));
  const vh = Math.max(200, Math.floor(rawH || window.innerHeight || 600));
  return {
    cols: Math.max(28, Math.floor(vw / metrics.cellWidth)),
    rows: Math.max(12, Math.floor(vh / metrics.cellHeight)),
  };
}

const initGrid = computeGridSize();
state.cols = initGrid.cols;
state.rows = initGrid.rows;

function showNotice(text, ttlMs = 2400) {
  state.notice = String(text || '');
  if (state.noticeTimer) clearTimeout(state.noticeTimer);
  state.noticeTimer = setTimeout(() => {
    state.notice = '';
    state.noticeTimer = null;
    draw();
  }, ttlMs);
  draw();
}

function downloadMediaFile(file) {
  const href = file?.downloadUrl || file?.url;
  if (!href) return;
  const a = document.createElement('a');
  a.href = href;
  a.download = file.name || 'file';
  a.rel = 'noopener';
  document.body.appendChild(a);
  a.click();
  a.remove();
  showNotice(`скачивание: ${file.name || 'файл'}`);
}

let copiedCodeTimer = null;
async function copyCode(key, text) {
  const ok = await copyText(text);
  if (ok) {
    state.copiedCodeKey = key;
    if (copiedCodeTimer) clearTimeout(copiedCodeTimer);
    copiedCodeTimer = setTimeout(() => {
      if (state.copiedCodeKey === key) {
        state.copiedCodeKey = '';
        draw();
      }
    }, 1800);
    showNotice('код скопирован');
  } else {
    showNotice('не удалось скопировать');
  }
}

function buildModalOverlay() {
  const m = state.modal;
  if (!m) return null;

  if (m.kind === 'media-preview' && m.file) {
    const f = m.file;
    const isVideo = f.kind === 'video';
    const w = Math.max(30, Math.min(state.cols - 4, 92));
    const h = Math.max(14, Math.min(state.rows - 4, 34));
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const title = fitText(f.name || 'медиа', Math.max(8, w - 10), true);
    const sz = formatBytes(f.size);
    const items = [
      { id: 'mp-box', type: 'box', x: 0, y: 0, width: w, height: h, title, color: PALETTE.muted, dividers: [h - 3] },
      {
        id: 'mp-close',
        type: 'button',
        x: w - 5,
        y: 0,
        text: '[×]',
        bg: PALETTE.background,
        label: 'закрыть',
        onActivate: () => {
          state.modal = null;
          draw();
        },
      },
    ];
    if (isVideo) {
      items.push({
        id: 'mp-video',
        type: 'video',
        x: 2,
        y: 2,
        width: w - 4,
        height: Math.max(6, h - 6),
        src: f.url,
        label: f.name || 'видео',
      });
    } else {
      items.push({
        id: 'mp-image',
        type: 'image',
        x: 2,
        y: 2,
        width: w - 4,
        height: Math.max(6, h - 6),
        src: f.url,
        fit: 'contain',
        label: f.name || 'изображение',
      });
    }
    const footerY = h - 2;
    if (sz) {
      items.push({ id: 'mp-size', type: 'text', x: 2, y: footerY, width: Math.max(8, w - 20), text: sz, color: PALETTE.dim });
    }
    const dlTxt = '[↓ скачать]';
    items.push({
      id: 'mp-dl',
      type: 'button',
      x: Math.max(2, w - 2 - textWidth(dlTxt)),
      y: footerY,
      text: dlTxt,
      onActivate: () => downloadMediaFile(f),
    });
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: title,
      onDismiss: () => {
        state.modal = null;
        draw();
      },
      items,
    };
  }

  if (m.kind === 'markdown-artifact' && m.artifact) {
    const art = m.artifact;
    const w = Math.max(32, Math.min(state.cols - 4, 96));
    const h = Math.max(14, Math.min(state.rows - 4, 36));
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const title = fitText(art.title || art.name || 'документ', Math.max(8, w - 10), true);
    const innerW = Math.max(16, w - 5);
    const rawLines = String(art.content || '').split(/\r?\n/);
    const scrollItems = [];
    let sy = 0;
    for (let i = 0; i < rawLines.length; i++) {
      const wrapped = wrapWords(rawLines[i] || ' ', innerW);
      for (let j = 0; j < wrapped.length; j++) {
        scrollItems.push({
          id: `ma-l-${i}-${j}`,
          type: 'text',
          x: 1,
          y: sy++,
          width: innerW,
          text: wrapped[j],
          color: PALETTE.foreground,
        });
      }
    }
    const copyTxt = '[копировать]';
    const footerY = h - 2;
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: title,
      onDismiss: () => {
        state.modal = null;
        draw();
      },
      items: [
        { id: 'ma-box', type: 'box', x: 0, y: 0, width: w, height: h, title, color: PALETTE.muted, dividers: [h - 3] },
        {
          id: 'ma-close',
          type: 'button',
          x: w - 5,
          y: 0,
          text: '[×]',
          bg: PALETTE.background,
          label: 'закрыть',
          onActivate: () => {
            state.modal = null;
            draw();
          },
        },
        {
          id: 'ma-scroll',
          type: 'scroll',
          x: 1,
          y: 2,
          width: w - 2,
          height: Math.max(4, h - 5),
          contentRows: Math.max(h - 5, sy + 1),
          items: scrollItems,
          label: title,
        },
        {
          id: 'ma-copy',
          type: 'button',
          x: Math.max(2, w - 2 - textWidth(copyTxt)),
          y: footerY,
          text: copyTxt,
          onActivate: async () => {
            showNotice((await copyText(art.content || '')) ? 'текст скопирован' : 'не удалось скопировать');
          },
        },
      ],
    };
  }

  return null;
}

function buildMessageCtx() {
  return {
    state,
    draw,
    showNotice,
    getNative: () => null,
    activeSession: () =>
      state.snapshot
        ? {
            key: state.activeKey,
            title: state.snapshot.title,
            model: state.snapshot.model,
            engine: state.snapshot.engine,
            workspace: { mode: 'none' },
            capabilities: { fork: false, rewind: false },
          }
        : null,
    selectSession: () => {},
    isSelfChatActive: () => false,
    getQueueForSession: () => [],
    downloadMediaFile,
    copyCode,
    openMarkdownArtifactModal: (artifact) => {
      state.modal = { kind: 'markdown-artifact', artifact };
      draw();
    },
    openMarkdownArtifactByPath: () => {},
    openExplorerLink: () => {},
    openConversationLink: () => {},
    openChatRef: () => {},
    openArtifactsView: () => {},
    openStorageView: () => {},
    loadStorageDir: () => {},
    openAskQuestionModal: () => {},
  };
}

function buildFooterControls(boxX, boxW, footerY) {
  const curTheme = activeTheme(state.themeId);
  const curFont = activeFont(state.fontId);
  const innerStart = boxX + 2;
  const innerWidth = Math.max(16, boxW - 4);

  const themeOptions = THEMES.map((t) => ({
    text: `${t.id === curTheme.id ? '● ' : '  '}${t.label}`,
    onActivate: () => applyTheme(t.id),
  }));
  const fontOptions = MONO_FONTS.map((f) => ({
    text: `${f.id === curFont.id ? '● ' : '  '}${f.label}`,
    onActivate: () => applyFontFamily(f.id),
  }));

  const gapTxt = `[зазор: ${state.boxGap}]`;
  const gapW = textWidth(gapTxt);
  const fullThemeTxt = `[тема: ${curTheme.label}]`;
  const fullFontTxt = `[шрифт: ${curFont.label}]`;
  const shortThemeTxt = '[тема]';
  const shortFontTxt = '[шрифт]';

  let themeTxt = fullThemeTxt;
  let fontTxt = fullFontTxt;
  if (textWidth(themeTxt) + 1 + gapW + 1 + textWidth(fontTxt) > innerWidth) {
    const budget = Math.max(8, innerWidth - gapW - 2);
    const half = Math.floor(budget / 2);
    themeTxt = half >= 12 ? `[тема: ${fitText(curTheme.label, half - 8, true)}]` : shortThemeTxt;
    const rem = Math.max(6, budget - textWidth(themeTxt));
    fontTxt = rem >= 13 ? `[шрифт: ${fitText(curFont.label, rem - 9, true)}]` : shortFontTxt;
  }

  const themeW = textWidth(themeTxt);
  const fontW = textWidth(fontTxt);
  let fx = innerStart;
  const controls = [
    {
      id: 'snap-footer-theme',
      type: 'menu',
      openUp: true,
      compact: true,
      x: fx,
      y: footerY,
      width: themeW,
      text: themeTxt,
      label: 'тема',
      options: themeOptions,
    },
  ];
  fx += themeW + 1;

  if (fx + gapW <= innerStart + innerWidth) {
    controls.push({
      id: 'snap-footer-gap',
      type: 'button',
      x: fx,
      y: footerY,
      width: gapW,
      text: gapTxt,
      label: 'зазор рамок',
      onActivate: () => toggleBoxGap(),
    });
    fx += gapW + 1;
  }

  if (fx + fontW <= innerStart + innerWidth) {
    controls.push({
      id: 'snap-footer-font',
      type: 'menu',
      openUp: true,
      compact: true,
      x: fx,
      y: footerY,
      width: fontW,
      text: fontTxt,
      label: 'шрифт',
      options: fontOptions,
    });
  }

  return controls;
}

function buildScene() {
  const cols = state.cols;
  const rows = state.rows;
  const marginX = cols >= 32 ? PAGE_MARGIN_X : 0;
  const marginY = rows >= 14 ? PAGE_MARGIN_Y : 0;
  const boxW = Math.min(MAX_CHAT_WIDTH, Math.max(28, cols - marginX * 2));
  const boxH = Math.max(10, rows - marginY * 2);
  const boxX = Math.max(0, Math.floor((cols - boxW) / 2));
  const boxY = marginY;
  const footerDividerRel = boxH - 3;
  const footerY = boxY + boxH - 2;
  const items = [];

  items.push({
    id: 'box-snapshot',
    type: 'box',
    x: boxX,
    y: boxY,
    width: boxW,
    height: boxH,
    color: PALETTE.line,
    dividers: [2, footerDividerRel],
  });

  const headerY = boxY + 1;
  const headerLeft = boxX + 2;
  const headerRight = boxX + boxW - 2;

  const copyLbl = state.copiedCodeKey === 'snapshot-url' ? '[скопировано]' : '[копировать ссылку]';
  const compactCopyLbl = state.copiedCodeKey === 'snapshot-url' ? '[ок]' : '[ссылка]';
  const copyTxt = boxW >= 54 ? copyLbl : compactCopyLbl;
  const copyW = textWidth(copyTxt);
  const copyX = Math.max(headerLeft, headerRight - copyW);

  const dateTxt = state.snapshot ? formatSnapshotDate(state.snapshot.createdAt) : '';
  const modelTxt = state.snapshot ? shortModelName(state.snapshot.model) : '';
  const metaParts = ['снапшот'];
  if (modelTxt) metaParts.push(modelTxt);
  if (dateTxt) metaParts.push(dateTxt);
  const metaFull = metaParts.join(' · ');
  const metaShort = dateTxt ? `снапшот · ${dateTxt}` : 'снапшот';

  const rawTitle = state.snapshot?.title || (state.error ? 'снапшот не найден' : 'Amadeus');
  let rightBoundary = copyX - 1;
  let chosenMeta = '';
  if (state.snapshot) {
    const minTitleRoom = Math.min(20, Math.max(8, textWidth(rawTitle)));
    if (rightBoundary - 2 - textWidth(metaFull) >= headerLeft + minTitleRoom + 2) {
      chosenMeta = metaFull;
    } else if (rightBoundary - 2 - textWidth(metaShort) >= headerLeft + minTitleRoom + 2) {
      chosenMeta = metaShort;
    }
  }
  if (chosenMeta) {
    const metaW = textWidth(chosenMeta);
    const metaX = Math.max(headerLeft, copyX - 2 - metaW);
    items.push({
      id: 'snap-meta',
      type: 'text',
      x: metaX,
      y: headerY,
      width: metaW,
      text: chosenMeta,
      color: PALETTE.dim,
    });
    rightBoundary = metaX - 2;
  }

  const titleW = Math.max(6, rightBoundary - headerLeft);
  items.push({
    id: 'snap-title',
    type: 'text',
    x: headerLeft,
    y: headerY,
    width: titleW,
    text: fitText(rawTitle, titleW, true),
    color: PALETTE.foreground,
    bold: true,
  });

  if (state.snapshot) {
    items.push({
      id: 'snap-copy-url',
      type: 'button',
      x: copyX,
      y: headerY,
      text: copyTxt,
      buttonSurface: 'header',
      label: 'копировать ссылку на снапшот',
      onActivate: async () => {
        const ok = await copyText(window.location.href);
        if (ok) {
          state.copiedCodeKey = 'snapshot-url';
          setTimeout(() => {
            if (state.copiedCodeKey === 'snapshot-url') {
              state.copiedCodeKey = '';
              draw();
            }
          }, 1800);
          showNotice('ссылка скопирована');
        } else {
          showNotice('не удалось скопировать');
        }
      },
    });
  }

  const scrollX = boxX + 1;
  const scrollY = boxY + 3;
  const scrollW = Math.max(20, boxW - 1);
  const scrollH = Math.max(4, boxH - 6);
  const innerW = Math.max(18, scrollW - 1);

  if (state.error) {
    const errLines = wrapWords(state.error, Math.max(16, Math.min(innerW - 8, 52)));
    const errBoxW = Math.max(26, Math.min(innerW - 4, 58));
    const errBoxH = errLines.length + 4;
    const errBoxX = Math.max(2, Math.floor((innerW - errBoxW) / 2));
    const errBoxY = Math.max(1, Math.floor((scrollH - errBoxH) / 2));
    const errItems = [
      {
        id: 'err-box',
        type: 'box',
        x: errBoxX,
        y: errBoxY,
        width: errBoxW,
        height: errBoxH,
        title: 'Amadeus',
        color: PALETTE.line,
        titleColor: PALETTE.muted,
      },
      ...errLines.map((line, i) => ({
        id: `err-line-${i}`,
        type: 'text',
        x: errBoxX + 3,
        y: errBoxY + 2 + i,
        width: errBoxW - 6,
        text: line,
        color: PALETTE.muted,
      })),
    ];
    items.push({
      id: 'scroll-messages',
      type: 'scroll',
      x: scrollX,
      y: scrollY,
      width: scrollW,
      height: scrollH,
      contentRows: Math.max(scrollH, errBoxY + errBoxH + 2),
      items: errItems,
      label: 'снапшот',
    });
  } else {
    const built = buildMessageItems(buildMessageCtx(), innerW, scrollH);
    items.push({
      id: 'scroll-messages',
      type: 'scroll',
      x: scrollX,
      y: scrollY,
      width: scrollW,
      height: scrollH,
      contentRows: Math.max(scrollH, built.contentRows),
      items: built.items,
      label: 'история снапшота',
    });
  }

  items.push(...buildFooterControls(boxX, boxW, footerY));

  if (state.notice) {
    const nTxt = fitText(state.notice, Math.max(12, boxW - 8), true);
    const nW = textWidth(nTxt) + 2;
    const nX = Math.max(boxX + 2, boxX + boxW - 2 - nW);
    items.push({
      id: 'snap-notice',
      type: 'text',
      x: nX,
      y: boxY + boxH - 1,
      width: nW,
      text: ` ${nTxt} `,
      color: PALETTE.foreground,
      bg: PALETTE.background,
    });
  }

  const modal = buildModalOverlay();
  if (modal) items.push(modal);

  return items;
}

function draw() {
  if (!frame) return;
  frame.render(buildScene());
}

setMarkdownUiHandlers({
  onRedraw: draw,
  onPreviewImage: (file) => {
    state.modal = { kind: 'media-preview', file };
    draw();
  },
});

frame = new FrameMono({
  columns: state.cols,
  rows: state.rows,
  cellWidth: metrics.cellWidth,
  cellHeight: metrics.cellHeight,
  fontSize: metrics.fontSize,
  fontFamily: fontFamilyCss(activeFont(state.fontId)),
  boxGap: state.boxGap,
  palette: framePaletteFromCurrent(),
  label: 'Amadeus',
}).mount(surfaceEl);

let spinnerTimer = setInterval(() => {
  if (!state.loadingHistory) {
    clearInterval(spinnerTimer);
    spinnerTimer = null;
    return;
  }
  state.animFrame = (state.animFrame + 1) % 60;
  draw();
}, 120);

function reflow() {
  const next = computeGridSize();
  if (next.cols !== state.cols || next.rows !== state.rows) {
    state.cols = next.cols;
    state.rows = next.rows;
    frame.resizeGrid(state.cols, state.rows, true);
    draw();
  }
}

window.addEventListener('resize', reflow);
window.visualViewport?.addEventListener?.('resize', reflow);
window.addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && state.modal) {
    state.modal = null;
    draw();
  }
});

draw();

async function loadSnapshot() {
  if (!snapshotId) {
    state.loadingHistory = false;
    state.error = 'ссылка недействительна или снапшот был отозван автором.';
    draw();
    return;
  }
  try {
    const res = await fetch(`/snapshots/${encodeURIComponent(snapshotId)}/data`, {
      headers: { Accept: 'application/json' },
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || !data?.ok || !data?.snapshot) {
      throw new Error(data?.error || 'снапшот не найден или отозван');
    }
    state.snapshot = data.snapshot;
    state.messages = Array.isArray(data.snapshot.messages) ? data.snapshot.messages : [];
    state.loadingHistory = false;
    if (data.snapshot.title) {
      document.title = `${data.snapshot.title} · Amadeus`;
    }
    const hashNum = Number(String(window.location.hash || '').replace(/^#(?:msg-?)?/, ''));
    if (Number.isSafeInteger(hashNum) && hashNum > 0) {
      state.highlightMsg = { num: hashNum };
    }
    draw();
    if (Number.isSafeInteger(hashNum) && hashNum > 0 && Array.isArray(state._messageRowMap)) {
      const target = state._messageRowMap.find((r) => Number(r.num) === hashNum);
      if (target && typeof frame.scrollTo === 'function') {
        frame.scrollTo('scroll-messages', Math.max(0, target.y - 2));
      }
    }
  } catch (err) {
    state.loadingHistory = false;
    state.error = err?.message || 'не удалось загрузить снапшот';
    draw();
  }
}

loadSnapshot();
