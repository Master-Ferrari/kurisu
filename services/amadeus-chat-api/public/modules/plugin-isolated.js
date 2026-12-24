import { parseShowNoticeArgs } from './notices-modal.js';
// This bootstrap runs in a data: module worker, never in the UI realm.
function bootstrap() {
  let next = 0;
  const pending = new Map();
  const listeners = new Map();
  const servers = new Map();
  const sidebarHandlers = new Map();
  const settingsHandlers = new Map();
  let settingsLifecycle = { onOpen: null, onClose: null };
  let settingsRenderFn = null;
  let lastSettingsRenderCtx = null;
  const llmStreams = new Map();
  const SETTINGS_BOUNDS = Object.freeze({
    minWidth: 22,
    maxWidth: 66,
    wideMinWidth: 54,
    minHeight: 5,
    maxHeight: 24,
  });
  const segmenter = typeof Intl !== 'undefined' && Intl.Segmenter
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;
  const MARK_RE = /^[\p{Mark}\u200d\ufe0f]+$/u;
  const PICTO_RE = /\p{Extended_Pictographic}/u;
  const SINGLE_CELL_SYMS = new Set([
    ...'(){}<>«»‹›⟨⟩⟪⟫〈〉《》┌┐└┘╭╮╰╯╔╗╚╝├┤┬┴┼╠╣┣┫│┃┆║→←↑↓▸▾▴◂▹◃▲▼◆◇◈■□⊞≡⌘‖↻⌕❐⛶●○◐•♪⑂✎✦×−─━═☐☑✓✕',
  ]);
  function isSimple1Cell(s) {
    for (let i = 0; i < s.length; i++) {
      const cp = s.charCodeAt(i);
      if (cp >= 0x20 && cp <= 0x024f) continue;
      if ((cp >= 0x0400 && cp <= 0x0482) || (cp >= 0x048a && cp <= 0x04ff)) continue;
      if (cp >= 0x2010 && cp <= 0x2027) continue;
      if (cp >= 0x2500 && cp <= 0x259f) continue;
      return false;
    }
    return true;
  }
  function glyphList(text) {
    const s = String(text ?? '');
    if (isSimple1Cell(s)) return s.split('');
    if (segmenter) return Array.from(segmenter.segment(s), (x) => x.segment);
    return Array.from(s);
  }
  function glyphWidth(g) {
    if (g.length === 1) {
      const cp = g.charCodeAt(0);
      if ((cp >= 0x20 && cp <= 0x024f) || (cp >= 0x0400 && cp <= 0x0482) || (cp >= 0x048a && cp <= 0x04ff) || (cp >= 0x2500 && cp <= 0x259f)) {
        return 1;
      }
    }
    if (SINGLE_CELL_SYMS.has(g)) return 1;
    const cp = g.codePointAt(0);
    if (MARK_RE.test(g)) return 0;
    if (PICTO_RE.test(g) || (cp >= 0x1100 && (cp <= 0x115f || (cp >= 0x2e80 && cp <= 0xa4cf) || (cp >= 0xac00 && cp <= 0xd7a3) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0xfe10 && cp <= 0xfe6f) || (cp >= 0xff01 && cp <= 0xff60) || (cp >= 0xffe0 && cp <= 0xffe6) || (cp >= 0x20000 && cp <= 0x3ffff)))) {
      return 2;
    }
    return 1;
  }
  function textWidth(text) {
    const s = String(text ?? '');
    if (!s.length) return 0;
    if (isSimple1Cell(s)) return s.length;
    let total = 0;
    for (const g of glyphList(s)) total += glyphWidth(g);
    return total;
  }
  function fitText(text, width, ellipsis = false) {
    if (width <= 0) return '';
    const s = String(text ?? '').replace(/[\r\n\t]/g, ' ');
    if (isSimple1Cell(s)) {
      if (s.length <= width) return s;
      return ellipsis ? s.slice(0, Math.max(0, width - 1)) + '…' : s.slice(0, width);
    }
    const chars = glyphList(s);
    let total = 0;
    for (const g of chars) total += glyphWidth(g);
    const trunc = ellipsis && total > width;
    let out = '', used = 0;
    const limit = width - (trunc ? 1 : 0);
    for (const g of chars) {
      const w = glyphWidth(g);
      if (used + w > limit) break;
      out += g;
      used += w;
    }
    return out + (trunc ? '…' : '');
  }
  function wrapWords(text, width) {
    const maxW = Math.max(1, Math.floor(Number(width) || 1));
    const lines = [];
    for (const para of String(text ?? '').split('\n')) {
      const clean = para.replace(/\t/g, '    ');
      if (!clean.length) { lines.push(''); continue; }
      const words = clean.split(' ');
      let cur = '';
      let curW = 0;
      for (const word of words) {
        const ww = textWidth(word);
        if (!cur) {
          if (ww <= maxW) { cur = word; curW = ww; }
          else {
            let chunk = '', cw = 0;
            for (const g of glyphList(word)) {
              const gw = glyphWidth(g);
              if (cw + gw > maxW && chunk) { lines.push(chunk); chunk = g; cw = gw; }
              else { chunk += g; cw += gw; }
            }
            cur = chunk; curW = cw;
          }
        } else if (curW + 1 + ww <= maxW) {
          cur += ' ' + word; curW += 1 + ww;
        } else {
          lines.push(cur);
          if (ww <= maxW) { cur = word; curW = ww; }
          else {
            let chunk = '', cw = 0;
            for (const g of glyphList(word)) {
              const gw = glyphWidth(g);
              if (cw + gw > maxW && chunk) { lines.push(chunk); chunk = g; cw = gw; }
              else { chunk += g; cw += gw; }
            }
            cur = chunk; curW = cw;
          }
        }
      }
      lines.push(cur);
    }
    return lines;
  }
  const uiHelpers = Object.freeze({ textWidth, fitText, wrapWords });
  async function runWithLlmSignal(reqId, signal, fn) {
    if (signal?.aborted) {
      const err = new Error('запрос отменён');
      err.name = 'AbortError';
      throw err;
    }
    const onAbort = () => { void rpc('llm.abort', reqId).catch(() => {}); };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      return await fn();
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
    }
  }
  function serializeSidebarSpec(spec) {
    if (typeof spec === 'function') {
      throw new TypeError('в изолированном плагине amadeus.sidebar.setRow принимает объект или массив кнопок');
    }
    if (!spec || typeof spec !== 'object') {
      throw new TypeError('amadeus.sidebar.setRow ожидает объект или массив кнопок');
    }
    const rawButtons = Array.isArray(spec)
      ? spec
      : Array.isArray(spec.buttons)
        ? spec.buttons
        : [spec];
    const nextHandlers = new Map();
    const buttons = [];
    for (let i = 0; i < rawButtons.length && buttons.length < 8; i++) {
      const btn = rawButtons[i];
      if (!btn || typeof btn !== 'object') continue;
      const key = String(i);
      const hasActivate = typeof btn.onActivate === 'function';
      const hasSecondaryActivate = typeof btn.onSecondaryActivate === 'function';
      if (hasActivate || hasSecondaryActivate) {
        nextHandlers.set(key, {
          onActivate: hasActivate ? btn.onActivate : null,
          onSecondaryActivate: hasSecondaryActivate ? btn.onSecondaryActivate : null,
        });
      }
      buttons.push({
        key,
        ...(btn.id !== undefined ? { id: String(btn.id) } : {}),
        ...(btn.text !== undefined ? { text: String(btn.text) } : {}),
        ...(btn.shortText !== undefined ? { shortText: Array.isArray(btn.shortText) ? btn.shortText.map(String) : String(btn.shortText) } : {}),
        ...(btn.compactText !== undefined ? { compactText: Array.isArray(btn.compactText) ? btn.compactText.map(String) : String(btn.compactText) } : {}),
        ...(Array.isArray(btn.variants) ? { variants: btn.variants.map(String) } : {}),
        ...(Array.isArray(btn.labels) ? { labels: btn.labels.map(String) } : {}),
        ...(btn.icon !== undefined ? { icon: String(btn.icon) } : {}),
        ...(btn.action !== undefined ? { action: String(btn.action) } : {}),
        ...(btn.label !== undefined ? { label: String(btn.label) } : {}),
        ...(btn.active !== undefined ? { active: Boolean(btn.active) } : {}),
        ...(btn.disabled !== undefined ? { disabled: Boolean(btn.disabled) } : {}),
        ...(btn.intent !== undefined ? { intent: String(btn.intent) } : {}),
        hasActivate,
        hasSecondaryActivate,
      });
    }
    sidebarHandlers.clear();
    for (const [k, v] of nextHandlers) sidebarHandlers.set(k, v);
    const hasNotifications = !Array.isArray(spec) && (
      Object.hasOwn(spec, 'notifications') || Object.hasOwn(spec, 'dots') || Object.hasOwn(spec, 'badge')
    );
    return {
      buttons,
      hasNotifications,
      notifications: hasNotifications ? (spec.notifications ?? spec.dots ?? spec.badge) : undefined,
    };
  }
  function serializeControlsList(rawControls, nextHandlers) {
    const controls = [];
    for (let i = 0; i < rawControls.length && controls.length < 64; i++) {
      const c = rawControls[i];
      if (!c || typeof c !== 'object') continue;
      const key = 'c:' + i;
      const hasChange = typeof c.onChange === 'function';
      const hasInput = typeof c.onInput === 'function';
      const hasSubmit = typeof c.onSubmit === 'function';
      const hasActivate = typeof c.onActivate === 'function';
      if (hasChange || hasInput || hasSubmit || hasActivate) {
        nextHandlers.set(key, {
          onChange: hasChange ? c.onChange : null,
          onInput: hasInput ? c.onInput : null,
          onSubmit: hasSubmit ? c.onSubmit : null,
          onActivate: hasActivate ? c.onActivate : null,
        });
      }
      controls.push({
        key,
        type: String(c.type || 'text'),
        ...(c.id !== undefined ? { id: String(c.id) } : {}),
        ...(c.label !== undefined ? { label: String(c.label) } : {}),
        ...(c.text !== undefined ? { text: String(c.text) } : {}),
        ...(c.value !== undefined ? { value: c.value } : {}),
        ...(c.placeholder !== undefined ? { placeholder: String(c.placeholder) } : {}),
        ...(c.tone !== undefined ? { tone: String(c.tone) } : {}),
        ...(c.intent !== undefined ? { intent: String(c.intent) } : {}),
        ...(c.disabled !== undefined ? { disabled: Boolean(c.disabled) } : {}),
        ...(c.min !== undefined ? { min: Number(c.min) } : {}),
        ...(c.max !== undefined ? { max: Number(c.max) } : {}),
        ...(c.step !== undefined ? { step: Number(c.step) } : {}),
        ...(c.width !== undefined ? { width: Number(c.width) } : {}),
        ...(c.rows !== undefined ? { rows: Number(c.rows) } : {}),
        ...(c.height !== undefined ? { height: Number(c.height) } : {}),
        ...(c.suffix !== undefined ? { suffix: String(c.suffix) } : {}),
        ...(c.hint !== undefined ? { hint: String(c.hint) } : {}),
        ...(c.onLabel !== undefined ? { onLabel: String(c.onLabel) } : {}),
        ...(c.offLabel !== undefined ? { offLabel: String(c.offLabel) } : {}),
        ...(Array.isArray(c.options)
          ? {
              options: c.options.slice(0, 64).map(o =>
                o && typeof o === 'object'
                  ? { value: o.value, label: String(o.label ?? o.text ?? o.value ?? '') }
                  : { value: o, label: String(o ?? '') }
              ),
            }
          : {}),
        hasChange,
        hasInput,
        hasSubmit,
        hasActivate,
      });
    }
    return controls;
  }
  function serializeFrameItemsList(rawItems, nextHandlers) {
    const ALLOWED = new Set(['text', 'rich', 'box', 'line', 'vline', 'art', 'button', 'menu', 'input', 'textarea', 'link']);
    const items = [];
    for (let i = 0; i < rawItems.length && items.length < 500; i++) {
      const it = rawItems[i];
      if (!it || typeof it !== 'object') continue;
      const type = String(it.type || '');
      if (!ALLOWED.has(type)) continue;
      const key = 'i:' + i;
      const hasActivate = typeof it.onActivate === 'function';
      const hasInput = typeof it.onInput === 'function';
      const hasSubmit = typeof it.onSubmit === 'function';
      if (hasActivate || hasInput || hasSubmit) {
        nextHandlers.set(key, {
          onActivate: hasActivate ? it.onActivate : null,
          onInput: hasInput ? it.onInput : null,
          onSubmit: hasSubmit ? it.onSubmit : null,
        });
      }
      const out = {
        key,
        id: it.id !== undefined ? String(it.id) : `iso-it-${i}`,
        type,
        x: Math.round(Number(it.x) || 0),
        y: Math.round(Number(it.y) || 0),
        ...(it.width !== undefined ? { width: Math.round(Number(it.width) || 0) } : {}),
        ...(it.height !== undefined ? { height: Math.round(Number(it.height) || 0) } : {}),
        ...(it.text !== undefined ? { text: String(it.text) } : {}),
        ...(it.label !== undefined ? { label: String(it.label) } : {}),
        ...(it.title !== undefined ? { title: String(it.title) } : {}),
        ...(it.color !== undefined ? { color: String(it.color) } : {}),
        ...(it.titleColor !== undefined ? { titleColor: String(it.titleColor) } : {}),
        ...(it.hoverColor !== undefined ? { hoverColor: String(it.hoverColor) } : {}),
        ...(it.borderColor !== undefined ? { borderColor: String(it.borderColor) } : {}),
        ...(it.bg !== undefined ? { bg: String(it.bg) } : {}),
        ...(it.bold !== undefined ? { bold: Boolean(it.bold) } : {}),
        ...(it.alpha !== undefined ? { alpha: Number(it.alpha) } : {}),
        ...(it.marquee !== undefined ? { marquee: Boolean(it.marquee) } : {}),
        ...(it.wrap !== undefined ? { wrap: Boolean(it.wrap) } : {}),
        ...(it.ellipsis !== undefined ? { ellipsis: Boolean(it.ellipsis) } : {}),
        ...(it.sharp !== undefined ? { sharp: Boolean(it.sharp) } : {}),
        ...(Array.isArray(it.dividers) ? { dividers: it.dividers.slice(0, 64).map((d) => Math.round(Number(d) || 0)) } : {}),
        ...(it.char !== undefined ? { char: String(it.char).slice(0, 2) } : {}),
        ...(it.fill !== undefined ? { fill: String(it.fill).slice(0, 2) } : {}),
        ...(it.intent !== undefined ? { intent: String(it.intent) } : {}),
        ...(it.disabled !== undefined ? { disabled: Boolean(it.disabled) } : {}),
        ...(it.fullHitWidth !== undefined ? { fullHitWidth: Boolean(it.fullHitWidth) } : {}),
        ...(it.framed !== undefined ? { framed: Boolean(it.framed) } : {}),
        ...(it.compact !== undefined ? { compact: Boolean(it.compact) } : {}),
        ...(it.openUp !== undefined ? { openUp: Boolean(it.openUp) } : {}),
        ...(it.noScrollPad !== undefined ? { noScrollPad: Boolean(it.noScrollPad) } : {}),
        ...(it.maxRows !== undefined ? { maxRows: Math.round(Number(it.maxRows) || 8) } : {}),
        ...(it.value !== undefined ? { value: String(it.value) } : {}),
        ...(it.placeholder !== undefined ? { placeholder: String(it.placeholder) } : {}),
        ...(it.underline !== undefined ? { underline: Boolean(it.underline) } : {}),
        ...(it.noUnderline !== undefined ? { noUnderline: Boolean(it.noUnderline) } : {}),
        ...(it.nativeText !== undefined ? { nativeText: Boolean(it.nativeText) } : {}),
        ...(it.enterNewline !== undefined ? { enterNewline: Boolean(it.enterNewline) } : {}),
        ...(it.forceClear !== undefined ? { forceClear: Boolean(it.forceClear) } : {}),
        ...(it.href !== undefined ? { href: String(it.href) } : {}),
        hasActivate,
        hasInput,
        hasSubmit,
      };
      if (type === 'rich' && Array.isArray(it.runs)) {
        out.runs = it.runs.slice(0, 64).map((r) =>
          r && typeof r === 'object'
            ? {
                text: String(r.text ?? ''),
                ...(r.color !== undefined ? { color: String(r.color) } : {}),
                ...(r.bg !== undefined ? { bg: String(r.bg) } : {}),
                ...(r.bold !== undefined ? { bold: Boolean(r.bold) } : {}),
                ...(r.alpha !== undefined ? { alpha: Number(r.alpha) } : {}),
              }
            : { text: String(r ?? '') }
        );
      }
      if (type === 'art' && Array.isArray(it.lines)) {
        out.lines = it.lines.slice(0, 128).map((ln) =>
          ln && typeof ln === 'object'
            ? { text: String(ln.text ?? ''), ...(ln.color !== undefined ? { color: String(ln.color) } : {}) }
            : String(ln ?? '')
        );
      }
      if (type === 'menu' && Array.isArray(it.options)) {
        out.options = it.options.slice(0, 64).map((opt, oi) => {
          if (!opt || typeof opt !== 'object') return { key: `m:${i}:${oi}`, text: String(opt ?? ''), hasActivate: false };
          const okey = `m:${i}:${oi}`;
          const oHasAct = typeof opt.onActivate === 'function';
          if (oHasAct) nextHandlers.set(okey, { onActivate: opt.onActivate });
          return {
            key: okey,
            text: String(opt.text ?? ''),
            ...(opt.selected !== undefined ? { selected: Boolean(opt.selected) } : {}),
            ...(opt.disabled !== undefined ? { disabled: Boolean(opt.disabled) } : {}),
            ...(opt.intent !== undefined ? { intent: String(opt.intent) } : {}),
            hasActivate: oHasAct,
          };
        });
      }
      items.push(out);
    }
    return items;
  }
  function serializeFooterList(rawFooter, nextHandlers) {
    const footer = [];
    if (Array.isArray(rawFooter)) {
      for (let i = 0; i < rawFooter.length && footer.length < 4; i++) {
        const b = rawFooter[i];
        if (!b || typeof b !== 'object') continue;
        const key = 'f:' + i;
        const hasActivate = typeof b.onActivate === 'function';
        if (hasActivate) nextHandlers.set(key, { onActivate: b.onActivate });
        footer.push({
          key,
          ...(b.id !== undefined ? { id: String(b.id) } : {}),
          text: String(b.text ?? b.label ?? ''),
          ...(b.label !== undefined ? { label: String(b.label) } : {}),
          ...(b.intent !== undefined ? { intent: String(b.intent) } : {}),
          ...(b.disabled !== undefined ? { disabled: Boolean(b.disabled) } : {}),
          hasActivate,
        });
      }
    }
    return footer;
  }
  function runWorkerSettingsRender(renderCtx) {
    if (typeof settingsRenderFn !== 'function' || !renderCtx) return;
    const nextHandlers = new Map();
    try {
      const res = settingsRenderFn({
        ...renderCtx,
        bounds: SETTINGS_BOUNDS,
        ui: uiHelpers,
        close: () => { void rpc('settings-close').catch(() => {}); },
        draw: () => runWorkerSettingsRender(lastSettingsRenderCtx),
        redraw: () => runWorkerSettingsRender(lastSettingsRenderCtx),
      });
      if (Array.isArray(res)) {
        const items = serializeFrameItemsList(res, nextHandlers);
        settingsHandlers.clear();
        for (const [k, v] of nextHandlers) settingsHandlers.set(k, v);
        postMessage({ settingsFrame: { items } });
        return;
      }
      if (res && typeof res === 'object') {
        const footer = serializeFooterList(res.footer, nextHandlers);
        const contentRows = Number.isFinite(Number(res.contentRows)) ? Number(res.contentRows) : undefined;
        if (Array.isArray(res.controls)) {
          const controls = serializeControlsList(res.controls, nextHandlers);
          settingsHandlers.clear();
          for (const [k, v] of nextHandlers) settingsHandlers.set(k, v);
          postMessage({ settingsFrame: { controls, contentRows, footer } });
          return;
        }
        const items = Array.isArray(res.items) ? serializeFrameItemsList(res.items, nextHandlers) : [];
        settingsHandlers.clear();
        for (const [k, v] of nextHandlers) settingsHandlers.set(k, v);
        postMessage({ settingsFrame: { items, contentRows, footer } });
        return;
      }
      settingsHandlers.clear();
      postMessage({ settingsFrame: { items: [] } });
    } catch (err) {
      postMessage({ settingsFrame: { error: String(err?.message || err || 'ошибка рендера настроек') } });
    }
  }
  function serializeSettingsSpec(specOrFn) {
    const spec = typeof specOrFn === 'function' ? { render: specOrFn } : specOrFn;
    if (!spec || typeof spec !== 'object') {
      throw new TypeError('amadeus.settings.setTab ожидает функцию render или объект { title?, render | items | controls, footer?, onOpen?, onClose? }');
    }
    const hasRender = typeof spec.render === 'function';
    const hasItems = Array.isArray(spec.items);
    const hasControls = Array.isArray(spec.controls);
    if (!hasRender && !hasItems && !hasControls) {
      throw new TypeError('amadeus.settings.setTab ожидает функцию render, массив items или массив controls');
    }
    const hasOpen = typeof spec.onOpen === 'function';
    const hasClose = typeof spec.onClose === 'function';
    settingsLifecycle = {
      onOpen: hasOpen ? spec.onOpen : null,
      onClose: hasClose ? spec.onClose : null,
    };
    const titleObj = spec.title !== undefined && String(spec.title).trim() ? { title: String(spec.title).trim() } : {};
    if (hasRender) {
      settingsRenderFn = spec.render;
      const nextHandlers = new Map();
      const footer = serializeFooterList(spec.footer, nextHandlers);
      settingsHandlers.clear();
      for (const [k, v] of nextHandlers) settingsHandlers.set(k, v);
      return { mode: 'render', ...titleObj, footer, hasOpen, hasClose };
    }
    settingsRenderFn = null;
    const nextHandlers = new Map();
    const footer = serializeFooterList(spec.footer, nextHandlers);
    if (hasItems) {
      const items = serializeFrameItemsList(spec.items, nextHandlers);
      settingsHandlers.clear();
      for (const [k, v] of nextHandlers) settingsHandlers.set(k, v);
      return {
        mode: 'items',
        ...titleObj,
        items,
        ...(Number.isFinite(Number(spec.contentRows)) ? { contentRows: Number(spec.contentRows) } : {}),
        footer,
        hasOpen,
        hasClose,
      };
    }
    const controls = serializeControlsList(spec.controls, nextHandlers);
    settingsHandlers.clear();
    for (const [k, v] of nextHandlers) settingsHandlers.set(k, v);
    return { mode: 'controls', ...titleObj, controls, footer, hasOpen, hasClose };
  }
  async function register({ name, description, tools }) {
    const handlers = new Map();
    const descriptions = tools.map(({ handler, ...tool }) => {
      if (typeof handler !== 'function') throw new Error('нужен обработчик инструмента');
      handlers.set(tool.name, handler);
      return tool;
    });
    const key = ++next;
    const controller = new AbortController();
    servers.set(key, { handlers, controller });
    try {
      await rpc('mcp-register', key, name, descriptions, description);
    } catch (err) {
      servers.delete(key);
      throw err;
    }
    return async () => {
      controller.abort();
      servers.delete(key);
      await rpc('mcp-remove', key);
    };
  }
  function rpc(op, ...args) {
    return new Promise((resolve, reject) => {
      const n = ++next;
      pending.set(n, { resolve, reject });
      postMessage({ n, op, args });
    });
  }
  function database(scope) {
    const set = new Set();
    listeners.set(scope, set);
    return {
      query: (sql, params = []) => rpc('query', scope, sql, params),
      usage: () => rpc('usage', scope),
      onChange(fn) {
        if (!set.size) void rpc('watch', scope);
        set.add(fn);
        return () => {
          if (set.delete(fn) && !set.size) void rpc('unsubscribe', scope);
        };
      },
    };
  }
  self.onmessage = async ({ data }) => {
    if (data.toolCall) {
      const { server, name, args, toolCall } = data;
      try {
        const { handlers, controller } = servers.get(server);
        const result = await handlers.get(name)(args, { signal: controller.signal });
        postMessage({ toolReply: toolCall, result });
      } catch (err) {
        postMessage({ toolReply: toolCall, error: String(err) });
      }
    } else if (data.sidebarAction) {
      const h = sidebarHandlers.get(data.sidebarAction.key);
      const fn = data.sidebarAction.secondary ? h?.onSecondaryActivate : h?.onActivate;
      if (typeof fn === 'function') {
        Promise.resolve().then(() => fn()).catch(err => console.error('[amadeus plugin sidebar]', err));
      }
    } else if (data.settingsRender) {
      lastSettingsRenderCtx = data.settingsRender;
      runWorkerSettingsRender(lastSettingsRenderCtx);
    } else if (data.settingsAction) {
      const { key, kind, value } = data.settingsAction;
      let fn = null;
      if (kind === 'open') fn = settingsLifecycle.onOpen;
      else if (kind === 'close') {
        lastSettingsRenderCtx = null;
        fn = settingsLifecycle.onClose;
      } else {
        fn = settingsHandlers.get(key)?.[kind];
      }
      if (typeof fn === 'function') {
        Promise.resolve().then(() => fn(value)).catch(err => console.error('[amadeus plugin settings]', err));
      }
    } else if (data.llmStream) {
      const sub = llmStreams.get(data.llmStream);
      if (sub && data.event) {
        try {
          sub.onEvent?.(data.event);
          if (data.event.type === 'delta') sub.onDelta?.(data.event);
        } catch (err) {
          console.error('[amadeus plugin llm stream]', err);
        }
      }
    } else if (data.change) {
      for (const fn of listeners.get(data.change)) fn();
    } else if (data.n) {
      const request = pending.get(data.n);
      pending.delete(data.n);
      if (data.error) {
        const err = new Error(data.error);
        if (data.status !== undefined) err.status = data.status;
        if (data.data !== undefined) err.data = data.data;
        request?.reject(err);
      } else {
        request?.resolve(data.value);
      }
    } else {
      try {
        if (self.origin !== 'null') throw new Error('нет изолированного окружения');
        const mod = await import(data.url);
        const mount = mod.default || mod.mount;
        await mount({
          id: data.id, name: data.name,
          ui: uiHelpers,
          db: { local: database('local'), cloud: database('cloud'), shared: database('shared') },
          showNotice: (msg, msOrOpts, opts) => rpc('notice', msg, msOrOpts, opts),
          sidebar: Object.freeze({
            async setRow(spec) {
              if (spec === null || spec === undefined || spec === false) {
                sidebarHandlers.clear();
                await rpc('sidebar-clear');
                return () => rpc('sidebar-clear');
              }
              const payload = serializeSidebarSpec(spec);
              await rpc('sidebar-set', payload);
              return () => {
                sidebarHandlers.clear();
                return rpc('sidebar-clear');
              };
            },
            setNotifications: dots => rpc('sidebar-notifications', dots),
            clearRow() {
              sidebarHandlers.clear();
              return rpc('sidebar-clear');
            },
          }),
          settings: Object.freeze({
            bounds: SETTINGS_BOUNDS,
            async setTab(spec) {
              if (spec === null || spec === undefined || spec === false) {
                settingsHandlers.clear();
                settingsLifecycle = { onOpen: null, onClose: null };
                settingsRenderFn = null;
                lastSettingsRenderCtx = null;
                await rpc('settings-clear');
                return () => rpc('settings-clear');
              }
              const payload = serializeSettingsSpec(spec);
              await rpc('settings-set', payload);
              if (payload.mode === 'render' && lastSettingsRenderCtx) {
                runWorkerSettingsRender(lastSettingsRenderCtx);
              }
              return () => {
                settingsHandlers.clear();
                settingsLifecycle = { onOpen: null, onClose: null };
                settingsRenderFn = null;
                lastSettingsRenderCtx = null;
                return rpc('settings-clear');
              };
            },
            redraw() {
              if (settingsRenderFn && lastSettingsRenderCtx) {
                runWorkerSettingsRender(lastSettingsRenderCtx);
                return Promise.resolve();
              }
              return rpc('settings-redraw');
            },
            clearTab() {
              settingsHandlers.clear();
              settingsLifecycle = { onOpen: null, onClose: null };
              settingsRenderFn = null;
              lastSettingsRenderCtx = null;
              return rpc('settings-clear');
            },
            open: () => rpc('settings-open'),
            close: () => rpc('settings-close'),
          }),
          mcp: { register },
          assets: Object.freeze({
            url(relPath, { version = '' } = {}) {
              const clean = String(relPath ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
              if (!clean || clean.includes('..') || clean.includes('\0') || clean.endsWith('/')) {
                throw new TypeError('некорректный путь ассета');
              }
              const q = new URLSearchParams();
              if (data.assetSource === 'local' || data.assetSource === 'catalog') q.set('source', data.assetSource);
              if (version) q.set('v', String(version));
              const qs = q.toString();
              const encoded = clean.split('/').map(encodeURIComponent).join('/');
              return `${data.origin || ''}/app/api/plugins/assets/${encodeURIComponent(data.id)}/${encoded}${qs ? '?' + qs : ''}`;
            },
            list: () => rpc('assets.list'),
            read: relPath => rpc('assets.read', relPath),
            readText: async relPath => new TextDecoder().decode(await rpc('assets.read', relPath)),
            readJson: async relPath => JSON.parse(new TextDecoder().decode(await rpc('assets.read', relPath))),
          }),
          media: Object.freeze({
            local: Object.freeze({
              put: (key, payload, opts) => rpc('media.put', 'local', key, payload, opts),
              get: key => rpc('media.get', 'local', key),
              async getBlob(key) {
                const res = await rpc('media.getWithMeta', 'local', key);
                return res ? new Blob([res.bytes], { type: res.mime || 'application/octet-stream' }) : null;
              },
              delete: key => rpc('media.delete', 'local', key),
              list: prefix => rpc('media.list', 'local', prefix),
              usage: () => rpc('media.usage', 'local'),
            }),
            cloud: Object.freeze({
              url(key, { version = '' } = {}) {
                const clean = String(key ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
                if (!clean || clean.includes('..') || clean.includes('\0') || clean.endsWith('/')) {
                  throw new TypeError('некорректный ключ медиа');
                }
                const encoded = clean.split('/').map(encodeURIComponent).join('/');
                const qs = version ? '?v=' + encodeURIComponent(String(version)) : '';
                return `${data.origin || ''}/app/api/plugins/media/file/${encodeURIComponent(data.id)}/${encoded}${qs}`;
              },
              put: (key, payload, opts) => rpc('media.put', 'cloud', key, payload, opts),
              get: key => rpc('media.get', 'cloud', key),
              delete: key => rpc('media.delete', 'cloud', key),
              list: prefix => rpc('media.list', 'cloud', prefix),
              usage: () => rpc('media.usage', 'cloud'),
            }),
            shared: Object.freeze({
              url(key, { version = '' } = {}) {
                const clean = String(key ?? '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
                if (!clean || clean.includes('..') || clean.includes('\0') || clean.endsWith('/')) {
                  throw new TypeError('некорректный ключ медиа');
                }
                const encoded = clean.split('/').map(encodeURIComponent).join('/');
                const qs = version ? '?v=' + encodeURIComponent(String(version)) : '';
                return `${data.origin || ''}/app/api/plugins/media/shared/file/${encodeURIComponent(data.id)}/${encoded}${qs}`;
              },
              put: (key, payload, opts) => rpc('media.put', 'shared', key, payload, opts),
              get: key => rpc('media.get', 'shared', key),
              delete: key => rpc('media.delete', 'shared', key),
              list: prefix => rpc('media.list', 'shared', prefix),
              usage: () => rpc('media.usage', 'shared'),
            }),
          }),
          files: {
            list: path => rpc('files.list', path),
            read: path => rpc('files.read', path),
            mkdir: path => rpc('files.mkdir', path),
            upload: (path, data) => rpc('files.upload', path, data),
          },
          dialogs: {
            list: () => rpc('dialogs.list'),
            history: (key, limit) => rpc('dialogs.history', key, limit),
            create: options => rpc('dialogs.create', options),
            send: (key, text) => rpc('dialogs.send', key, text),
          },
          limits: { get: (source, options) => rpc('limits.get', source, options) },
          llm: Object.freeze({
            models(options = {}) {
              const { signal, ...rest } = options && typeof options === 'object' ? options : {};
              const reqId = ++next;
              return runWithLlmSignal(reqId, signal, () => rpc('llm.models', reqId, rest));
            },
            chat(options = {}) {
              if (!options || typeof options !== 'object' || Array.isArray(options)) {
                return Promise.reject(new TypeError('ожидается объект параметров llm'));
              }
              const { signal, onDelta, onEvent, ...rest } = options;
              const reqId = ++next;
              return runWithLlmSignal(reqId, signal, () => rpc('llm.chat', reqId, rest));
            },
            stream(options = {}, onDeltaArg = null) {
              if (!options || typeof options !== 'object' || Array.isArray(options)) {
                return Promise.reject(new TypeError('ожидается объект параметров llm'));
              }
              const { signal, onDelta, onEvent, ...rest } = options;
              const handleDelta = typeof onDeltaArg === 'function' ? onDeltaArg : (typeof onDelta === 'function' ? onDelta : null);
              const handleEvent = typeof onEvent === 'function' ? onEvent : null;
              const reqId = ++next;
              llmStreams.set(reqId, { onDelta: handleDelta, onEvent: handleEvent });
              return runWithLlmSignal(reqId, signal, () => rpc('llm.stream', reqId, rest)).finally(() => {
                llmStreams.delete(reqId);
              });
            },
          }),
          webview: {
            available: data.views,
            async create(options) {
              const { key, mode } = await rpc('view-create', options);
              const call = (op, ...args) => rpc('view', key, op, args);
              return Object.freeze({
                mode,
                navigate: url => call('navigate', url),
                setBounds: (x, y, width, height) => call('setBounds', x, y, width, height),
                back: () => call('back'), forward: () => call('forward'),
                reload: () => call('reload'), show: () => call('show'),
                hide: () => call('hide'), destroy: () => call('destroy'),
                setZoom: factor => call('setZoom', factor), getZoom: () => call('getZoom'),
                cdp: (method, params) => call('cdp', method, params),
                screenshot: opts => call('screenshot', opts),
              });
            },
          },
          native: {
            available: data.available,
            async connect(id = data.id) {
              await rpc('connect', id);
              return {
                version: 1,
                call: (method, params = {}) => rpc('call', method, params),
                close: () => rpc('close'),
              };
            },
          },
        });
        postMessage({ ready: true });
      } catch (err) {
        postMessage({ failed: String(err) });
      }
    }
  };
}

const ISOLATED_FRAME_TYPES = new Set([
  'text',
  'rich',
  'box',
  'line',
  'vline',
  'art',
  'button',
  'menu',
  'input',
  'textarea',
  'link',
]);
const SAFE_COLOR_RE = /^(?:#[0-9a-fA-F]{3,8}|rgba?\(\s*\d{1,3}\s*,\s*\d{1,3}\s*,\s*\d{1,3}(?:\s*,\s*(?:0|1|0?\.\d+))?\s*\)|transparent)$/;
const SAFE_HTTP_URL_RE = /^https?:\/\/[^\s"'<>]+$/i;

function clampInt(n, min, max, fallback = 0) {
  const v = Math.round(Number(n));
  if (!Number.isFinite(v)) return fallback;
  return Math.max(min, Math.min(max, v));
}

function safeColor(raw) {
  if (typeof raw !== 'string') return undefined;
  const s = raw.trim();
  return SAFE_COLOR_RE.test(s) ? s : undefined;
}

function safeIntent(raw) {
  return raw === 'success' || raw === 'danger' ? raw : undefined;
}

export function sanitizeIsolatedFrameItems(rawItems, dispatchAction) {
  if (!Array.isArray(rawItems)) return [];
  const out = [];
  for (let i = 0; i < rawItems.length && out.length < 500; i++) {
    const it = rawItems[i];
    if (!it || typeof it !== 'object') continue;
    const type = String(it.type || '');
    if (!ISOLATED_FRAME_TYPES.has(type)) continue;
    const key = String(it.key ?? `i:${i}`);
    const id = String(it.id || `iso-it-${i}`).slice(0, 80);
    const x = clampInt(it.x, 0, 500, 0);
    const y = clampInt(it.y, 0, 2000, 0);
    const item = { id, type, x, y };
    if (it.width !== undefined) item.width = clampInt(it.width, 1, 500, 1);
    if (it.height !== undefined) item.height = clampInt(it.height, 1, 200, 1);
    const color = safeColor(it.color);
    const bg = safeColor(it.bg);
    const titleColor = safeColor(it.titleColor);
    const hoverColor = safeColor(it.hoverColor);
    const borderColor = safeColor(it.borderColor);
    if (color) item.color = color;
    if (bg) item.bg = bg;
    if (titleColor) item.titleColor = titleColor;
    if (hoverColor) item.hoverColor = hoverColor;
    if (borderColor) item.borderColor = borderColor;
    if (it.bold !== undefined) item.bold = Boolean(it.bold);
    if (it.alpha !== undefined && Number.isFinite(Number(it.alpha))) {
      item.alpha = Math.max(0, Math.min(1, Number(it.alpha)));
    }
    if (it.disabled !== undefined) item.disabled = Boolean(it.disabled);
    if (it.label !== undefined) item.label = String(it.label).slice(0, 200);
    if (it.text !== undefined) item.text = String(it.text).slice(0, 4000);

    if (type === 'text') {
      if (it.marquee !== undefined) item.marquee = Boolean(it.marquee);
      if (it.wrap !== undefined) item.wrap = Boolean(it.wrap);
      if (it.ellipsis !== undefined) item.ellipsis = Boolean(it.ellipsis);
    } else if (type === 'rich') {
      if (it.marquee !== undefined) item.marquee = Boolean(it.marquee);
      item.runs = Array.isArray(it.runs)
        ? it.runs.slice(0, 64).map((r) => {
            if (!r || typeof r !== 'object') return { text: String(r ?? '').slice(0, 500) };
            const rc = safeColor(r.color);
            const rbg = safeColor(r.bg);
            return {
              text: String(r.text ?? '').slice(0, 500),
              ...(rc ? { color: rc } : {}),
              ...(rbg ? { bg: rbg } : {}),
              ...(r.bold !== undefined ? { bold: Boolean(r.bold) } : {}),
              ...(r.alpha !== undefined && Number.isFinite(Number(r.alpha))
                ? { alpha: Math.max(0, Math.min(1, Number(r.alpha))) }
                : {}),
            };
          })
        : [];
    } else if (type === 'box') {
      if (it.title !== undefined) item.title = String(it.title).slice(0, 120);
      if (it.sharp !== undefined) item.sharp = Boolean(it.sharp);
      if (Array.isArray(it.dividers)) {
        item.dividers = it.dividers.slice(0, 64).map((d) => clampInt(d, 1, 200, 1));
      }
    } else if (type === 'line' || type === 'vline') {
      if (it.char !== undefined) item.char = String(it.char).slice(0, 2);
    } else if (type === 'art') {
      item.lines = Array.isArray(it.lines)
        ? it.lines.slice(0, 128).map((ln) => {
            if (ln && typeof ln === 'object') {
              const lc = safeColor(ln.color);
              return { text: String(ln.text ?? '').slice(0, 300), ...(lc ? { color: lc } : {}) };
            }
            return String(ln ?? '').slice(0, 300);
          })
        : [];
    } else if (type === 'button') {
      const intent = safeIntent(it.intent);
      if (intent) item.intent = intent;
      if (it.fullHitWidth !== undefined) item.fullHitWidth = Boolean(it.fullHitWidth);
      if (it.framed !== undefined) item.framed = Boolean(it.framed);
      if (it.fill !== undefined) item.fill = String(it.fill).slice(0, 2);
      if (it.hasActivate && dispatchAction) {
        item.onActivate = () => dispatchAction(key, 'onActivate');
      }
    } else if (type === 'menu') {
      if (it.compact !== undefined) item.compact = Boolean(it.compact);
      if (it.openUp !== undefined) item.openUp = Boolean(it.openUp);
      if (it.noScrollPad !== undefined) item.noScrollPad = Boolean(it.noScrollPad);
      if (it.maxRows !== undefined) item.maxRows = clampInt(it.maxRows, 1, 20, 8);
      item.options = Array.isArray(it.options)
        ? it.options.slice(0, 64).map((opt, oi) => {
            if (!opt || typeof opt !== 'object') return { text: String(opt ?? '').slice(0, 200) };
            const okey = String(opt.key ?? `m:${i}:${oi}`);
            const intent = safeIntent(opt.intent);
            return {
              text: String(opt.text ?? '').slice(0, 200),
              ...(opt.selected !== undefined ? { selected: Boolean(opt.selected) } : {}),
              ...(opt.disabled !== undefined ? { disabled: Boolean(opt.disabled) } : {}),
              ...(intent ? { intent } : {}),
              ...(opt.hasActivate && dispatchAction
                ? { onActivate: () => dispatchAction(okey, 'onActivate') }
                : {}),
            };
          })
        : [];
    } else if (type === 'input' || type === 'textarea') {
      item.value = String(it.value ?? '').slice(0, 8000);
      item.placeholder = String(it.placeholder ?? '').slice(0, 200);
      item.nativeText = it.nativeText !== false;
      if (it.underline !== undefined) item.underline = Boolean(it.underline);
      if (it.noUnderline !== undefined) item.noUnderline = Boolean(it.noUnderline);
      if (it.enterNewline !== undefined) item.enterNewline = Boolean(it.enterNewline);
      if (it.forceClear !== undefined) item.forceClear = Boolean(it.forceClear);
      if (it.hasInput && dispatchAction) {
        item.onInput = (val) => dispatchAction(key, 'onInput', String(val ?? ''));
      }
      if (it.hasSubmit && dispatchAction) {
        item.onSubmit = (val) => dispatchAction(key, 'onSubmit', String(val ?? ''));
      }
    } else if (type === 'link') {
      const href = String(it.href ?? '').trim();
      if (!SAFE_HTTP_URL_RE.test(href)) continue;
      item.href = href;
    }
    out.push(item);
  }
  return out;
}

export function sanitizeIsolatedFooter(rawFooter, dispatchAction) {
  if (!Array.isArray(rawFooter)) return [];
  const out = [];
  for (let i = 0; i < rawFooter.length && out.length < 4; i++) {
    const b = rawFooter[i];
    if (!b || typeof b !== 'object') continue;
    const key = String(b.key ?? `f:${i}`);
    const intent = safeIntent(b.intent);
    out.push({
      ...(b.id !== undefined ? { id: String(b.id).slice(0, 60) } : {}),
      text: String(b.text ?? b.label ?? '').slice(0, 60),
      ...(b.label !== undefined ? { label: String(b.label).slice(0, 120) } : {}),
      ...(intent ? { intent } : {}),
      ...(b.disabled !== undefined ? { disabled: Boolean(b.disabled) } : {}),
      ...(b.hasActivate && dispatchAction ? { onActivate: () => dispatchAction(key, 'onActivate') } : {}),
    });
  }
  return out;
}

function hydrateIsolatedControls(rawControls, dispatchAction) {
  if (!Array.isArray(rawControls)) return [];
  return rawControls.slice(0, 64).map((c) => {
    const key = String(c.key ?? '');
    return {
      ...c,
      onChange: c.hasChange ? (val) => dispatchAction(key, 'onChange', val) : undefined,
      onInput: c.hasInput ? (val) => dispatchAction(key, 'onInput', val) : undefined,
      onSubmit: c.hasSubmit ? (val) => dispatchAction(key, 'onSubmit', val) : undefined,
      onActivate: c.hasActivate ? () => dispatchAction(key, 'onActivate') : undefined,
    };
  });
}

function snapshotPalette(p) {
  if (!p || typeof p !== 'object') return {};
  const keys = ['background', 'foreground', 'muted', 'dim', 'line', 'light', 'green', 'amber', 'negative', 'scheme'];
  const out = {};
  for (const k of keys) {
    if (typeof p[k] === 'string') out[k] = p[k];
  }
  return out;
}

export function runIsolated(code, handle, cleanups) {
  const source = text => 'data:text/javascript;charset=utf-8,' + encodeURIComponent(text);
  const worker = new Worker(source('(' + bootstrap.toString() + ')()'), { type: 'module' });
  const subscriptions = new Map();
  const views = new Map();
  const servers = new Map();
  const calls = new Map();
  const llmControllers = new Map();
  let nextCall = 0;
  let latestSettingsFrame = { items: [], controls: null, contentRows: undefined, footer: [], error: '' };
  let lastSettingsRenderSig = '';
  let lastSettingsRenderParams = null;
  let isolatedRenderFooter = [];
  const dispatchSettingsAction = (key, kind, value) => {
    worker.postMessage({ settingsAction: { key, kind, ...(value !== undefined ? { value } : {}) } });
  };
  function toolCall(server, name, args) {
    return new Promise((resolve, reject) => {
      const id = ++nextCall;
      const timer = setTimeout(() => finish({ error: 'плагин не ответил' }), 60000);
      function finish({ result, error }) {
        clearTimeout(timer);
        calls.delete(id);
        if (error) reject(new Error(error));
        else resolve(result);
      }
      calls.set(id, finish);
      worker.postMessage({ toolCall: id, server, name, args });
    });
  }
  let nextView = 0;
  let connection;
  async function invoke(op, args) {
    const [first, second, third] = args;
    switch (op) {
      case 'sidebar-set': {
        if (!handle.sidebar) throw new Error('боковая панель недоступна');
        if (!first || typeof first !== 'object' || !Array.isArray(first.buttons)) {
          throw new Error('неверный формат строки сайдбара');
        }
        const buttons = first.buttons.map((b) => {
          const key = String(b.key ?? '');
          return {
            ...b,
            onActivate: b.hasActivate
              ? () => worker.postMessage({ sidebarAction: { key, secondary: false } })
              : undefined,
            onSecondaryActivate: b.hasSecondaryActivate
              ? () => worker.postMessage({ sidebarAction: { key, secondary: true } })
              : undefined,
          };
        });
        handle.sidebar.setRow({
          buttons,
          ...(first.hasNotifications ? { notifications: first.notifications } : {}),
        });
        return;
      }
      case 'sidebar-notifications':
        if (!handle.sidebar) throw new Error('боковая панель недоступна');
        handle.sidebar.setNotifications(first);
        return;
      case 'sidebar-clear':
        handle.sidebar?.clearRow();
        return;
      case 'settings-set': {
        if (!handle.settings) throw new Error('вкладка настроек недоступна');
        if (!first || typeof first !== 'object') {
          throw new Error('неверный формат вкладки настроек');
        }
        const titleObj = first.title ? { title: String(first.title) } : {};
        const footer = sanitizeIsolatedFooter(first.footer, dispatchSettingsAction);
        const onOpen = () => {
          lastSettingsRenderSig = '';
          if (first.hasOpen) worker.postMessage({ settingsAction: { kind: 'open' } });
        };
        const onClose = () => {
          lastSettingsRenderSig = '';
          if (first.hasClose) worker.postMessage({ settingsAction: { kind: 'close' } });
        };
        if (first.mode === 'render') {
          isolatedRenderFooter = footer;
          lastSettingsRenderSig = '';
          handle.settings.setTab({
            ...titleObj,
            onOpen,
            onClose,
            render(ctx) {
              const pal = snapshotPalette(ctx.palette);
              const sig = `${ctx.width}|${ctx.height}|${ctx.layout}|${pal.background || ''}|${pal.foreground || ''}|${pal.amber || ''}|${pal.line || ''}`;
              lastSettingsRenderParams = {
                width: ctx.width,
                height: ctx.height,
                innerX: ctx.innerX,
                innerW: ctx.innerW,
                layout: ctx.layout,
                bounds: ctx.bounds,
                palette: pal,
              };
              if (sig !== lastSettingsRenderSig) {
                lastSettingsRenderSig = sig;
                worker.postMessage({ settingsRender: lastSettingsRenderParams });
              }
              if (latestSettingsFrame.error) {
                throw new Error(latestSettingsFrame.error);
              }
              const effFooter = latestSettingsFrame.footer?.length ? latestSettingsFrame.footer : isolatedRenderFooter;
              if (Array.isArray(latestSettingsFrame.controls)) {
                return {
                  controls: latestSettingsFrame.controls,
                  ...(latestSettingsFrame.contentRows !== undefined ? { contentRows: latestSettingsFrame.contentRows } : {}),
                  footer: effFooter,
                };
              }
              return {
                items: latestSettingsFrame.items || [],
                ...(latestSettingsFrame.contentRows !== undefined ? { contentRows: latestSettingsFrame.contentRows } : {}),
                footer: effFooter,
              };
            },
          });
          return;
        }
        if (first.mode === 'items' || Array.isArray(first.items)) {
          const items = sanitizeIsolatedFrameItems(first.items, dispatchSettingsAction);
          handle.settings.setTab({
            ...titleObj,
            items,
            ...(Number.isFinite(Number(first.contentRows)) ? { contentRows: Number(first.contentRows) } : {}),
            ...(footer.length ? { footer } : {}),
            ...(first.hasOpen ? { onOpen } : {}),
            ...(first.hasClose ? { onClose } : {}),
          });
          return;
        }
        if (!Array.isArray(first.controls)) {
          throw new Error('неверный формат вкладки настроек');
        }
        const controls = hydrateIsolatedControls(first.controls, dispatchSettingsAction);
        handle.settings.setTab({
          ...titleObj,
          controls,
          ...(footer.length ? { footer } : {}),
          ...(first.hasOpen ? { onOpen } : {}),
          ...(first.hasClose ? { onClose } : {}),
        });
        return;
      }
      case 'settings-redraw':
        if (lastSettingsRenderParams) {
          worker.postMessage({ settingsRender: lastSettingsRenderParams });
        } else {
          handle.settings?.redraw?.();
        }
        return;
      case 'settings-clear':
        latestSettingsFrame = { items: [], controls: null, contentRows: undefined, footer: [], error: '' };
        lastSettingsRenderSig = '';
        lastSettingsRenderParams = null;
        isolatedRenderFooter = [];
        handle.settings?.clearTab();
        return;
      case 'settings-open':
        handle.settings?.open();
        return;
      case 'settings-close':
        handle.settings?.close?.();
        return;
      case 'assets.list': return handle.assets.list();
      case 'assets.read': return handle.assets.read(first);
      case 'media.put': {
        if (first !== 'local' && first !== 'cloud' && first !== 'shared') throw new Error('неизвестное хранилище медиа');
        return handle.media[first].put(second, third, args[3]);
      }
      case 'media.get': {
        if (first !== 'local' && first !== 'cloud' && first !== 'shared') throw new Error('неизвестное хранилище медиа');
        return handle.media[first].get(second);
      }
      case 'media.getWithMeta': {
        if (first !== 'local') throw new Error('неизвестное хранилище медиа');
        return handle.media.local.getWithMeta(second);
      }
      case 'media.delete': {
        if (first !== 'local' && first !== 'cloud' && first !== 'shared') throw new Error('неизвестное хранилище медиа');
        return handle.media[first].delete(second);
      }
      case 'media.list': {
        if (first !== 'local' && first !== 'cloud' && first !== 'shared') throw new Error('неизвестное хранилище медиа');
        return handle.media[first].list(second);
      }
      case 'media.usage': {
        if (first !== 'local' && first !== 'cloud' && first !== 'shared') throw new Error('неизвестное хранилище медиа');
        return handle.media[first].usage();
      }
      case 'files.list': return handle.files.list(first);
      case 'files.read': return handle.files.read(first);
      case 'files.mkdir': return handle.files.mkdir(first);
      case 'files.upload': return handle.files.upload(first, second);
      case 'dialogs.list': return handle.dialogs.list();
      case 'dialogs.history': return handle.dialogs.history(first, second);
      case 'dialogs.create': return handle.dialogs.create(first);
      case 'dialogs.send': return handle.dialogs.send(first, second);
      case 'limits.get': return handle.limits.get(first, second);
      case 'llm.abort': {
        const ctrl = llmControllers.get(first);
        if (ctrl) {
          llmControllers.delete(first);
          ctrl.abort();
        }
        return;
      }
      case 'llm.models': {
        const hasId = Number.isSafeInteger(first);
        const opts = hasId ? second : first;
        const ctrl = new AbortController();
        if (hasId) llmControllers.set(first, ctrl);
        try {
          return await handle.llm.models({ ...(opts && typeof opts === 'object' ? opts : {}), signal: ctrl.signal });
        } finally {
          if (hasId) llmControllers.delete(first);
        }
      }
      case 'llm.chat': {
        const hasId = Number.isSafeInteger(first);
        const opts = hasId ? second : first;
        const ctrl = new AbortController();
        if (hasId) llmControllers.set(first, ctrl);
        try {
          return await handle.llm.chat({ ...(opts && typeof opts === 'object' ? opts : {}), signal: ctrl.signal });
        } finally {
          if (hasId) llmControllers.delete(first);
        }
      }
      case 'llm.stream': {
        const hasId = Number.isSafeInteger(first);
        const opts = hasId ? second : first;
        const ctrl = new AbortController();
        if (hasId) llmControllers.set(first, ctrl);
        try {
          return await handle.llm.stream({
            ...(opts && typeof opts === 'object' ? opts : {}),
            signal: ctrl.signal,
            onEvent(event) {
              if (!ctrl.signal.aborted && hasId) {
                worker.postMessage({ llmStream: first, event });
              }
            },
          });
        } finally {
          if (hasId) llmControllers.delete(first);
        }
      }
      case 'mcp-register': {
        if (!Number.isSafeInteger(first) || servers.has(first)) throw new Error('неверная регистрация');
        const close = await handle.mcp.register({
          name: second, description: args[3], tools: third.map(tool => ({
            ...tool, handler: args => toolCall(first, tool.name, args),
          })),
        });
        servers.set(first, close);
        return;
      }
      case 'mcp-remove': {
        const close = servers.get(first);
        servers.delete(first);
        return close?.();
      }
      case 'view-create': {
        const view = await handle.webview.create(first);
        const key = ++nextView;
        views.set(key, view);
        return { key, mode: view.mode };
      }
      case 'view': {
        const view = views.get(first);
        if (!view || !['navigate', 'setBounds', 'back', 'forward', 'reload', 'show', 'hide', 'destroy', 'setZoom', 'getZoom', 'cdp', 'screenshot'].includes(second)
            || !Array.isArray(third)) throw new Error('неверная команда окна');
        if (second === 'destroy') views.delete(first);
        return view[second](...third);
      }
      case 'notice': { const parsed = parseShowNoticeArgs(first, second, third); const msgText = parsed.text.slice(0, 500); if (parsed.link) handle.showNotice?.(msgText, parsed.ms, { link: parsed.link }); else handle.showNotice?.(msgText, parsed.ms); return; }
      case 'connect':
        if (connection) throw new Error('программа уже подключена');
        connection = await handle.native.connect(first);
        return;
      case 'call': return connection.call(first, second);
      case 'close': await connection?.close(); connection = null; return;
    }
    if (first !== 'local' && first !== 'cloud' && first !== 'shared') throw new Error('неизвестная база');
    const db = handle.db[first];
    switch (op) {
      case 'query': return db.query(second, third);
      case 'usage': return db.usage();
      case 'watch':
        subscriptions.get(first)?.();
        subscriptions.set(first, db.onChange(() => worker.postMessage({ change: first })));
        return;
      case 'unsubscribe':
        subscriptions.get(first)?.();
        subscriptions.delete(first);
        return;
      default: throw new Error('неизвестный вызов');
    }
  }
  return new Promise((resolve, reject) => {
    cleanups.add(() => {
      handle.sidebar?.clearRow();
      handle.settings?.clearTab();
      for (const ctrl of llmControllers.values()) {
        try { ctrl.abort(); } catch {}
      }
      llmControllers.clear();
      for (const finish of calls.values()) finish({ error: 'плагин отключён' });
      worker.terminate();
      reject(new Error('плагин отключён'));
    });
    worker.onerror = event => reject(new Error(event.message || 'ошибка запуска изолированного плагина'));
    worker.onmessage = async ({ data }) => {
      if (data?.toolReply) return calls.get(data.toolReply)?.(data);
      if (data?.settingsFrame) {
        const f = data.settingsFrame;
        latestSettingsFrame = {
          items: Array.isArray(f.items) ? sanitizeIsolatedFrameItems(f.items, dispatchSettingsAction) : [],
          controls: Array.isArray(f.controls) ? hydrateIsolatedControls(f.controls, dispatchSettingsAction) : null,
          contentRows: Number.isFinite(Number(f.contentRows)) ? Number(f.contentRows) : undefined,
          footer: sanitizeIsolatedFooter(f.footer, dispatchSettingsAction),
          error: f.error ? String(f.error).slice(0, 300) : '',
        };
        handle.settings?.redraw?.();
        return;
      }
      if (data?.ready) return resolve();
      if (data?.failed) return reject(new Error(data.failed));
      if (!Number.isSafeInteger(data?.n) || !Array.isArray(data.args)) return;
      try {
        const value = await invoke(data.op, data.args);
        worker.postMessage({ n: data.n, value });
      } catch (err) {
        const payload = { n: data.n, error: err?.message ? String(err.message) : String(err) };
        if (err && typeof err === 'object') {
          if (Number.isInteger(err.status)) payload.status = err.status;
          if (err.data && typeof err.data === 'object') {
            try { payload.data = JSON.parse(JSON.stringify(err.data)); } catch {}
          }
        }
        worker.postMessage(payload);
      }
    };
    const origin =
      typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null'
        ? window.location.origin
        : '';
    worker.postMessage({
      id: handle.id,
      name: handle.name,
      available: handle.native.available,
      views: handle.webview.available,
      assetSource: handle.assetSource || 'auto',
      origin,
      url: source(code),
    });
  });
}
