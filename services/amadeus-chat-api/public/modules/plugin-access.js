import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';
import { PLUGIN_PERMISSIONS } from './plugin-manifest.js?v=llm1';
import { pluginThumbnail } from './plugin-thumbnails.js?v=manifest1';

const descriptions = {
  'files.read': 'читать все файлы и папки личного хранилища',
  'files.write': 'создавать папки и загружать файлы в личное хранилище',
  'dialogs.read': 'читать список и сообщения диалогов без привязки к Telegram',
  'dialogs.create': 'создавать диалоги без привязки к Telegram',
  'dialogs.send': 'отправить это сообщение и запустить агента с правами диалога',
  limits: 'получать лимиты аккаунта',
  llm: 'отправлять запросы к LLM через Groq',
};

// Wait for other modals. Escape, logout, replacement and timeout all deny access.
export function requestPluginAccess(state, draw, id, scope, detail, signal) {
  return new Promise(resolve => {
    const modal = { kind: 'plugin-access', id, scope, detail, finish };
    let shown = false;
    function finish(accepted = false) {
      clearInterval(timer);
      clearTimeout(deadline);
      signal.removeEventListener('abort', cancel);
      const current = state.modal === modal;
      resolve(current && accepted === true && !signal.aborted);
      if (current) {
        state.modal = null;
        draw();
      }
    }
    function cancel() { finish(false); }
    function show() {
      if (shown) {
        if (state.modal !== modal) cancel();
      } else if (!state.modal && state.authed && state.screen === 'main') {
        shown = true;
        state.modal = modal;
        draw();
      }
    }
    const timer = setInterval(show, 200);
    const deadline = setTimeout(cancel, 60000);
    signal.addEventListener('abort', cancel, { once: true });
    if (signal.aborted) cancel();
    else show();
  });
}

function layoutFooterButtons(width, cancelTxt, okTxt) {
  const okW = textWidth(okTxt);
  const cancelW = textWidth(cancelTxt);
  let okX = Math.max(2, width - okW - 2);
  let dotX = okX - 3;
  let cancelX = dotX - cancelW;
  let dotTxt = ' · ';
  let dotW = 3;
  if (cancelX < 2) {
    cancelX = 2;
    if (cancelX + cancelW + 3 + okW <= width - 1) {
      dotX = cancelX + cancelW;
      okX = dotX + 3;
    } else {
      dotTxt = '·';
      dotW = 1;
      dotX = cancelX + cancelW;
      okX = Math.max(dotX + 1, width - okW - 1);
    }
  }
  return { cancelX, dotX, dotTxt, dotW, okX };
}

export function pluginAccessOverlay(state, modal) {
  const { id, scope, detail, finish } = modal;
  const width = Math.max(28, Math.min(state.cols - 2, 68));
  const message = 'плагин ' + id + '\n\n' + descriptions[scope] +
    (detail ? '?\n\n' + detail : ' до отключения плагина или перезагрузки?');
  const lines = wrapWords(message, width - 6);
  const height = Math.max(6, Math.min(state.rows - 2, lines.length + 4));
  const okTxt = detail ? '[отправить]' : '[разрешить]';
  const cancelTxt = '[отмена]';
  const { cancelX, dotX, dotTxt, dotW, okX } = layoutFooterButtons(width, cancelTxt, okTxt);
  return {
    id: 'modal-overlay', type: 'overlay', width, height, label: 'доступ плагина',
    x: Math.floor((state.cols - width) / 2), y: Math.floor((state.rows - height) / 2),
    onDismiss: () => finish(false),
    items: [
      { id: 'access-box', type: 'box', x: 0, y: 0, width, height, title: 'доступ плагина', color: PALETTE.muted },
      { id: 'access-close', type: 'button', x: Math.max(2, width - 5), y: 0, text: '[×]', bg: PALETTE.background, label: 'закрыть', onActivate: () => finish(false) },
      { id: 'access-detail', type: 'scroll', x: 1, y: 2, width: width - 1, height: Math.max(1, height - 4),
        label: 'запрос', contentRows: lines.length,
        items: lines.map((text, y) => ({ id: 'access-line-' + y, type: 'text', x: 2, y, width: width - 6, text, color: PALETTE.foreground })) },
      { id: 'access-no', type: 'button', x: cancelX, y: height - 1, text: cancelTxt, bg: PALETTE.background, onActivate: () => finish(false) },
      { id: 'access-act-dot', type: 'text', x: dotX, y: height - 1, width: dotW, text: dotTxt, color: PALETTE.muted, bg: PALETTE.background },
      { id: 'access-yes', type: 'button', x: okX, y: height - 1, text: okTxt, intent: 'success', bg: PALETTE.background, onActivate: () => finish(true) },
    ],
  };
}

export function requestPluginInstall(state, draw, spec) {
  return new Promise(resolve => {
    const modal = { kind: 'plugin-install', ...spec, finish };
    let settled = false;
    function finish(accepted = false) {
      if (settled) return;
      settled = true;
      const current = state.modal === modal;
      if (current) {
        state.modal = null;
        draw();
      }
      resolve(accepted === true);
    }
    if (state.modal && state.modal !== modal) {
      // Do not clobber an active unrelated modal.
      resolve(false);
      return;
    }
    state.modal = modal;
    draw();
  });
}

function sectionHeading(title, width) {
  const prefix = '─ ' + title + ' ';
  const fill = Math.max(1, width - textWidth(prefix));
  return prefix + '─'.repeat(fill);
}

export function pluginInstallOverlay(state, modal) {
  const {
    id = '',
    name = id,
    authorName = '',
    icon = '',
    mode = 'install',
    manifest = {},
    requirements = { ok: true, checks: [], reasons: [] },
    addedPermissions = [],
    nativeBinary = null,
    nativeMissing = false,
    finish,
  } = modal;

  const width = Math.max(30, Math.min(state.cols - 2, 72));
  const innerW = Math.max(16, width - 6);
  const scrollItems = [];
  let y = 0;

  const pushWrapped = (key, text, color, x = 2, w = innerW) => {
    const lines = wrapWords(text, Math.max(8, w));
    lines.forEach((line, i) => {
      scrollItems.push({
        id: `inst-${key}-${y}-${i}`,
        type: 'text',
        x,
        y: y++,
        width: Math.max(8, w),
        text: line,
        color,
      });
    });
  };

  const showIcon = innerW >= 34;
  if (showIcon) {
    const iconW = 10;
    const iconH = 3;
    const tx = 2 + iconW + 2;
    const tw = Math.max(10, innerW - iconW - 2);
    scrollItems.push({
      id: 'inst-icon',
      type: 'image',
      x: 2,
      y: 0,
      width: iconW,
      height: iconH,
      src: pluginThumbnail(id, icon || manifest.icon),
      fit: 'cover',
      label: name,
    });
    scrollItems.push({
      id: 'inst-name',
      type: 'text',
      x: tx,
      y: 0,
      width: tw,
      text: fitText(name, tw, true),
      color: PALETTE.foreground,
      bold: true,
    });
    const metaText = authorName ? `${id} · ${authorName}` : id;
    scrollItems.push({
      id: 'inst-meta',
      type: 'text',
      x: tx,
      y: 1,
      width: tw,
      text: fitText(metaText, tw, true),
      color: PALETTE.muted,
    });
    const modeText = manifest.isolated ? 'режим: песочница' : 'режим: полный доступ к интерфейсу';
    scrollItems.push({
      id: 'inst-mode',
      type: 'text',
      x: tx,
      y: 2,
      width: tw,
      text: fitText(modeText, tw, true),
      color: manifest.isolated ? PALETTE.muted : PALETTE.negative,
    });
    y = iconH + 1;
  } else {
    pushWrapped('name', name, PALETTE.foreground);
    pushWrapped('meta', authorName ? `${id} · ${authorName}` : id, PALETTE.muted);
    pushWrapped(
      'mode',
      manifest.isolated ? 'режим: песочница' : 'режим: полный доступ к интерфейсу',
      manifest.isolated ? PALETTE.muted : PALETTE.negative
    );
    y++;
  }

  const reqChecks = Array.isArray(requirements?.checks) ? [...requirements.checks] : [];
  if (manifest.requiresNative && nativeMissing) {
    reqChecks.push({
      kind: 'native-binary',
      ok: false,
      label: 'нет сборки нативной программы для этого компьютера',
    });
  }

  if (reqChecks.length) {
    scrollItems.push({
      id: 'inst-req-hdr',
      type: 'text',
      x: 2,
      y: y++,
      width: innerW,
      text: fitText(sectionHeading('требования', innerW), innerW, false),
      color: PALETTE.muted,
    });
    for (let i = 0; i < reqChecks.length; i++) {
      const ch = reqChecks[i];
      pushWrapped(
        'req-' + i,
        (ch.ok ? '✓ ' : '✗ ') + ch.label,
        ch.ok ? PALETTE.foreground : PALETTE.negative
      );
    }
    y++;
  }

  scrollItems.push({
    id: 'inst-perm-hdr',
    type: 'text',
    x: 2,
    y: y++,
    width: innerW,
    text: fitText(sectionHeading('разрешения', innerW), innerW, false),
    color: PALETTE.muted,
  });

  if (manifest.legacy) {
    pushWrapped('legacy', 'старый формат без явного манифеста · права определены по коду', PALETTE.muted);
  }

  const permissions = Array.isArray(manifest.permissions) ? manifest.permissions : [];
  const addedSet = new Set(Array.isArray(addedPermissions) ? addedPermissions : []);
  if (!permissions.length) {
    pushWrapped('no-perms', 'без дополнительных разрешений', PALETTE.muted);
  } else {
    for (let i = 0; i < permissions.length; i++) {
      const pid = permissions[i];
      const info = PLUGIN_PERMISSIONS[pid] || { label: pid, level: 'normal' };
      const prefix = info.level === 'danger' ? '! ' : info.level === 'warn' ? '! ' : '· ';
      const suffix = mode === 'update' && addedSet.has(pid) ? ' · новое' : '';
      const color = info.level === 'danger'
        ? PALETTE.negative
        : info.level === 'warn'
          ? (PALETTE.amber || PALETTE.foreground)
          : PALETTE.foreground;
      pushWrapped('perm-' + i, prefix + info.label + suffix, color);
      if (pid === 'native' && nativeBinary?.sha256) {
        const shortHash = nativeBinary.sha256.slice(0, 16) + '…';
        pushWrapped('native-hash', `  сборка ${nativeBinary.target || ''} · sha256 ${shortHash}`, PALETTE.muted);
      }
    }
  }

  const canConfirm = Boolean(requirements?.ok) && !nativeMissing;
  if (!canConfirm) {
    y++;
    pushWrapped('blocked', 'установка недоступна · не выполнены требования', PALETTE.negative);
  }

  const title = mode === 'update'
    ? 'обновление плагина'
    : mode === 'review'
      ? 'разрешения плагина'
      : 'установка плагина';
  const okTxt = mode === 'update'
    ? '[обновить]'
    : mode === 'review'
      ? '[подтвердить]'
      : '[установить]';
  const cancelTxt = '[отмена]';
  const height = Math.max(9, Math.min(state.rows - 2, y + 4));
  const { cancelX, dotX, dotTxt, dotW, okX } = layoutFooterButtons(width, cancelTxt, okTxt);

  return {
    id: 'modal-overlay',
    type: 'overlay',
    width,
    height,
    label: title,
    x: Math.floor((state.cols - width) / 2),
    y: Math.floor((state.rows - height) / 2),
    onDismiss: () => finish(false),
    items: [
      { id: 'inst-box', type: 'box', x: 0, y: 0, width, height, title, color: PALETTE.muted },
      {
        id: 'inst-close',
        type: 'button',
        x: Math.max(2, width - 5),
        y: 0,
        text: '[×]',
        bg: PALETTE.background,
        label: 'закрыть',
        onActivate: () => finish(false),
      },
      {
        id: 'inst-scroll',
        type: 'scroll',
        x: 1,
        y: 2,
        width: width - 1,
        height: Math.max(2, height - 4),
        label: title,
        contentRows: y,
        items: scrollItems,
      },
      {
        id: 'inst-no',
        type: 'button',
        x: cancelX,
        y: height - 1,
        text: cancelTxt,
        bg: PALETTE.background,
        onActivate: () => finish(false),
      },
      {
        id: 'inst-dot',
        type: 'text',
        x: dotX,
        y: height - 1,
        width: dotW,
        text: dotTxt,
        color: PALETTE.muted,
        bg: PALETTE.background,
      },
      {
        id: 'inst-yes',
        type: 'button',
        x: okX,
        y: height - 1,
        text: okTxt,
        intent: canConfirm ? 'success' : undefined,
        color: canConfirm ? undefined : PALETTE.dim,
        disabled: !canConfirm,
        bg: PALETTE.background,
        onActivate: () => {
          if (canConfirm) finish(true);
        },
      },
    ],
  };
}
