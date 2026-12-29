import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';
import { renderQrMonoLines } from './qr-mono.js';

const INVITE_TOKEN_CAPTURE_RE = /(?:^|[#/?&\s])(inv_[A-Za-z0-9_-]{20,80})(?:$|[\s&#?])/;
const INVITE_BARE_RE = /^#?(inv_[A-Za-z0-9_-]{20,80})$/;

export function extractInviteFromInput(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;

  const bare = INVITE_BARE_RE.exec(s);
  if (bare) {
    return { origin: '', token: bare[1] };
  }

  const urlCandidateMatch = /https?:\/\/[^\s"'<>]+/i.exec(s);
  if (urlCandidateMatch) {
    try {
      const u = new URL(urlCandidateMatch[0]);
      if (u.protocol === 'http:' || u.protocol === 'https:') {
        const hashToken = INVITE_BARE_RE.exec(String(u.hash || '').trim());
        if (hashToken) {
          return { origin: u.origin, token: hashToken[1] };
        }
        const fullMatch = /(inv_[A-Za-z0-9_-]{20,80})/.exec(u.href);
        if (fullMatch) {
          return { origin: u.origin, token: fullMatch[1] };
        }
      }
    } catch {
      // fall through to token scan
    }
  }

  const tokenMatch = INVITE_TOKEN_CAPTURE_RE.exec(s);
  if (tokenMatch) {
    return { origin: '', token: tokenMatch[1] };
  }
  return null;
}

function posColor() {
  return PALETTE.positive || PALETTE.green;
}

function toUiLower(str) {
  return String(str || '')
    .replace(/\bTelegram\b/g, 'telegram')
    .replace(/\bCore\b/g, 'core');
}

function fitBtn(rawText, maxW) {
  const s = String(rawText || '').trim();
  const inner = (s.startsWith('[') && s.endsWith(']')) || (s.startsWith('(') && s.endsWith(')'))
    ? s.slice(1, -1)
    : s;
  const budget = Math.max(2, maxW - 2);
  return `[${fitText(inner, budget, true)}]`;
}

function makeSectionHeading(title, innerW) {
  const prefix = `─ ${title} `;
  const rest = Math.max(0, innerW - textWidth(prefix));
  return fitText(prefix + '─'.repeat(rest), innerW, false);
}

function pushWrappedText(items, { id, x, y, width, text, color, maxLines = 6 }) {
  const clean = toUiLower(text).trim();
  if (!clean) return y;
  const lines = wrapWords(clean, width).slice(0, maxLines);
  for (let i = 0; i < lines.length; i++) {
    items.push({
      id: `${id}-${i}`,
      type: 'text',
      x,
      y: y++,
      width,
      text: lines[i],
      color,
      marquee: false,
    });
  }
  return y;
}

function pushButtonFlow(items, { x0, innerW, y, gap = 2, buttons }) {
  const visible = buttons.filter(Boolean);
  if (!visible.length) return y;
  const stepGap = innerW < 34 ? 1 : gap;
  let curX = x0;
  let curY = y;
  for (const b of visible) {
    const txt = fitBtn(b.text, innerW);
    const w = textWidth(txt);
    if (curX > x0 && curX + w > x0 + innerW) {
      curY++;
      curX = x0;
    }
    items.push({
      id: b.id,
      type: 'button',
      x: curX,
      y: curY,
      text: txt,
      label: b.label || txt.slice(1, -1),
      disabled: Boolean(b.disabled),
      color: b.positive ? posColor() : b.dim ? PALETTE.dim : PALETTE.muted,
      ...(b.positive ? { intent: 'success' } : {}),
      onActivate: b.onActivate,
    });
    curX += w + stepGap;
  }
  return curY + 1;
}

function pushCenteredButtonRows(items, { viewportW, y, buttons }) {
  const visible = buttons.filter(Boolean);
  if (!visible.length) return y;
  const maxRowW = Math.max(8, viewportW - 2);
  const measured = visible.map((b) => {
    const txt = fitBtn(b.text, maxRowW);
    return { ...b, txt, w: textWidth(txt) };
  });
  const totalWithGap2 = measured.reduce((s, b) => s + b.w, 0) + Math.max(0, measured.length - 1) * 2;
  const gap = totalWithGap2 <= maxRowW ? 2 : 1;

  const rows = [];
  let row = [];
  let rowW = 0;
  for (const b of measured) {
    const nextW = row.length ? rowW + gap + b.w : b.w;
    if (row.length && nextW > maxRowW) {
      rows.push({ items: row, width: rowW });
      row = [b];
      rowW = b.w;
    } else {
      row.push(b);
      rowW = nextW;
    }
  }
  if (row.length) rows.push({ items: row, width: rowW });

  let curY = y;
  for (const r of rows) {
    let curX = Math.max(0, Math.floor((viewportW - r.width) / 2));
    for (const b of r.items) {
      items.push({
        id: b.id,
        type: 'button',
        x: curX,
        y: curY,
        text: b.txt,
        label: b.label || b.txt.slice(1, -1),
        disabled: Boolean(b.disabled),
        color: b.positive ? posColor() : b.dim ? PALETTE.dim : PALETTE.muted,
        ...(b.positive ? { intent: 'success' } : {}),
        onActivate: b.onActivate,
      });
      curX += b.w + gap;
    }
    curY++;
  }
  return curY;
}

function computeModalWidth(state, desiredW) {
  const cols = state.cols || 80;
  const maxCols = Math.max(22, cols - 2);
  return Math.max(22, Math.min(maxCols, cols <= 30 ? maxCols : Math.min(cols - 4, desiredW)));
}

function pushQrAndSecret(items, { idPrefix, x0, innerW, y, otpauthUri, secret, copied, onCopy }) {
  let qrLines = [];
  if (otpauthUri) {
    try {
      qrLines = renderQrMonoLines(otpauthUri, { quiet: 1 });
    } catch {
      qrLines = [];
    }
  }
  const qrW = qrLines.length ? qrLines[0].length : 0;
  if (qrLines.length > 0 && qrW <= innerW) {
    const qrFg = PALETTE.scheme === 'light' ? PALETTE.foreground : PALETTE.background;
    const qrBg = PALETTE.scheme === 'light' ? PALETTE.background : PALETTE.foreground;
    const qrX = x0 + Math.max(0, Math.floor((innerW - qrW) / 2));
    for (let i = 0; i < qrLines.length; i++) {
      items.push({
        id: `${idPrefix}-qr-${i}`,
        type: 'text',
        x: qrX,
        y: y++,
        width: qrW,
        text: qrLines[i],
        color: qrFg,
        bg: qrBg,
        marquee: false,
      });
    }
    y++;
  } else if (otpauthUri) {
    y = pushWrappedText(items, {
      id: `${idPrefix}-qr-narrow`,
      x: x0,
      y,
      width: innerW,
      text: 'экран узкий для qr — скопируй ключ в приложение 2fa:',
      color: PALETTE.dim,
    });
  }

  if (secret) {
    y = pushWrappedText(items, {
      id: `${idPrefix}-sec`,
      x: x0,
      y,
      width: innerW,
      text: `ключ: ${secret}`,
      color: PALETTE.muted,
      maxLines: 4,
    });
    const copyTxt = copied ? '[ключ скопирован]' : '[копировать ключ]';
    items.push({
      id: `${idPrefix}-copy-sec`,
      type: 'button',
      x: x0,
      y: y++,
      text: fitBtn(copyTxt, innerW),
      label: 'копировать ключ 2fa',
      color: copied ? posColor() : PALETTE.muted,
      ...(copied ? { intent: 'success' } : {}),
      onActivate: onCopy,
    });
    y++;
  }
  return y;
}

function pushRecoveryCodes(items, { idPrefix, x0, innerW, y, codes, copied, onCopy, extraButtons = [] }) {
  const list = Array.isArray(codes) ? codes : [];
  if (innerW >= 34 && list.length >= 2) {
    const half = Math.ceil(list.length / 2);
    const colGap = innerW >= 38 ? 4 : 2;
    const colW = Math.floor((innerW - colGap) / 2);
    for (let r = 0; r < half; r++) {
      const left = String(list[r] || '');
      const right = String(list[r + half] || '');
      const rowText = right ? left.padEnd(colW, ' ') + ' '.repeat(colGap) + right : left;
      items.push({
        id: `${idPrefix}-rc-${r}`,
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: fitText(rowText, innerW, false),
        color: PALETTE.amber,
        marquee: false,
      });
    }
  } else {
    for (let i = 0; i < list.length; i++) {
      items.push({
        id: `${idPrefix}-rc-${i}`,
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: fitText(String(list[i] || ''), innerW, false),
        color: PALETTE.amber,
        marquee: false,
      });
    }
  }
  y++;
  const copyBtn = {
    id: `${idPrefix}-rc-copy`,
    text: copied ? '[коды скопированы]' : '[копировать коды]',
    label: 'копировать резервные коды',
    positive: Boolean(copied),
    onActivate: onCopy,
  };
  y = pushButtonFlow(items, {
    x0,
    innerW,
    y,
    buttons: [copyBtn, ...extraButtons],
  });
  return y;
}

async function persistNativeSession(ctx, loginRes, rawTgCode = '') {
  const native = ctx.getNative?.();
  if (!native) return;
  if (native.acceptAuth && loginRes?.invite) {
    await native.acceptAuth(loginRes.invite);
  } else if (native.loginWithCode && loginRes?.handoffCode) {
    await native.loginWithCode(loginRes.handoffCode);
  } else if (native.loginWithCode && !native.acceptAuth && rawTgCode) {
    await native.loginWithCode(rawTgCode);
  }
}

async function completeNativeAndLoad(ctx, loginRes, rawTgCode = '', { skipPersist = false, closeModal = false } = {}) {
  const { state, loadAuthenticatedData } = ctx;
  if (!skipPersist) {
    await persistNativeSession(ctx, loginRes, rawTgCode);
  }
  if (closeModal) {
    state.modal = null;
  }
  state.authEpoch++;
  state.authChecking = false;
  state.pendingEnter = true;
  await loadAuthenticatedData({ epoch: state.authEpoch, openWorkspaceIfPending: true });
}

function normalizeOriginString(val) {
  return String(val || '').trim().replace(/\/+$/, '');
}

function readCoreOriginValue(raw) {
  if (!raw) return '';
  if (typeof raw === 'string') return normalizeOriginString(raw);
  if (typeof raw === 'object') return normalizeOriginString(raw.origin || raw.coreOrigin || raw.url || '');
  return '';
}

function copyWithTemporaryFlag(ctx, holder, flagKey, timerKey, text) {
  const val = String(text || '');
  if (!val) return;
  Promise.resolve(ctx.copyTextToClipboard?.(val))
    .then((ok) => {
      if (ok === false) return;
      holder[flagKey] = true;
      if (holder[timerKey]) clearTimeout(holder[timerKey]);
      holder[timerKey] = setTimeout(() => {
        holder[flagKey] = false;
        holder[timerKey] = null;
        ctx.draw?.();
      }, 2000);
      ctx.draw?.();
    })
    .catch(() => {});
}

function ensureCoreOriginLoaded(ctx, m) {
  const native = ctx.getNative?.();
  if (native?.getCoreOrigin && !m.coreOriginLoaded && !m.coreOriginLoading) {
    m.coreOriginLoading = true;
    Promise.resolve(native.getCoreOrigin())
      .then((res) => {
        m.coreOriginLoading = false;
        m.coreOriginLoaded = true;
        const origin = readCoreOriginValue(res);
        m.currentCoreOrigin = origin;
        if (!m.serverDirty) m.serverInput = origin;
        if (ctx.state.modal === m) ctx.draw?.();
      })
      .catch(() => {
        m.coreOriginLoading = false;
        m.coreOriginLoaded = true;
        if (ctx.state.modal === m) ctx.draw?.();
      });
  }
}

function ensureLoginConfigLoaded(ctx, m) {
  if (!m.configLoaded && !m.configLoading && ctx.api) {
    m.configLoading = true;
    Promise.resolve(ctx.api('/app/auth/config'))
      .then((cfg) => {
        m.configLoading = false;
        m.configLoaded = true;
        if (cfg && typeof cfg === 'object') {
          m.authConfig = cfg;
          if (!m.userPickedTab && !m.authTab && cfg.needsBootstrap && !m.handle && !m.target) {
            m.authTab = 'invite';
          }
        }
        if (ctx.state.modal === m) ctx.draw?.();
      })
      .catch(() => {
        m.configLoading = false;
        m.configLoaded = true;
        if (ctx.state.modal === m) ctx.draw?.();
      });
  }

  ensureCoreOriginLoaded(ctx, m);
}

function ensureInviteInspected(ctx, m) {
  if (m.step === 'recovery' || m.inspected || m.inspecting || !ctx.api) return;
  const token = String(m.token || '').trim().replace(/^#+/, '');
  if (!token) {
    m.inspected = true;
    m.inspectError = 'некорректный токен приглашения';
    return;
  }
  m.inspecting = true;
  m.inspectError = '';
  Promise.resolve(
    ctx.api('/app/auth/invite/inspect', {
      method: 'POST',
      body: JSON.stringify({ token }),
    })
  )
    .then((res) => {
      m.inspecting = false;
      m.inspected = true;
      m.inviteInfo = res;
      if (!m.method) m.method = 'totp';
      if (!m.step) m.step = 'setup';
      if (ctx.state.modal === m) {
        ctx.draw?.();
        setTimeout(() => ctx.frame?.focus?.('inv-handle'), 0);
      }
    })
    .catch((err) => {
      m.inspecting = false;
      m.inspected = true;
      m.inspectError = toUiLower(err?.message || 'приглашение недействительно или истекло');
      if (ctx.state.modal === m) ctx.draw?.();
    });
}

function wrapInScrollableModalOverlay(ctx, m, modalCloseBtn, { title, label, bodyItems, contentRows, canDismiss = true, onClose = null, targetW = null }) {
  const { state, draw } = ctx;
  const desiredW = targetW || (m.kind === 'auth-invite' ? 62 : 60);
  const w = computeModalWidth(state, desiredW);
  const maxBoxH = Math.max(7, (state.rows || 28) - ((state.rows || 28) >= 12 ? 4 : 2));
  const maxScrollH = Math.max(3, maxBoxH - 2);
  const cleanRows = Math.max(3, contentRows);
  const scrollH = Math.min(cleanRows, maxScrollH);
  const h = scrollH + 2;
  const x = Math.max(0, Math.floor(((state.cols || 80) - w) / 2));
  const y = Math.max(0, Math.floor(((state.rows || 28) - h) / 2));

  const closeHandler =
    onClose ||
    (() => {
      if (m.busy) return;
      state.modal = null;
      draw?.();
    });

  const items = [
    {
      id: 'au-box',
      type: 'box',
      x: 0,
      y: 0,
      width: w,
      height: h,
      title: fitText(title, Math.max(6, w - 10), true),
      color: PALETTE.muted,
    },
    ...(canDismiss ? [modalCloseBtn('au-close', w, closeHandler)] : []),
    {
      id: 'au-scroll',
      type: 'scroll',
      fixedWidth: true,
      x: 1,
      y: 1,
      width: Math.max(4, w - 1),
      height: scrollH,
      label: label || title,
      contentRows: Math.max(scrollH, cleanRows),
      items: bodyItems,
    },
  ];

  return {
    id: 'modal-overlay',
    type: 'overlay',
    x,
    y,
    width: w,
    height: h,
    label: label || title,
    onDismiss: () => {
      if (!canDismiss || m.busy) return;
      closeHandler();
    },
    items,
  };
}

function buildServerModal(ctx, m, modalCloseBtn) {
  const { state, frame, draw } = ctx;
  ensureCoreOriginLoaded(ctx, m);

  const native = ctx.getNative?.();
  const desiredW = 50;
  const w = computeModalWidth(state, desiredW);
  const viewportW = Math.max(12, w - 2);
  const x0 = viewportW <= 24 ? 1 : 2;
  const innerW = Math.max(10, viewportW - x0 * 2);
  const curOrigin = m.currentCoreOrigin || normalizeOriginString(globalThis.location?.origin || '');

  const submitServer = async () => {
    if (m.busy || !native?.setCoreOrigin) return;
    const raw = String(m.serverInput ?? curOrigin ?? '').trim();
    if (!raw) {
      m.error = 'укажи адрес сервера core';
      draw?.();
      setTimeout(() => frame?.focus?.('au-server-in'), 0);
      return;
    }
    m.busy = true;
    m.error = '';
    draw?.();
    try {
      const res = await native.setCoreOrigin(raw);
      const parsed = extractInviteFromInput(raw);
      const nextLoc = res?.targetPath || (parsed?.token ? `/app/#${parsed.token}` : '/app/');
      globalThis.location?.replace?.(nextLoc);
    } catch (err) {
      m.busy = false;
      m.error = toUiLower(typeof err === 'string' ? err : err?.message || 'не удалось сменить сервер core');
      draw?.();
    }
  };

  const bodyItems = [];
  let y = 1;

  bodyItems.push(
    {
      id: 'au-srv-lbl',
      type: 'text',
      x: x0,
      y: y++,
      width: innerW,
      text: 'адрес:',
      color: PALETTE.muted,
      marquee: false,
    },
    {
      id: 'au-server-in',
      type: 'input',
      x: x0,
      y: y++,
      width: innerW,
      value: m.serverInput ?? curOrigin,
      placeholder: 'https://core.example.com',
      label: 'адрес сервера core',
      maxLength: 260,
      onInput: (v) => {
        m.serverInput = v;
        m.serverDirty = true;
        if (m.error) {
          m.error = '';
          draw?.();
        }
      },
      onSubmit: submitServer,
    }
  );
  y++;
  y = pushButtonFlow(bodyItems, {
    x0,
    innerW,
    y,
    buttons: [
      {
        id: 'au-srv-save',
        text: m.busy ? '[переключение…]' : '[переключить]',
        label: 'переключить сервер core',
        positive: true,
        disabled: Boolean(m.busy || !native?.setCoreOrigin),
        onActivate: submitServer,
      },
    ],
  });

  if (m.error) {
    y++;
    y = pushWrappedText(bodyItems, {
      id: 'au-srv-err',
      x: x0,
      y,
      width: innerW,
      text: m.error,
      color: PALETTE.negative,
      maxLines: 4,
    });
  }

  return wrapInScrollableModalOverlay(ctx, m, modalCloseBtn, {
    title: 'сервер',
    label: 'сервер core',
    bodyItems,
    contentRows: y + 1,
    targetW: desiredW,
  });
}

function buildLoginCodeModal(ctx, m, modalCloseBtn) {
  const { state, frame, draw, api } = ctx;
  ensureLoginConfigLoaded(ctx, m);

  const native = ctx.getNative?.();
  const cfgMethods = m.authConfig?.methods || null;
  const tgEnabled = cfgMethods ? Boolean(cfgMethods.telegram?.enabled) : true;
  const emailEnabled = Boolean(cfgMethods?.email?.enabled);

  const methods = [
    { id: 'totp', label: '2fa' },
    ...(tgEnabled ? [{ id: 'tg', label: 'тг' }] : []),
    ...(emailEnabled ? [{ id: 'email', label: 'почта' }] : []),
    { id: 'invite', label: 'приглашение' },
  ];

  if (!m.authTab && !m.userPickedTab && (m.step === 'code' || m.target)) {
    m.authTab = 'tg';
  }
  const activeTab = m.authTab && methods.some((t) => t.id === m.authTab) ? m.authTab : '';

  const selectMethod = (tabId) => {
    if (m.busy) return;
    m.authTab = tabId;
    m.userPickedTab = true;
    m.error = '';
    m.info = '';
    m.canRequestAccess = false;
    m.accessSent = false;
    draw?.();
    const focusMap = {
      totp: 'au-totp-handle',
      tg: (m.tgStep || m.step) === 'code' ? 'lc-input' : 'lc-target',
      email: m.emailStep === 'code' ? 'au-email-code' : 'au-email-target',
      invite: 'au-inv-input',
    };
    if (focusMap[tabId]) {
      setTimeout(() => frame?.focus?.(focusMap[tabId]), 0);
    }
  };

  if (!activeTab) {
    const pickerW = 46;
    const w = computeModalWidth(state, pickerW);
    const viewportW = Math.max(12, w - 2);
    const bodyItems = [];
    let y = 1;
    y = pushCenteredButtonRows(bodyItems, {
      viewportW,
      y,
      buttons: methods.map((t) => ({
        id: `au-pick-${t.id}`,
        text: `[${t.label}]`,
        label: `войти через ${t.label}`,
        disabled: Boolean(m.busy),
        onActivate: () => selectMethod(t.id),
      })),
    });

    return wrapInScrollableModalOverlay(ctx, m, modalCloseBtn, {
      title: 'вход в Amadeus',
      label: 'вход в Amadeus',
      bodyItems,
      contentRows: y + 1,
      targetW: pickerW,
    });
  }

  const desiredW = 50;
  const w = computeModalWidth(state, desiredW);
  const viewportW = Math.max(12, w - 2);
  const x0 = viewportW <= 24 ? 1 : 2;
  const innerW = Math.max(10, viewportW - x0 * 2);

  const clearFeedback = () => {
    if (m.error || m.info || m.canRequestAccess || m.accessSent) {
      m.error = '';
      m.info = '';
      m.canRequestAccess = false;
      m.accessSent = false;
      draw?.();
    }
  };

  const goBackToPicker = () => {
    if (m.busy) return;
    const prevTab = activeTab;
    m.authTab = '';
    m.userPickedTab = true;
    m.error = '';
    m.info = '';
    m.canRequestAccess = false;
    m.accessSent = false;
    draw?.();
    setTimeout(() => frame?.focus?.(`au-pick-${prevTab || methods[0].id}`), 0);
  };

  const requestAccessFor = async (rawTarget) => {
    if (m.busy) return;
    const target = String(rawTarget || '').trim();
    if (!target) {
      m.error = 'введи ник или @username';
      draw?.();
      return;
    }
    m.busy = true;
    m.error = '';
    draw?.();
    try {
      const res = await api('/app/auth/request-access', {
        method: 'POST',
        body: JSON.stringify({ target }),
      });
      m.busy = false;
      m.canRequestAccess = false;
      m.accessSent = !res?.alreadyAllowed;
      m.info = toUiLower(res?.message || (res?.alreadyAllowed ? 'доступ уже открыт — можно войти' : 'запрос отправлен администраторам'));
      draw?.();
    } catch (err) {
      m.busy = false;
      m.error = toUiLower(err?.message || 'не удалось отправить запрос доступа');
      draw?.();
    }
  };

  const bodyItems = [];
  let y = 1;
  let requestAccessTarget = '';

  if (activeTab === 'totp') {
    const useRecovery = Boolean(m.useRecovery);
    const submitTotp = async () => {
      if (m.busy) return;
      const handle = String(m.handle || '').trim();
      const code = String(m.totpCode || '').trim();
      if (!handle) {
        m.error = 'введи ник';
        draw?.();
        setTimeout(() => frame?.focus?.('au-totp-handle'), 0);
        return;
      }
      if (!code) {
        m.error = useRecovery ? 'введи резервный код' : 'введи 6-значный код 2fa';
        draw?.();
        setTimeout(() => frame?.focus?.('au-totp-code'), 0);
        return;
      }
      m.busy = true;
      m.error = '';
      m.info = '';
      draw?.();
      try {
        const endpoint = useRecovery ? '/app/auth/login-recovery' : '/app/auth/login-totp';
        const res = await api(endpoint, {
          method: 'POST',
          body: JSON.stringify({ handle, code }),
        });
        if (useRecovery && Number.isFinite(Number(res?.remainingRecoveryCodes))) {
          ctx.showNotice?.(`осталось резервных кодов: ${res.remainingRecoveryCodes}`);
        }
        await completeNativeAndLoad(ctx, res);
      } catch (err) {
        m.busy = false;
        m.error = toUiLower(typeof err === 'string' ? err : err?.message || 'не удалось войти');
        draw?.();
        setTimeout(() => frame?.focus?.('au-totp-code'), 0);
      }
    };

    bodyItems.push(
      {
        id: 'au-totp-hlbl',
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: 'ник:',
        color: PALETTE.muted,
        marquee: false,
      },
      {
        id: 'au-totp-handle',
        type: 'input',
        x: x0,
        y: y++,
        width: innerW,
        value: m.handle || '',
        placeholder: 'ник',
        label: 'ник',
        maxLength: 64,
        onInput: (v) => {
          m.handle = v;
          clearFeedback();
        },
        onSubmit: () => {
          if (!String(m.totpCode || '').trim()) {
            frame?.focus?.('au-totp-code');
          } else {
            submitTotp();
          }
        },
      }
    );
    y++;
    bodyItems.push(
      {
        id: 'au-totp-clbl',
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: useRecovery ? 'резервный код:' : 'код 2fa:',
        color: PALETTE.muted,
        marquee: false,
      },
      {
        id: 'au-totp-code',
        type: 'input',
        x: x0,
        y: y++,
        width: innerW,
        value: m.totpCode || '',
        placeholder: useRecovery ? 'XXXX-XXXX-XXXX' : '123456',
        label: useRecovery ? 'резервный код' : 'код 2fa',
        maxLength: 32,
        onInput: (v) => {
          m.totpCode = v;
          clearFeedback();
        },
        onSubmit: submitTotp,
      }
    );
    y++;
    y = pushButtonFlow(bodyItems, {
      x0,
      innerW,
      y,
      buttons: [
        {
          id: 'au-totp-ok',
          text: m.busy ? '[проверка…]' : '[войти]',
          label: 'войти',
          positive: true,
          disabled: Boolean(m.busy),
          onActivate: submitTotp,
        },
        {
          id: 'au-totp-toggle-rec',
          text: useRecovery ? '[код 2fa]' : '[резервный код]',
          label: useRecovery ? 'ввести код 2fa' : 'ввести резервный код',
          disabled: Boolean(m.busy),
          onActivate: () => {
            m.useRecovery = !useRecovery;
            m.totpCode = '';
            m.error = '';
            m.info = '';
            draw?.();
            setTimeout(() => frame?.focus?.('au-totp-code'), 0);
          },
        },
        {
          id: 'au-totp-back',
          text: '[← назад]',
          label: 'выбрать другой способ входа',
          disabled: Boolean(m.busy),
          onActivate: goBackToPicker,
        },
      ],
    });
  } else if (activeTab === 'tg') {
    const tgStep = m.tgStep || m.step || 'target';
    requestAccessTarget = m.target || '';

    const requestTgCode = async () => {
      if (m.busy) return;
      const target = String(m.target || '').trim();
      if (!target) {
        m.error = 'введи ник или @username в тг';
        m.canRequestAccess = false;
        m.info = '';
        draw?.();
        setTimeout(() => frame?.focus?.('lc-target'), 0);
        return;
      }
      m.busy = true;
      m.error = '';
      m.info = '';
      m.canRequestAccess = false;
      m.accessSent = false;
      draw?.();
      try {
        const res = await api('/app/auth/request-code', {
          method: 'POST',
          body: JSON.stringify({ target }),
        });
        m.busy = false;
        m.tgStep = 'code';
        m.step = 'code';
        m.display = res?.display || target;
        m.info = '';
        m.error = '';
        draw?.();
        setTimeout(() => frame?.focus?.('lc-input'), 0);
      } catch (err) {
        m.busy = false;
        m.error = toUiLower(err?.message || 'не удалось отправить код');
        m.canRequestAccess = Boolean(err?.data?.canRequestAccess) && m.authConfig?.canRequestAccess !== false;
        draw?.();
        setTimeout(() => frame?.focus?.('lc-target'), 0);
      }
    };

    const submitTgCode = async () => {
      if (m.busy) return;
      const code = String(m.code || '').trim();
      const target = String(m.target || '').trim();
      if (!code) {
        m.error = 'вставь код из telegram';
        draw?.();
        setTimeout(() => frame?.focus?.('lc-input'), 0);
        return;
      }
      m.busy = true;
      m.error = '';
      m.info = '';
      draw?.();
      try {
        if (native?.loginWithCode && !native?.acceptAuth) {
          await completeNativeAndLoad(ctx, null, code);
        } else {
          const loginRes = await api('/app/login-code', {
            method: 'POST',
            body: JSON.stringify({ ...(target ? { target } : {}), code }),
          });
          await completeNativeAndLoad(ctx, loginRes, code);
        }
      } catch (err) {
        m.busy = false;
        m.error = toUiLower(typeof err === 'string' ? err : err?.message || 'код устарел');
        draw?.();
        setTimeout(() => frame?.focus?.('lc-input'), 0);
      }
    };

    if (tgStep === 'target') {
      bodyItems.push(
        {
          id: 'lc-lbl',
          type: 'text',
          x: x0,
          y: y++,
          width: innerW,
          text: 'ник или @username:',
          color: PALETTE.muted,
          marquee: false,
        },
        {
          id: 'lc-target',
          type: 'input',
          x: x0,
          y: y++,
          width: innerW,
          value: m.target || '',
          placeholder: '@username',
          label: 'ник или @username в telegram',
          maxLength: 80,
          onInput: (v) => {
            m.target = v;
            clearFeedback();
          },
          onSubmit: requestTgCode,
        }
      );
      y++;
      y = pushButtonFlow(bodyItems, {
        x0,
        innerW,
        y,
        buttons: [
          {
            id: 'lc-req',
            text: m.busy ? '[отправка…]' : '[получить код]',
            label: 'получить код в telegram',
            positive: true,
            disabled: Boolean(m.busy),
            onActivate: requestTgCode,
          },
          {
            id: 'lc-has-code',
            text: '[есть код]',
            label: 'ввести готовый код',
            disabled: Boolean(m.busy),
            onActivate: () => {
              m.tgStep = 'code';
              m.step = 'code';
              m.error = '';
              draw?.();
              setTimeout(() => frame?.focus?.('lc-input'), 0);
            },
          },
          {
            id: 'lc-pick-back',
            text: '[← назад]',
            label: 'выбрать другой способ входа',
            disabled: Boolean(m.busy),
            onActivate: goBackToPicker,
          },
        ],
      });
    } else {
      bodyItems.push(
        {
          id: 'lc-sub',
          type: 'text',
          x: x0,
          y: y++,
          width: innerW,
          text: 'код:',
          color: PALETTE.muted,
          marquee: false,
        },
        {
          id: 'lc-input',
          type: 'input',
          x: x0,
          y: y++,
          width: innerW,
          value: m.code || '',
          placeholder: 'XXXX-XXXX',
          label: 'код для входа',
          maxLength: 24,
          onInput: (v) => {
            m.code = v;
            if (m.error) {
              m.error = '';
              draw?.();
            }
          },
          onSubmit: submitTgCode,
        }
      );
      y++;
      y = pushButtonFlow(bodyItems, {
        x0,
        innerW,
        y,
        buttons: [
          {
            id: 'lc-ok',
            text: m.busy ? '[проверка…]' : '[войти]',
            label: 'войти',
            positive: true,
            disabled: Boolean(m.busy),
            onActivate: submitTgCode,
          },
          {
            id: 'lc-back',
            text: '[← назад]',
            label: 'вернуться к вводу ника',
            disabled: Boolean(m.busy),
            onActivate: () => {
              m.tgStep = 'target';
              m.step = 'target';
              m.code = '';
              m.error = '';
              m.info = '';
              draw?.();
              setTimeout(() => frame?.focus?.('lc-target'), 0);
            },
          },
        ],
      });
    }
  } else if (activeTab === 'email') {
    const emailStep = m.emailStep || 'target';
    requestAccessTarget = m.emailTarget || '';

    const requestEmailCode = async () => {
      if (m.busy) return;
      const target = String(m.emailTarget || '').trim();
      if (!target) {
        m.error = 'введи почту или ник';
        m.canRequestAccess = false;
        draw?.();
        setTimeout(() => frame?.focus?.('au-email-target'), 0);
        return;
      }
      m.busy = true;
      m.error = '';
      m.info = '';
      m.canRequestAccess = false;
      m.accessSent = false;
      draw?.();
      try {
        const res = await api('/app/auth/email/request-code', {
          method: 'POST',
          body: JSON.stringify({ target }),
        });
        m.busy = false;
        m.emailChallengeId = res?.challengeId || '';
        m.maskedEmail = res?.maskedEmail || '';
        m.emailStep = 'code';
        m.emailCode = '';
        m.info = '';
        m.error = '';
        draw?.();
        setTimeout(() => frame?.focus?.('au-email-code'), 0);
      } catch (err) {
        m.busy = false;
        m.error = toUiLower(err?.message || 'не удалось отправить код на почту');
        m.canRequestAccess = Boolean(err?.data?.canRequestAccess) && m.authConfig?.canRequestAccess !== false;
        draw?.();
        setTimeout(() => frame?.focus?.('au-email-target'), 0);
      }
    };

    const verifyEmailCode = async () => {
      if (m.busy) return;
      const code = String(m.emailCode || '').trim();
      if (!code) {
        m.error = 'введи код из письма';
        draw?.();
        setTimeout(() => frame?.focus?.('au-email-code'), 0);
        return;
      }
      m.busy = true;
      m.error = '';
      m.info = '';
      draw?.();
      try {
        const res = await api('/app/auth/email/verify-code', {
          method: 'POST',
          body: JSON.stringify({
            challengeId: m.emailChallengeId,
            code,
          }),
        });
        await completeNativeAndLoad(ctx, res);
      } catch (err) {
        m.busy = false;
        m.error = toUiLower(typeof err === 'string' ? err : err?.message || 'неверный или устаревший код');
        draw?.();
        setTimeout(() => frame?.focus?.('au-email-code'), 0);
      }
    };

    if (emailStep === 'target') {
      bodyItems.push(
        {
          id: 'au-email-lbl',
          type: 'text',
          x: x0,
          y: y++,
          width: innerW,
          text: 'почта или ник:',
          color: PALETTE.muted,
          marquee: false,
        },
        {
          id: 'au-email-target',
          type: 'input',
          x: x0,
          y: y++,
          width: innerW,
          value: m.emailTarget || '',
          placeholder: 'mail@example.com',
          label: 'почта или ник',
          maxLength: 120,
          onInput: (v) => {
            m.emailTarget = v;
            clearFeedback();
          },
          onSubmit: requestEmailCode,
        }
      );
      y++;
      y = pushButtonFlow(bodyItems, {
        x0,
        innerW,
        y,
        buttons: [
          {
            id: 'au-email-req',
            text: m.busy ? '[отправка…]' : '[получить код]',
            label: 'получить код на почту',
            positive: true,
            disabled: Boolean(m.busy),
            onActivate: requestEmailCode,
          },
          {
            id: 'au-email-pick-back',
            text: '[← назад]',
            label: 'выбрать другой способ входа',
            disabled: Boolean(m.busy),
            onActivate: goBackToPicker,
          },
        ],
      });
    } else {
      bodyItems.push(
        {
          id: 'au-email-clbl',
          type: 'text',
          x: x0,
          y: y++,
          width: innerW,
          text: 'код:',
          color: PALETTE.muted,
          marquee: false,
        },
        {
          id: 'au-email-code',
          type: 'input',
          x: x0,
          y: y++,
          width: innerW,
          value: m.emailCode || '',
          placeholder: 'XXXX-XXXX',
          label: 'код из письма',
          maxLength: 24,
          onInput: (v) => {
            m.emailCode = v;
            if (m.error) {
              m.error = '';
              draw?.();
            }
          },
          onSubmit: verifyEmailCode,
        }
      );
      y++;
      y = pushButtonFlow(bodyItems, {
        x0,
        innerW,
        y,
        buttons: [
          {
            id: 'au-email-ok',
            text: m.busy ? '[проверка…]' : '[войти]',
            label: 'войти',
            positive: true,
            disabled: Boolean(m.busy),
            onActivate: verifyEmailCode,
          },
          {
            id: 'au-email-back',
            text: '[← назад]',
            label: 'изменить адрес почты или ник',
            disabled: Boolean(m.busy),
            onActivate: () => {
              m.emailStep = 'target';
              m.emailCode = '';
              m.error = '';
              m.info = '';
              draw?.();
              setTimeout(() => frame?.focus?.('au-email-target'), 0);
            },
          },
        ],
      });
    }
  } else if (activeTab === 'invite') {
    const submitInvite = async () => {
      if (m.busy) return;
      const rawInput = String(m.inviteInput || '').trim();
      const parsed = extractInviteFromInput(rawInput);
      if (!parsed?.token) {
        m.error = 'вставь ссылку приглашения или ключ inv_…';
        draw?.();
        setTimeout(() => frame?.focus?.('au-inv-input'), 0);
        return;
      }

      if (parsed.origin && native?.setCoreOrigin) {
        let activeOrigin = normalizeOriginString(m.currentCoreOrigin || '');
        if (!activeOrigin && native.getCoreOrigin) {
          try {
            activeOrigin = readCoreOriginValue(await native.getCoreOrigin());
            m.currentCoreOrigin = activeOrigin;
          } catch {}
        }
        const compareOrigin = (activeOrigin || normalizeOriginString(globalThis.location?.origin || '')).toLowerCase();
        if (parsed.origin.toLowerCase() !== compareOrigin) {
          m.busy = true;
          m.error = '';
          draw?.();
          try {
            const res = await native.setCoreOrigin(rawInput);
            const nextLoc = res?.targetPath || `/app/#${parsed.token}`;
            globalThis.location?.replace?.(nextLoc);
            return;
          } catch (err) {
            m.busy = false;
            m.error = toUiLower(typeof err === 'string' ? err : err?.message || 'не удалось переключить сервер core');
            draw?.();
            return;
          }
        }
      }

      state.modal = {
        kind: 'auth-invite',
        token: parsed.token,
      };
      draw?.();
    };

    bodyItems.push(
      {
        id: 'au-inv-lbl',
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: 'ссылка или код:',
        color: PALETTE.muted,
        marquee: false,
      },
      {
        id: 'au-inv-input',
        type: 'input',
        x: x0,
        y: y++,
        width: innerW,
        value: m.inviteInput || '',
        placeholder: 'inv_…',
        label: 'ссылка или код приглашения',
        maxLength: 320,
        onInput: (v) => {
          m.inviteInput = v;
          clearFeedback();
        },
        onSubmit: submitInvite,
      }
    );
    y++;
    y = pushButtonFlow(bodyItems, {
      x0,
      innerW,
      y,
      buttons: [
        {
          id: 'au-inv-go',
          text: m.busy ? '[переход…]' : '[продолжить]',
          label: 'принять приглашение',
          positive: true,
          disabled: Boolean(m.busy),
          onActivate: submitInvite,
        },
        {
          id: 'au-inv-back',
          text: '[← назад]',
          label: 'выбрать другой способ входа',
          disabled: Boolean(m.busy),
          onActivate: goBackToPicker,
        },
      ],
    });
  }

  const showReqBtn =
    (activeTab === 'tg' || activeTab === 'email') &&
    Boolean(m.canRequestAccess) &&
    !m.accessSent;

  if (m.error) {
    y++;
    y = pushWrappedText(bodyItems, {
      id: 'au-err',
      x: x0,
      y,
      width: innerW,
      text: m.error,
      color: PALETTE.negative,
      maxLines: 4,
    });
  }
  if (showReqBtn) {
    y++;
    y = pushButtonFlow(bodyItems, {
      x0,
      innerW,
      y,
      buttons: [
        {
          id: 'au-ask-access',
          text: m.busy ? '[отправка…]' : '[попросить доступ]',
          label: 'попросить доступ',
          disabled: Boolean(m.busy),
          onActivate: () => requestAccessFor(requestAccessTarget),
        },
      ],
    });
  }
  if (m.info) {
    y++;
    y = pushWrappedText(bodyItems, {
      id: 'au-info',
      x: x0,
      y,
      width: innerW,
      text: m.info,
      color: PALETTE.green,
      maxLines: 4,
    });
  }

  const stageTitles = {
    totp: 'вход · 2fa',
    tg: 'вход · тг',
    email: 'вход · почта',
    invite: 'вход · приглашение',
  };
  const modalTitle = stageTitles[activeTab] || 'вход в Amadeus';

  return wrapInScrollableModalOverlay(ctx, m, modalCloseBtn, {
    title: modalTitle,
    label: modalTitle,
    bodyItems,
    contentRows: y + 1,
    targetW: desiredW,
  });
}

function buildInviteOnboardingModal(ctx, m, modalCloseBtn) {
  const { state, frame, draw, api } = ctx;
  ensureInviteInspected(ctx, m);

  const maxCols = Math.max(22, (state.cols || 80) - 2);
  const w = Math.max(22, Math.min(maxCols, (state.cols || 80) <= 30 ? maxCols : Math.min((state.cols || 80) - 4, 62)));
  const viewportW = Math.max(12, w - 2);
  const x0 = viewportW <= 24 ? 1 : 2;
  const innerW = Math.max(10, viewportW - x0 * 2);

  const bodyItems = [];
  let y = 1;
  const step = m.step || 'setup';

  if (step === 'recovery') {
    y = pushWrappedText(bodyItems, {
      id: 'inv-rc-warn',
      x: x0,
      y,
      width: innerW,
      text: 'сохрани эти 8 одноразовых резервных кодов — они понадобятся для входа, если потеряешь устройство с 2fa:',
      color: PALETTE.foreground,
      maxLines: 5,
    });
    y++;

    const finishAfterRecovery = async () => {
      if (m.busy) return;
      m.busy = true;
      draw?.();
      try {
        await completeNativeAndLoad(ctx, m.pendingLoginRes, '', {
          skipPersist: Boolean(m.nativePersisted),
          closeModal: true,
        });
      } catch (err) {
        m.busy = false;
        m.error = toUiLower(typeof err === 'string' ? err : err?.message || 'ошибка завершения входа');
        draw?.();
      }
    };

    y = pushRecoveryCodes(bodyItems, {
      idPrefix: 'inv',
      x0,
      innerW,
      y,
      codes: m.recoveryCodes || [],
      copied: Boolean(m.copiedRecovery),
      onCopy: () =>
        copyWithTemporaryFlag(
          ctx,
          m,
          'copiedRecovery',
          '_copyRecTimer',
          (m.recoveryCodes || []).join('\n')
        ),
      extraButtons: [
        {
          id: 'inv-rc-done',
          text: m.busy ? '[вход…]' : '[сохранено — войти]',
          label: 'сохранено — войти в Amadeus',
          positive: true,
          disabled: Boolean(m.busy),
          onActivate: finishAfterRecovery,
        },
      ],
    });

    if (m.error) {
      y++;
      y = pushWrappedText(bodyItems, {
        id: 'inv-rc-err',
        x: x0,
        y,
        width: innerW,
        text: m.error,
        color: PALETTE.negative,
      });
    }

    return wrapInScrollableModalOverlay(ctx, m, modalCloseBtn, {
      title: 'резервные коды',
      label: 'резервные коды 2fa',
      bodyItems,
      contentRows: y + 1,
      canDismiss: false,
    });
  }

  if (m.inspecting && !m.inspected) {
    y = pushWrappedText(bodyItems, {
      id: 'inv-loading',
      x: x0,
      y,
      width: innerW,
      text: 'проверка приглашения…',
      color: PALETTE.muted,
    });
    return wrapInScrollableModalOverlay(ctx, m, modalCloseBtn, {
      title: 'приглашение в Amadeus',
      label: 'приглашение в Amadeus',
      bodyItems,
      contentRows: y + 1,
    });
  }

  if (m.inspectError) {
    y = pushWrappedText(bodyItems, {
      id: 'inv-insp-err',
      x: x0,
      y,
      width: innerW,
      text: m.inspectError,
      color: PALETTE.negative,
      maxLines: 5,
    });
    y++;
    y = pushButtonFlow(bodyItems, {
      x0,
      innerW,
      y,
      buttons: [
        {
          id: 'inv-other-btn',
          text: '[другое приглашение]',
          label: 'ввести другое приглашение',
          positive: true,
          onActivate: () => {
            state.modal = { kind: 'login-code', authTab: 'invite', userPickedTab: true };
            draw?.();
            setTimeout(() => frame?.focus?.('au-inv-input'), 0);
          },
        },
        {
          id: 'inv-login-btn',
          text: '[обычный вход]',
          label: 'перейти ко входу',
          onActivate: () => {
            state.modal = { kind: 'login-code', authTab: '', userPickedTab: true };
            draw?.();
          },
        },
      ],
    });
    return wrapInScrollableModalOverlay(ctx, m, modalCloseBtn, {
      title: 'приглашение в Amadeus',
      label: 'приглашение в Amadeus',
      bodyItems,
      contentRows: y + 1,
    });
  }

  const info = m.inviteInfo || {};
  const methods = info.methods || {};
  const emailEnabled = Boolean(methods.email?.enabled);
  const tgEnabled = Boolean(methods.telegram?.enabled);
  const botUsername = String(methods.telegram?.botUsername || '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();

  const availMethods = [
    { id: 'totp', label: '2fa' },
    ...(emailEnabled ? [{ id: 'email', label: 'почта' }] : []),
    ...(tgEnabled ? [{ id: 'tg', label: 'тг' }] : []),
  ];
  if (!availMethods.some((it) => it.id === m.method)) {
    m.method = availMethods[0].id;
  }

  if (step === 'setup') {
    const badges = ['создание аккаунта'];
    if (info.admin) badges.push('права администратора');
    if (info.note) badges.push(toUiLower(info.note));
    y = pushWrappedText(bodyItems, {
      id: 'inv-meta',
      x: x0,
      y,
      width: innerW,
      text: badges.join(' · '),
      color: info.admin ? PALETTE.amber : PALETTE.dim,
      maxLines: 2,
    });
    y++;

    bodyItems.push(
      {
        id: 'inv-hlbl',
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: fitText('ник (3–32: a-z, 0-9, _):', innerW, true),
        color: PALETTE.muted,
        marquee: false,
      },
      {
        id: 'inv-handle',
        type: 'input',
        x: x0,
        y: y++,
        width: innerW,
        value: m.handle || '',
        placeholder: 'придумай ник',
        label: 'ник',
        maxLength: 32,
        onInput: (v) => {
          m.handle = v;
          if (m.error) {
            m.error = '';
            draw?.();
          }
        },
        onSubmit: () => {
          if (m.method === 'email') frame?.focus?.('inv-email');
          else if (m.method === 'tg') frame?.focus?.('inv-tg');
          else prepareTotp();
        },
      }
    );
    y++;

    if (availMethods.length > 1) {
      bodyItems.push({
        id: 'inv-mlbl',
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: 'способ входа:',
        color: PALETTE.muted,
        marquee: false,
      });
      y = pushButtonFlow(bodyItems, {
        x0,
        innerW,
        y,
        gap: 1,
        buttons: availMethods.map((mt) => ({
          id: `inv-m-${mt.id}`,
          text: mt.id === m.method ? `[● ${mt.label}]` : `[${mt.label}]`,
          label: `способ входа ${mt.label}`,
          positive: mt.id === m.method,
          disabled: Boolean(m.busy),
          onActivate: () => {
            if (m.busy || m.method === mt.id) return;
            m.method = mt.id;
            m.error = '';
            draw?.();
          },
        })),
      });
      y++;
    }

    async function prepareTotp() {
      if (m.busy) return;
      const handle = String(m.handle || '').trim();
      if (!handle) {
        m.error = 'придумай и введи ник';
        draw?.();
        setTimeout(() => frame?.focus?.('inv-handle'), 0);
        return;
      }
      m.busy = true;
      m.error = '';
      draw?.();
      try {
        const res = await api('/app/auth/invite/totp-prepare', {
          method: 'POST',
          body: JSON.stringify({ token: m.token, handle }),
        });
        m.busy = false;
        m.handle = res?.handle || handle;
        m.totpSecret = res?.secret || '';
        m.otpauthUri = res?.otpauthUri || '';
        m.totpCode = '';
        m.step = 'totp-verify';
        draw?.();
        setTimeout(() => frame?.focus?.('inv-totp-code'), 0);
      } catch (err) {
        m.busy = false;
        m.error = toUiLower(err?.message || 'не удалось подготовить 2fa');
        draw?.();
      }
    }

    async function startEmail() {
      if (m.busy) return;
      const handle = String(m.handle || '').trim();
      const email = String(m.email || '').trim();
      if (!handle) {
        m.error = 'придумай и введи ник';
        draw?.();
        setTimeout(() => frame?.focus?.('inv-handle'), 0);
        return;
      }
      if (!email) {
        m.error = 'введи адрес почты';
        draw?.();
        setTimeout(() => frame?.focus?.('inv-email'), 0);
        return;
      }
      m.busy = true;
      m.error = '';
      draw?.();
      try {
        const res = await api('/app/auth/invite/email-start', {
          method: 'POST',
          body: JSON.stringify({ token: m.token, handle, email }),
        });
        m.busy = false;
        m.handle = res?.handle || handle;
        m.challengeId = res?.challengeId || '';
        m.maskedEmail = res?.maskedEmail || email;
        m.challengeMethod = 'email';
        m.code = '';
        m.step = 'challenge';
        draw?.();
        setTimeout(() => frame?.focus?.('inv-ch-code'), 0);
      } catch (err) {
        m.busy = false;
        m.error = toUiLower(err?.message || 'не удалось отправить код на почту');
        draw?.();
      }
    }

    async function startTg() {
      if (m.busy) return;
      const handle = String(m.handle || '').trim();
      const telegram = String(m.telegram || '').trim();
      if (!handle) {
        m.error = 'придумай и введи ник';
        draw?.();
        setTimeout(() => frame?.focus?.('inv-handle'), 0);
        return;
      }
      if (!telegram) {
        m.error = 'введи @username или id в тг';
        draw?.();
        setTimeout(() => frame?.focus?.('inv-tg'), 0);
        return;
      }
      m.busy = true;
      m.error = '';
      draw?.();
      try {
        const res = await api('/app/auth/invite/telegram-start', {
          method: 'POST',
          body: JSON.stringify({ token: m.token, handle, telegram }),
        });
        m.busy = false;
        m.handle = res?.handle || handle;
        m.challengeId = res?.challengeId || '';
        m.tgUsername = res?.tgUsername || '';
        m.tgDisplay = res?.display || telegram;
        m.challengeMethod = 'tg';
        m.code = '';
        m.step = 'challenge';
        draw?.();
        setTimeout(() => frame?.focus?.('inv-ch-code'), 0);
      } catch (err) {
        m.busy = false;
        m.error = toUiLower(err?.message || 'не удалось отправить код в telegram');
        draw?.();
      }
    }

    if (m.method === 'totp') {
      y = pushWrappedText(bodyItems, {
        id: 'inv-totp-hint',
        x: x0,
        y,
        width: innerW,
        text: 'на следующем шаге появится qr-код и ключ для приложения 2fa',
        color: PALETTE.dim,
      });
      y++;
      y = pushButtonFlow(bodyItems, {
        x0,
        innerW,
        y,
        buttons: [
          {
            id: 'inv-totp-prep',
            text: m.busy ? '[подготовка…]' : '[настроить 2fa]',
            label: 'настроить 2fa',
            positive: true,
            disabled: Boolean(m.busy),
            onActivate: prepareTotp,
          },
        ],
      });
    } else if (m.method === 'email') {
      bodyItems.push(
        {
          id: 'inv-elbl',
          type: 'text',
          x: x0,
          y: y++,
          width: innerW,
          text: 'почта:',
          color: PALETTE.muted,
          marquee: false,
        },
        {
          id: 'inv-email',
          type: 'input',
          x: x0,
          y: y++,
          width: innerW,
          value: m.email || '',
          placeholder: 'mail@example.com',
          label: 'почта',
          maxLength: 120,
          onInput: (v) => {
            m.email = v;
            if (m.error) {
              m.error = '';
              draw?.();
            }
          },
          onSubmit: startEmail,
        }
      );
      y++;
      y = pushButtonFlow(bodyItems, {
        x0,
        innerW,
        y,
        buttons: [
          {
            id: 'inv-email-go',
            text: m.busy ? '[отправка…]' : '[получить код]',
            label: 'получить код на почту',
            positive: true,
            disabled: Boolean(m.busy),
            onActivate: startEmail,
          },
        ],
      });
    } else if (m.method === 'tg') {
      const tgHint = botUsername
        ? `напиши /start @${botUsername} в тг и укажи @username или id:`
        : '@username или id в тг:';
      y = pushWrappedText(bodyItems, {
        id: 'inv-tglbl',
        x: x0,
        y,
        width: innerW,
        text: tgHint,
        color: PALETTE.muted,
      });
      bodyItems.push({
        id: 'inv-tg',
        type: 'input',
        x: x0,
        y: y++,
        width: innerW,
        value: m.telegram || '',
        placeholder: '@username или id в тг',
        label: '@username или id в telegram',
        maxLength: 80,
        onInput: (v) => {
          m.telegram = v;
          if (m.error) {
            m.error = '';
            draw?.();
          }
        },
        onSubmit: startTg,
      });
      y++;
      y = pushButtonFlow(bodyItems, {
        x0,
        innerW,
        y,
        buttons: [
          {
            id: 'inv-tg-go',
            text: m.busy ? '[отправка…]' : '[получить код]',
            label: 'получить код в telegram',
            positive: true,
            disabled: Boolean(m.busy),
            onActivate: startTg,
          },
        ],
      });
    }
  } else if (step === 'totp-verify') {
    const completeTotp = async () => {
      if (m.busy) return;
      const code = String(m.totpCode || '').trim();
      if (!code) {
        m.error = 'введи 6-значный код из приложения 2fa';
        draw?.();
        setTimeout(() => frame?.focus?.('inv-totp-code'), 0);
        return;
      }
      m.busy = true;
      m.error = '';
      draw?.();
      try {
        const res = await api('/app/auth/invite/totp-complete', {
          method: 'POST',
          body: JSON.stringify({
            token: m.token,
            handle: m.handle,
            code,
          }),
        });
        await persistNativeSession(ctx, res);
        m.nativePersisted = true;
        m.pendingLoginRes = res;
        m.recoveryCodes = Array.isArray(res?.recoveryCodes) ? res.recoveryCodes : [];
        m.busy = false;
        m.error = '';
        m.step = 'recovery';
        draw?.();
      } catch (err) {
        m.busy = false;
        m.error = toUiLower(typeof err === 'string' ? err : err?.message || 'неверный код 2fa');
        draw?.();
        setTimeout(() => frame?.focus?.('inv-totp-code'), 0);
      }
    };

    bodyItems.push({
      id: 'inv-tv-handle',
      type: 'text',
      x: x0,
      y: y++,
      width: innerW,
      text: fitText(`ник: @${String(m.handle || '').toLowerCase()}`, innerW, true),
      color: PALETTE.foreground,
      marquee: false,
    });
    y++;

    y = pushQrAndSecret(bodyItems, {
      idPrefix: 'inv-tv',
      x0,
      innerW,
      y,
      otpauthUri: m.otpauthUri,
      secret: m.totpSecret,
      copied: Boolean(m.copiedSecret),
      onCopy: () => copyWithTemporaryFlag(ctx, m, 'copiedSecret', '_copySecTimer', m.totpSecret),
    });

    bodyItems.push(
      {
        id: 'inv-tv-clbl',
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: 'код 2fa (6 цифр):',
        color: PALETTE.muted,
        marquee: false,
      },
      {
        id: 'inv-totp-code',
        type: 'input',
        x: x0,
        y: y++,
        width: innerW,
        value: m.totpCode || '',
        placeholder: '123456',
        label: 'код 2fa',
        maxLength: 16,
        onInput: (v) => {
          m.totpCode = v;
          if (m.error) {
            m.error = '';
            draw?.();
          }
        },
        onSubmit: completeTotp,
      }
    );
    y++;
    y = pushButtonFlow(bodyItems, {
      x0,
      innerW,
      y,
      buttons: [
        {
          id: 'inv-tv-ok',
          text: m.busy ? '[проверка…]' : '[подтвердить]',
          label: 'подтвердить 2fa',
          positive: true,
          disabled: Boolean(m.busy),
          onActivate: completeTotp,
        },
        {
          id: 'inv-tv-back',
          text: '[← назад]',
          label: 'назад',
          disabled: Boolean(m.busy),
          onActivate: () => {
            m.step = 'setup';
            m.error = '';
            draw?.();
          },
        },
      ],
    });
  } else if (step === 'challenge') {
    const isEmail = m.challengeMethod === 'email';
    const completeChallenge = async () => {
      if (m.busy) return;
      const code = String(m.code || '').trim();
      if (!code) {
        m.error = isEmail ? 'введи код из письма' : 'введи код из тг';
        draw?.();
        setTimeout(() => frame?.focus?.('inv-ch-code'), 0);
        return;
      }
      m.busy = true;
      m.error = '';
      draw?.();
      try {
        const res = await api('/app/auth/invite/challenge-complete', {
          method: 'POST',
          body: JSON.stringify({
            token: m.token,
            challengeId: m.challengeId,
            code,
            ...(m.tgUsername ? { tgUsername: m.tgUsername } : {}),
          }),
        });
        await completeNativeAndLoad(ctx, res, '', { closeModal: true });
      } catch (err) {
        m.busy = false;
        m.error = toUiLower(typeof err === 'string' ? err : err?.message || 'неверный или устаревший код');
        draw?.();
        setTimeout(() => frame?.focus?.('inv-ch-code'), 0);
      }
    };

    const dest = isEmail
      ? String(m.maskedEmail || 'почту').toLowerCase()
      : String(m.tgDisplay || 'telegram').toLowerCase();
    y = pushWrappedText(bodyItems, {
      id: 'inv-ch-sub',
      x: x0,
      y,
      width: innerW,
      text: isEmail
        ? `ник @${String(m.handle || '').toLowerCase()} · код отправлен на ${dest}:`
        : `ник @${String(m.handle || '').toLowerCase()} · код отправлен в тг (${dest}):`,
      color: PALETTE.muted,
    });
    y++;

    bodyItems.push(
      {
        id: 'inv-ch-lbl',
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: isEmail ? 'код из письма:' : 'код из тг:',
        color: PALETTE.muted,
        marquee: false,
      },
      {
        id: 'inv-ch-code',
        type: 'input',
        x: x0,
        y: y++,
        width: innerW,
        value: m.code || '',
        placeholder: 'XXXX-XXXX',
        label: isEmail ? 'код из письма' : 'код из telegram',
        maxLength: 24,
        onInput: (v) => {
          m.code = v;
          if (m.error) {
            m.error = '';
            draw?.();
          }
        },
        onSubmit: completeChallenge,
      }
    );
    y++;
    y = pushButtonFlow(bodyItems, {
      x0,
      innerW,
      y,
      buttons: [
        {
          id: 'inv-ch-ok',
          text: m.busy ? '[проверка…]' : '[войти]',
          label: 'завершить регистрацию и войти',
          positive: true,
          disabled: Boolean(m.busy),
          onActivate: completeChallenge,
        },
        {
          id: 'inv-ch-back',
          text: '[← назад]',
          label: 'назад',
          disabled: Boolean(m.busy),
          onActivate: () => {
            m.step = 'setup';
            m.code = '';
            m.error = '';
            draw?.();
          },
        },
      ],
    });
  }

  if (m.error) {
    y++;
    y = pushWrappedText(bodyItems, {
      id: 'inv-err',
      x: x0,
      y,
      width: innerW,
      text: m.error,
      color: PALETTE.negative,
      maxLines: 4,
    });
  }

  return wrapInScrollableModalOverlay(ctx, m, modalCloseBtn, {
    title: 'приглашение в Amadeus',
    label: 'приглашение в Amadeus',
    bodyItems,
    contentRows: y + 1,
  });
}

export function buildAuthModal(ctx, m, modalCloseBtn) {
  if (!m) return null;
  if (m.kind === 'auth-invite') {
    return buildInviteOnboardingModal(ctx, m, modalCloseBtn);
  }
  if (m.kind === 'auth-server') {
    return buildServerModal(ctx, m, modalCloseBtn);
  }
  return buildLoginCodeModal(ctx, m, modalCloseBtn);
}

function ensureAccountProfileLoaded(ctx, modal, acc) {
  if (!acc.loaded && !acc.loading && ctx.api) {
    acc.loading = true;
    Promise.resolve(ctx.api('/app/api/auth/profile'))
      .then((res) => {
        acc.loading = false;
        acc.loaded = true;
        acc.loadError = '';
        if (res && typeof res === 'object') {
          acc.profile = res.profile || null;
          acc.sessions = Array.isArray(res.sessions) ? res.sessions : [];
          acc.coreMethods = res.coreMethods || {};
          acc.coreId = res.coreId || '';
          if (!acc.handleDirty) {
            acc.handleInput = res.profile?.handle || '';
          }
          if (ctx.state?.me && res.profile?.handle) {
            ctx.state.me.handle = res.profile.handle;
            ctx.state.me.username = res.profile.atHandle || `@${res.profile.handle}`;
          }
        }
        if (ctx.state?.modal === modal) ctx.draw?.();
      })
      .catch((err) => {
        acc.loading = false;
        acc.loaded = true;
        acc.loadError = toUiLower(err?.message || 'не удалось загрузить профиль аккаунта');
        if (ctx.state?.modal === modal) ctx.draw?.();
      });
  }

  const native = ctx.getNative?.();
  if (native?.getCoreOrigin && native?.setCoreOrigin && !acc.coreOriginLoaded && !acc.coreOriginLoading) {
    acc.coreOriginLoading = true;
    Promise.resolve(native.getCoreOrigin())
      .then((res) => {
        acc.coreOriginLoading = false;
        acc.coreOriginLoaded = true;
        const origin = readCoreOriginValue(res);
        acc.currentCoreOrigin = origin;
        if (!acc.serverDirty) acc.serverInput = origin;
        if (ctx.state?.modal === modal) ctx.draw?.();
      })
      .catch(() => {
        acc.coreOriginLoading = false;
        acc.coreOriginLoaded = true;
        if (ctx.state?.modal === modal) ctx.draw?.();
      });
  }
}

export function buildAccountSettingsContent(ctx, viewportW, modal, dismiss) {
  const { frame, draw, api } = ctx;
  const acc =
    modal._acc ||
    (modal._acc = {
      loaded: false,
      loading: false,
      loadError: '',
      profile: null,
      sessions: [],
      coreMethods: {},
      coreId: '',
      handleInput: ctx.state?.me?.handle || '',
      handleDirty: false,
      busy: false,
      error: '',
      info: '',
      totpFlow: '',
      totpSecret: '',
      totpUri: '',
      totpCode: '',
      regenCode: '',
      recoveryCodes: [],
      emailFlow: '',
      emailTarget: '',
      emailChallengeId: '',
      emailMasked: '',
      emailCode: '',
      tgFlow: '',
      tgTarget: '',
      tgChallengeId: '',
      tgUsername: '',
      tgDisplay: '',
      tgCode: '',
      editingServer: false,
      serverInput: '',
      serverDirty: false,
      currentCoreOrigin: '',
    });

  ensureAccountProfileLoaded(ctx, modal, acc);

  const x0 = viewportW <= 24 ? 1 : 2;
  const innerW = Math.max(10, viewportW - x0 * 2);
  const items = [];
  let y = 1;

  const setMsg = (info = '', error = '') => {
    acc.info = toUiLower(info);
    acc.error = toUiLower(error);
  };

  if (acc.error) {
    y = pushWrappedText(items, {
      id: 'acc-err',
      x: x0,
      y,
      width: innerW,
      text: acc.error,
      color: PALETTE.negative,
      maxLines: 4,
    });
    y++;
  }
  if (acc.info) {
    y = pushWrappedText(items, {
      id: 'acc-info',
      x: x0,
      y,
      width: innerW,
      text: acc.info,
      color: PALETTE.green,
      maxLines: 3,
    });
    y++;
  }

  if (acc.loading && !acc.profile) {
    items.push({
      id: 'acc-loading',
      type: 'text',
      x: x0,
      y: y++,
      width: innerW,
      text: fitText('загрузка аккаунта…', innerW, true),
      color: PALETTE.muted,
      marquee: false,
    });
    return { items, contentRows: y + 1 };
  }

  if (acc.loadError && !acc.profile) {
    y = pushWrappedText(items, {
      id: 'acc-load-err',
      x: x0,
      y,
      width: innerW,
      text: acc.loadError,
      color: PALETTE.negative,
    });
    y++;
    y = pushButtonFlow(items, {
      x0,
      innerW,
      y,
      buttons: [
        {
          id: 'acc-retry',
          text: '[повторить]',
          label: 'повторить загрузку аккаунта',
          positive: true,
          onActivate: () => {
            acc.loaded = false;
            acc.loadError = '';
            draw?.();
          },
        },
      ],
    });
    return { items, contentRows: y + 1 };
  }

  const profile = acc.profile || {
    userId: ctx.state?.me?.owner || '',
    handle: ctx.state?.me?.handle || '',
    atHandle: ctx.state?.me?.handle ? `@${ctx.state.me.handle}` : '',
    linkedCount: 1,
    methods: {
      totp: { linked: false, recoveryCodesLeft: 0 },
      email: { linked: false, masked: '' },
      telegram: { linked: false, telegramId: '', username: '' },
    },
  };
  const linkedCount = Number(profile.linkedCount || 0);
  const methods = profile.methods || {};
  const totpInfo = methods.totp || {};
  const emailInfo = methods.email || {};
  const tgInfo = methods.telegram || {};
  const emailCoreEnabled = Boolean(acc.coreMethods?.email?.enabled);
  const tgCoreEnabled = Boolean(acc.coreMethods?.telegram?.enabled);
  const tgBot = String(acc.coreMethods?.telegram?.botUsername || '')
    .trim()
    .replace(/^@+/, '')
    .toLowerCase();

  // --- 1. handle (ник) ---
  items.push({
    id: 'acc-h-nick',
    type: 'text',
    x: x0,
    y: y++,
    width: innerW,
    text: makeSectionHeading('ник', innerW),
    color: PALETTE.amber,
    marquee: false,
  });

  const curNickText = profile.handle
    ? `текущий ник: @${profile.handle.toLowerCase()}`
    : 'ник не задан (нужен для входа по 2fa и коротких ссылок)';
  y = pushWrappedText(items, {
    id: 'acc-nick-cur',
    x: x0,
    y,
    width: innerW,
    text: curNickText,
    color: profile.handle ? PALETTE.muted : PALETTE.dim,
    maxLines: 2,
  });

  const saveHandle = async () => {
    if (acc.busy || !api) return;
    const handle = String(acc.handleInput || '').trim();
    if (!handle) {
      setMsg('', 'введи ник (3–32 символа: a-z, 0-9, _)');
      draw?.();
      setTimeout(() => frame?.focus?.('acc-nick-in'), 0);
      return;
    }
    acc.busy = true;
    setMsg();
    draw?.();
    try {
      const res = await api('/app/api/auth/handle', {
        method: 'POST',
        body: JSON.stringify({ handle }),
      });
      acc.busy = false;
      if (res?.profile) acc.profile = res.profile;
      else if (acc.profile) {
        acc.profile.handle = res.handle;
        acc.profile.atHandle = res.atHandle;
      }
      acc.handleInput = res?.handle || handle;
      acc.handleDirty = false;
      if (ctx.state?.me && res?.handle) {
        ctx.state.me.handle = res.handle;
        ctx.state.me.username = res.atHandle || `@${res.handle}`;
      }
      setMsg(`ник сохранён: @${String(res?.handle || handle).toLowerCase()}`);
      draw?.();
    } catch (err) {
      acc.busy = false;
      setMsg('', err?.message || 'не удалось сохранить ник');
      draw?.();
    }
  };

  items.push({
    id: 'acc-nick-in',
    type: 'input',
    x: x0,
    y: y++,
    width: innerW,
    value: acc.handleInput ?? '',
    placeholder: '3–32 символа: a-z, 0-9, _',
    label: 'ник',
    maxLength: 32,
    onInput: (v) => {
      acc.handleInput = v;
      acc.handleDirty = true;
      if (acc.error) {
        acc.error = '';
        draw?.();
      }
    },
    onSubmit: saveHandle,
  });
  y = pushButtonFlow(items, {
    x0,
    innerW,
    y,
    buttons: [
      {
        id: 'acc-nick-save',
        text: acc.busy ? '[сохранение…]' : '[сохранить ник]',
        label: 'сохранить ник',
        positive: true,
        disabled: Boolean(acc.busy),
        onActivate: saveHandle,
      },
    ],
  });
  y++;

  // --- 2. Login Methods ---
  items.push({
    id: 'acc-h-methods',
    type: 'text',
    x: x0,
    y: y++,
    width: innerW,
    text: makeSectionHeading('способы входа', innerW),
    color: PALETTE.amber,
    marquee: false,
  });

  const unlinkMethod = async (methodKey) => {
    if (acc.busy || linkedCount <= 1 || !api) return;
    acc.busy = true;
    setMsg();
    draw?.();
    try {
      const res = await api('/app/api/auth/unlink', {
        method: 'POST',
        body: JSON.stringify({ method: methodKey }),
      });
      acc.busy = false;
      if (res?.profile) acc.profile = res.profile;
      if (methodKey === 'totp') acc.totpFlow = '';
      if (methodKey === 'email') acc.emailFlow = '';
      if (methodKey === 'telegram') acc.tgFlow = '';
      setMsg('способ входа отвязан');
      draw?.();
    } catch (err) {
      acc.busy = false;
      setMsg('', err?.message || 'не удалось отвязать способ входа');
      draw?.();
    }
  };

  // 2a. Authenticator (2FA)
  items.push({
    id: 'acc-m-totp-title',
    type: 'text',
    x: x0,
    y: y++,
    width: innerW,
    text: fitText('аутентификатор (2fa)', innerW, true),
    color: PALETTE.foreground,
    marquee: false,
  });
  const totpStatus = totpInfo.linked
    ? `подключён · резервных кодов: ${Number(totpInfo.recoveryCodesLeft ?? 0)}`
    : 'не подключён';
  y = pushWrappedText(items, {
    id: 'acc-m-totp-st',
    x: x0,
    y,
    width: innerW,
    text: totpStatus,
    color: totpInfo.linked ? PALETTE.green : PALETTE.muted,
    maxLines: 2,
  });

  const beginTotpSetup = async () => {
    if (acc.busy || !api) return;
    const candidateHandle = String(acc.handleInput || profile.handle || '').trim();
    if (!profile.handle && !candidateHandle) {
      setMsg('', 'сначала укажи ник в поле выше, затем подключи 2fa');
      draw?.();
      setTimeout(() => frame?.focus?.('acc-nick-in'), 0);
      return;
    }
    acc.busy = true;
    setMsg();
    draw?.();
    try {
      const res = await api('/app/api/auth/totp/begin', {
        method: 'POST',
        body: JSON.stringify(candidateHandle ? { handle: candidateHandle } : {}),
      });
      acc.busy = false;
      acc.totpSecret = res?.secret || '';
      acc.totpUri = res?.otpauthUri || '';
      acc.totpCode = '';
      acc.totpFlow = 'setup';
      if (res?.handle) {
        if (acc.profile) {
          acc.profile.handle = res.handle;
          acc.profile.atHandle = `@${res.handle}`;
        }
        acc.handleInput = res.handle;
        acc.handleDirty = false;
        if (ctx.state?.me) {
          ctx.state.me.handle = res.handle;
          ctx.state.me.username = `@${res.handle}`;
        }
      }
      draw?.();
      setTimeout(() => frame?.focus?.('acc-totp-code'), 0);
    } catch (err) {
      acc.busy = false;
      setMsg('', err?.message || 'не удалось начать настройку 2fa');
      draw?.();
    }
  };

  y = pushButtonFlow(items, {
    x0,
    innerW,
    y,
    buttons: [
      {
        id: 'acc-totp-bind',
        text: totpInfo.linked ? '[перепривязать 2fa]' : '[подключить 2fa]',
        label: totpInfo.linked ? 'перепривязать 2fa' : 'подключить 2fa',
        positive: !totpInfo.linked,
        disabled: Boolean(acc.busy),
        onActivate: beginTotpSetup,
      },
      ...(totpInfo.linked
        ? [
            {
              id: 'acc-totp-regen',
              text: '[новые резервные коды]',
              label: 'выпустить новые резервные коды',
              disabled: Boolean(acc.busy),
              onActivate: () => {
                acc.totpFlow = acc.totpFlow === 'regen' ? '' : 'regen';
                acc.regenCode = '';
                setMsg();
                draw?.();
                if (acc.totpFlow === 'regen') {
                  setTimeout(() => frame?.focus?.('acc-regen-code'), 0);
                }
              },
            },
            {
              id: 'acc-totp-unlink',
              text: '[отвязать]',
              label: 'отвязать 2fa',
              disabled: Boolean(acc.busy) || linkedCount <= 1,
              onActivate: () => unlinkMethod('totp'),
            },
          ]
        : []),
    ],
  });

  if (acc.totpFlow === 'setup') {
    const confirmTotpSetup = async () => {
      if (acc.busy || !api) return;
      const code = String(acc.totpCode || '').trim();
      if (!code) {
        setMsg('', 'введи 6-значный код из приложения 2fa');
        draw?.();
        setTimeout(() => frame?.focus?.('acc-totp-code'), 0);
        return;
      }
      const handle = String(acc.handleInput || profile.handle || '').trim();
      acc.busy = true;
      setMsg();
      draw?.();
      try {
        const res = await api('/app/api/auth/totp/confirm', {
          method: 'POST',
          body: JSON.stringify({ code, ...(handle ? { handle } : {}) }),
        });
        acc.busy = false;
        if (res?.profile) acc.profile = res.profile;
        if (res?.handle && ctx.state?.me) {
          ctx.state.me.handle = res.handle;
          ctx.state.me.username = `@${res.handle}`;
        }
        acc.recoveryCodes = Array.isArray(res?.recoveryCodes) ? res.recoveryCodes : [];
        acc.totpFlow = 'recovery-shown';
        setMsg('2fa подключён — сохрани 8 резервных кодов');
        draw?.();
      } catch (err) {
        acc.busy = false;
        setMsg('', err?.message || 'неверный код 2fa');
        draw?.();
      }
    };

    y++;
    y = pushQrAndSecret(items, {
      idPrefix: 'acc-totp',
      x0,
      innerW,
      y,
      otpauthUri: acc.totpUri,
      secret: acc.totpSecret,
      copied: Boolean(acc.copiedSecret),
      onCopy: () => copyWithTemporaryFlag(ctx, acc, 'copiedSecret', '_copySecTimer', acc.totpSecret),
    });
    items.push(
      {
        id: 'acc-totp-clbl',
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: 'код 2fa (6 цифр):',
        color: PALETTE.muted,
        marquee: false,
      },
      {
        id: 'acc-totp-code',
        type: 'input',
        x: x0,
        y: y++,
        width: innerW,
        value: acc.totpCode || '',
        placeholder: '123456',
        label: 'код 2fa',
        maxLength: 16,
        onInput: (v) => {
          acc.totpCode = v;
        },
        onSubmit: confirmTotpSetup,
      }
    );
    y = pushButtonFlow(items, {
      x0,
      innerW,
      y,
      buttons: [
        {
          id: 'acc-totp-confirm',
          text: acc.busy ? '[проверка…]' : '[подтвердить 2fa]',
          label: 'подтвердить 2fa',
          positive: true,
          disabled: Boolean(acc.busy),
          onActivate: confirmTotpSetup,
        },
        {
          id: 'acc-totp-cancel',
          text: '[отмена]',
          label: 'отменить настройку 2fa',
          disabled: Boolean(acc.busy),
          onActivate: () => {
            acc.totpFlow = '';
            draw?.();
          },
        },
      ],
    });
  } else if (acc.totpFlow === 'regen') {
    const submitRegen = async () => {
      if (acc.busy || !api) return;
      const code = String(acc.regenCode || '').trim();
      if (!code) {
        setMsg('', 'введи текущий 6-значный код 2fa');
        draw?.();
        setTimeout(() => frame?.focus?.('acc-regen-code'), 0);
        return;
      }
      acc.busy = true;
      setMsg();
      draw?.();
      try {
        const res = await api('/app/api/auth/totp/recovery-regenerate', {
          method: 'POST',
          body: JSON.stringify({ code }),
        });
        acc.busy = false;
        if (res?.profile) acc.profile = res.profile;
        acc.recoveryCodes = Array.isArray(res?.recoveryCodes) ? res.recoveryCodes : [];
        acc.totpFlow = 'recovery-shown';
        setMsg('выпущены новые резервные коды (старые больше не действуют)');
        draw?.();
      } catch (err) {
        acc.busy = false;
        setMsg('', err?.message || 'не удалось выпустить резервные коды');
        draw?.();
      }
    };

    items.push(
      {
        id: 'acc-regen-lbl',
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: 'текущий код 2fa (6 цифр):',
        color: PALETTE.muted,
        marquee: false,
      },
      {
        id: 'acc-regen-code',
        type: 'input',
        x: x0,
        y: y++,
        width: innerW,
        value: acc.regenCode || '',
        placeholder: '123456',
        label: 'текущий код 2fa',
        maxLength: 16,
        onInput: (v) => {
          acc.regenCode = v;
        },
        onSubmit: submitRegen,
      }
    );
    y = pushButtonFlow(items, {
      x0,
      innerW,
      y,
      buttons: [
        {
          id: 'acc-regen-ok',
          text: acc.busy ? '[выпуск…]' : '[выпустить коды]',
          label: 'выпустить новые резервные коды',
          positive: true,
          disabled: Boolean(acc.busy),
          onActivate: submitRegen,
        },
        {
          id: 'acc-regen-cancel',
          text: '[отмена]',
          label: 'отмена',
          disabled: Boolean(acc.busy),
          onActivate: () => {
            acc.totpFlow = '';
            draw?.();
          },
        },
      ],
    });
  } else if (acc.totpFlow === 'recovery-shown' && acc.recoveryCodes?.length) {
    y++;
    y = pushWrappedText(items, {
      id: 'acc-rc-note',
      x: x0,
      y,
      width: innerW,
      text: 'сохрани эти 8 одноразовых резервных кодов:',
      color: PALETTE.foreground,
    });
    y = pushRecoveryCodes(items, {
      idPrefix: 'acc',
      x0,
      innerW,
      y,
      codes: acc.recoveryCodes,
      copied: Boolean(acc.copiedRecovery),
      onCopy: () =>
        copyWithTemporaryFlag(
          ctx,
          acc,
          'copiedRecovery',
          '_copyRecTimer',
          (acc.recoveryCodes || []).join('\n')
        ),
      extraButtons: [
        {
          id: 'acc-rc-hide',
          text: '[готово]',
          label: 'скрыть резервные коды',
          onActivate: () => {
            acc.totpFlow = '';
            acc.recoveryCodes = [];
            draw?.();
          },
        },
      ],
    });
  }
  y++;

  // 2b. Email
  items.push({
    id: 'acc-m-email-title',
    type: 'text',
    x: x0,
    y: y++,
    width: innerW,
    text: 'почта',
    color: PALETTE.foreground,
    marquee: false,
  });
  const emailStatus = emailInfo.linked
    ? `${String(emailInfo.masked || 'привязана').toLowerCase()}${!emailCoreEnabled ? ' · отправка не настроена на core' : ''}`
    : emailCoreEnabled
      ? 'не привязана'
      : 'не настроена на core';
  y = pushWrappedText(items, {
    id: 'acc-m-email-st',
    x: x0,
    y,
    width: innerW,
    text: emailStatus,
    color: emailInfo.linked ? PALETTE.green : emailCoreEnabled ? PALETTE.muted : PALETTE.dim,
    maxLines: 2,
  });

  if (emailCoreEnabled || emailInfo.linked) {
    y = pushButtonFlow(items, {
      x0,
      innerW,
      y,
      buttons: [
        ...(emailCoreEnabled
          ? [
              {
                id: 'acc-email-bind',
                text: emailInfo.linked ? '[сменить почту]' : '[привязать почту]',
                label: emailInfo.linked ? 'сменить почту' : 'привязать почту',
                positive: !emailInfo.linked,
                disabled: Boolean(acc.busy),
                onActivate: () => {
                  acc.emailFlow = acc.emailFlow ? '' : 'start';
                  acc.emailTarget = '';
                  acc.emailCode = '';
                  setMsg();
                  draw?.();
                  if (acc.emailFlow === 'start') {
                    setTimeout(() => frame?.focus?.('acc-email-in'), 0);
                  }
                },
              },
            ]
          : []),
        ...(emailInfo.linked
          ? [
              {
                id: 'acc-email-unlink',
                text: '[отвязать]',
                label: 'отвязать почту',
                disabled: Boolean(acc.busy) || linkedCount <= 1,
                onActivate: () => unlinkMethod('email'),
              },
            ]
          : []),
      ],
    });
  }

  if (acc.emailFlow === 'start') {
    const startEmailBind = async () => {
      if (acc.busy || !api) return;
      const target = String(acc.emailTarget || '').trim();
      if (!target) {
        setMsg('', 'введи адрес почты');
        draw?.();
        setTimeout(() => frame?.focus?.('acc-email-in'), 0);
        return;
      }
      acc.busy = true;
      setMsg();
      draw?.();
      try {
        const res = await api('/app/api/auth/bind/start', {
          method: 'POST',
          body: JSON.stringify({ method: 'email', target }),
        });
        acc.busy = false;
        acc.emailChallengeId = res?.challengeId || '';
        acc.emailMasked = res?.maskedEmail || target;
        acc.emailCode = '';
        acc.emailFlow = 'confirm';
        draw?.();
        setTimeout(() => frame?.focus?.('acc-email-code'), 0);
      } catch (err) {
        acc.busy = false;
        setMsg('', err?.message || 'не удалось отправить код на почту');
        draw?.();
      }
    };

    items.push(
      {
        id: 'acc-email-lbl',
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: 'адрес почты:',
        color: PALETTE.muted,
        marquee: false,
      },
      {
        id: 'acc-email-in',
        type: 'input',
        x: x0,
        y: y++,
        width: innerW,
        value: acc.emailTarget || '',
        placeholder: 'mail@example.com',
        label: 'адрес почты',
        maxLength: 120,
        onInput: (v) => {
          acc.emailTarget = v;
        },
        onSubmit: startEmailBind,
      }
    );
    y = pushButtonFlow(items, {
      x0,
      innerW,
      y,
      buttons: [
        {
          id: 'acc-email-send',
          text: acc.busy ? '[отправка…]' : '[получить код]',
          label: 'получить код на почту',
          positive: true,
          disabled: Boolean(acc.busy),
          onActivate: startEmailBind,
        },
        {
          id: 'acc-email-cancel',
          text: '[отмена]',
          label: 'отмена',
          disabled: Boolean(acc.busy),
          onActivate: () => {
            acc.emailFlow = '';
            draw?.();
          },
        },
      ],
    });
  } else if (acc.emailFlow === 'confirm') {
    const confirmEmailBind = async () => {
      if (acc.busy || !api) return;
      const code = String(acc.emailCode || '').trim();
      if (!code) {
        setMsg('', 'введи код из письма');
        draw?.();
        setTimeout(() => frame?.focus?.('acc-email-code'), 0);
        return;
      }
      acc.busy = true;
      setMsg();
      draw?.();
      try {
        const res = await api('/app/api/auth/bind/confirm', {
          method: 'POST',
          body: JSON.stringify({
            challengeId: acc.emailChallengeId,
            code,
          }),
        });
        acc.busy = false;
        if (res?.profile) acc.profile = res.profile;
        acc.emailFlow = '';
        setMsg('почта привязана');
        draw?.();
      } catch (err) {
        acc.busy = false;
        setMsg('', err?.message || 'неверный код из письма');
        draw?.();
      }
    };

    items.push(
      {
        id: 'acc-email-clbl',
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: fitText(`код отправлен на ${String(acc.emailMasked || 'почту').toLowerCase()}:`, innerW, true),
        color: PALETTE.muted,
        marquee: false,
      },
      {
        id: 'acc-email-code',
        type: 'input',
        x: x0,
        y: y++,
        width: innerW,
        value: acc.emailCode || '',
        placeholder: 'XXXX-XXXX',
        label: 'код из письма',
        maxLength: 24,
        onInput: (v) => {
          acc.emailCode = v;
        },
        onSubmit: confirmEmailBind,
      }
    );
    y = pushButtonFlow(items, {
      x0,
      innerW,
      y,
      buttons: [
        {
          id: 'acc-email-ok',
          text: acc.busy ? '[проверка…]' : '[подтвердить]',
          label: 'подтвердить почту',
          positive: true,
          disabled: Boolean(acc.busy),
          onActivate: confirmEmailBind,
        },
        {
          id: 'acc-email-cancel2',
          text: '[отмена]',
          label: 'отмена',
          disabled: Boolean(acc.busy),
          onActivate: () => {
            acc.emailFlow = '';
            draw?.();
          },
        },
      ],
    });
  }
  y++;

  // 2c. Telegram
  items.push({
    id: 'acc-m-tg-title',
    type: 'text',
    x: x0,
    y: y++,
    width: innerW,
    text: 'telegram',
    color: PALETTE.foreground,
    marquee: false,
  });
  let tgStatus = 'не привязан';
  if (tgInfo.linked) {
    const cleanU = String(tgInfo.username || '').trim().replace(/^@+/, '').toLowerCase();
    const parts = [];
    if (cleanU) parts.push(`@${cleanU}`);
    if (tgInfo.telegramId) parts.push(`id:${tgInfo.telegramId}`);
    tgStatus = parts.join(' · ') || 'привязан';
  } else if (!tgCoreEnabled) {
    tgStatus = 'бот не подключён на core';
  }
  y = pushWrappedText(items, {
    id: 'acc-m-tg-st',
    x: x0,
    y,
    width: innerW,
    text: tgStatus,
    color: tgInfo.linked ? PALETTE.green : tgCoreEnabled ? PALETTE.muted : PALETTE.dim,
    maxLines: 2,
  });

  if (tgCoreEnabled || tgInfo.linked) {
    y = pushButtonFlow(items, {
      x0,
      innerW,
      y,
      buttons: [
        ...(tgCoreEnabled
          ? [
              {
                id: 'acc-tg-bind',
                text: tgInfo.linked ? '[сменить тг]' : '[привязать тг]',
                label: tgInfo.linked ? 'сменить telegram' : 'привязать telegram',
                positive: !tgInfo.linked,
                disabled: Boolean(acc.busy),
                onActivate: () => {
                  acc.tgFlow = acc.tgFlow ? '' : 'start';
                  acc.tgTarget = '';
                  acc.tgCode = '';
                  setMsg();
                  draw?.();
                  if (acc.tgFlow === 'start') {
                    setTimeout(() => frame?.focus?.('acc-tg-in'), 0);
                  }
                },
              },
            ]
          : []),
        ...(tgInfo.linked
          ? [
              {
                id: 'acc-tg-unlink',
                text: '[отвязать]',
                label: 'отвязать telegram',
                disabled: Boolean(acc.busy) || linkedCount <= 1,
                onActivate: () => unlinkMethod('telegram'),
              },
            ]
          : []),
      ],
    });
  }

  if (acc.tgFlow === 'start') {
    const startTgBind = async () => {
      if (acc.busy || !api) return;
      const target = String(acc.tgTarget || '').trim();
      if (!target) {
        setMsg('', 'введи @username или id в telegram');
        draw?.();
        setTimeout(() => frame?.focus?.('acc-tg-in'), 0);
        return;
      }
      acc.busy = true;
      setMsg();
      draw?.();
      try {
        const res = await api('/app/api/auth/bind/start', {
          method: 'POST',
          body: JSON.stringify({ method: 'telegram', target }),
        });
        acc.busy = false;
        acc.tgChallengeId = res?.challengeId || '';
        acc.tgUsername = res?.tgUsername || '';
        acc.tgDisplay = res?.display || target;
        acc.tgCode = '';
        acc.tgFlow = 'confirm';
        draw?.();
        setTimeout(() => frame?.focus?.('acc-tg-code'), 0);
      } catch (err) {
        acc.busy = false;
        setMsg('', err?.message || 'не удалось отправить код в telegram');
        draw?.();
      }
    };

    const tgBindHint = tgBot
      ? `напиши /start @${tgBot} в тг и укажи @username или id:`
      : '@username или id в тг:';
    y = pushWrappedText(items, {
      id: 'acc-tg-lbl',
      x: x0,
      y,
      width: innerW,
      text: tgBindHint,
      color: PALETTE.muted,
    });
    items.push({
      id: 'acc-tg-in',
      type: 'input',
      x: x0,
      y: y++,
      width: innerW,
      value: acc.tgTarget || '',
      placeholder: '@username или id',
      label: '@username или id в telegram',
      maxLength: 80,
      onInput: (v) => {
        acc.tgTarget = v;
      },
      onSubmit: startTgBind,
    });
    y = pushButtonFlow(items, {
      x0,
      innerW,
      y,
      buttons: [
        {
          id: 'acc-tg-send',
          text: acc.busy ? '[отправка…]' : '[получить код]',
          label: 'получить код в telegram',
          positive: true,
          disabled: Boolean(acc.busy),
          onActivate: startTgBind,
        },
        {
          id: 'acc-tg-cancel',
          text: '[отмена]',
          label: 'отмена',
          disabled: Boolean(acc.busy),
          onActivate: () => {
            acc.tgFlow = '';
            draw?.();
          },
        },
      ],
    });
  } else if (acc.tgFlow === 'confirm') {
    const confirmTgBind = async () => {
      if (acc.busy || !api) return;
      const code = String(acc.tgCode || '').trim();
      if (!code) {
        setMsg('', 'введи код из telegram');
        draw?.();
        setTimeout(() => frame?.focus?.('acc-tg-code'), 0);
        return;
      }
      acc.busy = true;
      setMsg();
      draw?.();
      try {
        const res = await api('/app/api/auth/bind/confirm', {
          method: 'POST',
          body: JSON.stringify({
            challengeId: acc.tgChallengeId,
            code,
            tgUsername: acc.tgUsername || '',
          }),
        });
        acc.busy = false;
        if (res?.profile) acc.profile = res.profile;
        acc.tgFlow = '';
        setMsg('telegram привязан');
        draw?.();
      } catch (err) {
        acc.busy = false;
        setMsg('', err?.message || 'неверный код из telegram');
        draw?.();
      }
    };

    items.push(
      {
        id: 'acc-tg-clbl',
        type: 'text',
        x: x0,
        y: y++,
        width: innerW,
        text: fitText(`код отправлен в тг (${String(acc.tgDisplay || 'лс').toLowerCase()}):`, innerW, true),
        color: PALETTE.muted,
        marquee: false,
      },
      {
        id: 'acc-tg-code',
        type: 'input',
        x: x0,
        y: y++,
        width: innerW,
        value: acc.tgCode || '',
        placeholder: 'XXXX-XXXX',
        label: 'код из telegram',
        maxLength: 24,
        onInput: (v) => {
          acc.tgCode = v;
        },
        onSubmit: confirmTgBind,
      }
    );
    y = pushButtonFlow(items, {
      x0,
      innerW,
      y,
      buttons: [
        {
          id: 'acc-tg-ok',
          text: acc.busy ? '[проверка…]' : '[подтвердить]',
          label: 'подтвердить telegram',
          positive: true,
          disabled: Boolean(acc.busy),
          onActivate: confirmTgBind,
        },
        {
          id: 'acc-tg-cancel2',
          text: '[отмена]',
          label: 'отмена',
          disabled: Boolean(acc.busy),
          onActivate: () => {
            acc.tgFlow = '';
            draw?.();
          },
        },
      ],
    });
  }

  if (linkedCount <= 1) {
    y = pushWrappedText(items, {
      id: 'acc-unlink-hint',
      x: x0,
      y,
      width: innerW,
      text: 'чтобы отвязать единственный способ входа, сначала привяжи ещё один',
      color: PALETTE.dim,
      maxLines: 2,
    });
  }
  y++;

  // --- 3. Native Desktop Core Server ---
  const native = ctx.getNative?.();
  if (native?.getCoreOrigin && native?.setCoreOrigin) {
    const curOrigin = acc.currentCoreOrigin || normalizeOriginString(globalThis.location?.origin || '');
    items.push({
      id: 'acc-h-server',
      type: 'text',
      x: x0,
      y: y++,
      width: innerW,
      text: makeSectionHeading('сервер core', innerW),
      color: PALETTE.amber,
      marquee: false,
    });
    y = pushWrappedText(items, {
      id: 'acc-srv-cur',
      x: x0,
      y,
      width: innerW,
      text: `адрес: ${curOrigin || '—'}`,
      color: PALETTE.muted,
      maxLines: 2,
    });

    if (!acc.editingServer) {
      y = pushButtonFlow(items, {
        x0,
        innerW,
        y,
        buttons: [
          {
            id: 'acc-srv-edit',
            text: '[сменить сервер]',
            label: 'сменить адрес сервера core',
            disabled: Boolean(acc.busy),
            onActivate: () => {
              acc.editingServer = true;
              if (!acc.serverDirty) acc.serverInput = curOrigin;
              draw?.();
              setTimeout(() => frame?.focus?.('acc-srv-in'), 0);
            },
          },
        ],
      });
    } else {
      const switchCoreServer = async () => {
        if (acc.busy) return;
        const raw = String(acc.serverInput || '').trim();
        if (!raw) {
          setMsg('', 'введи адрес сервера core');
          draw?.();
          return;
        }
        acc.busy = true;
        setMsg();
        draw?.();
        try {
          const res = await native.setCoreOrigin(raw);
          const parsed = extractInviteFromInput(raw);
          const nextLoc = res?.targetPath || (parsed?.token ? `/app/#${parsed.token}` : '/app/');
          globalThis.location?.replace?.(nextLoc);
        } catch (err) {
          acc.busy = false;
          setMsg('', typeof err === 'string' ? err : err?.message || 'не удалось переключить сервер');
          draw?.();
        }
      };

      items.push({
        id: 'acc-srv-in',
        type: 'input',
        x: x0,
        y: y++,
        width: innerW,
        value: acc.serverInput ?? curOrigin,
        placeholder: 'https://core.example.com',
        label: 'адрес сервера core',
        maxLength: 260,
        onInput: (v) => {
          acc.serverInput = v;
          acc.serverDirty = true;
        },
        onSubmit: switchCoreServer,
      });
      y = pushButtonFlow(items, {
        x0,
        innerW,
        y,
        buttons: [
          {
            id: 'acc-srv-go',
            text: acc.busy ? '[переключение…]' : '[переключить]',
            label: 'переключить сервер core',
            positive: true,
            disabled: Boolean(acc.busy),
            onActivate: switchCoreServer,
          },
          {
            id: 'acc-srv-cancel',
            text: '[отмена]',
            label: 'отмена',
            disabled: Boolean(acc.busy),
            onActivate: () => {
              acc.editingServer = false;
              draw?.();
            },
          },
        ],
      });
    }
    y++;
  }

  // --- 4. Active Sessions ---
  items.push({
    id: 'acc-h-sessions',
    type: 'text',
    x: x0,
    y: y++,
    width: innerW,
    text: makeSectionHeading('активные сессии', innerW),
    color: PALETTE.amber,
    marquee: false,
  });

  const sessions = Array.isArray(acc.sessions) ? acc.sessions : [];
  if (!sessions.length) {
    items.push({
      id: 'acc-sess-empty',
      type: 'text',
      x: x0,
      y: y++,
      width: innerW,
      text: fitText('● эта сессия', innerW, true),
      color: PALETTE.green,
      marquee: false,
    });
  } else {
    for (let i = 0; i < sessions.length; i++) {
      const s = sessions[i];
      const isCur = Boolean(s.current);
      const label = toUiLower(s.label || s.scope || 'app').toLowerCase();
      const scope = String(s.scope || '').toLowerCase();
      const method = String(s.method || '').toLowerCase();
      const ipHint = String(s.ipHint || '').toLowerCase();
      const metaParts = [isCur ? '● эта сессия' : `○ ${label}`];
      if (isCur && label) metaParts.push(label);
      if (scope && !label.includes(scope)) metaParts.push(scope);
      if (method) metaParts.push(method);
      if (ipHint) metaParts.push(ipHint);
      const lineText = metaParts.join(' · ');

      const revokeTxt = '[завершить]';
      const revokeW = textWidth(revokeTxt);
      const inlineRevoke = !isCur && innerW >= revokeW + 22;
      const textMaxW = inlineRevoke ? Math.max(10, innerW - revokeW - 2) : innerW;

      items.push({
        id: `acc-sess-txt-${s.sessionId || i}`,
        type: 'text',
        x: x0,
        y,
        width: textMaxW,
        text: fitText(lineText, textMaxW, true),
        color: isCur ? PALETTE.green : PALETTE.muted,
        marquee: false,
      });

      if (!isCur) {
        const revokeOne = async () => {
          if (acc.busy || !api) return;
          acc.busy = true;
          setMsg();
          draw?.();
          try {
            const res = await api('/app/api/auth/sessions/revoke', {
              method: 'POST',
              body: JSON.stringify({ sessionId: s.sessionId }),
            });
            acc.busy = false;
            acc.sessions = Array.isArray(res?.sessions)
              ? res.sessions
              : acc.sessions.filter((it) => it.sessionId !== s.sessionId);
            draw?.();
          } catch (err) {
            acc.busy = false;
            setMsg('', err?.message || 'не удалось завершить сессию');
            draw?.();
          }
        };

        if (inlineRevoke) {
          items.push({
            id: `acc-sess-rev-${s.sessionId || i}`,
            type: 'button',
            x: x0 + innerW - revokeW,
            y,
            text: revokeTxt,
            label: `завершить сессию ${label}`,
            color: PALETTE.muted,
            disabled: Boolean(acc.busy),
            onActivate: revokeOne,
          });
          y++;
        } else {
          y++;
          items.push({
            id: `acc-sess-rev-${s.sessionId || i}`,
            type: 'button',
            x: x0 + 2,
            y: y++,
            text: fitBtn(revokeTxt, Math.max(6, innerW - 2)),
            label: `завершить сессию ${label}`,
            color: PALETTE.muted,
            disabled: Boolean(acc.busy),
            onActivate: revokeOne,
          });
        }
      } else {
        y++;
      }
    }
  }

  y++;
  const revokeOthers = async () => {
    if (acc.busy || !api) return;
    acc.busy = true;
    setMsg();
    draw?.();
    try {
      const res = await api('/app/api/auth/sessions/revoke', {
        method: 'POST',
        body: JSON.stringify({ all: true, keepCurrent: true }),
      });
      acc.busy = false;
      if (Array.isArray(res?.sessions)) acc.sessions = res.sessions;
      setMsg('сессии на других устройствах завершены');
      draw?.();
    } catch (err) {
      acc.busy = false;
      setMsg('', err?.message || 'не удалось завершить остальные сессии');
      draw?.();
    }
  };

  y = pushButtonFlow(items, {
    x0,
    innerW,
    y,
    buttons: [
      {
        id: 'acc-sess-revoke-others',
        text: '[выйти на других устройствах]',
        label: 'выйти на других устройствах',
        disabled: Boolean(acc.busy),
        onActivate: revokeOthers,
      },
      {
        id: 'acc-logout',
        text: '[выйти из аккаунта]',
        label: 'выйти из аккаунта',
        disabled: Boolean(acc.busy),
        onActivate: () => {
          dismiss?.();
          ctx.logout?.();
        },
      },
    ],
  });

  return { items, contentRows: y + 1 };
}
