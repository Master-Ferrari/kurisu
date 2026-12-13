import { textWidth } from '../framemono/grid.js';

// One entry per meaning. Geometry, handlers and ownership belong to the caller.
export const ACTIONS = Object.freeze({
  close: Object.freeze({ label: 'закрыть', icon: '×' }),
  refresh: Object.freeze({ label: 'обновить', icon: '↻' }),
  search: Object.freeze({ label: 'поиск', icon: '⌕' }),
});

// room includes both brackets. A null result asks the layout to move the action.
export function actionButton(key, { id, x, y, room, onActivate, disabled = false }) {
  if (!Object.hasOwn(ACTIONS, key)) throw new RangeError('Unknown action: ' + key);
  const { label, icon } = ACTIONS[key];
  const text = ['[' + label + ']', '[' + icon + ']'].find(s => textWidth(s) <= room);
  if (!text) return null;
  return { id, type: 'button', x, y, text, label, onActivate, disabled };
}
