import { FrameMono, fitText, textWidth, wrapWords } from '/app/framemono/index.js';
import {
  CELL_H,
  CELL_W,
  DEFAULT_FONT_SIZE,
  FONT_FAMILY_PREF_KEY,
  FONT_SIZE,
  FONT_SIZE_PREF_KEY,
  MONO_FONTS,
  PALETTE,
  THEME_PREF_KEY,
  THEMES,
} from './modules/constants.js';
import { formatBytes } from './modules/formatters.js';
import { setMarkdownUiHandlers, setMermaidFontMetrics } from './modules/markdown.js?v=3.0.9';
import { buildMessageItems } from './modules/messages.js?v=3.0.23';

function loadPref(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

function activeFont(fontId) {
  return MONO_FONTS.find((f) => f.id === fontId) || MONO_FONTS[0];
}

function fontFamilyCss(font) {
  return `'${font.family}', 'IBM Plex Mono', 'PT Mono', 'JetBrains Mono', monospace`;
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

const savedThemeId = loadPref(THEME_PREF_KEY, THEMES[0].id);
const theme = THEMES.find((t) => t.id === savedThemeId) || THEMES[0];
Object.assign(PALETTE, theme.palette);
document.documentElement.style.setProperty('--app-bg', PALETTE.background);
document.documentElement.style.setProperty('--app-fg', PALETTE.foreground);
const themeMeta = document.querySelector('meta[name="theme-color"]');
if (themeMeta) themeMeta.setAttribute('content', PALETTE.background);

const savedFontSize = Number(loadPref(FONT_SIZE_PREF_KEY, DEFAULT_FONT_SIZE));
const isMobile = /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '');
const initialFontSize = Number.isFinite(savedFontSize) && savedFontSize >= 10 && savedFontSize <= 24
  ? (isMobile ? Math.min(savedFontSize, 15) : savedFontSize)
  : (isMobile ? 13 : DEFAULT_FONT_SIZE);
const font = activeFont(loadPref(FONT_FAMILY_PREF_KEY, MONO_FONTS[0].id));
const metrics = getCellMetrics(initialFontSize);
setMermaidFontMetrics(metrics.fontSize, fontFamilyCss(font));

const state = {
  snapshotMode: true,
  cols: 120,
  rows: 40,
  fontSize: initialFontSize,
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

let frame = null;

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

function buildScene() {
  const cols = state.cols;
  const rows = state.rows;
  const items = [];

  items.push({
    id: 'box-snapshot',
    type: 'box',
    x: 0,
    y: 0,
    width: cols,
    height: rows,
    color: PALETTE.line,
    dividers: [2],
  });

  const copyLbl = state.copiedCodeKey === 'snapshot-url' ? '[скопировано]' : '[копировать ссылку]';
  const compactCopyLbl = state.copiedCodeKey === 'snapshot-url' ? '[ок]' : '[ссылка]';
  const copyTxt = cols >= 54 ? copyLbl : compactCopyLbl;
  const copyW = textWidth(copyTxt);
  const copyX = Math.max(2, cols - 2 - copyW);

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
    const minTitleRoom = Math.min(24, Math.max(10, textWidth(rawTitle)));
    if (rightBoundary - 2 - textWidth(metaFull) >= 2 + minTitleRoom + 2) {
      chosenMeta = metaFull;
    } else if (rightBoundary - 2 - textWidth(metaShort) >= 2 + minTitleRoom + 2) {
      chosenMeta = metaShort;
    }
  }
  if (chosenMeta) {
    const metaW = textWidth(chosenMeta);
    const metaX = Math.max(2, copyX - 2 - metaW);
    items.push({
      id: 'snap-meta',
      type: 'text',
      x: metaX,
      y: 1,
      width: metaW,
      text: chosenMeta,
      color: PALETTE.dim,
    });
    rightBoundary = metaX - 2;
  }

  const titleW = Math.max(6, rightBoundary - 2);
  items.push({
    id: 'snap-title',
    type: 'text',
    x: 2,
    y: 1,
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
      y: 1,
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

  const scrollX = 1;
  const scrollY = 3;
  const scrollW = Math.max(20, cols - 1);
  const scrollH = Math.max(6, rows - 4);
  const innerW = Math.max(18, scrollW - 1);

  if (state.error) {
    const errLines = wrapWords(state.error, Math.max(16, Math.min(innerW - 8, 52)));
    const boxW = Math.max(26, Math.min(innerW - 4, 58));
    const boxH = errLines.length + 4;
    const boxX = Math.max(2, Math.floor((innerW - boxW) / 2));
    const boxY = Math.max(1, Math.floor((scrollH - boxH) / 2));
    const errItems = [
      {
        id: 'err-box',
        type: 'box',
        x: boxX,
        y: boxY,
        width: boxW,
        height: boxH,
        title: 'Amadeus',
        color: PALETTE.line,
        titleColor: PALETTE.muted,
      },
      ...errLines.map((line, i) => ({
        id: `err-line-${i}`,
        type: 'text',
        x: boxX + 3,
        y: boxY + 2 + i,
        width: boxW - 6,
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
      contentRows: Math.max(scrollH, boxY + boxH + 2),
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

  if (state.notice) {
    const nTxt = fitText(state.notice, Math.max(12, cols - 8), true);
    const nW = textWidth(nTxt) + 2;
    const nX = Math.max(2, cols - 2 - nW);
    items.push({
      id: 'snap-notice',
      type: 'text',
      x: nX,
      y: rows - 1,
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
  fontFamily: fontFamilyCss(font),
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
