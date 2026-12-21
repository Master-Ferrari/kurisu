import { FrameMono, textWidth, wrapWords } from './framemono/index.js';
import {
  AMADEUS_LOGO_UNCUT,
  LOGO_CORE_WIDTH,
  THEMES,
  MONO_FONTS,
} from './modules/constants.js';

const CORE_INSTALL_CMD = 'bash <(curl -fsSL https://amadeus-hub.master-ferrari.com/core/install.sh)';
const GITHUB_URL = 'https://github.com/Master-Ferrari/kurisu';
const FRAMEMONO_URL = 'https://framemono.master-ferrari.com';
const CORE_DOCS_URL = 'https://github.com/Master-Ferrari/kurisu/blob/main/services/amadeus-core/README.md';
const AUTHOR_URL = 'https://master-ferrari.com';
const APP_URL = location.hostname === 'amadeus.master-ferrari.com'
  ? '/app/'
  : 'https://amadeus.master-ferrari.com/app/';

const THEME_KEY = 'amadeus.web.theme';
const FONT_KEY = 'amadeus.web.font';

function loadIndex(key, list, fallbackId) {
  try {
    const saved = localStorage.getItem(key);
    if (saved) {
      const idx = list.findIndex((item) => item.id === saved);
      if (idx >= 0) return idx;
    }
  } catch {}
  const def = list.findIndex((item) => item.id === fallbackId);
  return def >= 0 ? def : 0;
}

function saveId(key, id) {
  try {
    localStorage.setItem(key, id);
  } catch {}
}

function trackEvent(name) {
  if (location.hostname !== 'amadeus.master-ferrari.com') return;
  try {
    const payload = JSON.stringify({ path: `click/${name}`, title: name });
    if (navigator.sendBeacon) {
      navigator.sendBeacon('/site-assets/e', new Blob([payload], { type: 'application/json' }));
    } else {
      fetch('/site-assets/e', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: payload,
        keepalive: true,
      }).catch(() => {});
    }
  } catch {}
}

const host = document.querySelector('main');
const state = {
  theme: loadIndex(THEME_KEY, THEMES, 'amadeus'),
  font: loadIndex(FONT_KEY, MONO_FONTS, 'ibm-plex-mono'),
  notice: '',
  noticeTimer: null,
};

let view = null;
let p = null;
let serial = 0;

function activeTheme() {
  return THEMES[state.theme] || THEMES[0];
}

function buildPalette() {
  const base = activeTheme().palette;
  return {
    ...base,
    surface: base.background,
    overlayBg: base.background,
    hoverBg: base.background,
  };
}

function fontFamily() {
  const f = MONO_FONTS[state.font] || MONO_FONTS[0];
  return `"${f.family}", monospace`;
}

function showNotice(message, ms = 3600) {
  clearTimeout(state.noticeTimer);
  state.notice = message;
  state.noticeTimer = setTimeout(() => {
    state.notice = '';
    draw();
  }, ms);
  draw();
}

function copyCommand() {
  trackEvent('copy-install');
  const done = () => showNotice('команда скопирована');
  if (navigator.clipboard && navigator.clipboard.writeText) {
    navigator.clipboard.writeText(CORE_INSTALL_CMD).then(done, fallbackCopy);
  } else {
    fallbackCopy();
  }
  function fallbackCopy() {
    try {
      const ta = document.createElement('textarea');
      ta.value = CORE_INSTALL_CMD;
      ta.style.position = 'fixed';
      ta.style.opacity = '0';
      document.body.appendChild(ta);
      ta.select();
      document.execCommand('copy');
      ta.remove();
      done();
    } catch {
      showNotice('не удалось скопировать');
    }
  }
}

function stepSetting(kind, delta) {
  if (kind === 'theme') {
    state.theme = (state.theme + delta + THEMES.length) % THEMES.length;
    saveId(THEME_KEY, THEMES[state.theme].id);
  } else {
    state.font = (state.font + delta + MONO_FONTS.length) % MONO_FONTS.length;
    saveId(FONT_KEY, MONO_FONTS[state.font].id);
  }
  draw();
}

function buildLogoLines(theme) {
  return AMADEUS_LOGO_UNCUT.map((row, idx) => {
    let text = row.text;
    // Trim right-side "call from kurisu" banner to core 94-col silhouette.
    if (idx >= 31 && idx <= 34) {
      text = text.slice(0, 58).trimEnd();
    }
    // Remove splash-only MIDI/shader credits on the left while preserving exact tail alignment.
    if (idx === 33 || idx === 34) {
      const tailAt = text.indexOf('|@@@@');
      if (tailAt > 0) {
        text = ' '.repeat(tailAt) + text.slice(tailAt);
      }
    }
    return {
      text,
      color: (theme.logo && theme.logo[row.band]) || theme.palette.light,
    };
  });
}

function computeMetrics() {
  const vw = Math.max(320, document.documentElement.clientWidth || window.innerWidth || 1024);
  const padX = vw < 600 ? 12 : 24;
  const avail = vw - padX;

  // Desktop / tablet: keep at least 96 columns so the full welcome-screen ASCII logo fits cleanly.
  if (vw >= 620) {
    const targetW = vw >= 1060 ? 100 : 96;
    const cw = Math.max(6.2, Math.min(9.6, Math.floor((avail / targetW) * 10) / 10));
    const ch = Math.max(12, Math.round(cw * 1.9));
    const size = Math.max(10, Math.round(cw * 1.56));
    const W = Math.min(104, Math.max(96, Math.floor(avail / cw)));
    return { W, cw, ch, size, showFullLogo: true };
  }

  // Mobile: readable cell size with compact ASCII header.
  const cw = vw < 380 ? 7.6 : 8.4;
  const ch = vw < 380 ? 15 : 16.5;
  const size = vw < 380 ? 12.5 : 13.5;
  const W = Math.max(36, Math.min(68, Math.floor(avail / cw)));
  return { W, cw, ch, size, showFullLogo: false };
}

function draw() {
  const { W, cw, ch, size, showFullLogo } = computeMetrics();
  const theme = activeTheme();
  const nextPalette = buildPalette();
  const paletteChanged = !p || p.background !== nextPalette.background || p.foreground !== nextPalette.foreground;
  p = nextPalette;

  document.documentElement.style.background = p.background;
  document.body.style.background = p.background;
  const metaTheme = document.querySelector('meta[name="theme-color"]');
  if (metaTheme) metaTheme.setAttribute('content', p.background);

  const items = [];
  serial = 0;
  const add = (...nodes) => items.push(...nodes);
  const text = (x, y, value, color = p.foreground, extra = {}) => ({
    id: `t-${serial++}`,
    type: 'text',
    x,
    y,
    text: value,
    color,
    marquee: false,
    ...extra,
  });
  const box = (id, x, y, width, height, title = '', extra = {}) => ({
    id,
    type: 'box',
    x,
    y,
    width,
    height,
    title,
    color: p.muted,
    titleColor: p.muted,
    ...extra,
  });
  const button = (id, x, y, label, onActivate, extra = {}) => ({
    id,
    type: 'button',
    x,
    y,
    text: `[${label}]`,
    label,
    onActivate,
    ...extra,
  });
  const link = (id, x, y, label, href, eventName, extra = {}) => ({
    id,
    type: 'link',
    x,
    y,
    text: `[${label}]`,
    label,
    href,
    ...(href.startsWith('http') ? { target: '_blank', rel: 'noopener noreferrer' } : {}),
    onActivate: () => {
      if (eventName) trackEvent(eventName);
    },
    ...extra,
  });

  // Row 0: Header bar
  let y = 0;
  const headerLinks = [
    { id: 'top-app', label: 'открыть', href: APP_URL, ev: 'open-app' },
    { id: 'top-gh', label: 'GitHub', href: GITHUB_URL, ev: 'github' },
    { id: 'top-fm', label: 'FrameMono', href: FRAMEMONO_URL, ev: 'framemono' },
  ];
  add(text(1, y, 'Amadeus', p.light));
  let rx = W - 1;
  for (let i = headerLinks.length - 1; i >= 0; i--) {
    const item = headerLinks[i];
    const w = textWidth(`[${item.label}]`);
    if (rx - w < 10) continue;
    rx -= w;
    add(link(item.id, rx, y, item.label, item.href, item.ev, { color: p.muted }));
    rx -= 1;
  }
  y += 2;

  // Hero: Welcome-screen ASCII logo
  if (showFullLogo) {
    const logoLines = buildLogoLines(theme);
    const logoX = Math.max(0, Math.floor((W - LOGO_CORE_WIDTH) / 2));
    add({
      id: 'hero-logo',
      type: 'art',
      x: logoX,
      y,
      width: W - logoX,
      height: logoLines.length,
      lines: logoLines,
    });
    y += logoLines.length + 1;
  } else {
    const title = 'A M A D E U S';
    const sub = 'self-hosted ai platform';
    const h = 5;
    add(
      box('hero-compact', 0, y, W, h, '', { color: p.line }),
      text(Math.max(2, Math.floor((W - textWidth(title)) / 2)), y + 1, title, theme.logo?.[1] || p.light),
      text(Math.max(2, Math.floor((W - textWidth(sub)) / 2)), y + 3, sub, p.muted)
    );
    y += h + 1;
  }

  // Box 1: About + primary actions
  const lead =
    'self-hosted платформа для работы с ИИ-агентами (agy, codex) из браузера, десктопа, телефона и Telegram — с доступом к твоим проектам и ПК.';
  const innerW = W - 4;
  const leadLines = wrapWords(lead, innerW);
  const actions = [
    { id: 'cta-app', label: 'открыть Amadeus', href: APP_URL, ev: 'open-app', color: p.light },
    { id: 'cta-gh', label: 'GitHub', href: GITHUB_URL, ev: 'github', color: p.foreground },
    { id: 'cta-docs', label: 'документация Core', href: CORE_DOCS_URL, ev: 'core-docs', color: p.foreground },
  ];

  // Lay out primary links on 1 or 2 rows depending on width.
  const actionRows = [];
  let curRow = [];
  let curW = 0;
  for (const act of actions) {
    const aw = textWidth(`[${act.label}]`);
    const gap = curRow.length ? 2 : 0;
    if (curRow.length && curW + gap + aw > innerW) {
      actionRows.push(curRow);
      curRow = [act];
      curW = aw;
    } else {
      curRow.push(act);
      curW += gap + aw;
    }
  }
  if (curRow.length) actionRows.push(curRow);

  const aboutH = 1 + leadLines.length + 1 + actionRows.length + 1;
  add(box('box-about', 0, y, W, aboutH, 'Amadeus'));
  leadLines.forEach((line, i) => {
    add(text(2, y + 1 + i, line, p.foreground));
  });
  let ay = y + 1 + leadLines.length + 1;
  for (const row of actionRows) {
    let ax = 2;
    for (const act of row) {
      add(link(act.id, ax, ay, act.label, act.href, act.ev, { color: act.color }));
      ax += textWidth(`[${act.label}]`) + 2;
    }
    ay += 1;
  }
  y += aboutH;

  // Box 2: Quick install (flush with Box 1 — zero empty row between frames, per FrameMono guide)
  const cmdLines = wrapWords(CORE_INSTALL_CMD, innerW);
  const installSub = 'Linux · Docker · установка Amadeus Core';
  const installH = 1 + 1 + cmdLines.length + 1;
  const copyLabel = 'копировать';
  const copyW = textWidth(`[${copyLabel}]`);
  add(
    box('box-install', 0, y, W, installH, 'установка', { color: p.line }),
    button('btn-copy-install', W - copyW - 2, y, copyLabel, copyCommand, {
      color: p.muted,
      bg: p.background,
    }),
    text(2, y + 1, installSub, p.muted)
  );
  cmdLines.forEach((line, i) => {
    add(text(2, y + 2 + i, line, p.amber));
  });
  y += installH;

  // Boxes 3 & 4: Two columns on wide screens, stacked on narrow screens (flush borders!)
  const leftRows = [
    ['веб / PWA', '/app/ в браузере и Safari'],
    ['десктоп', 'Windows и macOS'],
    ['мобильные', 'Android и iOS'],
    ['Telegram', 'бот и быстрый вход'],
  ];
  const rightRows = [
    ['core', 'ядро, история и прокси'],
    ['node', 'выносной запуск agy и codex'],
    ['plugins', 'ПК, браузер, pages, сниппеты'],
    ['лицензия', 'Elastic License 2.0 (ELv2)'],
  ];

  const renderKvBox = (id, bx, by, bw, title, rows) => {
    const inner = bw - 4;
    const keyW = 11;
    const rendered = [];
    for (const [k, v] of rows) {
      if (inner >= 30) {
        const valLines = wrapWords(v, inner - keyW - 1);
        valLines.forEach((vl, i) => {
          rendered.push({ k: i === 0 ? k : '', v: vl, split: true });
        });
      } else {
        for (const line of wrapWords(`${k} · ${v}`, inner)) {
          rendered.push({ k: '', v: line, split: false });
        }
      }
    }
    const bh = rendered.length + 2;
    add(box(id, bx, by, bw, bh, title, { color: p.line }));
    rendered.forEach((entry, i) => {
      const ry = by + 1 + i;
      if (entry.split) {
        if (entry.k) add(text(bx + 2, ry, entry.k, p.muted));
        add(text(bx + 2 + keyW + 1, ry, entry.v, p.foreground));
      } else {
        add(text(bx + 2, ry, entry.v, p.foreground));
      }
    });
    return bh;
  };

  if (W >= 80) {
    const leftW = Math.floor(W / 2);
    const rightW = W - leftW;
    const hL = renderKvBox('box-clients', 0, y, leftW, 'клиенты', leftRows);
    const hR = renderKvBox('box-arch', leftW, y, rightW, 'устройство', rightRows);
    y += Math.max(hL, hR);
  } else {
    y += renderKvBox('box-clients', 0, y, W, 'клиенты', leftRows);
    y += renderKvBox('box-arch', 0, y, W, 'устройство', rightRows);
  }

  // Footer row (1 row below frames)
  const footerY = y + 1;
  if (state.notice) {
    add(text(1, footerY, `✦ ${state.notice}`, p.amber));
  } else {
    const themeLabel = theme.label;
    const fontLabel = MONO_FONTS[state.font].label;
    const authorText = 'master-ferrari.com';
    const showAuthor = W >= 66;
    const themePrefix = W >= 56 ? `палитра · ${themeLabel}` : themeLabel;
    const fontPrefix = W >= 56 ? `шрифт · ${fontLabel}` : fontLabel;

    let fx = 0;
    add(
      button('ft-theme-prev', fx, footerY, '←', () => stepSetting('theme', -1), {
        color: p.muted,
        label: 'предыдущая палитра',
      })
    );
    fx += 3;
    add(text(fx + 1, footerY, themePrefix, p.muted));
    fx += textWidth(themePrefix) + 2;
    add(
      button('ft-theme-next', fx, footerY, '→', () => stepSetting('theme', 1), {
        color: p.muted,
        label: 'следующая палитра',
      })
    );
    fx += 5;

    const fontNeed = 3 + 1 + textWidth(fontPrefix) + 1 + 3;
    const authorW = showAuthor ? textWidth(`[${authorText}]`) + 2 : 0;
    if (fx + fontNeed + authorW <= W) {
      add(
        button('ft-font-prev', fx, footerY, '←', () => stepSetting('font', -1), {
          color: p.muted,
          label: 'предыдущий шрифт',
        })
      );
      fx += 3;
      add(text(fx + 1, footerY, fontPrefix, p.muted));
      fx += textWidth(fontPrefix) + 2;
      add(
        button('ft-font-next', fx, footerY, '→', () => stepSetting('font', 1), {
          color: p.muted,
          label: 'следующий шрифт',
        })
      );
    }

    if (showAuthor) {
      const ax = W - textWidth(`[${authorText}]`) - 1;
      add(link('ft-author', ax, footerY, authorText, AUTHOR_URL, 'author', { color: p.dim }));
    }
  }

  const H = footerY + 1;
  const family = fontFamily();

  if (!view) {
    view = new FrameMono({
      columns: W,
      rows: H,
      cellWidth: cw,
      cellHeight: ch,
      fontSize: size,
      fontFamily: family,
      palette: p,
      label: 'Amadeus',
      boxGap: 2,
    }).mount(host);
    document.fonts?.load(`${size}px ${family}`).then(() => {
      if (view && view.fontFamily === family) {
        view.setMetrics({ cellWidth: view.cellWidth, cellHeight: view.cellHeight, fontSize: view.fontSize }, true);
        draw();
      }
    }).catch(() => {});
  } else {
    if (paletteChanged) view.setPalette(p);
    if (view.cellWidth !== cw || view.cellHeight !== ch || view.fontSize !== size) {
      view.setMetrics({ cellWidth: cw, cellHeight: ch, fontSize: size }, true);
    }
    view.resizeGrid(W, H, true);
    if (view.fontFamily !== family) {
      view.setFontFamily(family);
      document.fonts?.load(`${size}px ${family}`).then(() => {
        if (view && view.fontFamily === family) {
          view.setMetrics({ cellWidth: view.cellWidth, cellHeight: view.cellHeight, fontSize: view.fontSize }, true);
          draw();
        }
      }).catch(() => {});
    }
  }

  view.render(items);
}

window.addEventListener('resize', draw);
draw();
