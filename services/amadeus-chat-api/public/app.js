import { FrameMono, textWidth, fitText, wrapWords } from '/app/framemono/index.js';

// COMPLETE, UNCUT original ASCII logo from native/amadeus.hpp (all 37 non-blank lines: 122..158)
// Exact 3-band colors from native/intro.hpp:245 (#fbdee9, #ffb4d1, #f682b3)
const AMADEUS_LOGO_UNCUT = [
  { text: '                                                         /@|', color: '#fbdee9' },
  { text: '                                                       /%@#|', color: '#fbdee9' },
  { text: '                                                     /%@|@#|', color: '#fbdee9' },
  { text: '                                                   /%@@/|@@|', color: '#fbdee9' },
  { text: '                                                 /%@@/  |@@|', color: '#fbdee9' },
  { text: '                                               /%@@/    |@@|', color: '#fbdee9' },
  { text: '                                             /%@@/      |@@|', color: '#fbdee9' },
  { text: '                                           /%@@/  /%#|  |@@|', color: '#fbdee9' },
  { text: '                                         /%@@/  /%@@#|  |@@|', color: '#fbdee9' },
  { text: '                                       /%@@/  /%@@@@#|  |@@|', color: '#fbdee9' },
  { text: '                                     /%@@/  /%@@@@@@#|  |@@|', color: '#fbdee9' },
  { text: '                                   /%@@/  /%@@@@@@@@#|  |@@|', color: '#fbdee9' },
  { text: '                                 /%@@/  /%@@tuturu@@#|  |@@|', color: '#fbdee9' },
  { text: '                               /%@@/  /%@@@@@@@@@@@@#|  |@@|', color: '#fbdee9' },
  { text: '                             /%@@/  /%@@@@@@@@@@@@@@#|  |@@|', color: '#fbdee9' },
  { text: '                           /%@@/                        |@@|', color: '#fbdee9' },
  { text: '                         /%@@/     /@@@@@@@@@@@@@@@/    |@@|____________________', color: '#fbdee9' },
  { text: '                       /%@@/     /@@@@tuturu@@@@@/   /| |@@@@@@@@@@@@@@@@@@@@@@/', color: '#fbdee9' },
  { text: '                     /%@@@tuturu@@@@@@@@@/          /@|--------------------|@@|', color: '#fbdee9' },
  { text: '                   /%@@@@@@@@@@@@@@@@@@/           |@@|                    |@@|', color: '#fbdee9' },
  { text: '                 /%@@@/                            |@@|                    |@@|', color: '#fbdee9' },
  { text: '               /%@@/__________    ________    _____|@@|   ________    __   |@@|   ____________', color: '#ffb4d1' },
  { text: '             /%@@/ |@@@@@@@@@@\\  |@@@@@@@@\\  |@@@@@@@@|  /@@@@@@@@\\  |@@|  |@@|  /@@@@@@@@@@@/', color: '#ffb4d1' },
  { text: '           /%@@/   |@@| |@| |@|  +-----|@@|  |@@|  |@@|  |@@|  |@@|  |@@|  |@@|  |@@|-----+', color: '#ffb4d1' },
  { text: '         /%@@/     |@@| |@| |@|   _____|@@|  |@@|  |@@|  |@@|__|@@|  |@@|  |@@|  |@@|______', color: '#ffb4d1' },
  { text: '       /%@@/       |@@| |@| |@|  |@@@@@@@@|  |@@|  |@@|  |@@@@@@@@|  |@@|  |@@|  |@@@@@@@@@\\', color: '#ffb4d1' },
  { text: '     /%@@/_________|@@| |@| |@|  |@@|  |@@|  |@@|  |@@|  |@@|-----+  |@@|  |@@|  +------|@@|', color: '#ffb4d1' },
  { text: '   /%@@/___________|@@| |@| |@|  |@@|__|@@|  |@@|__|@@|  |@@|______  |@@|__|@@|   ______|@@|', color: '#ffb4d1' },
  { text: ' /%@@@@@@@@@@@@@@@@@@@| |@| |@|  \\@@@@/@@@|  \\@@@@@@@@|  \\@@@@@@@@/  \\@@@@@@@@/ /@@@@@@@@@@/', color: '#ffb4d1' },
  { text: '+---------------------+ +-+ |@|  +--------+  +--------+  +--------+  +--------+  +---------+', color: '#ffb4d1' },
  { text: '                            |@|____________________________', color: '#f682b3' },
  { text: '                            |@@@@@@@@@@@@@@@@@@@tuturu@@@/   ___       |  |      __                   |  /  |  |  |--\\  -|-  /---  |  |', color: '#f682b3' },
  { text: '                            +-----------------|@@@@@@@@/    /     __   |  |     |    __   _   _ _     | /   |  |  |  /   |   \\__   |  |', color: '#f682b3' },
  { text: '           MIDI by @estoulsmidistudio         |@@@@@@/      |     __|  |  |     |-- |/   / \\ | | |    |<    |  |  |-\\    |      \\  |  |', color: '#f682b3' },
  { text: '           SHADER by @Acerola_t               |@@@@/        \\___ <__|  |_ |_    |   |    \\_/ | | |    |  \\  \\__/  |  \\  _|_  ___/  \\__/', color: '#f682b3' },
  { text: '                                              |@@/', color: '#f682b3' },
  { text: '                                              |/', color: '#f682b3' },
];

const CELL_W = 8;
const CELL_H = 14;
const FONT_SIZE = 12;
const MIDI_PREF_KEY = 'amadeus.midiEnabled';

const PALETTE = {
  background: '#130e20',
  foreground: '#eee2ee',
  line: '#452e5c',
  positive: '#ffb4d1',
  negative: '#ff6b98',
  muted: '#9b83ad',
  dim: '#6e5882',
  userAccent: '#ffd2e4',
  botAccent: '#c796e8',
  green: '#8ee0a8',
  amber: '#ffd18c',
  codeBg: '#1b132e',
  activeBg: '#271a40',
  inputBg: '#191229',
  titleBg: '#100b1b',
};

function loadMidiPref() {
  try {
    const v = localStorage.getItem(MIDI_PREF_KEY);
    if (v === '0') return false;
    if (v === '1') return true;
  } catch {}
  return true; // Play immediately by default on first launch
}

function saveMidiPref(enabled) {
  try {
    localStorage.setItem(MIDI_PREF_KEY, enabled ? '1' : '0');
  } catch {}
}

const state = {
  cols: 140,
  rows: 52,
  screen: 'splash', // 'splash' | 'main'
  platform: 'web',  // 'windows' | 'darwin' | 'linux' | 'web'
  maximized: false,
  me: null,
  sessions: [],
  activeKey: null,
  messages: [],
  composerText: '',
  composerClearFlag: false,
  thinking: 'medium',
  mirrorTelegram: true,
  streamingText: '',
  streamingRunId: null,
  activeTools: [],
  copiedCodeKey: null,
  midiWanted: loadMidiPref(),
  midiPlaying: false,
  notice: '',
  noticeTimer: null,
  pcMount: { connected: false, name: '', localPath: '', status: '', match: '' },
  pendingPairing: null,
  pairingPollInFlight: false,
  modal: null,
  vmBrowse: { rootId: '', relPath: '.', roots: [], dirs: [], newDirName: '', loading: false, error: '' },
  es: null,
};

function getNative() {
  const goApp = window.go?.main?.App;
  if (!goApp) return null;
  return {
    pickFolder: () => goApp.PickFolder(),
    connectFolder: (p) => goApp.ConnectFolder(p),
    disconnectFolder: () => goApp.DisconnectFolder(),
    getFolderStatus: () => goApp.GetFolderStatus(),
    respondApproval: (id, dec) => goApp.RespondApproval(id, dec),
    getPlatform: () => (goApp.GetPlatform ? goApp.GetPlatform() : Promise.resolve('windows')),
    minimize: () => goApp.WindowMinimize?.(),
    toggleMaximize: () => (goApp.WindowToggleMaximize ? goApp.WindowToggleMaximize() : Promise.resolve(false)),
    isMaximized: () => (goApp.WindowIsMaximized ? goApp.WindowIsMaximized() : Promise.resolve(false)),
    close: () => goApp.WindowClose?.(),
  };
}

function showNotice(msg, ms = 3600) {
  state.notice = String(msg || '');
  clearTimeout(state.noticeTimer);
  if (state.notice) {
    state.noticeTimer = setTimeout(() => {
      state.notice = '';
      draw();
    }, ms);
  }
  draw();
}

function formatShortTime(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString('ru-RU', { hour: '2-digit', minute: '2-digit' });
  }
  return d.toLocaleDateString('ru-RU', { day: '2-digit', month: '2-digit' });
}

async function api(url, opts = {}) {
  const res = await fetch(url, {
    credentials: 'include',
    headers: { 'Content-Type': 'application/json', ...(opts.headers || {}) },
    ...opts,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function activeSession() {
  return state.sessions.find((s) => s.key === state.activeKey) || null;
}

function parseMessageBlocks(raw) {
  const text = String(raw || '');
  const parts = [];
  const re = /```([a-zA-Z0-9_+-]*)\n([\s\S]*?)```/g;
  let last = 0;
  let m;
  while ((m = re.exec(text)) !== null) {
    if (m.index > last) parts.push({ kind: 'text', content: text.slice(last, m.index) });
    parts.push({ kind: 'code', lang: m[1] || 'code', content: m[2].replace(/\n$/, '') });
    last = m.index + m[0].length;
  }
  if (last < text.length) parts.push({ kind: 'text', content: text.slice(last) });
  if (!parts.length) parts.push({ kind: 'text', content: '' });
  return parts;
}

function computeGridSize() {
  const cols = Math.max(88, Math.floor(window.innerWidth / CELL_W));
  const rows = Math.max(26, Math.floor(window.innerHeight / CELL_H));
  return { cols, rows };
}

const initialSize = computeGridSize();
state.cols = initialSize.cols;
state.rows = initialSize.rows;

const frame = new FrameMono({
  columns: state.cols,
  rows: state.rows,
  cellWidth: CELL_W,
  cellHeight: CELL_H,
  fontSize: FONT_SIZE,
  palette: {
    background: PALETTE.background,
    foreground: PALETTE.foreground,
    line: PALETTE.line,
    positive: PALETTE.positive,
    negative: PALETTE.negative,
  },
  label: 'Amadeus',
  onBeforeCells: (ctx, fm) => {
    if (state.screen === 'splash' && window.AmadeusKAS1) {
      window.AmadeusKAS1.drawSplash(ctx, fm, performance.now(), {
        topRow: 1,
        bottomRow: fm.rows - 2,
        mirror: true,
      });
    }
  },
}).mount(document.querySelector('#surface'));

// Build the custom 1:1 ASCII OS Window Titlebar on Row 0 (Windows vs macOS vs Web)
function buildTitlebarItems() {
  const cols = state.cols;
  const isSplash = state.screen === 'splash';
  const native = getNative();
  const isDesktop = Boolean(native);
  const isMac = isDesktop && state.platform === 'darwin';
  const items = [];

  // Subtle dark titlebar strip fill
  items.push({
    id: 'tb-bg',
    type: 'text',
    x: 0,
    y: 0,
    width: cols,
    text: ' '.repeat(cols),
    bg: PALETTE.titleBg,
  });

  const onToggleMax = async () => {
    if (!native) return;
    state.maximized = Boolean(await native.toggleMaximize());
    draw();
  };

  if (isMac) {
    // macOS convention: traffic-light controls on the LEFT: (×) (_) (+)
    items.push(
      {
        id: 'win-close',
        type: 'button',
        x: 1,
        y: 0,
        text: '[×]',
        color: PALETTE.negative,
        intent: 'danger',
        bg: PALETTE.titleBg,
        label: 'закрыть окно',
        onActivate: () => native.close(),
      },
      {
        id: 'win-min',
        type: 'button',
        x: 5,
        y: 0,
        text: '[_]',
        color: PALETTE.amber,
        bg: PALETTE.titleBg,
        label: 'свернуть окно',
        onActivate: () => native.minimize(),
      },
      {
        id: 'win-max',
        type: 'button',
        x: 9,
        y: 0,
        text: state.maximized ? '[−]' : '[+]',
        color: PALETTE.green,
        bg: PALETTE.titleBg,
        label: 'развернуть окно',
        onActivate: onToggleMax,
      }
    );

    let dragStart = 13;
    if (!isSplash) {
      items.push({
        id: 'tb-brand',
        type: 'text',
        x: 14,
        y: 0,
        width: 7,
        text: 'Amadeus',
        color: PALETTE.positive,
        bg: PALETTE.titleBg,
      });
      dragStart = 22;
    }
    if (cols - dragStart > 2) {
      items.push({
        id: 'win-drag',
        type: 'drag',
        x: dragStart,
        y: 0,
        width: cols - dragStart,
        height: 1,
        onDoubleClick: onToggleMax,
      });
    }
  } else if (isDesktop) {
    // Windows / Linux convention: title on LEFT, controls on RIGHT: (_) (□) (×)
    let dragStart = 0;
    if (!isSplash) {
      items.push({
        id: 'tb-brand',
        type: 'text',
        x: 1,
        y: 0,
        width: 7,
        text: 'Amadeus',
        color: PALETTE.positive,
        bg: PALETTE.titleBg,
      });
      dragStart = 9;
    }

    const controlsStart = cols - 12;
    if (controlsStart > dragStart) {
      items.push({
        id: 'win-drag',
        type: 'drag',
        x: dragStart,
        y: 0,
        width: controlsStart - dragStart,
        height: 1,
        onDoubleClick: onToggleMax,
      });
    }

    items.push(
      {
        id: 'win-min',
        type: 'button',
        x: cols - 12,
        y: 0,
        text: '[_]',
        color: PALETTE.muted,
        bg: PALETTE.titleBg,
        label: 'свернуть окно',
        onActivate: () => native.minimize(),
      },
      {
        id: 'win-max',
        type: 'button',
        x: cols - 8,
        y: 0,
        text: state.maximized ? '[❐]' : '[□]',
        color: PALETTE.muted,
        bg: PALETTE.titleBg,
        label: 'развернуть окно',
        onActivate: onToggleMax,
      },
      {
        id: 'win-close',
        type: 'button',
        x: cols - 4,
        y: 0,
        text: '[×]',
        color: PALETTE.muted,
        intent: 'danger',
        bg: PALETTE.titleBg,
        label: 'закрыть окно',
        onActivate: () => native.close(),
      }
    );
  } else {
    // Web browser: plain text brand in main state, clean subtle bar on splash
    if (!isSplash) {
      items.push({
        id: 'tb-brand',
        type: 'text',
        x: 1,
        y: 0,
        width: 7,
        text: 'Amadeus',
        color: PALETTE.positive,
        bg: PALETTE.titleBg,
      });
    }
  }

  return items;
}

// --- Screen 1: Demoscene Splash / Welcome Screen ---
function buildSplashItems() {
  const cols = state.cols;
  const rows = state.rows;
  const items = [...buildTitlebarItems()];

  // Full, UNCUT 37-line original ASCII logo centered at the bottom!
  const logoLines = AMADEUS_LOGO_UNCUT;
  const logoH = logoLines.length; // 37 rows
  // Center based on full 136-col artwork if window is wide, otherwise center the 95-col core wordmark
  const maxLogoW = cols >= 140 ? 136 : 95;
  const logoX = Math.max(0, Math.floor((cols - maxLogoW) / 2));
  const actionY = rows - 2;
  const logoY = Math.max(1, actionY - logoH - 1);

  items.push({
    id: 'splash-logo',
    type: 'art',
    x: logoX,
    y: logoY,
    width: cols - logoX,
    height: Math.min(logoH, Math.max(1, actionY - logoY)),
    inkBg: PALETTE.background,
    inkHalo: PALETTE.background,
    lines: logoLines,
  });

  // Bottom-center action controls on the splash screen
  const enterTxt = '[войти]';
  const midiTxt = state.midiWanted
    ? state.midiPlaying
      ? '[♪ миди: вкл]'
      : '[♪ миди: вкл…]'
    : '[♪ миди: выкл]';
  const totalW = textWidth(enterTxt) + 3 + textWidth(midiTxt);
  const startX = Math.max(2, Math.floor((cols - totalW) / 2));

  items.push(
    {
      id: 'splash-enter',
      type: 'button',
      x: startX,
      y: actionY,
      text: enterTxt,
      color: PALETTE.positive,
      bg: PALETTE.background,
      onActivate: () => enterWorkspace(),
    },
    {
      id: 'splash-midi',
      type: 'button',
      x: startX + textWidth(enterTxt) + 3,
      y: actionY,
      text: midiTxt,
      color: state.midiWanted ? PALETTE.green : PALETTE.muted,
      bg: PALETTE.background,
      onActivate: () => toggleMidi(),
    }
  );

  if (state.notice) {
    items.push({
      id: 'splash-notice',
      type: 'text',
      x: 2,
      y: rows - 1,
      width: cols - 4,
      text: `✦ ${state.notice}`,
      color: PALETTE.amber,
      bg: PALETTE.background,
    });
  }

  return items;
}

// --- Screen 2: Main Workspace (Sidebar + Chat + Composer + Status Bar) ---
function buildSessionItems(innerW) {
  const items = [];
  let y = 0;

  const projects = state.sessions.filter((s) => s.source === 'amadeus');
  const tg = state.sessions.filter((s) => s.source === 'telegram');

  const renderGroup = (heading, list, emptyText) => {
    items.push({
      id: `grp-${heading}`,
      type: 'text',
      x: 1,
      y: y++,
      width: innerW - 2,
      text: heading,
      color: PALETTE.muted,
    });
    if (!list.length) {
      items.push({
        id: `empty-${heading}`,
        type: 'text',
        x: 2,
        y: y++,
        width: innerW - 3,
        text: emptyText,
        color: PALETTE.dim,
      });
      y++;
      return;
    }
    for (const s of list) {
      const isActive = s.key === state.activeKey;
      const ws = s.workspace || { mode: 'none' };
      const wsTag = ws.mode === 'pc' ? '[пк]' : ws.mode === 'vm' ? '[вм]' : '';
      const timeTag = formatShortTime(s.updatedAt);
      const rightMeta = [wsTag, timeTag].filter(Boolean).join(' ');
      const metaW = rightMeta ? textWidth(rightMeta) + 1 : 0;
      const prefix = isActive ? '▸ ' : '  ';
      const forkIcon = s.forkedFrom ? '⑂ ' : '';
      const titleBudget = Math.max(8, innerW - 2 - metaW);
      const label = fitText(`${prefix}${forkIcon}${s.title}`, titleBudget, true);

      items.push({
        id: `sess-${s.key}`,
        type: 'button',
        x: 0,
        y,
        width: innerW,
        fullHitWidth: true,
        text: label,
        color: isActive ? PALETTE.positive : PALETTE.foreground,
        bg: isActive ? PALETTE.activeBg : undefined,
        onActivate: () => selectSession(s.key),
      });
      if (rightMeta && innerW - textWidth(rightMeta) - 1 > textWidth(label)) {
        items.push({
          id: `smeta-${s.key}`,
          type: 'text',
          x: innerW - textWidth(rightMeta) - 1,
          y,
          width: textWidth(rightMeta),
          text: rightMeta,
          color: ws.mode !== 'none' ? PALETTE.green : PALETTE.dim,
          bg: isActive ? PALETTE.activeBg : undefined,
        });
      }
      y++;
    }
    y++;
  };

  renderGroup('ПРОЕКТЫ И ФОРКИ', projects, 'пока нет проектов');
  renderGroup('TELEGRAM', tg, 'нет диалогов');

  return { items, contentRows: Math.max(1, y) };
}

function buildMessageItems(innerW, viewH) {
  const items = [];
  let y = 0;

  if (!state.activeKey || (!state.messages.length && !state.streamingRunId)) {
    const boxW = Math.min(innerW - 4, 72);
    const boxX = Math.max(2, Math.floor((innerW - boxW) / 2));
    const boxY = Math.max(1, Math.floor((viewH - 9) / 2));
    items.push({
      id: 'welcome-box',
      type: 'box',
      x: boxX,
      y: boxY,
      width: boxW,
      height: 8,
      title: state.activeKey ? 'пустой диалог' : 'выбери диалог',
      color: PALETTE.line,
      titleColor: PALETTE.positive,
      bg: '#171126',
    });
    const hints = state.activeKey
      ? [
          'Напиши сообщение в поле ниже и нажми Enter.',
          'Кнопка (папка: …) привязывает к этому чату папку на ПК или ВМ.',
          'Любой шаг переписки можно ответвить кнопкой (⑂ форк).',
        ]
      : [
          'Выбери диалог из списка слева или создай (+ проект).',
          'Все диалоги из Telegram синхронизируются с настоящими названиями.',
          'Для каждого чата можно выбрать свою рабочую папку ПК или ВМ.',
        ];
    hints.forEach((line, i) => {
      items.push({
        id: `whint-${i}`,
        type: 'text',
        x: boxX + 2,
        y: boxY + 2 + i * 2,
        width: boxW - 4,
        text: line,
        color: i === 0 ? PALETTE.foreground : PALETTE.muted,
      });
    });
    return { items, contentRows: Math.max(viewH, boxY + 10) };
  }

  const list = [...state.messages];
  if (state.streamingRunId) {
    list.push({
      role: 'assistant',
      text: (state.streamingText || 'думает…') + ' ▌',
      tools: [...state.activeTools],
      streaming: true,
    });
  }

  const contentW = Math.max(20, innerW - 4);
  for (let idx = 0; idx < list.length; idx++) {
    const m = list[idx];
    const isUser = m.role === 'user';
    const railColor = isUser ? PALETTE.positive : PALETTE.botAccent;
    const who = isUser ? 'вы' : 'курису';
    const toolStr = !isUser && m.tools?.length ? ` [${m.tools.join(', ')}]` : '';
    const timeStr = m.timestamp ? ` · ${formatShortTime(m.timestamp)}` : '';

    let forkEntryId = null;
    if (!m.streaming && isUser && m.entryId) {
      forkEntryId = m.entryId;
    } else if (!m.streaming && !isUser) {
      const nextUser = list.slice(idx + 1).find((x) => x.role === 'user' && x.entryId);
      if (nextUser) forkEntryId = nextUser.entryId;
    }

    const forkBtnText = '[⑂ форк]';
    const forkBtnW = textWidth('(⑂ форк)');
    const headerMax = forkEntryId ? contentW - forkBtnW - 3 : contentW;
    const headerLeft = fitText(`┌─ ${who}${toolStr}${timeStr} `, headerMax, true);
    const ruleFill = Math.max(1, headerMax - textWidth(headerLeft));

    items.push({
      id: `mh-${idx}`,
      type: 'text',
      x: 1,
      y,
      width: headerMax,
      text: headerLeft + '─'.repeat(ruleFill),
      color: railColor,
    });

    if (forkEntryId) {
      items.push({
        id: `mfork-${idx}`,
        type: 'button',
        x: 1 + contentW - forkBtnW,
        y,
        text: forkBtnText,
        color: PALETTE.muted,
        onActivate: () => openForkModal(forkEntryId, m.text),
      });
    }
    y++;

    const blocks = parseMessageBlocks(m.text);
    for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
      const b = blocks[bIdx];
      if (b.kind === 'code') {
        const codeW = Math.max(16, contentW - 3);
        const codeLines = [];
        for (const rawLine of b.content.split('\n')) {
          codeLines.push(...wrapWords(rawLine, codeW - 2));
        }
        const copyKey = `${idx}-${bIdx}`;
        const copyTxt = state.copiedCodeKey === copyKey ? '[скопировано]' : '[копировать]';
        const copyW = textWidth(copyTxt);
        const codeHead = fitText(`┌─ ${b.lang} `, Math.max(4, codeW - copyW - 1), true);
        const codeRule = Math.max(1, codeW - textWidth(codeHead) - copyW);

        items.push(
          { id: `mcr-${idx}-${bIdx}-top`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor },
          { id: `mch-${idx}-${bIdx}`, type: 'text', x: 3, y, width: codeW - copyW, text: codeHead + '─'.repeat(codeRule), color: PALETTE.muted, bg: PALETTE.codeBg },
          {
            id: `mcopy-${idx}-${bIdx}`,
            type: 'button',
            x: 3 + codeW - copyW,
            y,
            text: copyTxt,
            color: state.copiedCodeKey === copyKey ? PALETTE.green : PALETTE.positive,
            bg: PALETTE.codeBg,
            onActivate: () => {
              navigator.clipboard?.writeText(b.content).catch(() => {});
              state.copiedCodeKey = copyKey;
              draw();
              setTimeout(() => {
                if (state.copiedCodeKey === copyKey) {
                  state.copiedCodeKey = null;
                  draw();
                }
              }, 1400);
            },
          }
        );
        y++;

        codeLines.forEach((cl, li) => {
          items.push(
            { id: `mcl-${idx}-${bIdx}-${li}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor },
            { id: `mcc-${idx}-${bIdx}-${li}`, type: 'text', x: 3, y, width: codeW, text: '│ ' + cl, color: '#f3d8f0', bg: PALETTE.codeBg }
          );
          y++;
        });

        items.push({
          id: `mcb-${idx}-${bIdx}`,
          type: 'text',
          x: 1,
          y,
          width: codeW + 2,
          text: '│ └' + '─'.repeat(Math.max(1, codeW - 1)),
          color: PALETTE.dim,
        });
        y++;
      } else {
        const cleaned = b.content.trimEnd();
        if (!cleaned && blocks.length > 1) continue;
        const textLines = wrapWords(cleaned || ' ', contentW - 2);
        textLines.forEach((tl, li) => {
          items.push(
            { id: `mt-${idx}-${bIdx}-${li}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor },
            { id: `mb-${idx}-${bIdx}-${li}`, type: 'text', x: 3, y, width: contentW - 2, text: tl, color: isUser ? PALETTE.userAccent : PALETTE.foreground }
          );
          y++;
        });
      }
    }
    y++;
  }

  return { items, contentRows: Math.max(viewH, y) };
}

function buildModalOverlay() {
  const m = state.modal;
  if (!m) return null;

  if (m.kind === 'new-project') {
    const w = Math.min(state.cols - 4, 58);
    const h = 10;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const submit = async () => {
      const title = (m.title || '').trim() || 'Новый проект';
      state.modal = null;
      draw();
      await createProject(title);
    };
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'новый проект',
      onDismiss: () => {
        state.modal = null;
        draw();
      },
      items: [
        { id: 'np-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'новый проект', color: PALETTE.positive },
        { id: 'np-lbl', type: 'text', x: 3, y: 2, width: w - 6, text: 'Название диалога / проекта:', color: PALETTE.muted },
        {
          id: 'np-input',
          type: 'input',
          x: 3,
          y: 4,
          width: w - 6,
          value: m.title || '',
          placeholder: 'Например: Рефактор бэкенда',
          label: 'название проекта',
          maxLength: 72,
          onInput: (v) => { m.title = v; },
          onSubmit: submit,
        },
        { id: 'np-ok', type: 'button', x: 3, y: 7, text: '[создать]', onActivate: submit },
        { id: 'np-cancel', type: 'button', x: 16, y: 7, text: '[отмена]', intent: 'danger', onActivate: () => { state.modal = null; draw(); } },
      ],
    };
  }

  if (m.kind === 'fork') {
    const w = Math.min(state.cols - 4, 64);
    const h = 12;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const submit = async () => {
      const title = (m.title || '').trim();
      const entryId = m.entryId;
      state.modal = null;
      draw();
      await performFork(entryId, title);
    };
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'форк диалога',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'fk-box', type: 'box', x: 0, y: 0, width: w, height: h, title: '⑂ форк диалога от шага', color: PALETTE.positive },
        { id: 'fk-prev', type: 'text', x: 3, y: 2, width: w - 6, text: `Точка: «${fitText(m.excerpt || '', w - 16, true)}»`, color: PALETTE.muted },
        { id: 'fk-lbl', type: 'text', x: 3, y: 4, width: w - 6, text: 'Название новой ветки:', color: PALETTE.foreground },
        {
          id: 'fk-input',
          type: 'input',
          x: 3,
          y: 6,
          width: w - 6,
          value: m.title || '',
          label: 'название форка',
          maxLength: 72,
          onInput: (v) => { m.title = v; },
          onSubmit: submit,
        },
        { id: 'fk-ok', type: 'button', x: 3, y: 9, text: '[создать форк]', onActivate: submit },
        { id: 'fk-cancel', type: 'button', x: 21, y: 9, text: '[отмена]', intent: 'danger', onActivate: () => { state.modal = null; draw(); } },
      ],
    };
  }

  if (m.kind === 'approval') {
    const w = Math.min(state.cols - 4, 74);
    const cmdLines = wrapWords(m.command || '', w - 8).slice(0, 6);
    const h = 11 + cmdLines.length;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const reply = (dec) => {
      getNative()?.respondApproval(m.id, dec);
      state.modal = null;
      draw();
    };
    const items = [
      { id: 'ap-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'подтверждение команды на пк', color: PALETTE.amber },
      { id: 'ap-dir', type: 'text', x: 3, y: 2, width: w - 6, text: `Папка: ${m.root || 'проект'}`, color: PALETTE.muted },
      { id: 'ap-cbox', type: 'box', x: 3, y: 4, width: w - 6, height: cmdLines.length + 2, color: PALETTE.line, bg: PALETTE.codeBg },
    ];
    cmdLines.forEach((line, i) => {
      items.push({ id: `ap-cl-${i}`, type: 'text', x: 5, y: 5 + i, width: w - 10, text: line, color: '#fff1e7', bg: PALETTE.codeBg });
    });
    const by = h - 3;
    items.push(
      { id: 'ap-once', type: 'button', x: 3, y: by, text: '[разрешить 1 раз]', onActivate: () => reply('once') },
      { id: 'ap-sess', type: 'button', x: 23, y: by, text: '[на всю сессию]', onActivate: () => reply('session') },
      { id: 'ap-deny', type: 'button', x: 42, y: by, text: '[отклонить]', intent: 'danger', onActivate: () => reply('deny') }
    );
    return { id: 'modal-overlay', type: 'overlay', x, y, width: w, height: h, label: 'подтверждение команды', onDismiss: () => reply('deny'), items };
  }

  if (m.kind === 'workspace') {
    const s = activeSession();
    const w = Math.min(state.cols - 4, 80);
    const h = Math.min(state.rows - 4, 26);
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const tab = m.tab || 'pc';
    const ws = s?.workspace || { mode: 'none' };

    const items = [
      { id: 'ws-box', type: 'box', x: 0, y: 0, width: w, height: h, title: `папка для чата: ${fitText(s?.title || '', 36, true)}`, color: PALETTE.positive },
      { id: 'ws-tab-none', type: 'button', x: 3, y: 2, text: tab === 'none' ? '[● без папки]' : '[без папки]', color: tab === 'none' ? PALETTE.positive : PALETTE.foreground, onActivate: () => { m.tab = 'none'; draw(); } },
      { id: 'ws-tab-pc', type: 'button', x: 19, y: 2, text: tab === 'pc' ? '[● на этом пк]' : '[на этом пк]', color: tab === 'pc' ? PALETTE.positive : PALETTE.foreground, onActivate: () => { m.tab = 'pc'; draw(); } },
      { id: 'ws-tab-vm', type: 'button', x: 36, y: 2, text: tab === 'vm' ? '[● на сервере вм]' : '[на сервере вм]', color: tab === 'vm' ? PALETTE.positive : PALETTE.foreground, onActivate: () => { m.tab = 'vm'; loadVmDirs(state.vmBrowse.rootId, state.vmBrowse.relPath); draw(); } },
      { id: 'ws-close', type: 'button', x: w - 12, y: 2, text: '[закрыть]', intent: 'danger', onActivate: () => { state.modal = null; draw(); } },
      { id: 'ws-div', type: 'line', x: 1, y: 3, width: w - 2 },
    ];

    if (tab === 'none') {
      items.push(
        { id: 'wsn-desc', type: 'text', x: 3, y: 5, width: w - 6, text: 'Отвязать папку от этого диалога (обычный чат без автоконтекста).', color: PALETTE.muted },
        { id: 'wsn-apply', type: 'button', x: 3, y: 8, text: '[отвязать папку]', onActivate: () => bindWorkspace({ mode: 'none' }) }
      );
    } else if (tab === 'pc') {
      const native = getNative();
      const boundText = ws.mode === 'pc' ? ws.localPath || ws.name : 'не привязана к этому чату';
      const mountText = state.pcMount.connected
        ? `подключена: ${state.pcMount.localPath || state.pcMount.name}`
        : state.pcMount.status || 'не подключена';
      items.push(
        { id: 'wsp-1', type: 'text', x: 3, y: 5, width: w - 6, text: `Привязано к чату: ${fitText(boundText, w - 25, true)}`, color: PALETTE.foreground },
        { id: 'wsp-2', type: 'text', x: 3, y: 7, width: w - 6, text: `Текущий туннель:  ${fitText(mountText, w - 25, true)}`, color: state.pcMount.connected ? PALETTE.green : PALETTE.muted }
      );
      if (native) {
        items.push({
          id: 'wsp-pick',
          type: 'button',
          x: 3,
          y: 10,
          text: '[выбрать папку на пк и привязать]',
          onActivate: async () => {
            try {
              const st = await native.pickFolder();
              if (st) updatePcStatus(st);
              if (st?.localPath) await bindWorkspace({ mode: 'pc', localPath: st.localPath, name: st.name });
            } catch (err) {
              showNotice('Ошибка выбора папки: ' + err.message);
            }
          },
        });
        if (state.pcMount.localPath && (ws.mode !== 'pc' || ws.localPath !== state.pcMount.localPath)) {
          items.push({
            id: 'wsp-usecur',
            type: 'button',
            x: 3,
            y: 12,
            text: `[использовать текущую: ${fitText(state.pcMount.name || 'папка', 32, true)}]`,
            onActivate: () => bindWorkspace({ mode: 'pc', localPath: state.pcMount.localPath, name: state.pcMount.name }),
          });
        }
      } else {
        items.push({
          id: 'wsp-webhint',
          type: 'text',
          x: 3,
          y: 10,
          width: w - 6,
          wrap: true,
          height: 3,
          text: 'Выбор локальной папки ПК доступен в десктоп-приложении. В браузере можно выбрать папку на сервере (вкладка «на сервере вм»).',
          color: PALETTE.amber,
        });
      }
    } else if (tab === 'vm') {
      const vb = state.vmBrowse;
      let rx = 3;
      (vb.roots || []).forEach((r) => {
        const activeRoot = r.id === vb.rootId;
        const lbl = activeRoot ? `[● ${r.label}]` : `[${r.label}]`;
        items.push({ id: `vmr-${r.id}`, type: 'button', x: rx, y: 5, text: lbl, color: activeRoot ? PALETTE.positive : PALETTE.foreground, onActivate: () => loadVmDirs(r.id, '.') });
        rx += textWidth(lbl) + 2;
      });
      items.push({ id: 'vm-path', type: 'text', x: 3, y: 7, width: w - 34, text: `Путь: ${vb.relPath === '.' ? '/' : '/' + vb.relPath}`, color: PALETTE.muted });
      if (vb.relPath && vb.relPath !== '.') {
        items.push({
          id: 'vm-up',
          type: 'button',
          x: w - 29,
          y: 7,
          text: '[↑ вверх]',
          onActivate: () => {
            const parts = vb.relPath.split('/').filter(Boolean);
            parts.pop();
            loadVmDirs(vb.rootId, parts.length ? parts.join('/') : '.');
          },
        });
      }
      items.push({ id: 'vm-select-here', type: 'button', x: w - 18, y: 7, text: '[✓ выбрать эту]', onActivate: () => bindWorkspace({ mode: 'vm', rootId: vb.rootId, relPath: vb.relPath }) });

      const listH = Math.max(4, h - 13);
      const dirItems = [];
      if (vb.loading) {
        dirItems.push({ id: 'vmload', type: 'text', x: 1, y: 0, width: w - 8, text: 'загрузка каталогов…', color: PALETTE.muted });
      } else if (vb.error) {
        dirItems.push({ id: 'vmerr', type: 'text', x: 1, y: 0, width: w - 8, text: vb.error, color: PALETTE.negative });
      } else if (!vb.dirs.length) {
        dirItems.push({ id: 'vmempty', type: 'text', x: 1, y: 0, width: w - 8, text: 'подпапок нет — можно выбрать текущую или создать новую ниже', color: PALETTE.dim });
      } else {
        vb.dirs.forEach((d, di) => {
          const nextRel = vb.relPath === '.' ? d.name : `${vb.relPath}/${d.name}`;
          dirItems.push(
            { id: `vmd-${di}`, type: 'button', x: 1, y: di, width: w - 22, text: `[▸ ${d.name}/]`, onActivate: () => loadVmDirs(vb.rootId, nextRel) },
            { id: `vmpick-${di}`, type: 'button', x: w - 19, y: di, text: '[✓ выбрать]', color: PALETTE.green, onActivate: () => bindWorkspace({ mode: 'vm', rootId: vb.rootId, relPath: nextRel }) }
          );
        });
      }

      items.push({ id: 'vm-dir-scroll', type: 'scroll', x: 3, y: 9, width: w - 6, height: listH, label: 'папки на сервере', items: dirItems });
      const mkY = h - 3;
      const doMkdir = async () => {
        const name = (vb.newDirName || '').trim();
        if (!name) return;
        try {
          await api('/app/api/vm/mkdir', { method: 'POST', body: JSON.stringify({ rootId: vb.rootId, parentRel: vb.relPath, name }) });
          vb.newDirName = '';
          await loadVmDirs(vb.rootId, vb.relPath);
          showNotice(`Папка «${name}» создана`);
        } catch (err) {
          showNotice(err.message);
        }
      };
      items.push(
        { id: 'vm-mkdir-in', type: 'input', x: 3, y: mkY, width: Math.max(16, w - 26), value: vb.newDirName || '', placeholder: 'Новая подпапка…', label: 'имя новой папки на вм', onInput: (v) => { vb.newDirName = v; }, onSubmit: doMkdir },
        { id: 'vm-mkdir-btn', type: 'button', x: w - 20, y: mkY, text: '[+ создать папку]', onActivate: doMkdir }
      );
    }

    return { id: 'modal-overlay', type: 'overlay', x, y, width: w, height: h, label: 'выбор рабочей папки', onDismiss: () => { state.modal = null; draw(); }, items };
  }

  return null;
}

function buildMainItems() {
  const cols = state.cols;
  const rows = state.rows;
  const headerRuleY = 1;
  const bodyTop = 2;
  const statusRuleY = rows - 2;
  const statusY = rows - 1;

  const sidebarW = Math.min(38, Math.max(26, Math.floor(cols * 0.24)));
  const dividerX = sidebarW;
  const chatX = dividerX + 1;
  const chatW = Math.max(40, cols - chatX);

  const composerH = 3;
  const composerY = statusRuleY - composerH;
  const composerRuleY = composerY - 1;
  const msgTop = bodyTop + 2;
  const msgH = Math.max(4, composerRuleY - msgTop);
  const sessTop = bodyTop + 2;
  const sessH = Math.max(4, statusRuleY - sessTop);

  const items = [
    ...buildTitlebarItems(),
    { id: 'rule-header', type: 'line', x: 0, y: headerRuleY, width: cols },
    {
      id: 'btn-new-proj',
      type: 'button',
      x: 1,
      y: bodyTop,
      text: '[+ проект]',
      onActivate: () => {
        state.modal = { kind: 'new-project', title: '' };
        draw();
        setTimeout(() => frame.focus('np-input'), 0);
      },
    },
    {
      id: 'btn-refresh',
      type: 'button',
      x: Math.max(14, sidebarW - 12),
      y: bodyTop,
      text: '[обновить]',
      color: PALETTE.muted,
      onActivate: async () => {
        await refreshSessions();
        showNotice('Список чатов обновлён');
      },
    },
    { id: 'rule-sidebar-top', type: 'line', x: 0, y: bodyTop + 1, width: sidebarW },
    { id: 'vline-split', type: 'vline', x: dividerX, y: bodyTop, height: statusRuleY - bodyTop },
  ];

  const sessBuilt = buildSessionItems(sidebarW - 1);
  items.push({
    id: 'scroll-sessions',
    type: 'scroll',
    x: 0,
    y: sessTop,
    width: sidebarW,
    height: sessH,
    label: 'список диалогов',
    contentRows: sessBuilt.contentRows,
    items: sessBuilt.items,
  });

  // Right Chat Toolbar
  const s = activeSession();
  const thinkLbl = `[думать:${state.thinking}]`;
  const thinkW = textWidth(thinkLbl) + 2;
  const mirrorVisible = Boolean(s && s.source === 'telegram');
  const mirrorTxt = state.mirrorTelegram ? '[в тг:вкл]' : '[в тг:выкл]';

  let wsBtnText = '[папка: нет]';
  let wsBtnColor = PALETTE.muted;
  if (s) {
    const ws = s.workspace || { mode: 'none' };
    if (ws.mode === 'pc') {
      const matched = state.pcMount.connected && (!ws.localPath || !state.pcMount.localPath || state.pcMount.localPath === ws.localPath);
      wsBtnText = `[пк:${fitText(ws.name || 'папка', 14, true)}]`;
      wsBtnColor = matched ? PALETTE.green : PALETTE.amber;
    } else if (ws.mode === 'vm') {
      wsBtnText = `[вм:${fitText(ws.name || ws.relPath || 'папка', 14, true)}]`;
      wsBtnColor = PALETTE.green;
    }
  }

  let rightX = cols - 1;
  if (mirrorVisible) {
    rightX -= textWidth(mirrorTxt);
    items.push({
      id: 'btn-mirror',
      type: 'button',
      x: rightX,
      y: bodyTop,
      text: mirrorTxt,
      color: state.mirrorTelegram ? PALETTE.positive : PALETTE.muted,
      onActivate: () => {
        state.mirrorTelegram = !state.mirrorTelegram;
        draw();
      },
    });
    rightX -= 1;
  }

  rightX -= thinkW;
  items.push({
    id: 'menu-thinking',
    type: 'menu',
    x: rightX,
    y: bodyTop,
    text: thinkLbl,
    width: thinkW,
    label: 'глубина рассуждения',
    options: ['off', 'low', 'medium', 'high'].map((lvl) => ({
      text: lvl === state.thinking ? `● ${lvl}` : `  ${lvl}`,
      onActivate: () => {
        state.thinking = lvl;
        draw();
      },
    })),
  });
  rightX -= 1;

  if (s) {
    rightX -= textWidth(wsBtnText);
    items.push({
      id: 'btn-workspace',
      type: 'button',
      x: rightX,
      y: bodyTop,
      text: wsBtnText,
      color: wsBtnColor,
      onActivate: () => openWorkspaceModal(),
    });
    rightX -= 2;
  }

  const titleMaxW = Math.max(10, rightX - (chatX + 1));
  items.push(
    { id: 'chat-title', type: 'text', x: chatX + 1, y: bodyTop, width: titleMaxW, text: s ? (s.forkedFrom ? `⑂ ${s.title}` : s.title) : 'выбери диалог слева', color: s ? PALETTE.positive : PALETTE.muted },
    { id: 'rule-chat-top', type: 'line', x: chatX, y: bodyTop + 1, width: chatW }
  );

  // Scrollable Messages
  const msgBuilt = buildMessageItems(chatW - 1, msgH);
  items.push({
    id: 'scroll-messages',
    type: 'scroll',
    x: chatX,
    y: msgTop,
    width: chatW,
    height: msgH,
    label: 'сообщения чата',
    contentRows: msgBuilt.contentRows,
    items: msgBuilt.items,
  });

  // Composer
  items.push({ id: 'rule-composer', type: 'line', x: chatX, y: composerRuleY, width: chatW });
  const sendBtnText = state.streamingRunId ? '[стоп]' : '[отправить]';
  const sendBtnW = textWidth(sendBtnText);
  const inputW = Math.max(16, chatW - sendBtnW - 5);

  items.push({
    id: 'composer',
    type: 'textarea',
    x: chatX + 1,
    y: composerY,
    width: inputW,
    height: composerH,
    value: state.composerText,
    forceClear: state.composerClearFlag,
    placeholder: 'Напиши Курису… (Enter — отправить, Shift+Enter — новая строка)',
    label: 'поле ввода сообщения',
    disabled: !state.activeKey,
    bg: PALETTE.inputBg,
    onInput: (v) => {
      state.composerText = v;
      state.composerClearFlag = false;
    },
    onSubmit: () => sendMessage(),
  });
  state.composerClearFlag = false;

  items.push({
    id: 'btn-send',
    type: 'button',
    x: cols - sendBtnW - 1,
    y: composerY + 1,
    text: sendBtnText,
    intent: state.streamingRunId ? 'danger' : 'positive',
    disabled: !state.activeKey,
    onActivate: () => (state.streamingRunId ? abortRun() : sendMessage()),
  });

  // Bottom Status Bar
  items.push({ id: 'rule-status', type: 'line', x: 0, y: statusRuleY, width: cols });

  const userTag = state.me ? `${state.me.role}·${state.me.owner}` : 'подключение…';
  const midiTxt = state.midiWanted ? '[♪ миди:вкл]' : '[♪ миди:выкл]';
  const splashTxt = '[заставка]';

  let sxRight = cols - 1;
  sxRight -= textWidth(userTag);
  items.push({ id: 'st-user', type: 'text', x: sxRight, y: statusY, width: textWidth(userTag), text: userTag, color: PALETTE.muted });

  sxRight -= 2 + textWidth(splashTxt);
  items.push({
    id: 'st-splash',
    type: 'button',
    x: sxRight,
    y: statusY,
    text: splashTxt,
    color: PALETTE.muted,
    onActivate: () => {
      state.screen = 'splash';
      draw();
    },
  });

  sxRight -= 1 + textWidth(midiTxt);
  items.push({
    id: 'st-midi',
    type: 'button',
    x: sxRight,
    y: statusY,
    text: midiTxt,
    color: state.midiWanted ? PALETTE.positive : PALETTE.muted,
    onActivate: () => toggleMidi(),
  });

  let sxLeft = 1;
  const native = getNative();
  const pcConnected = Boolean(state.pcMount?.connected);
  const pcStatusLabel = pcConnected
    ? `● пк: ${state.pcMount.name || 'подключено'}`
    : state.pcMount?.status
      ? `○ пк: ${state.pcMount.status}`
      : '○ пк: не подключён';

  if (state.notice) {
    items.push({ id: 'st-notice', type: 'text', x: 1, y: statusY, width: Math.max(10, sxRight - 3), text: `✦ ${state.notice}`, color: PALETTE.amber });
  } else {
    const maxPcW = Math.max(16, Math.min(48, sxRight - 28));
    const clippedPc = fitText(pcStatusLabel, maxPcW, true);
    items.push({
      id: 'st-pc',
      type: 'text',
      x: sxLeft,
      y: statusY,
      width: textWidth(clippedPc),
      text: clippedPc,
      color: pcConnected ? PALETTE.green : state.pcMount?.match ? PALETTE.amber : PALETTE.muted,
    });
    sxLeft += textWidth(clippedPc) + 2;

    if (state.pendingPairing && sxLeft + 24 < sxRight) {
      const req = state.pendingPairing;
      const appTxt = `[✓ подтвердить ${req.match}]`;
      items.push(
        { id: 'st-pair-ok', type: 'button', x: sxLeft, y: statusY, text: appTxt, color: PALETTE.green, onActivate: () => approvePendingDevice(req, true) },
        { id: 'st-pair-no', type: 'button', x: sxLeft + textWidth(appTxt) + 1, y: statusY, text: '[✗]', intent: 'danger', onActivate: () => approvePendingDevice(req, false) }
      );
    } else if (native && sxLeft + 14 < sxRight) {
      const pickTxt = '[папка пк]';
      items.push({
        id: 'st-pick-pc',
        type: 'button',
        x: sxLeft,
        y: statusY,
        text: pickTxt,
        onActivate: async () => {
          try {
            const st = await native.pickFolder();
            if (st) updatePcStatus(st);
          } catch (err) {
            showNotice(err.message);
          }
        },
      });
      sxLeft += textWidth(pickTxt) + 1;
      if ((pcConnected || state.pcMount?.status) && sxLeft + 7 < sxRight) {
        items.push({
          id: 'st-disc-pc',
          type: 'button',
          x: sxLeft,
          y: statusY,
          text: '[откл]',
          intent: 'danger',
          onActivate: async () => {
            const st = await native.disconnectFolder();
            if (st) updatePcStatus(st);
          },
        });
      }
    }
  }

  const overlay = buildModalOverlay();
  if (overlay) items.push(overlay);
  return items;
}

function draw() {
  const items = state.screen === 'splash' ? buildSplashItems() : buildMainItems();
  frame.render(items);
}

// --- Actions ---

function enterWorkspace() {
  if (state.screen === 'main') return;
  state.screen = 'main';
  draw();
  if (state.activeKey) {
    frame.scrollToBottom('scroll-messages');
    setTimeout(() => frame.focus('composer'), 0);
  }
}

async function startMidiIfWanted() {
  if (!state.midiWanted || !window.AmadeusMIDI) return;
  try {
    const running = await window.AmadeusMIDI.start();
    state.midiPlaying = Boolean(running);
    draw();
  } catch {}
}

async function toggleMidi() {
  if (!window.AmadeusMIDI) return;
  try {
    if (state.midiWanted && window.AmadeusMIDI.isPlaying()) {
      window.AmadeusMIDI.stop();
      state.midiWanted = false;
      state.midiPlaying = false;
    } else {
      state.midiWanted = true;
      const running = await window.AmadeusMIDI.start();
      state.midiPlaying = Boolean(running);
    }
    saveMidiPref(state.midiWanted);
    draw();
  } catch (err) {
    showNotice('MIDI: ' + err.message);
  }
}

// Unlock suspended WebAudio on first user gesture if autoplay was blocked by browser/WKWebView
const unlockAudioOnce = async () => {
  if (!state.midiWanted || !window.AmadeusMIDI) return;
  if (!window.AmadeusMIDI.isPlaying()) {
    await startMidiIfWanted();
  } else if (!window.AmadeusMIDI.isAudioRunning()) {
    const ok = await window.AmadeusMIDI.unlockIfWanted();
    if (ok) {
      state.midiPlaying = true;
      draw();
    }
  }
};
window.addEventListener('pointerdown', unlockAudioOnce, { passive: true });
window.addEventListener('keydown', unlockAudioOnce, { passive: true });

function updatePcStatus(st) {
  state.pcMount = st || { connected: false };
  if (state.pcMount.connected) {
    state.pendingPairing = null;
  } else if (state.pcMount.match && !state.pendingPairing) {
    pollPendingPairing();
  }
  draw();
}

async function pollPendingPairing() {
  if (state.pairingPollInFlight) return;
  state.pairingPollInFlight = true;
  try {
    const data = await api('/app/api/devices/pending');
    const reqs = Array.isArray(data.requests) ? data.requests : [];
    const matched = state.pcMount.match ? reqs.find((r) => r.match === state.pcMount.match) || reqs[0] : reqs[0];
    if (matched) {
      state.pendingPairing = matched;
      draw();
    }
  } catch {
  } finally {
    state.pairingPollInFlight = false;
  }
}

async function approvePendingDevice(req, approve) {
  try {
    await api(approve ? '/app/api/devices/approve' : '/app/api/devices/deny', {
      method: 'POST',
      body: JSON.stringify({ id: req.id, topic: req.topic ?? 0 }),
    });
    state.pendingPairing = null;
    showNotice(approve ? `ПК «${req.label || 'PC'}» подтверждён!` : 'Запрос подключения отклонён');
  } catch (err) {
    showNotice('Ошибка подтверждения: ' + err.message);
  }
}

async function syncDesktopFolderForSession(session) {
  if (!session || state.streamingRunId) return;
  const native = getNative();
  const ws = session.workspace || { mode: 'none' };
  if (ws.mode === 'pc' && ws.localPath && native?.connectFolder) {
    if (!state.pcMount.connected || state.pcMount.localPath !== ws.localPath) {
      try {
        const st = await native.connectFolder(ws.localPath);
        if (st) updatePcStatus(st);
      } catch {}
    }
  }
}

async function refreshSessions() {
  const data = await api('/app/api/sessions');
  state.sessions = data.sessions || [];
  draw();
}

async function selectSession(key) {
  state.activeKey = key;
  state.streamingRunId = null;
  state.streamingText = '';
  state.activeTools = [];
  draw();

  const s = activeSession();
  syncDesktopFolderForSession(s);

  try {
    const hist = await api(`/app/api/sessions/history?key=${encodeURIComponent(key)}&limit=120`);
    if (state.activeKey !== key) return;
    state.messages = hist.messages || [];
    if (hist.workspace && s) s.workspace = hist.workspace;
    draw();
    if (state.screen === 'main') frame.scrollToBottom('scroll-messages');
  } catch (err) {
    showNotice('Ошибка истории: ' + err.message);
  }
}

async function createProject(title) {
  try {
    const res = await api('/app/api/sessions', { method: 'POST', body: JSON.stringify({ title }) });
    await refreshSessions();
    if (res.session?.key) await selectSession(res.session.key);
    frame.focus('composer');
  } catch (err) {
    showNotice('Не удалось создать проект: ' + err.message);
  }
}

function openForkModal(entryId, excerpt) {
  const s = activeSession();
  state.modal = {
    kind: 'fork',
    entryId,
    excerpt: String(excerpt || '').replace(/\s+/g, ' ').slice(0, 80),
    title: `Форк: ${s?.title || 'диалог'}`.slice(0, 64),
  };
  draw();
  setTimeout(() => frame.focus('fk-input'), 0);
}

async function performFork(entryId, title) {
  try {
    const res = await api('/app/api/sessions/fork', {
      method: 'POST',
      body: JSON.stringify({ sessionKey: state.activeKey, entryId, title }),
    });
    await refreshSessions();
    if (res.session?.key) {
      await selectSession(res.session.key);
      if (res.editorText) {
        state.composerText = res.editorText;
        draw();
      }
      frame.focus('composer');
      showNotice(`Создан форк «${res.session.title}»`);
    }
  } catch (err) {
    showNotice('Ошибка форка: ' + err.message);
  }
}

async function openWorkspaceModal() {
  const s = activeSession();
  if (!s) return;
  const ws = s.workspace || { mode: 'none' };
  const initialTab = ws.mode === 'vm' ? 'vm' : ws.mode === 'pc' ? 'pc' : getNative() ? 'pc' : 'vm';
  state.modal = { kind: 'workspace', tab: initialTab };
  draw();
  if (initialTab === 'vm') {
    await loadVmDirs(ws.rootId || state.vmBrowse.rootId, ws.relPath || '.');
  }
}

async function loadVmDirs(rootId, relPath) {
  state.vmBrowse.loading = true;
  state.vmBrowse.error = '';
  draw();
  try {
    const qs = new URLSearchParams();
    if (rootId) qs.set('root', rootId);
    if (relPath) qs.set('path', relPath);
    const data = await api(`/app/api/vm/dirs?${qs.toString()}`);
    state.vmBrowse.roots = data.roots || [];
    state.vmBrowse.rootId = data.root?.id || rootId || '';
    state.vmBrowse.relPath = data.relPath || '.';
    state.vmBrowse.dirs = data.dirs || [];
  } catch (err) {
    state.vmBrowse.error = err.message;
  } finally {
    state.vmBrowse.loading = false;
    draw();
  }
}

async function bindWorkspace(payload) {
  if (!state.activeKey) return;
  try {
    const res = await api('/app/api/sessions/workspace', {
      method: 'POST',
      body: JSON.stringify({ sessionKey: state.activeKey, ...payload }),
    });
    const s = activeSession();
    if (s) s.workspace = res.workspace;
    state.modal = null;
    draw();
    showNotice(res.workspace.mode === 'none' ? 'Папка отвязана от чата' : `Привязано: ${res.workspace.mode.toUpperCase()} ${res.workspace.name || ''}`);
  } catch (err) {
    showNotice('Ошибка привязки: ' + err.message);
  }
}

async function sendMessage() {
  if (!state.activeKey || state.streamingRunId) return;
  const text = state.composerText.trim();
  if (!text) return;

  const s = activeSession();
  const deliver = Boolean(s && s.source === 'telegram' && state.mirrorTelegram);

  state.composerText = '';
  state.composerClearFlag = true;
  state.messages.push({ role: 'user', text, timestamp: Date.now() });
  state.streamingRunId = 'pending';
  state.streamingText = '';
  state.activeTools = [];
  draw();
  frame.scrollToBottom('scroll-messages');

  try {
    const res = await api('/app/api/sessions/send', {
      method: 'POST',
      body: JSON.stringify({ sessionKey: state.activeKey, message: text, thinking: state.thinking, deliver }),
    });
    state.streamingRunId = res.runId || 'active';
    draw();
  } catch (err) {
    state.streamingRunId = null;
    state.messages.push({ role: 'assistant', text: `Ошибка отправки: ${err.message}` });
    draw();
    frame.scrollToBottom('scroll-messages');
  }
}

async function abortRun() {
  if (!state.activeKey || !state.streamingRunId) return;
  try {
    await api('/app/api/sessions/abort', {
      method: 'POST',
      body: JSON.stringify({ sessionKey: state.activeKey, runId: state.streamingRunId === 'pending' ? undefined : state.streamingRunId }),
    });
  } catch {}
}

function extractText(msg) {
  if (!msg) return '';
  if (typeof msg === 'string') return msg;
  if (typeof msg.text === 'string') return msg.text;
  if (Array.isArray(msg.content)) {
    return msg.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
  }
  return '';
}

function connectSSE() {
  if (state.es) state.es.close();
  const es = new EventSource('/app/api/events', { withCredentials: true });
  state.es = es;

  es.addEventListener('tool', (ev) => {
    try {
      const p = JSON.parse(ev.data);
      if (p.sessionKey !== state.activeKey) return;
      const name = p.data?.name || p.data?.tool;
      if (name && !state.activeTools.includes(name)) {
        state.activeTools.push(name);
        draw();
      }
    } catch {}
  });

  es.addEventListener('chat', async (ev) => {
    try {
      const p = JSON.parse(ev.data);
      if (p.sessionKey !== state.activeKey) {
        refreshSessions().catch(() => {});
        return;
      }
      const stickBottom = state.screen === 'main' && frame.isNearBottom('scroll-messages');
      if (p.state === 'delta') {
        state.streamingRunId = p.runId || state.streamingRunId || 'active';
        const t = extractText(p.message);
        if (t) state.streamingText = t;
        draw();
        if (stickBottom) frame.scrollToBottom('scroll-messages');
      } else if (p.state === 'final' || p.state === 'aborted' || p.state === 'error') {
        state.streamingRunId = null;
        state.streamingText = '';
        state.activeTools = [];
        if (p.state === 'error' && p.errorMessage) showNotice('Ошибка: ' + p.errorMessage);
        await selectSession(state.activeKey);
        refreshSessions().catch(() => {});
      }
    } catch {}
  });
}

// Global keys: Enter/Space on Splash enters workspace; Escape closes modal
window.addEventListener('keydown', (e) => {
  if (state.screen === 'splash' && (e.key === 'Enter' || e.key === ' ')) {
    const active = document.activeElement;
    if (active && active.tagName === 'BUTTON') return; // let focused button handle itself
    e.preventDefault();
    enterWorkspace();
    return;
  }
  if (e.key === 'Escape' && state.modal) {
    e.preventDefault();
    if (state.modal.kind === 'approval') getNative()?.respondApproval(state.modal.id, 'deny');
    state.modal = null;
    draw();
  }
});

let resizeTimer = null;
window.addEventListener('resize', () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    const next = computeGridSize();
    if (next.cols !== state.cols || next.rows !== state.rows) {
      state.cols = next.cols;
      state.rows = next.rows;
      frame.resizeGrid(state.cols, state.rows);
      draw();
    }
  }, 60);
});

// 20fps AcerolaFX ASCII clip + divergence grain animation on Splash Screen
let lastAnim = 0;
function animTick(now) {
  requestAnimationFrame(animTick);
  if (document.hidden || state.screen !== 'splash') return;
  if (now - lastAnim < 50) return;
  lastAnim = now;
  frame.repaint();
}

async function init() {
  await frame.fontReady;

  const native = getNative();
  if (native) {
    try {
      state.platform = (await native.getPlatform()) || 'windows';
      state.maximized = Boolean(await native.isMaximized());
    } catch {
      state.platform = 'windows';
    }
    native.getFolderStatus().then(updatePcStatus).catch(() => {});
    window.runtime?.EventsOn('amadeus:folder', (st) => updatePcStatus(st));
    window.runtime?.EventsOn('amadeus:approval', (req) => {
      state.screen = 'main';
      state.modal = { kind: 'approval', id: req.id, root: req.root, command: req.command };
      draw();
    });
  } else {
    state.platform = 'web';
  }

  draw();
  requestAnimationFrame(animTick);

  // Load AcerolaFX ASCII Kurisu clip & immediately start MIDI if saved preference is ON
  window.AmadeusKAS1?.loadReel().catch(() => {});
  startMidiIfWanted();

  // Preload user & chats in the background while the splash screen plays!
  try {
    state.me = await api('/app/api/me');
    if (state.me.thinkingDefault) state.thinking = state.me.thinkingDefault;
    if (!native && state.me.folder?.connected) {
      state.pcMount = { connected: true, name: state.me.folder.name };
    }
    await refreshSessions();
    if (state.sessions.length) {
      await selectSession(state.sessions[0].key);
    }
    connectSSE();
  } catch (err) {
    showNotice('Ошибка загрузки: ' + err.message, 10000);
  }
}

init();
