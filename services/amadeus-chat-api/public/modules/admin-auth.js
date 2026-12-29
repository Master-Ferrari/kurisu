import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { renderQrMonoLines } from './qr-mono.js';

export const INVITE_TTL_OPTIONS = [
  { hours: 1, label: '1ч' },
  { hours: 24, label: '24ч' },
  { hours: 168, label: '7д' },
];

export const EMAIL_MODE_OPTIONS = [
  { value: 'disabled', label: 'выкл' },
  { value: 'smtp', label: 'smtp' },
  { value: 'http', label: 'http api' },
];

export function createAdminAuthState() {
  return {
    authConfig: null,
    coreBotUsername: '',
    loginMode: 'totp', // 'totp' | 'tg' | 'email' | 'token'
    loginModeTouched: false,
    loginRecovery: false,
    loginStep: 'target', // 'target' | 'code'
    loginTarget: '',
    loginDisplay: '',
    loginChallengeId: '',
    loginCode: '',
    loginToken: '',
    loginBusy: false,
    loginError: '',
    loginInfo: '',
    loginCanRequestAccess: false,
    loginAccessSent: false,
    invites: [],
    inviteOrigins: [],
    inviteLanEnabled: false,
    preferredInviteOrigin: '',
  };
}

function cleanBotHandle(raw) {
  return String(raw || '').trim().replace(/^@+/, '');
}

export function resolveHeaderBotUsername(state) {
  const tgCfg = state?.authConfig?.methods?.telegram;
  if (tgCfg) {
    if (!tgCfg.enabled) return '';
    return cleanBotHandle(tgCfg.botUsername || state?.coreBotUsername || '');
  }
  const explicit = cleanBotHandle(state?.coreBotUsername || '');
  if (explicit) return explicit;
  const isCoreOnly =
    typeof document !== 'undefined' && Boolean(document?.querySelector?.('meta[name="core-only"]'));
  return isCoreOnly ? '' : 'KurisuMakise17Bot';
}

export function getAvailableAdminLoginModes(authConfig) {
  const methods = authConfig?.methods;
  const totpOn = methods ? methods.totp?.enabled !== false : true;
  const tgOn = methods ? Boolean(methods.telegram?.enabled) : false;
  const emailOn = methods ? Boolean(methods.email?.enabled) : false;
  const list = [];
  if (totpOn) list.push({ id: 'totp', label: '2fa' });
  if (tgOn) list.push({ id: 'tg', label: 'тг' });
  if (emailOn) list.push({ id: 'email', label: 'почта' });
  list.push({ id: 'token', label: 'токен' });
  return list;
}

export async function loadAdminAuthConfig({ state, api, draw }) {
  try {
    const cfg = await api('/admin/auth/config');
    if (!cfg || typeof cfg !== 'object') return null;
    state.authConfig = cfg;
    const bot = cleanBotHandle(cfg?.methods?.telegram?.botUsername);
    if (bot) state.coreBotUsername = bot;
    else if (cfg?.methods?.telegram && !cfg.methods.telegram.enabled) state.coreBotUsername = '';

    const tgOn = Boolean(cfg?.methods?.telegram?.enabled);
    const emailOn = Boolean(cfg?.methods?.email?.enabled);
    if (!state.loginModeTouched) {
      state.loginMode = tgOn ? 'tg' : 'totp';
    } else if (state.loginMode === 'tg' && !tgOn) {
      state.loginMode = 'totp';
      state.loginStep = 'target';
    } else if (state.loginMode === 'email' && !emailOn) {
      state.loginMode = tgOn ? 'tg' : 'totp';
      state.loginStep = 'target';
    }
    draw?.();
    return cfg;
  } catch {
    return null;
  }
}

export function focusAdminLoginPrimary(state, frame) {
  if (!frame?.focus) return;
  if (state.loginMode === 'token') {
    frame.focus('lg-token');
    return;
  }
  if (state.loginMode === 'totp') {
    frame.focus(state.loginTarget?.trim() ? 'lg-totp-code' : 'lg-handle');
    return;
  }
  frame.focus(state.loginStep === 'code' ? 'lg-code' : 'lg-target');
}

export function formatUserAuthMethods(user, maxWidth = 48) {
  const am = user?.authMethods || null;
  const fullParts = [];
  const shortParts = [];
  if (am?.totp?.linked) {
    fullParts.push('2fa');
    shortParts.push('2fa');
  }
  if (am?.email?.linked) {
    const masked = String(am.email.masked || '').trim();
    fullParts.push(masked ? `почта (${masked})` : 'почта');
    shortParts.push('почта');
  }
  if (am?.telegram?.linked) {
    const tgUser = String(am.telegram.username || '').trim();
    const userHandle = user?.handle ? `@${String(user.handle).replace(/^@+/, '')}` : '';
    const showTgHandle = tgUser && tgUser.toLowerCase() !== userHandle.toLowerCase();
    fullParts.push(showTgHandle ? `тг (${tgUser})` : 'тг');
    shortParts.push('тг');
  }
  if (!fullParts.length) {
    if (!am && /^\d{5,15}$/.test(String(user?.id || ''))) {
      return fitText('тг', Math.max(4, maxWidth), true);
    }
    return fitText('не привязаны', Math.max(4, maxWidth), true);
  }
  const fullStr = fullParts.join(' · ');
  if (textWidth(fullStr) <= maxWidth) return fullStr;
  const shortStr = shortParts.join(' · ');
  return fitText(shortStr, Math.max(4, maxWidth), true);
}

function layoutInlineButtons(buttons, maxW, gap = 1) {
  const lines = [];
  let current = [];
  let cx = 0;
  for (const btn of buttons) {
    const bw = textWidth(btn.text);
    if (current.length > 0 && cx + bw > maxW) {
      lines.push(current);
      current = [];
      cx = 0;
    }
    current.push({ ...btn, relX: cx });
    cx += bw + gap;
  }
  if (current.length > 0) lines.push(current);
  return lines;
}

export function buildAdminLoginItems({
  state,
  PALETTE,
  frame,
  api,
  draw,
  loadUsers,
  showNotice,
  buildHeaderBar,
  buildFooterBar,
}) {
  const cols = state.cols;
  const rows = state.rows;
  const items = [];
  buildHeaderBar(items);

  const modes = getAvailableAdminLoginModes(state.authConfig);
  const validModeIds = new Set(modes.map((m) => m.id));
  const mode = validModeIds.has(state.loginMode) ? state.loginMode : (modes[0]?.id || 'totp');
  if (state.loginMode !== mode) state.loginMode = mode;

  const w = Math.min(cols - 2, 58);
  const padX = w < 36 ? 2 : 3;
  const innerW = Math.max(18, w - padX * 2);
  const step = (mode === 'tg' || mode === 'email') ? (state.loginStep || 'target') : 'target';

  const clearTransient = () => {
    state.loginError = '';
    state.loginInfo = '';
    state.loginCanRequestAccess = false;
    state.loginAccessSent = false;
  };

  const switchMode = (nextMode) => {
    if (state.loginBusy || state.loginMode === nextMode) return;
    state.loginMode = nextMode;
    state.loginModeTouched = true;
    state.loginStep = 'target';
    state.loginRecovery = false;
    state.loginCode = '';
    state.loginChallengeId = '';
    clearTransient();
    draw();
    setTimeout(() => focusAdminLoginPrimary(state, frame), 0);
  };

  const submitTotpOrRecovery = async () => {
    if (state.loginBusy) return;
    const handle = String(state.loginTarget || '').trim();
    const code = String(state.loginCode || '').trim();
    if (!handle) {
      state.loginError = 'введи ник';
      draw();
      setTimeout(() => frame?.focus?.('lg-handle'), 0);
      return;
    }
    if (!code) {
      state.loginError = state.loginRecovery ? 'введи резервный код' : 'введи 6-значный код 2fa';
      draw();
      setTimeout(() => frame?.focus?.('lg-totp-code'), 0);
      return;
    }
    state.loginBusy = true;
    clearTransient();
    draw();
    try {
      const endpoint = state.loginRecovery ? '/admin/auth/login-recovery' : '/admin/auth/login-totp';
      const res = await api(endpoint, {
        method: 'POST',
        body: JSON.stringify({ handle, code }),
      });
      state.loginCode = '';
      state.loginRecovery = false;
      state.loginBusy = false;
      await loadUsers();
      if (res?.remainingRecoveryCodes !== undefined) {
        showNotice?.(`вход выполнен · осталось резервных кодов: ${res.remainingRecoveryCodes}`, 5000);
      }
    } catch (err) {
      state.loginBusy = false;
      state.loginError = err?.message || (state.loginRecovery ? 'неверный резервный код' : 'неверный ник или код 2fa');
      draw();
      setTimeout(() => frame?.focus?.('lg-totp-code'), 0);
    }
  };

  const requestEmailCode = async () => {
    if (state.loginBusy) return;
    const target = String(state.loginTarget || '').trim();
    if (!target) {
      state.loginError = 'введи почту или ник';
      state.loginCanRequestAccess = false;
      state.loginInfo = '';
      draw();
      setTimeout(() => frame?.focus?.('lg-target'), 0);
      return;
    }
    state.loginBusy = true;
    clearTransient();
    draw();
    try {
      const res = await api('/admin/auth/email/request-code', {
        method: 'POST',
        body: JSON.stringify({ target }),
      });
      state.loginChallengeId = res.challengeId || '';
      state.loginDisplay = res.maskedEmail || target;
      state.loginStep = 'code';
      state.loginCode = '';
      state.loginInfo = res.message ? String(res.message) : '';
      state.loginBusy = false;
      draw();
      setTimeout(() => frame?.focus?.('lg-code'), 0);
    } catch (err) {
      state.loginBusy = false;
      state.loginError = err?.message || 'не удалось отправить код на почту';
      state.loginCanRequestAccess = Boolean(err?.data?.canRequestAccess);
      draw();
      setTimeout(() => frame?.focus?.('lg-target'), 0);
    }
  };

  const verifyEmailCode = async () => {
    if (state.loginBusy) return;
    const code = String(state.loginCode || '').trim();
    if (!code) {
      state.loginError = 'введи код из письма';
      draw();
      setTimeout(() => frame?.focus?.('lg-code'), 0);
      return;
    }
    state.loginBusy = true;
    state.loginError = '';
    state.loginInfo = '';
    draw();
    try {
      await api('/admin/auth/email/verify-code', {
        method: 'POST',
        body: JSON.stringify({
          challengeId: state.loginChallengeId,
          code,
        }),
      });
      state.loginCode = '';
      state.loginChallengeId = '';
      state.loginStep = 'target';
      state.loginBusy = false;
      await loadUsers();
    } catch (err) {
      state.loginBusy = false;
      state.loginError = err?.message || 'неверный код из письма';
      draw();
      setTimeout(() => frame?.focus?.('lg-code'), 0);
    }
  };

  const requestTgCode = async () => {
    if (state.loginBusy) return;
    const target = String(state.loginTarget || '').trim();
    if (!target) {
      state.loginError = 'введи ник или @username в тг';
      state.loginCanRequestAccess = false;
      state.loginInfo = '';
      draw();
      setTimeout(() => frame?.focus?.('lg-target'), 0);
      return;
    }
    state.loginBusy = true;
    clearTransient();
    draw();
    try {
      const res = await api('/admin/auth/request-code', {
        method: 'POST',
        body: JSON.stringify({ target }),
      });
      state.loginStep = 'code';
      state.loginDisplay = res.display || target;
      state.loginCode = '';
      state.loginInfo = res.message ? String(res.message) : '';
      state.loginBusy = false;
      draw();
      setTimeout(() => frame?.focus?.('lg-code'), 0);
    } catch (err) {
      state.loginBusy = false;
      state.loginError = err?.message || 'ошибка проверки ника';
      state.loginCanRequestAccess = Boolean(err?.data?.canRequestAccess);
      draw();
      setTimeout(() => frame?.focus?.('lg-target'), 0);
    }
  };

  const verifyTgCode = async () => {
    if (state.loginBusy) return;
    const target = String(state.loginTarget || '').trim();
    const code = String(state.loginCode || '').trim();
    if (!code) {
      state.loginError = 'введи код из тг';
      draw();
      setTimeout(() => frame?.focus?.('lg-code'), 0);
      return;
    }
    state.loginBusy = true;
    state.loginError = '';
    state.loginInfo = '';
    draw();
    try {
      await api('/admin/auth/verify-code', {
        method: 'POST',
        body: JSON.stringify({ target, code }),
      });
      state.loginCode = '';
      state.loginStep = 'target';
      state.loginBusy = false;
      await loadUsers();
    } catch (err) {
      state.loginBusy = false;
      state.loginError = err?.message || 'неверный код';
      draw();
      setTimeout(() => frame?.focus?.('lg-code'), 0);
    }
  };

  const requestAdminAccess = async () => {
    if (state.loginBusy) return;
    const target = String(state.loginTarget || '').trim();
    if (!target) {
      state.loginError = 'введи ник или @username';
      draw();
      setTimeout(() => frame?.focus?.('lg-target'), 0);
      return;
    }
    state.loginBusy = true;
    state.loginError = '';
    draw();
    try {
      const res = await api('/admin/auth/request-access', {
        method: 'POST',
        body: JSON.stringify({ target }),
      });
      state.loginBusy = false;
      if (res.alreadyAllowed) {
        state.loginCanRequestAccess = false;
        state.loginInfo = res.message || 'права уже есть — войди выбранным способом';
      } else {
        state.loginAccessSent = true;
        state.loginCanRequestAccess = false;
        state.loginInfo = res.message || 'запрос доступа отправлен администраторам core';
      }
      draw();
    } catch (err) {
      state.loginBusy = false;
      state.loginError = err?.message || 'не удалось отправить запрос доступа';
      draw();
    }
  };

  const loginByToken = async () => {
    if (state.loginBusy) return;
    const token = String(state.loginToken || '').trim();
    if (!token) {
      state.loginError = 'введи токен администратора';
      draw();
      setTimeout(() => frame?.focus?.('lg-token'), 0);
      return;
    }
    state.loginBusy = true;
    clearTransient();
    draw();
    try {
      await api('/admin/auth/login-token', {
        method: 'POST',
        body: JSON.stringify({ token }),
      });
      state.loginToken = '';
      state.loginBusy = false;
      await loadUsers();
    } catch (err) {
      state.loginBusy = false;
      state.loginError = err?.message || 'неверный токен';
      draw();
      setTimeout(() => frame?.focus?.('lg-token'), 0);
    }
  };

  // Pre-calculate mode tabs layout & body rows so box height is exact
  const modeBtns = modes.map((m) => ({
    id: `lg-tab-${m.id}`,
    text: `[${m.label}]`,
    color: m.id === mode ? PALETTE.positive : PALETTE.muted,
    label: `способ входа · ${m.label}`,
    onActivate: () => switchMode(m.id),
  }));
  const modeTabLines = layoutInlineButtons(modeBtns, innerW, 1);

  const canAskAccess =
    state.authConfig?.canRequestAccess !== false &&
    !state.loginAccessSent &&
    step === 'target' &&
    (mode === 'tg' || state.loginCanRequestAccess);

  let actionBtns = [];
  if (mode === 'totp') {
    actionBtns = [
      {
        id: 'lg-totp-ok',
        text: state.loginBusy ? '[проверка…]' : '[войти]',
        color: PALETTE.positive,
        disabled: state.loginBusy,
        label: 'войти',
        onActivate: submitTotpOrRecovery,
      },
      {
        id: 'lg-totp-rec',
        text: state.loginRecovery ? '[код 2fa]' : (innerW < 28 ? '[резерв]' : '[резервный код]'),
        color: PALETTE.muted,
        disabled: state.loginBusy,
        label: state.loginRecovery ? 'ввести 6-значный код 2fa' : 'использовать резервный код',
        onActivate: () => {
          state.loginRecovery = !state.loginRecovery;
          state.loginCode = '';
          state.loginError = '';
          draw();
          setTimeout(() => frame?.focus?.('lg-totp-code'), 0);
        },
      },
    ];
  } else if (mode === 'token') {
    actionBtns = [
      {
        id: 'lg-tok-ok',
        text: state.loginBusy ? '[проверка…]' : '[войти]',
        color: PALETTE.positive,
        disabled: state.loginBusy,
        label: 'войти по токену',
        onActivate: loginByToken,
      },
    ];
  } else if (step === 'target') {
    const submitTarget = mode === 'email' ? requestEmailCode : requestTgCode;
    actionBtns = [
      {
        id: 'lg-req-code',
        text: state.loginBusy ? '[отправка…]' : (innerW < 26 ? '[код]' : '[получить код]'),
        color: PALETTE.positive,
        disabled: state.loginBusy,
        label: 'получить одноразовый код',
        onActivate: submitTarget,
      },
      ...(canAskAccess
        ? [
            {
              id: 'lg-ask-access',
              text: innerW < 26 ? '[запрос]' : '[запросить доступ]',
              color: PALETTE.muted,
              disabled: state.loginBusy,
              label: 'отправить запрос доступа администраторам',
              onActivate: requestAdminAccess,
            },
          ]
        : []),
    ];
  } else {
    const verifyFn = mode === 'email' ? verifyEmailCode : verifyTgCode;
    actionBtns = [
      {
        id: 'lg-verify',
        text: state.loginBusy ? '[проверка…]' : '[войти]',
        color: PALETTE.positive,
        disabled: state.loginBusy,
        label: 'подтвердить код и войти',
        onActivate: verifyFn,
      },
      {
        id: 'lg-back',
        text: '[назад]',
        color: PALETTE.muted,
        disabled: state.loginBusy,
        label: 'изменить адрес или ник',
        onActivate: () => {
          state.loginStep = 'target';
          state.loginCode = '';
          state.loginError = '';
          state.loginInfo = '';
          draw();
          setTimeout(() => frame?.focus?.('lg-target'), 0);
        },
      },
    ];
  }
  const actionLines = layoutInlineButtons(actionBtns, innerW, 2);

  const errLines = state.loginError ? wrapWords('✗ ' + state.loginError, innerW).slice(0, 3) : [];
  const infoLines = state.loginInfo ? wrapWords('✦ ' + state.loginInfo, innerW).slice(0, 4) : [];
  const bootstrapLines =
    state.authConfig?.needsBootstrap && !errLines.length && !infoLines.length
      ? wrapWords('на core пока нет администраторов · открой ссылку первичной настройки', innerW).slice(0, 2)
      : [];

  // Calculate vertical positions inside box
  // top border (1) + blank (1) + modeTabLines + divider (1) + blank (1) + fields + blank (1) + actionLines + messages + bottom padding (2)
  const fieldsRows = mode === 'totp' ? 5 : 3;
  let extraMsgRows = 0;
  if (errLines.length) extraMsgRows += 1 + errLines.length;
  if (infoLines.length) extraMsgRows += 1 + infoLines.length;
  if (bootstrapLines.length) extraMsgRows += 1 + bootstrapLines.length;

  const divRel = 1 + modeTabLines.length + 1;
  const h = Math.min(rows - 2, divRel + 1 + fieldsRows + 1 + actionLines.length + extraMsgRows + 2);
  const x = Math.floor((cols - w) / 2);
  const y = Math.max(1, Math.floor((rows - h) / 2));
  const ix = x + padX;

  const title =
    mode === 'totp'
      ? (state.loginRecovery ? 'вход · резервный код' : 'вход · 2fa')
      : mode === 'email'
        ? (step === 'code' ? 'вход · код из письма' : 'вход · почта')
        : mode === 'tg'
          ? (step === 'code' ? 'вход · код из тг' : 'вход · тг')
          : 'вход · токен';

  items.push({
    id: 'lg-box',
    type: 'box',
    x,
    y,
    width: w,
    height: h,
    title: fitText(title, Math.max(8, w - 6), true),
    color: PALETTE.muted,
    dividers: [divRel],
  });

  // Render mode switcher tabs
  let curY = y + 1;
  if (h >= divRel + 8) {
    // Standard 1-row top breathing room if screen has vertical space
  }
  modeTabLines.forEach((lineBtns, lineIdx) => {
    const rowY = y + 1 + lineIdx;
    for (const b of lineBtns) {
      items.push({
        id: b.id,
        type: 'button',
        x: ix + b.relX,
        y: rowY,
        text: b.text,
        color: b.color,
        disabled: state.loginBusy,
        label: b.label,
        onActivate: b.onActivate,
      });
    }
  });

  curY = y + divRel + 1;

  if (mode === 'totp') {
    items.push(
      { id: 'lg-h-lbl', type: 'text', x: ix, y: curY, width: innerW, text: 'ник', color: PALETTE.muted },
      {
        id: 'lg-handle',
        type: 'input',
        x: ix,
        y: curY + 1,
        width: innerW,
        value: state.loginTarget,
        placeholder: 'kurisu',
        label: 'ник',
        maxLength: 64,
        onInput: (v) => {
          state.loginTarget = v;
          if (state.loginError || state.loginInfo) {
            state.loginError = '';
            state.loginInfo = '';
            draw();
          }
        },
        onSubmit: () => {
          if (!String(state.loginCode || '').trim()) {
            frame?.focus?.('lg-totp-code');
          } else {
            void submitTotpOrRecovery();
          }
        },
      },
      {
        id: 'lg-c-lbl',
        type: 'text',
        x: ix,
        y: curY + 3,
        width: innerW,
        text: state.loginRecovery ? 'резервный код' : 'код 2fa (6 цифр)',
        color: PALETTE.muted,
      },
      {
        id: 'lg-totp-code',
        type: 'input',
        x: ix,
        y: curY + 4,
        width: innerW,
        value: state.loginCode,
        placeholder: state.loginRecovery ? 'xxxx-xxxx' : '123456',
        label: state.loginRecovery ? 'резервный код' : '6-значный код 2fa',
        maxLength: 32,
        onInput: (v) => {
          state.loginCode = v;
          if (state.loginError) {
            state.loginError = '';
            draw();
          }
        },
        onSubmit: () => {
          void submitTotpOrRecovery();
        },
      }
    );
    curY += 6;
  } else if (mode === 'token') {
    items.push(
      { id: 'lg-lbl', type: 'text', x: ix, y: curY, width: innerW, text: 'токен администратора', color: PALETTE.muted },
      {
        id: 'lg-token',
        type: 'input',
        inputType: 'password',
        x: ix,
        y: curY + 1,
        width: innerW,
        value: state.loginToken,
        placeholder: 'ka_...',
        label: 'токен администратора',
        maxLength: 128,
        onInput: (v) => {
          state.loginToken = v;
          if (state.loginError) {
            state.loginError = '';
            draw();
          }
        },
        onSubmit: () => {
          void loginByToken();
        },
      }
    );
    curY += 3;
  } else if (step === 'target') {
    const isEmail = mode === 'email';
    const lblText = isEmail ? 'почта или ник' : 'ник или @username в тг';
    const phText = isEmail ? 'mail@example.com или ник' : 'ник или @username';
    const submitTarget = isEmail ? requestEmailCode : requestTgCode;
    items.push(
      { id: 'lg-lbl', type: 'text', x: ix, y: curY, width: innerW, text: fitText(lblText, innerW, true), color: PALETTE.muted },
      {
        id: 'lg-target',
        type: 'input',
        x: ix,
        y: curY + 1,
        width: innerW,
        value: state.loginTarget,
        placeholder: fitText(phText, innerW, true),
        label: lblText,
        maxLength: 120,
        onInput: (v) => {
          state.loginTarget = v;
          if (state.loginError || state.loginCanRequestAccess || state.loginInfo || state.loginAccessSent) {
            clearTransient();
            draw();
          }
        },
        onSubmit: () => {
          void submitTarget();
        },
      }
    );
    curY += 3;
  } else {
    const isEmail = mode === 'email';
    const subPrefix = isEmail ? 'письмо · ' : 'код в лс · ';
    const verifyFn = isEmail ? verifyEmailCode : verifyTgCode;
    items.push(
      {
        id: 'lg-sub',
        type: 'text',
        x: ix,
        y: curY,
        width: innerW,
        text: fitText(subPrefix + (state.loginDisplay || state.loginTarget), innerW, true),
        color: PALETTE.muted,
      },
      {
        id: 'lg-code',
        type: 'input',
        x: ix,
        y: curY + 1,
        width: innerW,
        value: state.loginCode,
        placeholder: '123456',
        label: isEmail ? 'код из письма' : 'код из telegram',
        maxLength: 16,
        onInput: (v) => {
          state.loginCode = v;
          if (state.loginError) {
            state.loginError = '';
            draw();
          }
        },
        onSubmit: () => {
          void verifyFn();
        },
      }
    );
    curY += 3;
  }

  // Action buttons
  actionLines.forEach((lineBtns) => {
    for (const b of lineBtns) {
      items.push({
        id: b.id,
        type: 'button',
        x: ix + b.relX,
        y: curY,
        text: b.text,
        color: b.color,
        disabled: b.disabled,
        label: b.label,
        onActivate: b.onActivate,
      });
    }
    curY++;
  });

  const maxBottomY = y + h - 2;
  if (errLines.length && curY < maxBottomY) {
    curY++;
    errLines.forEach((line, i) => {
      if (curY <= maxBottomY) {
        items.push({
          id: `lg-err-${i}`,
          type: 'text',
          x: ix,
          y: curY++,
          width: innerW,
          text: line,
          color: PALETTE.negative,
        });
      }
    });
  }
  if (infoLines.length && curY < maxBottomY) {
    curY++;
    infoLines.forEach((line, i) => {
      if (curY <= maxBottomY) {
        items.push({
          id: `lg-info-${i}`,
          type: 'text',
          x: ix,
          y: curY++,
          width: innerW,
          text: line,
          color: PALETTE.green,
        });
      }
    });
  }
  if (bootstrapLines.length && curY < maxBottomY) {
    curY++;
    bootstrapLines.forEach((line, i) => {
      if (curY <= maxBottomY) {
        items.push({
          id: `lg-boot-${i}`,
          type: 'text',
          x: ix,
          y: curY++,
          width: innerW,
          text: line,
          color: PALETTE.muted,
        });
      }
    });
  }

  buildFooterBar(items, false);
  return items;
}

// --- Invites Modal & Actions ---

function defaultInviteCustomOrigin(availableOrigins, lanEnabled) {
  if (typeof location !== 'undefined' && location.origin) {
    if (location.protocol === 'https:') return location.origin;
    if (location.protocol === 'http:' && lanEnabled) return location.origin;
  }
  if (availableOrigins.length > 0) return availableOrigins[0];
  return '';
}

export async function refreshAdminInvitesModal(m, { state, api, draw }) {
  if (!m || m.kind !== 'invites') return;
  m.loading = true;
  draw();
  try {
    const res = await api('/admin/api/invites', {
      method: 'POST',
      body: JSON.stringify({ action: 'list' }),
    });
    if (state.modal !== m) return;
    if (Array.isArray(res.invites)) {
      m.invites = res.invites;
      state.invites = res.invites;
    }
    if (Array.isArray(res.availableOrigins)) {
      m.availableOrigins = res.availableOrigins;
      state.inviteOrigins = res.availableOrigins;
    }
    if (res.lanEnabled !== undefined) {
      m.lanEnabled = Boolean(res.lanEnabled);
      state.inviteLanEnabled = Boolean(res.lanEnabled);
    }
    if (
      m.selectedOrigin &&
      m.selectedOrigin !== '__custom__' &&
      !m.availableOrigins.includes(m.selectedOrigin)
    ) {
      m.selectedOrigin = m.availableOrigins[0] || '__custom__';
    }
    if (!m.selectedOrigin) {
      m.selectedOrigin = m.availableOrigins[0] || '__custom__';
    }
    m.error = '';
  } catch (err) {
    if (state.modal === m) {
      m.error = err?.message || 'не удалось загрузить приглашения';
    }
  } finally {
    if (state.modal === m) {
      m.loading = false;
      draw();
    }
  }
}

export function openAdminInvitesModal({ state, api, draw, createdInvite = null }) {
  const origins = Array.isArray(state.inviteOrigins) ? [...state.inviteOrigins] : [];
  const lanEnabled = Boolean(state.inviteLanEnabled);
  const pref = state.preferredInviteOrigin || '';
  let selectedOrigin = origins[0] || '__custom__';
  let customOrigin = defaultInviteCustomOrigin(origins, lanEnabled);
  if (pref) {
    if (origins.includes(pref)) {
      selectedOrigin = pref;
    } else {
      selectedOrigin = '__custom__';
      customOrigin = pref;
    }
  }
  const m = {
    kind: 'invites',
    loading: false,
    busy: '',
    error: '',
    invites: Array.isArray(state.invites) ? [...state.invites] : [],
    availableOrigins: origins,
    lanEnabled,
    selectedOrigin,
    customOrigin,
    admin: false,
    exec: Boolean(state.coreDefaults?.exec),
    ttlHours: 24,
    note: '',
    created: createdInvite,
    showQr: true,
    confirmRevokeId: '',
  };
  state.modal = m;
  draw();
  void refreshAdminInvitesModal(m, { state, api, draw });
}

export function invitesModal(
  m,
  {
    state,
    PALETTE,
    frame,
    api,
    draw,
    showNotice,
    copyTextToClipboard,
    formatDateTime,
    modalCloseBtn,
    rightActions,
    action,
    caption,
  }
) {
  const close = () => {
    state.modal = null;
    draw();
  };

  const w = Math.max(30, Math.min(state.cols >= 44 ? state.cols - 2 : state.cols, 68));
  const h = Math.max(16, Math.min(state.rows - 2, 28));
  const x = Math.floor((state.cols - w) / 2);
  const y = Math.floor((state.rows - h) / 2);
  const lx = 2;
  const inner = Math.max(18, w - 6);
  const scrollY = 2;
  const scrollH = Math.max(4, h - 3);
  const busy = Boolean(m.busy);

  const availableOrigins = Array.isArray(m.availableOrigins) ? m.availableOrigins : [];
  const lanEnabled = Boolean(m.lanEnabled);
  const selectedOrigin =
    m.selectedOrigin === '__custom__' || availableOrigins.includes(m.selectedOrigin)
      ? m.selectedOrigin
      : (availableOrigins[0] || '__custom__');
  const isCustomOrigin = selectedOrigin === '__custom__';

  const activeInvites = (Array.isArray(m.invites) ? m.invites : []).filter(
    (inv) => inv && inv.status === 'active'
  );
  const titleText = activeInvites.length ? `приглашения · ${activeInvites.length}` : 'приглашения';
  const refText = '[↻]';
  const refX = Math.max(3, w - 5 - 1 - textWidth(refText));

  const items = [
    {
      id: 'inv-box',
      type: 'box',
      x: 0,
      y: 0,
      width: w,
      height: h,
      title: fitText(titleText, Math.max(8, refX - 4), true),
      color: PALETTE.muted,
    },
    action('inv-refresh', refX, 0, refText, () => refreshAdminInvitesModal(m, { state, api, draw }), {
      bg: PALETTE.background,
      label: 'обновить список приглашений',
      disabled: busy || m.loading,
    }),
    modalCloseBtn('inv-close', w),
  ];

  const rows = [];
  let r = 0;

  const pushText = (id, text, color = PALETTE.muted, width = inner) => {
    const lines = wrapWords(String(text || ''), Math.max(4, width));
    lines.forEach((line, idx) => {
      rows.push({
        id: lines.length === 1 ? id : `${id}-${idx}`,
        type: 'text',
        x: lx,
        y: r++,
        width: Math.max(4, width),
        text: line,
        color,
      });
    });
  };

  const pushDivider = (id) => {
    rows.push({
      id,
      type: 'text',
      x: lx,
      y: r++,
      width: inner,
      text: '─'.repeat(inner),
      color: PALETTE.line,
      alpha: 0.75,
    });
  };

  const pushButtonWrap = (buttons, gap = 2) => {
    let cx = lx;
    let placed = false;
    for (const btn of buttons) {
      const bw = textWidth(btn.text);
      if (placed && cx + bw > lx + inner) {
        r++;
        cx = lx;
      }
      rows.push(
        action(btn.id, cx, r, btn.text, btn.onActivate, {
          label: btn.label,
          disabled: btn.disabled,
          color: btn.color ?? PALETTE.muted,
        })
      );
      cx += bw + gap;
      placed = true;
    }
    if (placed) r++;
  };

  const scrollTopToZero = () => {
    setTimeout(() => {
      const ov = frame?.getNode?.('modal-overlay')?.view;
      const sc = ov?.getNode?.('inv-scroll');
      if (sc?.el) {
        sc.el.scrollTop = 0;
        sc.view?.paintCanvas?.();
        ov?.updateScrollbar?.(sc);
      }
    }, 0);
  };

  const issueInvite = async () => {
    if (busy) return;
    const rawOrigin = isCustomOrigin ? String(m.customOrigin || '').trim() : selectedOrigin;
    if (isCustomOrigin && !rawOrigin && availableOrigins.length === 0) {
      m.error = 'укажи адрес core для ссылки-приглашения';
      draw();
      return;
    }
    m.busy = 'issue';
    m.error = '';
    draw();
    try {
      const res = await api('/admin/api/invites', {
        method: 'POST',
        body: JSON.stringify({
          action: 'issue',
          ...(rawOrigin ? { origin: rawOrigin } : {}),
          ttlHours: Number(m.ttlHours) || 24,
          preset: {
            admin: Boolean(m.admin),
            exec: Boolean(m.exec),
            note: String(m.note || '').trim(),
          },
        }),
      });
      if (state.modal !== m) return;
      if (rawOrigin) state.preferredInviteOrigin = res.origin || rawOrigin;
      if (Array.isArray(res.invites)) {
        m.invites = res.invites;
        state.invites = res.invites;
      }
      if (Array.isArray(res.availableOrigins)) {
        m.availableOrigins = res.availableOrigins;
        state.inviteOrigins = res.availableOrigins;
      }
      if (res.lanEnabled !== undefined) {
        m.lanEnabled = Boolean(res.lanEnabled);
        state.inviteLanEnabled = Boolean(res.lanEnabled);
      }
      m.created = {
        inviteId: res.inviteId || '',
        invitation: res.invitation || '',
        expiresAt: res.expiresAt || 0,
        origin: res.origin || '',
      };
      m.showQr = true;
      m.note = '';
      m.confirmRevokeId = '';
      m.busy = '';
      const copied = res.invitation ? await copyTextToClipboard(res.invitation) : false;
      showNotice(copied ? 'приглашение создано и скопировано' : 'приглашение создано');
      scrollTopToZero();
    } catch (err) {
      if (state.modal !== m) return;
      m.busy = '';
      m.error = err?.message || 'не удалось создать приглашение';
      draw();
    }
  };

  const revokeInvite = async (inviteId) => {
    if (busy || !inviteId) return;
    m.busy = 'revoke:' + inviteId;
    m.error = '';
    draw();
    try {
      const res = await api('/admin/api/invites', {
        method: 'POST',
        body: JSON.stringify({ action: 'revoke', inviteId }),
      });
      if (state.modal !== m) return;
      if (Array.isArray(res.invites)) {
        m.invites = res.invites;
        state.invites = res.invites;
      }
      if (m.created?.inviteId === inviteId) {
        m.created = null;
      }
      m.confirmRevokeId = '';
      m.busy = '';
      showNotice('приглашение отозвано');
    } catch (err) {
      if (state.modal !== m) return;
      m.busy = '';
      m.error = err?.message || 'не удалось отозвать приглашение';
      draw();
    }
  };

  // 1. Created invite link + monochrome QR section (if present)
  if (m.created?.invitation) {
    const expLabel = m.created.expiresAt ? ` · до ${formatDateTime(m.created.expiresAt)}` : '';
    pushText('inv-cr-hdr', `готовое приглашение${expLabel}`, PALETTE.positive);
    const linkChunks = String(m.created.invitation).match(new RegExp(`.{1,${Math.max(8, inner)}}`, 'g')) || [];
    linkChunks.forEach((chunk, idx) => {
      rows.push({
        id: `inv-cr-link-${idx}`,
        type: 'text',
        x: lx,
        y: r++,
        width: inner,
        text: chunk,
        color: PALETTE.foreground,
      });
    });
    r++;
    let qrLines = [];
    let qrErr = '';
    if (m.showQr) {
      try {
        qrLines = renderQrMonoLines(m.created.invitation, { quiet: 1, quietZone: 1 });
      } catch (err) {
        qrErr = err?.message || 'ссылка слишком длинная для qr';
      }
    }
    pushButtonWrap(
      [
        {
          id: 'inv-cr-copy',
          text: '[копировать ссылку]',
          color: PALETTE.positive,
          label: 'скопировать ссылку приглашения',
          onActivate: async () => {
            const ok = await copyTextToClipboard(m.created.invitation);
            showNotice(ok ? 'ссылка скопирована' : 'не удалось скопировать ссылку');
          },
        },
        {
          id: 'inv-cr-qr-toggle',
          text: m.showQr ? '[скрыть qr]' : '[показать qr]',
          color: PALETTE.muted,
          label: m.showQr ? 'скрыть qr-код' : 'показать qr-код',
          onActivate: () => {
            m.showQr = !m.showQr;
            draw();
          },
        },
        {
          id: 'inv-cr-dismiss',
          text: '[скрыть]',
          color: PALETTE.muted,
          label: 'скрыть блок готовой ссылки',
          onActivate: () => {
            m.created = null;
            draw();
          },
        },
      ],
      1
    );

    if (m.showQr) {
      r++;
      if (qrErr) {
        pushText('inv-qr-err', qrErr, PALETTE.amber);
      } else if (qrLines.length > 0) {
        const qrW = Math.max(...qrLines.map((l) => textWidth(l)));
        const isLightTheme = PALETTE.scheme === 'light';
        const qrFg = isLightTheme ? PALETTE.foreground : PALETTE.background;
        const qrBg = isLightTheme ? PALETTE.background : PALETTE.foreground;
        const maxDirectW = Math.max(18, w - 3);
        if (qrW <= maxDirectW) {
          const qrX = qrW <= inner ? lx : Math.max(1, Math.floor((w - 1 - qrW) / 2));
          qrLines.forEach((line, idx) => {
            rows.push({
              id: `inv-qr-row-${idx}`,
              type: 'text',
              x: qrX,
              y: r++,
              width: qrW,
              text: line,
              color: qrFg,
              bg: qrBg,
            });
          });
        } else {
          // Ultra-narrow screen (< qrW cols): horizontal scroll prevents clipping QR modules
          const hScrollH = Math.max(2, qrLines.length + 1);
          rows.push({
            id: 'inv-qr-xscroll',
            type: 'scroll',
            axis: 'x',
            x: 1,
            y: r,
            width: maxDirectW,
            height: hScrollH,
            contentCols: qrW + 2,
            label: 'qr приглашения',
            items: qrLines.map((line, idx) => ({
              id: `inv-qr-xrow-${idx}`,
              type: 'text',
              x: 0,
              y: idx,
              width: qrW,
              text: line,
              color: qrFg,
              bg: qrBg,
            })),
          });
          r += hScrollH;
        }
      }
    }
    r++;
    pushDivider('inv-div-created');
    r++;
  }

  // 2. Issue new invitation form
  pushText('inv-new-hdr', 'новое приглашение', PALETTE.muted);
  r++;

  const prefix = 'адрес ';
  const prefixW = textWidth(prefix);
  const menuX = lx + prefixW;
  const maxMenuInner = Math.max(8, inner - prefixW - 2);
  const currentOriginLabel = isCustomOrigin ? 'свой адрес' : selectedOrigin;
  const originOptions = [
    ...availableOrigins.map((orig) => ({
      text: (selectedOrigin === orig ? '● ' : '  ') + orig,
      onActivate: () => {
        m.selectedOrigin = orig;
        state.preferredInviteOrigin = orig;
        m.error = '';
        draw();
      },
    })),
    {
      text: (isCustomOrigin ? '● ' : '  ') + 'свой адрес',
      onActivate: () => {
        m.selectedOrigin = '__custom__';
        if (!m.customOrigin) {
          m.customOrigin = defaultInviteCustomOrigin(availableOrigins, lanEnabled);
        }
        m.error = '';
        draw();
      },
    },
  ];

  rows.push(
    caption('inv-orig-lbl', lx, r, prefixW, prefix, PALETTE.muted),
    {
      id: 'inv-orig-menu',
      type: 'menu',
      compact: true,
      x: menuX,
      y: r,
      label: 'адрес core для приглашения',
      text: '[' + fitText(currentOriginLabel, maxMenuInner, true) + ']',
      color: PALETTE.positive,
      options: originOptions,
    }
  );
  r++;

  if (isCustomOrigin) {
    const customPh = lanEnabled
      ? 'https://... или http://100.x.y.z:24881'
      : 'https://core.example.org';
    rows.push({
      id: 'inv-orig-custom',
      type: 'input',
      x: lx,
      y: r++,
      width: inner,
      value: m.customOrigin || '',
      placeholder: fitText(customPh, inner, true),
      label: 'свой адрес core',
      disabled: busy,
      onInput: (v) => {
        m.customOrigin = v;
        if (m.error) {
          m.error = '';
          draw();
        }
      },
      onSubmit: issueInvite,
    });
  }

  r++;
  pushButtonWrap(
    [
      {
        id: 'inv-opt-adm',
        text: m.admin ? '[● администратор]' : '[○ администратор]',
        color: m.admin ? PALETTE.positive : PALETTE.muted,
        disabled: busy,
        label: 'права администратора',
        onActivate: () => {
          m.admin = !m.admin;
          draw();
        },
      },
      {
        id: 'inv-opt-exec',
        text: m.exec ? '[● запуск команд]' : '[○ запуск команд]',
        color: m.exec ? PALETTE.positive : PALETTE.muted,
        disabled: busy,
        label: 'право запуска команд exec',
        onActivate: () => {
          m.exec = !m.exec;
          draw();
        },
      },
    ],
    2
  );

  r++;
  const ttlLbl = 'срок ';
  const ttlLblW = textWidth(ttlLbl);
  const ttlBtnsW = INVITE_TTL_OPTIONS.reduce(
    (sum, opt, idx) => sum + textWidth(`[${opt.label}]`) + (idx > 0 ? 1 : 0),
    0
  );
  if (ttlLblW + ttlBtnsW <= inner) {
    rows.push(caption('inv-ttl-lbl', lx, r, ttlLblW, ttlLbl, PALETTE.muted));
    let tx = lx + ttlLblW;
    for (const opt of INVITE_TTL_OPTIONS) {
      const txt = `[${opt.label}]`;
      const active = Number(m.ttlHours || 24) === opt.hours;
      rows.push(
        action(
          `inv-ttl-${opt.hours}`,
          tx,
          r,
          txt,
          () => {
            m.ttlHours = opt.hours;
            draw();
          },
          {
            color: active ? PALETTE.positive : PALETTE.muted,
            disabled: busy,
            label: `срок действия ${opt.label}`,
          }
        )
      );
      tx += textWidth(txt) + 1;
    }
    r++;
  } else {
    pushText('inv-ttl-lbl', 'срок действия', PALETTE.muted);
    pushButtonWrap(
      INVITE_TTL_OPTIONS.map((opt) => ({
        id: `inv-ttl-${opt.hours}`,
        text: `[${opt.label}]`,
        color: Number(m.ttlHours || 24) === opt.hours ? PALETTE.positive : PALETTE.muted,
        disabled: busy,
        label: `срок действия ${opt.label}`,
        onActivate: () => {
          m.ttlHours = opt.hours;
          draw();
        },
      })),
      1
    );
  }

  r++;
  pushText('inv-note-lbl', 'заметка', PALETTE.muted);
  rows.push({
    id: 'inv-note',
    type: 'input',
    x: lx,
    y: r++,
    width: inner,
    value: m.note || '',
    placeholder: 'заметка…',
    label: 'заметка к приглашению',
    maxLength: 80,
    disabled: busy,
    onInput: (v) => {
      m.note = v;
    },
    onSubmit: issueInvite,
  });

  r++;
  pushButtonWrap([
    {
      id: 'inv-issue-btn',
      text: m.busy === 'issue' ? '[создание…]' : '[создать приглашение]',
      color: PALETTE.positive,
      disabled: busy,
      label: 'создать одноразовую ссылку-приглашение',
      onActivate: issueInvite,
    },
  ]);

  if (m.error) {
    r++;
    pushText('inv-err', m.error, PALETTE.amber);
  }

  // 3. Active invitations list
  r++;
  pushDivider('inv-div-list');
  r++;
  const listHeader = activeInvites.length
    ? `активные приглашения · ${activeInvites.length}`
    : (m.loading ? 'загрузка приглашений…' : 'нет активных приглашений');
  pushText('inv-list-hdr', listHeader, PALETTE.muted);

  if (activeInvites.length > 0) {
    r++;
    activeInvites.forEach((inv, idx) => {
      const id = inv.inviteId;
      const isConfirm = m.confirmRevokeId === id;
      const isRevoking = m.busy === 'revoke:' + id;
      const btnText = isRevoking ? '[…]' : isConfirm ? '[точно?]' : '[отозвать]';
      const btnW = textWidth(btnText);

      const tags = [];
      if (inv.preset?.admin) tags.push('админ');
      else tags.push('доступ');
      if (inv.preset?.exec) tags.push('exec');
      if (inv.preset?.note) tags.push(String(inv.preset.note));
      if (inv.expiresAt) tags.push(`до ${formatDateTime(inv.expiresAt)}`);
      const summary = tags.join(' · ');

      const onRevokeTap = () => {
        if (m.confirmRevokeId === id) {
          void revokeInvite(id);
        } else {
          m.confirmRevokeId = id;
          draw();
        }
      };

      if (inner >= btnW + 16) {
        const lblW = Math.max(8, inner - btnW - 2);
        rows.push(
          caption(`inv-row-${id}`, lx, r, lblW, fitText(summary, lblW, true), PALETTE.foreground),
          action(`inv-rev-${id}`, lx + inner - btnW, r, btnText, onRevokeTap, {
            color: PALETTE.muted,
            disabled: busy,
            label: `отозвать приглашение ${summary}`,
          })
        );
        r++;
      } else {
        rows.push(caption(`inv-row-${id}`, lx, r++, inner, fitText(summary, inner, true), PALETTE.foreground));
        rows.push(
          action(`inv-rev-${id}`, lx, r++, btnText, onRevokeTap, {
            color: PALETTE.muted,
            disabled: busy,
            label: `отозвать приглашение ${summary}`,
          })
        );
      }
      if (idx < activeInvites.length - 1) {
        rows.push({
          id: `inv-sep-${id}`,
          type: 'text',
          x: lx,
          y: r++,
          width: inner,
          text: '┄'.repeat(inner),
          color: PALETTE.line,
          alpha: 0.6,
        });
      }
    });
  }

  items.push({
    id: 'inv-scroll',
    type: 'scroll',
    fixedWidth: true,
    x: 1,
    y: scrollY,
    width: w - 1,
    height: scrollH,
    contentRows: Math.max(scrollH, r + 1),
    label: 'приглашения',
    items: rows,
  });

  rightActions(items, w - 2, h - 1, [
    action('inv-footer-close', 0, 0, '[закрыть]', close, { label: 'закрыть окно приглашений' }),
  ]);

  return {
    id: 'modal-overlay',
    type: 'overlay',
    scrimTopRows: 0,
    x,
    y,
    width: w,
    height: h,
    label: 'приглашения',
    onDismiss: close,
    items,
  };
}

// --- Core Email Settings Tab (inside hubSettingsModal) ---

export function createEmailDraftFromMasked(rawEmail) {
  const src = rawEmail && typeof rawEmail === 'object' ? rawEmail : {};
  const mode = src.mode === 'smtp' || src.mode === 'http' ? src.mode : 'disabled';
  const from = String(src.from ?? src.fromEmail ?? '').trim();
  const rawFromName = src.fromName !== undefined ? String(src.fromName) : '';
  const fromName = rawFromName || (!from ? 'Amadeus' : '');
  const rawPort = src.port ?? src.smtp?.port;
  const secure =
    src.secure !== undefined
      ? Boolean(src.secure)
      : src.smtp?.secure !== undefined
        ? Boolean(src.smtp.secure)
        : rawPort !== undefined
          ? Number(rawPort) === 465
          : true;
  const port = String(rawPort ?? (secure ? 465 : 587));
  const hasPass = Boolean(src.hasPass || src.smtp?.pass);
  const hasApiKey = Boolean(src.hasApiKey || src.http?.apiKey);
  return {
    mode,
    configured: Boolean(src.configured),
    from,
    fromName,
    host: String(src.host ?? src.smtp?.host ?? '').trim(),
    port,
    secure,
    user: String(src.user ?? src.smtp?.user ?? '').trim(),
    pass: hasPass ? '••••••••' : '',
    hasPass,
    passMasked: String(src.passMasked || ''),
    apiUrl: String(src.apiUrl ?? src.http?.url ?? '').trim(),
    apiKey: hasApiKey ? '••••••••' : '',
    hasApiKey,
    apiKeyMasked: String(src.apiKeyMasked || ''),
  };
}

export function buildEmailConfigPayload(draft) {
  const d = draft && typeof draft === 'object' ? draft : {};
  const mode = d.mode === 'smtp' || d.mode === 'http' ? d.mode : 'disabled';
  const secure = Boolean(d.secure);
  const parsedPort = Number(String(d.port ?? '').trim());
  const port =
    Number.isInteger(parsedPort) && parsedPort >= 1 && parsedPort <= 65535
      ? parsedPort
      : (secure ? 465 : 587);
  const rawFrom = String(d.from || '').trim();
  const from = mode === 'disabled' && !rawFrom.includes('@') ? '' : rawFrom;
  return {
    mode,
    from,
    fromName: String(d.fromName || '').trim(),
    host: String(d.host || '').trim(),
    port,
    secure,
    starttls: !secure,
    user: String(d.user || '').trim(),
    pass: String(d.pass ?? ''),
    apiUrl: String(d.apiUrl || '').trim(),
    apiKey: String(d.apiKey ?? ''),
  };
}

export async function saveHubEmailConfig(m, { state, api, draw, setStatus }) {
  if (!m || m.busy) return;
  m.busy = 'email-save';
  setStatus('сохранение настроек почты…', 'muted');
  draw();
  try {
    const res = await api('/admin/api/core/email', {
      method: 'POST',
      body: JSON.stringify({ email: buildEmailConfigPayload(m.email) }),
    });
    if (state.modal !== m) return;
    if (res?.email) {
      m.email = createEmailDraftFromMasked(res.email);
    }
    m.emailDirty = false;
    setStatus(
      m.email.mode === 'disabled' ? 'отправка почты выключена' : 'настройки почты сохранены',
      'positive'
    );
    void loadAdminAuthConfig({ state, api, draw });
  } catch (err) {
    if (state.modal !== m) return;
    setStatus(err?.message || 'ошибка сохранения почты', 'amber');
  } finally {
    if (state.modal === m) {
      m.busy = '';
      draw();
    }
  }
}

export async function testHubEmailConfig(m, { state, api, draw, setStatus }) {
  if (!m || m.busy) return;
  const to = String(m.emailTestTo || '').trim();
  if (!to) {
    setStatus('укажи тестовый адрес получателя', 'amber');
    draw();
    return;
  }
  if (m.email?.mode === 'disabled') {
    setStatus('выбери режим smtp или http api для тестовой отправки', 'amber');
    draw();
    return;
  }
  m.busy = 'email-test';
  setStatus(`отправка тестового письма на ${to}…`, 'muted');
  draw();
  try {
    const res = await api('/admin/api/core/email/test', {
      method: 'POST',
      body: JSON.stringify({
        to,
        email: buildEmailConfigPayload(m.email),
      }),
    });
    const fresh = await api('/admin/api/core/email').catch(() => null);
    if (state.modal !== m) return;
    if (fresh?.email) {
      m.email = createEmailDraftFromMasked(fresh.email);
    }
    m.emailDirty = false;
    setStatus(res?.message || `тестовое письмо отправлено на ${to}`, 'positive');
    void loadAdminAuthConfig({ state, api, draw });
  } catch (err) {
    if (state.modal !== m) return;
    setStatus(err?.message || 'ошибка отправки тестового письма', 'amber');
  } finally {
    if (state.modal === m) {
      m.busy = '';
      draw();
    }
  }
}

export function buildHubEmailTabRows(
  m,
  {
    rows,
    lx,
    inner,
    busy,
    PALETTE,
    draw,
    nextR,
    addGap,
    pushText,
    pushDivider,
    pushButtonWrap,
    onSaveEmail,
    onTestEmail,
  }
) {
  if (!m.email) m.email = createEmailDraftFromMasked(null);
  const em = m.email;
  const markDirty = () => {
    m.emailDirty = true;
  };

  const statusTag =
    em.mode === 'disabled'
      ? 'выключена'
      : em.configured
        ? `настроена · ${em.mode === 'http' ? 'http api' : 'smtp'}`
        : `черновик · ${em.mode === 'http' ? 'http api' : 'smtp'}`;
  pushText('hs-em-hdr', `почта core · ${statusTag}`, PALETTE.muted);
  addGap();

  pushText('hs-em-mode-lbl', 'режим отправки', PALETTE.muted);
  pushButtonWrap(
    EMAIL_MODE_OPTIONS.map((opt) => ({
      id: `hs-em-mode-${opt.value}`,
      text: `[${opt.label}]`,
      color: em.mode === opt.value ? PALETTE.positive : PALETTE.muted,
      disabled: busy,
      label: `режим почты · ${opt.label}`,
      onActivate: () => {
        if (em.mode !== opt.value) {
          em.mode = opt.value;
          markDirty();
          draw();
        }
      },
    })),
    1
  );

  if (em.mode !== 'disabled') {
    addGap();
    pushText('hs-em-from-lbl', 'от кого (email)', PALETTE.muted);
    rows.push({
      id: 'hs-em-from',
      type: 'input',
      x: lx,
      y: nextR(),
      width: inner,
      value: em.from || '',
      placeholder: 'noreply@example.com',
      label: 'от кого (email)',
      disabled: busy,
      onInput: (v) => {
        em.from = v;
        markDirty();
      },
      onSubmit: onSaveEmail,
    });

    addGap();
    pushText('hs-em-name-lbl', 'имя отправителя', PALETTE.muted);
    rows.push({
      id: 'hs-em-name',
      type: 'input',
      x: lx,
      y: nextR(),
      width: inner,
      value: em.fromName ?? '',
      placeholder: 'Amadeus',
      label: 'имя отправителя',
      disabled: busy,
      onInput: (v) => {
        em.fromName = v;
        markDirty();
      },
      onSubmit: onSaveEmail,
    });

    addGap();
    pushDivider('hs-em-div-provider');
    addGap();

    if (em.mode === 'smtp') {
      pushText('hs-em-host-lbl', 'хост', PALETTE.muted);
      rows.push({
        id: 'hs-em-host',
        type: 'input',
        x: lx,
        y: nextR(),
        width: inner,
        value: em.host || '',
        placeholder: 'smtp.example.com',
        label: 'smtp хост',
        disabled: busy,
        onInput: (v) => {
          em.host = v;
          markDirty();
        },
        onSubmit: onSaveEmail,
      });

      addGap();
      pushButtonWrap(
        [
          {
            id: 'hs-em-tls465',
            text: em.secure ? '[● tls 465]' : '[○ tls 465]',
            color: em.secure ? PALETTE.positive : PALETTE.muted,
            disabled: busy,
            label: 'прямой tls порт 465',
            onActivate: () => {
              em.secure = true;
              if (!em.port || String(em.port).trim() === '587') em.port = '465';
              markDirty();
              draw();
            },
          },
          {
            id: 'hs-em-starttls587',
            text: !em.secure ? '[● starttls 587]' : '[○ starttls 587]',
            color: !em.secure ? PALETTE.positive : PALETTE.muted,
            disabled: busy,
            label: 'starttls порт 587',
            onActivate: () => {
              em.secure = false;
              if (!em.port || String(em.port).trim() === '465') em.port = '587';
              markDirty();
              draw();
            },
          },
        ],
        1
      );

      addGap();
      pushText('hs-em-port-lbl', 'порт', PALETTE.muted);
      rows.push({
        id: 'hs-em-port',
        type: 'input',
        x: lx,
        y: nextR(),
        width: Math.min(inner, 10),
        maxLength: 5,
        value: String(em.port ?? (em.secure ? '465' : '587')),
        placeholder: em.secure ? '465' : '587',
        label: 'smtp порт',
        disabled: busy,
        onInput: (v) => {
          em.port = v;
          markDirty();
        },
        onSubmit: onSaveEmail,
      });

      addGap();
      pushText('hs-em-user-lbl', 'пользователь', PALETTE.muted);
      rows.push({
        id: 'hs-em-user',
        type: 'input',
        x: lx,
        y: nextR(),
        width: inner,
        value: em.user || '',
        placeholder: 'noreply@example.com',
        label: 'пользователь smtp',
        disabled: busy,
        onInput: (v) => {
          em.user = v;
          markDirty();
        },
        onSubmit: onSaveEmail,
      });

      addGap();
      const passHint = em.hasPass && em.passMasked ? `пароль · сохранён (${em.passMasked})` : 'пароль';
      pushText('hs-em-pass-lbl', passHint, PALETTE.muted);
      rows.push({
        id: 'hs-em-pass',
        type: 'input',
        inputType: 'password',
        x: lx,
        y: nextR(),
        width: inner,
        value: em.pass ?? '',
        placeholder: 'пароль smtp',
        label: 'пароль smtp',
        disabled: busy,
        onInput: (v) => {
          em.pass = v;
          markDirty();
        },
        onSubmit: onSaveEmail,
      });
    } else {
      pushText('hs-em-url-lbl', 'url api', PALETTE.muted);
      rows.push({
        id: 'hs-em-url',
        type: 'input',
        x: lx,
        y: nextR(),
        width: inner,
        value: em.apiUrl || '',
        placeholder: 'https://api.resend.com/emails',
        label: 'url api',
        disabled: busy,
        onInput: (v) => {
          em.apiUrl = v;
          markDirty();
        },
        onSubmit: onSaveEmail,
      });

      addGap();
      const keyHint = em.hasApiKey && em.apiKeyMasked ? `api ключ · сохранён (${em.apiKeyMasked})` : 'api ключ';
      pushText('hs-em-key-lbl', keyHint, PALETTE.muted);
      rows.push({
        id: 'hs-em-key',
        type: 'input',
        inputType: 'password',
        x: lx,
        y: nextR(),
        width: inner,
        value: em.apiKey ?? '',
        placeholder: 're_...',
        label: 'api ключ',
        disabled: busy,
        onInput: (v) => {
          em.apiKey = v;
          markDirty();
        },
        onSubmit: onSaveEmail,
      });
    }
  }

  addGap();
  pushButtonWrap([
    {
      id: 'hs-em-save',
      text: m.busy === 'email-save' ? '[сохранение…]' : '[сохранить почту]',
      color: PALETTE.positive,
      disabled: busy,
      label: 'сохранить настройки почты core',
      onActivate: onSaveEmail,
    },
  ]);

  if (em.mode !== 'disabled') {
    addGap();
    pushDivider('hs-em-div-test');
    addGap();
    pushText('hs-em-test-lbl', 'тестовый адрес', PALETTE.muted);
    rows.push({
      id: 'hs-em-test-to',
      type: 'input',
      x: lx,
      y: nextR(),
      width: inner,
      value: m.emailTestTo || '',
      placeholder: 'you@example.com',
      label: 'тестовый адрес почты',
      disabled: busy,
      onInput: (v) => {
        m.emailTestTo = v;
      },
      onSubmit: onTestEmail,
    });
    addGap();
    pushButtonWrap([
      {
        id: 'hs-em-test-btn',
        text: m.busy === 'email-test' ? '[отправка…]' : '[проверить отправку]',
        color: PALETTE.muted,
        disabled: busy,
        label: 'отправить проверочное письмо',
        onActivate: onTestEmail,
      },
    ]);
  }
}
