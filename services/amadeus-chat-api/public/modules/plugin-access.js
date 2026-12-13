import { textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';

const descriptions = {
  'files.read': 'читать все файлы и папки личного хранилища',
  'files.write': 'создавать папки и загружать файлы в личное хранилище',
  'dialogs.read': 'читать список и сообщения диалогов без привязки к Telegram',
  'dialogs.create': 'создавать диалоги без привязки к Telegram',
  'dialogs.send': 'отправить это сообщение и запустить агента с правами диалога',
  limits: 'получать лимиты аккаунта',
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

export function pluginAccessOverlay(state, modal) {
  const { id, scope, detail, finish } = modal;
  const width = Math.max(28, Math.min(state.cols - 2, 68));
  const message = 'плагин ' + id + '\n\n' + descriptions[scope] +
    (detail ? '?\n\n' + detail : ' до отключения плагина или перезагрузки?');
  const lines = wrapWords(message, width - 6);
  const height = Math.max(6, Math.min(state.rows - 2, lines.length + 4));
  const okTxt = detail ? '[отправить]' : '[разрешить]';
  const cancelTxt = '[отмена]';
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
