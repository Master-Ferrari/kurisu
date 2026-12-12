import { wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';

const descriptions = {
  'files.read': 'читать все файлы и папки личного хранилища',
  'files.write': 'создавать папки и загружать файлы в личное хранилище',
  'dialogs.read': 'читать список и сообщения диалогов без привязки к telegram',
  'dialogs.create': 'создавать диалоги без привязки к telegram',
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
  const height = Math.max(8, Math.min(state.rows - 2, lines.length + 6));
  return {
    id: 'modal-overlay', type: 'overlay', width, height, label: 'доступ плагина',
    x: Math.floor((state.cols - width) / 2), y: Math.floor((state.rows - height) / 2),
    onDismiss: () => finish(false),
    items: [
      { id: 'access-box', type: 'box', x: 0, y: 0, width, height, title: 'доступ плагина', color: PALETTE.foreground },
      { id: 'access-detail', type: 'scroll', x: 1, y: 2, width: width - 2, height: height - 5,
        label: 'запрос', contentRows: lines.length,
        items: lines.map((text, y) => ({ id: 'access-line-' + y, type: 'text', x: 1, y, width: width - 6, text, color: PALETTE.foreground })) },
      { id: 'access-no', type: 'button', x: 2, y: height - 2, text: '[отмена]', color: PALETTE.muted, onActivate: () => finish(false) },
      { id: 'access-yes', type: 'button', x: 13, y: height - 2, text: detail ? '[отправить]' : '[разрешить]', color: PALETTE.positive, onActivate: () => finish(true) },
    ],
  };
}
