import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import {
  DEFAULT_FONT_SIZE,
  MONO_FONTS,
  PALETTE,
  SETTINGS_BODY_BOUNDS,
  SETTINGS_WIDE_MIN_COLS,
  THEMES,
} from './constants.js';
import { isDesktopOutdated } from './formatters.js?v=3.0.3';
import { buildMcpSettingsContent } from './mcp-modal.js?v=3.0.5';
import { buildAccountSettingsContent } from './auth-ui.js';

export { SETTINGS_BODY_BOUNDS, SETTINGS_WIDE_MIN_COLS };

function bracketButtonText(raw) {
  const s = String(raw || '').trim();
  if (!s) return '[…]';
  if ((s.startsWith('[') && s.endsWith(']')) || (s.startsWith('(') && s.endsWith(')'))) return s;
  return `[${s}]`;
}

function resolveTone(tone, palette, fallback) {
  if (!tone) return fallback;
  return palette[tone] || fallback;
}

/**
 * Render declarative plugin settings controls into FrameMono items.
 * Coordinates are relative to the body scroll viewport (0..width-1).
 */
export function renderPluginSettingsControls(controls, { width, palette = PALETTE, draw } = {}) {
  const list = Array.isArray(controls) ? controls : [];
  const x0 = width <= 24 ? 1 : 2;
  const innerW = Math.max(8, width - x0 * 2);
  const items = [];
  let y = 1;

  const pushHint = (cid, hint) => {
    const hText = typeof hint === 'string' ? hint.trim() : '';
    if (!hText) return;
    const hLines = wrapWords(hText, innerW);
    for (let li = 0; li < hLines.length; li++) {
      items.push({
        id: `ps-hint-${cid}-${li}`,
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: hLines[li],
        color: palette.dim,
        marquee: false,
      });
    }
  };

  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    if (!c || typeof c !== 'object') continue;
    const type = String(c.type || 'text');
    const cid = c.id ? String(c.id) : `ctrl-${i}`;

    if (type === 'heading') {
      if (y > 1) y++;
      const lines = wrapWords(String(c.text || c.label || ''), innerW);
      for (let li = 0; li < lines.length; li++) {
        items.push({
          id: `ps-h-${cid}-${li}`,
          type: 'text',
          x: x0,
          y: y++,
          width: innerW,
          text: lines[li],
          color: resolveTone(c.tone, palette, palette.amber),
          marquee: false,
        });
      }
      y++;
      continue;
    }

    if (type === 'divider') {
      items.push({
        id: `ps-div-${cid}`,
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: '─'.repeat(innerW),
        color: palette.line,
        marquee: false,
      });
      y++;
      continue;
    }

    if (type === 'text') {
      const lines = wrapWords(String(c.text ?? ''), innerW);
      const color = resolveTone(c.tone, palette, palette.muted);
      for (let li = 0; li < lines.length; li++) {
        items.push({
          id: `ps-txt-${cid}-${li}`,
          type: 'text',
          x: x0,
          y: y++,
          width: innerW,
          text: lines[li],
          color,
          marquee: false,
        });
      }
      y++;
      continue;
    }

    if (type === 'toggle') {
      const on = Boolean(c.value);
      const label = String(c.label || cid);
      const btnLbl = on ? String(c.onLabel || 'вкл') : String(c.offLabel || 'выкл');
      items.push({
        id: `ps-tg-lbl-${cid}`,
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: fitText(label, innerW, true),
        color: palette.dim,
        marquee: false,
      });
      items.push({
        id: `ps-tg-${cid}`,
        type: 'button',
        x: x0,
        y: y++,
        text: bracketButtonText(fitText(btnLbl, Math.max(4, innerW - 2), true)),
        label: `${label}: ${btnLbl}`,
        disabled: Boolean(c.disabled),
        color: on ? palette.green : palette.muted,
        onActivate: () => {
          c.onChange?.(!on);
          draw?.();
        },
      });
      pushHint(cid, c.hint);
      y++;
      continue;
    }

    if (type === 'stepper') {
      const label = String(c.label || cid);
      const step = Number.isFinite(Number(c.step)) && Number(c.step) > 0 ? Number(c.step) : 1;
      const min = Number.isFinite(Number(c.min)) ? Number(c.min) : -Infinity;
      const max = Number.isFinite(Number(c.max)) ? Number(c.max) : Infinity;
      const val = Number.isFinite(Number(c.value)) ? Number(c.value) : 0;
      const suffix = typeof c.suffix === 'string' && c.suffix.trim() ? ` ${c.suffix.trim()}` : '';
      const valStr = `${val}${suffix}`;
      const valW = Math.max(1, textWidth(valStr));
      items.push({
        id: `ps-st-lbl-${cid}`,
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: fitText(label, innerW, true),
        color: palette.dim,
        marquee: false,
      });
      items.push(
        {
          id: `ps-st-minus-${cid}`,
          type: 'button',
          x: x0,
          y,
          text: '[-]',
          disabled: Boolean(c.disabled) || val <= min,
          label: `уменьшить ${label}`,
          onActivate: () => {
            const next = Math.max(min, val - step);
            c.onChange?.(next);
            draw?.();
          },
        },
        {
          id: `ps-st-val-${cid}`,
          type: 'text',
          x: x0 + 4,
          y,
          width: valW,
          text: valStr,
          color: palette.foreground,
          marquee: false,
        },
        {
          id: `ps-st-plus-${cid}`,
          type: 'button',
          x: x0 + 5 + valW,
          y,
          text: '[+]',
          disabled: Boolean(c.disabled) || val >= max,
          label: `увеличить ${label}`,
          onActivate: () => {
            const next = Math.min(max, val + step);
            c.onChange?.(next);
            draw?.();
          },
        }
      );
      y++;
      pushHint(cid, c.hint);
      y++;
      continue;
    }

    if (type === 'select') {
      const label = String(c.label || cid);
      const rawOpts = Array.isArray(c.options) ? c.options : [];
      const opts = rawOpts.map((o) =>
        o && typeof o === 'object'
          ? { value: o.value, label: String(o.label ?? o.text ?? o.value ?? '') }
          : { value: o, label: String(o ?? '') }
      );
      const cur = opts.find((o) => o.value === c.value) || opts[0] || { value: c.value, label: String(c.value ?? '—') };
      const shown = fitText(cur.label, Math.max(6, innerW - 2), true);
      items.push({
        id: `ps-sel-lbl-${cid}`,
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: fitText(label, innerW, true),
        color: palette.dim,
        marquee: false,
      });
      items.push({
        id: `ps-sel-${cid}`,
        type: 'menu',
        compact: true,
        openUp: false,
        noScrollPad: true,
        maxRows: 8,
        x: x0,
        y: y++,
        text: `[${shown}]`,
        label,
        disabled: Boolean(c.disabled),
        options: opts.map((o) => ({
          text: (o.value === c.value ? '● ' : '  ') + o.label,
          selected: o.value === c.value,
          onActivate: () => {
            c.onChange?.(o.value);
            draw?.();
          },
        })),
      });
      pushHint(cid, c.hint);
      y++;
      continue;
    }

    if (type === 'input') {
      const label = String(c.label || cid);
      const inputW = Number.isFinite(Number(c.width))
        ? Math.max(8, Math.min(innerW, Math.floor(Number(c.width))))
        : innerW;
      items.push({
        id: `ps-in-lbl-${cid}`,
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: fitText(label, innerW, true),
        color: palette.dim,
        marquee: false,
      });
      items.push({
        id: `ps-in-${cid}`,
        type: 'input',
        x: x0,
        y: y++,
        width: inputW,
        label,
        placeholder: String(c.placeholder || ''),
        value: String(c.value ?? ''),
        disabled: Boolean(c.disabled),
        nativeText: true,
        onInput: (val) => c.onInput?.(val),
        onSubmit: (val) => c.onSubmit?.(val),
      });
      pushHint(cid, c.hint);
      y++;
      continue;
    }

    if (type === 'textarea') {
      const label = String(c.label || cid);
      const rows = Math.max(2, Math.min(8, Math.floor(Number(c.rows ?? c.height ?? 3)) || 3));
      const areaW = Number.isFinite(Number(c.width))
        ? Math.max(10, Math.min(innerW, Math.floor(Number(c.width))))
        : innerW;
      items.push({
        id: `ps-ta-lbl-${cid}`,
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: fitText(label, innerW, true),
        color: palette.dim,
        marquee: false,
      });
      items.push({
        id: `ps-ta-${cid}`,
        type: 'textarea',
        x: x0,
        y,
        width: areaW,
        height: rows,
        label,
        placeholder: String(c.placeholder || ''),
        value: String(c.value ?? ''),
        disabled: Boolean(c.disabled),
        nativeText: true,
        noUnderline: true,
        enterNewline: true,
        onInput: (val) => c.onInput?.(val),
        onSubmit: (val) => c.onSubmit?.(val),
      });
      y += rows;
      pushHint(cid, c.hint);
      y++;
      continue;
    }

    if (type === 'button') {
      if (c.label) {
        items.push({
          id: `ps-btn-lbl-${cid}`,
          type: 'text',
          x: x0,
          y: y++,
          width: innerW,
          text: fitText(String(c.label), innerW, true),
          color: palette.dim,
          marquee: false,
        });
      }
      const btnText = bracketButtonText(fitText(String(c.text || c.label || cid), Math.max(4, innerW - 2), true));
      items.push({
        id: `ps-btn-${cid}`,
        type: 'button',
        x: x0,
        y: y++,
        text: btnText,
        label: String(c.label || c.text || cid),
        disabled: Boolean(c.disabled),
        ...(c.intent ? { intent: c.intent } : {}),
        onActivate: () => {
          c.onActivate?.();
          draw?.();
        },
      });
      pushHint(cid, c.hint);
      y++;
    }
  }

  return { items, contentRows: Math.max(1, y) };
}

function buildAppearanceContent(ctx, viewportW, scrollH) {
  const {
    state,
    activeFont,
    activeTheme,
    fontSizes: FONT_SIZES,
    stepFontSize,
    stepBoxGap,
    applyFontFamily,
    applyTheme,
  } = ctx;

  const curFont = activeFont();
  const curTheme = activeTheme();
  const fsValStr = String(state.fontSize);
  const isMinFs = state.fontSize <= FONT_SIZES[0];
  const isMaxFs = state.fontSize >= FONT_SIZES[FONT_SIZES.length - 1];
  const curBoxGap = Math.max(0, Math.min(4, Math.round(Number(state.boxGap) || 0)));
  const bgValStr = String(curBoxGap);
  const isMinBg = curBoxGap <= 0;
  const isMaxBg = curBoxGap >= 4;

  const x0 = viewportW <= 24 ? 1 : 2;
  const innerW = Math.max(10, viewportW - x0 * 2);
  const maxValW = Math.max(8, innerW - 2);
  const fontLbl = fitText(curFont.label, maxValW, true);
  const themeLbl = fitText(curTheme.label, maxValW, true);
  const menuMaxRows = Math.max(3, Math.min(10, scrollH - 2));

  const fontOptions = MONO_FONTS.map((f) => ({
    text: (f.id === curFont.id ? '● ' : '  ') + f.label,
    selected: f.id === curFont.id,
    onActivate: () => applyFontFamily?.(f.id),
  }));
  const themeOptions = THEMES.map((t) => ({
    text: (t.id === curTheme.id ? '● ' : '  ') + t.label,
    selected: t.id === curTheme.id,
    onActivate: () => applyTheme?.(t.id),
  }));

  const items = [
    // Font size stepper
    { id: 'fm-fs-lbl', type: 'text', x: x0, y: 1, width: innerW, text: 'кегль', color: PALETTE.dim, marquee: false },
    { id: 'fm-fs-minus', type: 'button', x: x0, y: 2, text: '[-]', disabled: isMinFs, label: 'уменьшить кегль', onActivate: () => stepFontSize(-1) },
    { id: 'fm-fs-val', type: 'text', x: x0 + 4, y: 2, width: Math.max(2, textWidth(fsValStr)), text: fsValStr, color: state.fontSize !== DEFAULT_FONT_SIZE ? PALETTE.light : PALETTE.foreground, marquee: false },
    { id: 'fm-fs-plus', type: 'button', x: x0 + 5 + textWidth(fsValStr), y: 2, text: '[+]', disabled: isMaxFs, label: 'увеличить кегль', onActivate: () => stepFontSize(1) },
    // Font family dropdown
    { id: 'fm-ff-lbl', type: 'text', x: x0, y: 4, width: innerW, text: 'шрифт', color: PALETTE.dim, marquee: false },
    {
      id: 'fm-ff-menu',
      type: 'menu',
      compact: true,
      openUp: false,
      noScrollPad: true,
      maxRows: menuMaxRows,
      x: x0,
      y: 5,
      text: `[${fontLbl}]`,
      label: 'выбор шрифта',
      options: fontOptions,
    },
    // Theme dropdown
    { id: 'fm-th-lbl', type: 'text', x: x0, y: 7, width: innerW, text: 'тема', color: PALETTE.dim, marquee: false },
    {
      id: 'fm-th-menu',
      type: 'menu',
      compact: true,
      openUp: false,
      noScrollPad: true,
      maxRows: menuMaxRows,
      x: x0,
      y: 8,
      text: `[${themeLbl}]`,
      label: 'выбор цветовой схемы',
      options: themeOptions,
    },
    // Box gap stepper
    { id: 'fm-bg-lbl', type: 'text', x: x0, y: 10, width: innerW, text: 'зазор', color: PALETTE.dim, marquee: false },
    { id: 'fm-bg-minus', type: 'button', x: x0, y: 11, text: '[-]', disabled: isMinBg, label: 'уменьшить зазор рамок', onActivate: () => stepBoxGap(-1) },
    { id: 'fm-bg-val', type: 'text', x: x0 + 4, y: 11, width: Math.max(1, textWidth(bgValStr)), text: bgValStr, color: curBoxGap !== 2 ? PALETTE.light : PALETTE.foreground, marquee: false },
    { id: 'fm-bg-plus', type: 'button', x: x0 + 5 + textWidth(bgValStr), y: 11, text: '[+]', disabled: isMaxBg, label: 'увеличить зазор рамок', onActivate: () => stepBoxGap(1) },
  ];

  return { items, contentRows: 13 };
}

function buildOtherContent(ctx, viewportW, dismiss) {
  const {
    state,
    frame,
    draw,
    getNative,
    computeGridSize,
    syncMinWindowSize,
  } = ctx;

  const x0 = viewportW <= 24 ? 1 : 2;
  const innerW = Math.max(10, viewportW - x0 * 2);
  const userTag = state.me?.handle ? '@' + state.me.handle : (state.me?.username || state.me?.owner || 'подключение…');
  const showDesktopUpdate = isDesktopOutdated(state, Boolean(getNative?.()));

  const items = [];
  let y = 1;

  const pushBtn = (id, fullText, shortText, extra) => {
    const text = textWidth(fullText) <= innerW ? fullText : shortText && textWidth(shortText) <= innerW ? shortText : bracketButtonText(fitText(fullText.slice(1, -1), Math.max(4, innerW - 2), true));
    items.push({ id, type: 'button', x: x0, y, text, ...extra });
    y += 2;
  };

  pushBtn('fm-splash', '[приветствие]', '[приветствие]', {
    label: 'приветствие',
    onActivate: () => {
      dismiss();
      state.screen = 'splash';
      syncMinWindowSize?.();
      const next = computeGridSize?.();
      if (next && (next.cols !== state.cols || next.rows !== state.rows)) {
        state.cols = next.cols;
        state.rows = next.rows;
        frame?.resizeGrid?.(state.cols, state.rows);
      }
      draw?.();
    },
  });

  pushBtn('fm-help', '[справка]', '[справка]', {
    label: 'открыть справку',
    onActivate: () => ctx.openHelpModal?.(),
  });

  pushBtn('fm-prompt-templates', '[системный промпт]', '[промпт]', {
    label: 'конструктор системного промпта Amadeus',
    onActivate: () => ctx.openPromptTemplatesModal?.(),
  });

  if (showDesktopUpdate) {
    pushBtn('fm-update-app', '[↑ обновить сборку]', '[↑ обновить]', {
      label: 'скачать новую сборку приложения Amadeus',
      onActivate: () => {
        state.modal = { kind: 'update-desktop' };
        draw?.();
      },
    });
  }

  pushBtn('fm-copy-logs', '[копировать логи]', '[логи]', {
    label: 'копировать логи',
    color: PALETTE.muted,
    onActivate: ctx.copyClientLogs,
  });

  items.push({
    id: 'fm-other-div',
    type: 'text',
    x: x0,
    y: y++,
    width: innerW,
    text: '─'.repeat(innerW),
    color: PALETTE.line,
    marquee: false,
  });
  y++;

  items.push({
    id: 'fm-user',
    type: 'text',
    x: x0,
    y: y++,
    width: innerW,
    text: fitText(userTag, innerW, true),
    marquee: false,
    color: PALETTE.muted,
  });

  return { items, contentRows: y + 1 };
}

function buildLegacyPluginContent(ctx, plugin, viewportW) {
  const x0 = viewportW <= 24 ? 1 : 2;
  const innerW = Math.max(10, viewportW - x0 * 2);
  const items = [];
  let y = 1;

  if (plugin.description) {
    const descLines = wrapWords(plugin.description, innerW).slice(0, 6);
    for (let i = 0; i < descLines.length; i++) {
      items.push({
        id: `fm-plg-desc-${i}`,
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: descLines[i],
        color: PALETTE.foreground,
        marquee: false,
      });
    }
    y++;
  }

  const hintLines = wrapWords('этот плагин открывает настройки в отдельном окне', innerW);
  for (let i = 0; i < hintLines.length; i++) {
    items.push({
      id: `fm-plg-hint-${i}`,
      type: 'text',
      x: x0,
      y: y++,
      width: innerW,
      text: hintLines[i],
      color: PALETTE.muted,
      marquee: false,
    });
  }
  y++;

  const btnText = textWidth('[открыть настройки]') <= innerW ? '[открыть настройки]' : '[настройки]';
  items.push({
    id: 'fm-plugin-legacy-open',
    type: 'button',
    x: x0,
    y: y++,
    text: btnText,
    label: `открыть настройки плагина ${plugin.name}`,
    onActivate: () => ctx.openLegacyPluginSettings?.(plugin.pluginId),
  });

  return { items, contentRows: y + 1 };
}

function measureContentRows(items) {
  let maxY = 1;
  for (const it of items) {
    if (!it || typeof it !== 'object') continue;
    const ih =
      it.height !== undefined
        ? Number(it.height) || 1
        : it.type === 'art' && Array.isArray(it.lines)
          ? Math.max(1, it.lines.length)
          : 1;
    const b = Number(it.y || 0) + ih;
    if (b > maxY) maxY = b;
  }
  return Math.max(1, maxY + 1);
}

function buildEmbeddedPluginContent(ctx, plugin, { viewportW, scrollH, layout, modal, dismiss, selectTab }) {
  const spec = plugin.spec;
  if (!spec) return { items: [], contentRows: 1, footer: [] };
  const innerX = viewportW <= 24 ? 1 : 2;
  const innerW = Math.max(8, viewportW - innerX * 2);
  try {
    if (typeof spec.render === 'function') {
      const res = spec.render({
        width: viewportW,
        height: scrollH,
        innerX,
        innerW,
        layout,
        bounds: SETTINGS_BODY_BOUNDS,
        palette: PALETTE,
        ui: { textWidth, fitText, wrapWords },
        modal,
        close: dismiss,
        draw: () => ctx.draw?.(),
        redraw: () => ctx.draw?.(),
        openTab: selectTab,
      });
      if (Array.isArray(res)) {
        return {
          items: res,
          contentRows: measureContentRows(res),
          footer: Array.isArray(spec.footer) ? spec.footer : [],
        };
      }
      if (res && typeof res === 'object') {
        if (Array.isArray(res.controls)) {
          const built = renderPluginSettingsControls(res.controls, {
            width: viewportW,
            palette: PALETTE,
            draw: () => ctx.draw?.(),
          });
          return {
            items: built.items,
            contentRows: Number.isFinite(Number(res.contentRows)) ? Math.max(1, Number(res.contentRows)) : built.contentRows,
            footer: Array.isArray(res.footer) ? res.footer : Array.isArray(spec.footer) ? spec.footer : [],
          };
        }
        const items = Array.isArray(res.items) ? res.items : [];
        return {
          items,
          contentRows: Number.isFinite(Number(res.contentRows)) ? Math.max(1, Number(res.contentRows)) : measureContentRows(items),
          footer: Array.isArray(res.footer) ? res.footer : Array.isArray(spec.footer) ? spec.footer : [],
        };
      }
      return { items: [], contentRows: 1, footer: Array.isArray(spec.footer) ? spec.footer : [] };
    }

    if (Array.isArray(spec.items)) {
      return {
        items: spec.items,
        contentRows: Number.isFinite(Number(spec.contentRows)) ? Math.max(1, Number(spec.contentRows)) : measureContentRows(spec.items),
        footer: Array.isArray(spec.footer) ? spec.footer : [],
      };
    }

    if (Array.isArray(spec.controls)) {
      const built = renderPluginSettingsControls(spec.controls, {
        width: viewportW,
        palette: PALETTE,
        draw: () => ctx.draw?.(),
      });
      return {
        items: built.items,
        contentRows: built.contentRows,
        footer: Array.isArray(spec.footer) ? spec.footer : [],
      };
    }
  } catch (err) {
    const msg = String(err?.message || err || 'неизвестная ошибка').slice(0, 200);
    const lines = wrapWords(`ошибка настроек плагина: ${msg}`, innerW);
    return {
      items: lines.map((line, i) => ({
        id: `fm-plg-err-${i}`,
        type: 'text',
        x: innerX,
        y: 1 + i,
        width: innerW,
        text: line,
        color: PALETTE.negative,
        marquee: false,
      })),
      contentRows: lines.length + 2,
      footer: [],
    };
  }
  return { items: [], contentRows: 1, footer: [] };
}

function appendFooterButtons(modalItems, footerButtons, { minX, rightX, bottomY }) {
  if (!Array.isArray(footerButtons) || !footerButtons.length) return;
  let curRight = rightX;
  const visible = footerButtons.filter((b) => b && typeof b === 'object' && (b.text || b.label));
  for (let i = visible.length - 1; i >= 0; i--) {
    const b = visible[i];
    const txt = bracketButtonText(b.text || b.label);
    const tw = textWidth(txt);
    const needSep = i < visible.length - 1;
    const bx = curRight - (needSep ? 3 : 0) - tw;
    if (bx < minX) break;
    if (needSep) {
      modalItems.push({
        id: `fm-foot-sep-${i}`,
        type: 'text',
        x: curRight - 3,
        y: bottomY,
        width: 3,
        text: ' · ',
        color: PALETTE.muted,
        bg: PALETTE.background,
        marquee: false,
      });
    }
    modalItems.push({
      id: b.id ? `fm-foot-${b.id}` : `fm-foot-${i}`,
      type: 'button',
      x: bx,
      y: bottomY,
      text: txt,
      label: String(b.label || b.text || ''),
      disabled: Boolean(b.disabled),
      ...(b.intent ? { intent: b.intent } : {}),
      bg: PALETTE.background,
      onActivate: b.onActivate,
    });
    curRight = bx;
  }
}

export function buildSettingsModal(ctx, m) {
  const { state, frame, draw } = ctx;
  const pluginTabs = (ctx.pluginRuntime?.getSettingsTabs?.() || []).map((p) => ({
    id: p.tabId,
    title: p.title,
    kind: 'plugin',
    plugin: p,
  }));

  const tabs = [
    { id: 'appearance', title: 'вид', kind: 'builtin' },
    { id: 'account', title: 'аккаунт', kind: 'builtin' },
    { id: 'mcp', title: 'мсп', kind: 'builtin' },
    { id: 'other', title: 'прочее', kind: 'builtin' },
    ...pluginTabs,
  ];

  const activeTab = tabs.find((t) => t.id === m.tab) || tabs[0];
  m.tab = activeTab.id;

  const notifyCloseActivePlugin = () => {
    const prevSpec = m._activePluginSpec;
    if (prevSpec) {
      m._activePluginSpec = null;
      try {
        prevSpec.onClose?.();
      } catch (err) {
        console.error('[amadeus settings] plugin onClose error:', err);
      }
    }
  };

  const dismiss = () => {
    if (m.busy) return;
    notifyCloseActivePlugin();
    if (m.returnToModal) {
      state.modal = m.returnToModal;
      ctx.refreshMe?.(true);
      ctx.refreshLocalMcps?.();
    } else {
      state.modal = null;
    }
    draw?.();
  };

  const selectTab = (nextId) => {
    if (m.tab === nextId) return;
    notifyCloseActivePlugin();
    m.tab = nextId;
    const overlayView = frame?.getNode?.('modal-overlay')?.view;
    overlayView?.scrollTo?.('fm-scroll', 0);
    if (nextId === 'account' && m._acc) {
      m._acc.loaded = false;
      m._acc.loadError = '';
    }
    if (nextId === 'mcp') {
      ctx.refreshMe?.(true);
      ctx.refreshLocalMcps?.();
      ctx.ensureMcpModalPoller?.();
    }
    draw?.();
  };

  // Sync plugin tab lifecycle hooks
  const curPluginSpec = activeTab.kind === 'plugin' ? activeTab.plugin?.spec || null : null;
  if (m._activePluginSpec !== curPluginSpec) {
    notifyCloseActivePlugin();
    if (curPluginSpec) {
      m._activePluginSpec = curPluginSpec;
      try {
        curPluginSpec.onOpen?.();
      } catch (err) {
        console.error('[amadeus settings] plugin onOpen error:', err);
      }
    }
  }

  const isWide = state.cols >= SETTINGS_WIDE_MIN_COLS;

  if (isWide) {
    const w = Math.max(76, Math.min(state.cols - 4, 92));
    const navW = 24;
    const bodyW = w - navW;
    const targetH = Math.min(26, Math.max(17, Math.floor((state.rows - 4) * 0.72)));
    const h = Math.max(10, Math.min(state.rows - 2, targetH));
    const scrollH = Math.max(4, h - 2);
    const viewportW = Math.max(12, bodyW - 2);
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));

    const body =
      activeTab.id === 'appearance'
        ? buildAppearanceContent(ctx, viewportW, scrollH)
        : activeTab.id === 'account'
          ? buildAccountSettingsContent(ctx, viewportW, m, dismiss)
          : activeTab.id === 'mcp'
            ? buildMcpSettingsContent(ctx, { viewportW, modal: m, returnToModal: m.returnToModal || null })
            : activeTab.id === 'other'
              ? buildOtherContent(ctx, viewportW, dismiss)
              : activeTab.plugin?.mode === 'embedded'
                ? buildEmbeddedPluginContent(ctx, activeTab.plugin, { viewportW, scrollH, layout: 'sidebar', modal: m, dismiss, selectTab })
                : buildLegacyPluginContent(ctx, activeTab.plugin, viewportW);

    // Build FrameMono wiki-style left navigation panel
    const navItems = [];
    const navInnerW = navW - 2;
    const maxLblW = Math.max(6, navInnerW - 6);
    const spaced = tabs.length * 2 + 1 <= scrollH;
    let navMaxRow = 0;
    tabs.forEach((tab, idx) => {
      const row = spaced ? 1 + idx * 2 : idx;
      navMaxRow = Math.max(navMaxRow, row + 1);
      const numStr = String(idx + 1).padStart(2, '0');
      const lbl = fitText(tab.title, maxLblW, true);
      if (tab.id === activeTab.id) {
        navItems.push(
          { id: `fm-nav-arr-${idx}`, type: 'text', x: 2, y: row, width: 1, text: '→', color: PALETTE.amber, marquee: false },
          { id: 'fm-nav-current', type: 'text', x: 5, y: row, width: maxLblW, text: lbl, color: PALETTE.foreground, marquee: false }
        );
      } else {
        navItems.push(
          { id: `fm-nav-num-${idx}`, type: 'text', x: 1, y: row, width: 2, text: numStr, color: PALETTE.muted, marquee: false },
          {
            id: `fm-nav-tab-${tab.id}`,
            type: 'button',
            x: 4,
            y: row,
            text: `[${lbl}]`,
            label: `раздел ${tab.title}`,
            onActivate: () => selectTab(tab.id),
          }
        );
      }
    });

    const modalItems = [
      { id: 'fm-nav-box', type: 'box', x: 0, y: 0, width: navW, height: h, title: 'настройки', color: PALETTE.muted },
      {
        id: 'fm-nav-scroll',
        type: 'scroll',
        fixedWidth: true,
        x: 1,
        y: 1,
        width: navW - 1,
        height: scrollH,
        label: 'разделы настроек',
        contentRows: Math.max(scrollH, navMaxRow + (spaced ? 1 : 0)),
        items: navItems,
      },
      {
        id: 'fm-box',
        type: 'box',
        x: navW,
        y: 0,
        width: bodyW,
        height: h,
        title: fitText(activeTab.title, Math.max(8, bodyW - 10), true),
        color: PALETTE.muted,
      },
      {
        id: 'fm-close',
        type: 'button',
        x: Math.max(navW + 2, w - 5),
        y: 0,
        text: '[×]',
        label: 'закрыть',
        bg: PALETTE.background,
        onActivate: dismiss,
      },
      {
        id: 'fm-scroll',
        type: 'scroll',
        fixedWidth: true,
        x: navW + 1,
        y: 1,
        width: bodyW - 1,
        height: scrollH,
        label: activeTab.title,
        contentRows: Math.max(scrollH, body.contentRows),
        items: body.items,
      },
    ];

    appendFooterButtons(modalItems, body.footer, {
      minX: navW + 2,
      rightX: w - 2,
      bottomY: h - 1,
    });

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'настройки',
      onDismiss: dismiss,
      items: modalItems,
    };
  }

  // Compact / medium width: Admin-style chrome tabs rising ABOVE the modal box
  const w = Math.max(24, Math.min(state.cols - 4, 64));
  const boxTopY = 2;
  const maxTotalH = Math.max(9, state.rows - 2);
  const targetBoxH = Math.min(22, Math.max(14, Math.floor((state.rows - 6) * 0.72)));
  const boxH = Math.max(7, Math.min(maxTotalH - boxTopY, targetBoxH));
  const h = boxH + boxTopY;
  const scrollH = Math.max(4, boxH - 2);
  const viewportW = Math.max(12, w - 2);
  const x = Math.floor((state.cols - w) / 2);
  const y = Math.max(1, Math.floor((state.rows - h) / 2));

  const body =
    activeTab.id === 'appearance'
      ? buildAppearanceContent(ctx, viewportW, scrollH)
      : activeTab.id === 'account'
        ? buildAccountSettingsContent(ctx, viewportW, m, dismiss)
        : activeTab.id === 'mcp'
          ? buildMcpSettingsContent(ctx, { viewportW, modal: m, returnToModal: m.returnToModal || null })
          : activeTab.id === 'other'
            ? buildOtherContent(ctx, viewportW, dismiss)
            : activeTab.plugin?.mode === 'embedded'
              ? buildEmbeddedPluginContent(ctx, activeTab.plugin, { viewportW, scrollH, layout: 'tabs', modal: m, dismiss, selectTab })
              : buildLegacyPluginContent(ctx, activeTab.plugin, viewportW);

  const maxTabTitleW = Math.max(6, Math.min(18, w - 14));
  const tabSpecs = [];
  let curRelX = 0;
  for (const tab of tabs) {
    const shortTitle = fitText(tab.title, maxTabTitleW, true);
    const tw = textWidth(shortTitle) + 4;
    tabSpecs.push({ ...tab, shortTitle, relX: curRelX, width: tw, active: tab.id === activeTab.id });
    curRelX += tw;
  }

  const availNoScroll = Math.max(8, w - 8);
  const needsTabScroll = curRelX > availNoScroll;

  const modalItems = [
    {
      id: 'fm-box',
      type: 'box',
      x: 0,
      y: boxTopY,
      width: w,
      height: boxH,
      color: PALETTE.muted,
      bg: PALETTE.background,
    },
    {
      id: 'fm-close',
      type: 'button',
      x: Math.max(2, w - 5),
      y: boxTopY,
      text: '[×]',
      label: 'закрыть',
      bg: PALETTE.background,
      onActivate: dismiss,
    },
  ];

  if (!needsTabScroll) {
    const baseX = 2;
    const activeTabs = [];
    for (const t of tabSpecs) {
      const tx = baseX + t.relX;
      const key = t.id;
      modalItems.push(
        {
          id: `fm-tab-top-${key}`,
          type: 'text',
          x: tx,
          y: 0,
          width: t.width,
          text: '╭' + '─'.repeat(t.width - 2) + '╮',
          color: PALETTE.muted,
          bg: PALETTE.background,
          marquee: false,
        },
        {
          id: `fm-tab-l-${key}`,
          type: 'text',
          x: tx,
          y: 1,
          width: 1,
          text: '│',
          color: PALETTE.muted,
          bg: PALETTE.background,
          marquee: false,
        },
        {
          id: `fm-tab-${key}`,
          type: 'button',
          x: tx + 1,
          y: 1,
          width: t.width - 2,
          fullHitWidth: true,
          text: ' ' + t.shortTitle + ' ',
          color: t.active ? PALETTE.foreground : PALETTE.muted,
          bold: t.active,
          bg: PALETTE.background,
          label: `вкладка ${t.title}`,
          onActivate: () => selectTab(t.id),
        },
        {
          id: `fm-tab-r-${key}`,
          type: 'text',
          x: tx + t.width - 1,
          y: 1,
          width: 1,
          text: '│',
          color: PALETTE.muted,
          bg: PALETTE.background,
          marquee: false,
        }
      );
      if (t.active) {
        activeTabs.push({ key, tx, width: t.width });
      } else {
        modalItems.push(
          { id: `fm-tab-jl-${key}`, type: 'text', x: tx, y: boxTopY, width: 1, text: '┴', color: PALETTE.muted, bg: PALETTE.background },
          { id: `fm-tab-jr-${key}`, type: 'text', x: tx + t.width - 1, y: boxTopY, width: 1, text: '┴', color: PALETTE.muted, bg: PALETTE.background }
        );
      }
    }
    for (const a of activeTabs) {
      modalItems.push({
        id: `fm-tab-join-${a.key}`,
        type: 'text',
        x: a.tx,
        y: boxTopY,
        width: a.width,
        text: '╯' + ' '.repeat(a.width - 2) + '╰',
        color: PALETTE.muted,
        bg: PALETTE.background,
        marquee: false,
      });
    }
  } else {
    const scrollTabIntoView = (tab) => {
      const run = () => {
        const overlayView = frame?.getNode?.('modal-overlay')?.view;
        const node = overlayView?.getNode?.('fm-tabs-scroll');
        if (!node?.el) return;
        const cw = overlayView.cellWidth || 8;
        const viewW = node.el.clientWidth;
        if (!viewW) return;
        const tabLeft = tab.relX * cw;
        const tabRight = (tab.relX + tab.width) * cw;
        const margin = cw;
        let next = node.el.scrollLeft;
        if (tabLeft - margin < next) next = Math.max(0, tabLeft - margin);
        else if (tabRight + margin > next + viewW) next = tabRight + margin - viewW;
        const maxScroll = Math.max(0, node.el.scrollWidth - viewW);
        const snapped = Math.max(0, Math.min(maxScroll, Math.round(next / cw) * cw));
        if (snapped !== node.el.scrollLeft) {
          if (typeof node.el.scrollTo === 'function') {
            node.el.scrollTo({ left: snapped, behavior: 'smooth' });
          } else {
            node.el.scrollLeft = snapped;
          }
        }
      };
      if (typeof requestAnimationFrame === 'function') requestAnimationFrame(run);
      else setTimeout(run, 0);
    };
    const tabScrollItems = [];
    for (const t of tabSpecs) {
      const key = t.id;
      tabScrollItems.push(
        {
          id: `fm-tab-top-${key}`,
          type: 'text',
          x: t.relX,
          y: 0,
          width: t.width,
          text: '╭' + '─'.repeat(t.width - 2) + '╮',
          color: PALETTE.muted,
          bg: PALETTE.background,
          marquee: false,
        },
        {
          id: `fm-tab-l-${key}`,
          type: 'text',
          x: t.relX,
          y: 1,
          width: 1,
          text: '│',
          color: PALETTE.muted,
          bg: PALETTE.background,
          marquee: false,
        },
        {
          id: `fm-tab-${key}`,
          type: 'button',
          x: t.relX + 1,
          y: 1,
          width: t.width - 2,
          fullHitWidth: true,
          text: ' ' + t.shortTitle + ' ',
          color: t.active ? PALETTE.amber : PALETTE.muted,
          bold: t.active,
          bg: PALETTE.background,
          label: `вкладка ${t.title}`,
          onActivate: () => {
            selectTab(t.id);
            scrollTabIntoView(t);
          },
        },
        {
          id: `fm-tab-r-${key}`,
          type: 'text',
          x: t.relX + t.width - 1,
          y: 1,
          width: 1,
          text: '│',
          color: PALETTE.muted,
          bg: PALETTE.background,
          marquee: false,
        },
        {
          id: `fm-tab-join-${key}`,
          type: 'text',
          x: t.relX,
          y: boxTopY,
          width: t.width,
          text: t.active
            ? '╯' + ' '.repeat(t.width - 2) + '╰'
            : '┴' + '─'.repeat(t.width - 2) + '┴',
          color: PALETTE.muted,
          bg: PALETTE.background,
          marquee: false,
        }
      );
    }
    modalItems.push({
      id: 'fm-tabs-scroll',
      type: 'scroll',
      axis: 'x',
      railPosition: 'none',
      x: 2,
      y: 0,
      width: Math.max(6, w - 8),
      height: 3,
      contentCols: curRelX,
      background: 'transparent',
      label: 'вкладки настроек',
      items: tabScrollItems,
    });
  }

  modalItems.push({
    id: 'fm-scroll',
    type: 'scroll',
    fixedWidth: true,
    x: 1,
    y: boxTopY + 1,
    width: w - 1,
    height: scrollH,
    background: PALETTE.background,
    label: activeTab.title,
    contentRows: Math.max(scrollH, body.contentRows),
    items: body.items,
  });

  appendFooterButtons(modalItems, body.footer, {
    minX: 2,
    rightX: w - 2,
    bottomY: h - 1,
  });

  return {
    id: 'modal-overlay',
    type: 'overlay',
    x,
    y,
    width: w,
    height: h,
    background: 'transparent',
    label: 'настройки',
    onDismiss: dismiss,
    items: modalItems,
  };
}
