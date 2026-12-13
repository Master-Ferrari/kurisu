import { fitText, textWidth } from '../framemono/grid.js';
import { modelsForEngine, selectedEffort } from './model-selection.js';
import { sessionModelId } from './formatters.js';

const viewTitles = new Map([
  ['web-artifacts', 'веб-артефакты'],
  ['console', 'консоль'], ['storage', 'обзор сред'], ['plugins', 'плагины'], ['artifacts', 'галерея'],
]);

export function viewTitle(pane) {
  return viewTitles.get(pane.rightView) || pane.pluginTitle || String(pane.rightView || '').replace(/^plugin:/, '');
}

const shortName = id => id.split('/').pop().replace(/^agy:/i, '');

export function paneComposer(pane, session, self, legacy, editing, levels) {
  const view = pane.rightView;
  if (view !== 'chat') {
    return { kind: viewTitles.has(view) ? 'static' : 'plugin', title: viewTitle(pane),
      placeholder: view === 'console' && !editing ? 'заготовить команду' : 'ввод недоступен' };
  }
  if (self || legacy || !session || editing) {
    return { kind: 'static', title: self ? 'самочат' : legacy ? 'архив' : 'чат',
      placeholder: editing || !pane.activeKey ? 'ввод недоступен' : self ? 'написать' : 'ответить курису' };
  }
  const model = sessionModelId(session, pane);
  const effort = selectedEffort(levels, pane.thinking);
  return { kind: 'llm', title: shortName(model) + ' · ' + (levels.length ? effort : '—'),
    placeholder: 'ответить курису', model, effort, levels };
}

export function composerMenus(header, session, models, box, patch) {
  const { model, effort, levels } = header;
  const engine = session.engine === 'agy' || session.source === 'agy' ? 'agy' : 'codex';
  const catalog = modelsForEngine(models, engine);
  const key = session.key;
  const modelOptions = catalog.map(m => ({
    text: (m.id === model || m.shortId === model || shortName(m.id) === shortName(model) ? '● ' : '  ') + shortName(m.id),
    onActivate: () => {
      const next = selectedEffort(m.thinkingOptions, effort);
      return patch({ model: m.id, ...(next !== effort ? { thinkingLevel: next } : {}) }, key);
    },
  }));
  const effortOptions = levels.map(level => ({
    text: (level === effort ? '● ' : '  ') + level,
    onActivate: () => patch({ thinkingLevel: level }, key),
  }));

  // Two padded FrameMono menus, a single dot and two border cells on each side.
  const room = box.width - 13;
  const effortText = fitText(levels.length ? effort : '—', Math.max(2, room - 3), true);
  const modelText = fitText(shortName(model), room - textWidth(effortText), true);
  const menu = (id, x, value, label, options) => ({
    id: 'composer-' + id + '-' + key, type: 'menu', buttonSurface: 'composer', openUp: true,
    x, y: box.y, width: textWidth(value) + 4, text: '[' + value + ']', label, options, disabled: !options.length,
  });
  const first = menu('model', box.x + 2, modelText, 'выбор модели', modelOptions);
  const dot = { id: 'composer-dot', type: 'text', x: first.x + first.width, y: box.y,
    width: 1, text: '·', color: box.titleColor };
  return [first, dot, menu('effort', dot.x + 1, effortText, 'уровень усердия', effortOptions)];
}

// Apply per-frame overrides after onDraw, only for the active plugin pane.
export function applyPluginComposer(items) {
  const header = items.find(item => item.type === 'pane' && item.active)?.composer;
  if (header?.kind !== 'plugin') return;
  const box = items.find(item => item.id === 'box-composer');
  const input = items.find(item => item.id === 'composer');
  if (box && typeof header.title === 'string') {
    const title = header.title.trim().replace(/^[(\[](.+)[)\]]$/, '$1').trim();
    if (title) box.title = fitText(title, box.width - 5, true);
  }
  if (input && typeof header.placeholder === 'string') input.placeholder = header.placeholder;
}
