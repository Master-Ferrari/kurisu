import { fitText, textWidth } from '../framemono/grid.js';
import { modelsForEngine, selectedEffort } from './model-selection.js';
import { formatWorkspaceBadge } from './workspace.js';
import { sessionModelId } from './formatters.js';

const viewTitles = new Map([
  ['web-artifacts', 'веб-артефакты'],
  ['snapshots', 'снапшоты'],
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
      placeholder: editing || !pane.activeKey ? 'ввод недоступен' : self ? 'написать' : 'ответить Kurisu' };
  }
  const model = sessionModelId(session, pane);
  const effort = selectedEffort(levels, pane.thinking);
  return { kind: 'llm', title: shortName(model) + ' · ' + (levels.length ? effort : '—'),
    placeholder: 'ответить Kurisu', model, effort, levels };
}

export function composerMenus(header, session, models, box, patch, devices, openWorkspace) {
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

  // Keep all three controls even at the minimum pane width of 18 cells.
  const tight = box.width < 26;
  const edge = tight ? 1 : 2;
  const separator = tight ? '·' : ' · ';
  const gap = tight ? 0 : 1;
  // A padded model menu takes four extra cells, the compact effort menu two.
  const room = box.width - edge * 2 - 6 - separator.length - gap;
  const full = formatWorkspaceBadge(session.workspace, devices, fitText);
  const short = full.replace('[среда:', '[');
  const level = levels.length ? effort : '—';
  const available = room - textWidth(shortName(model)) - textWidth(level);
  const badge = [full, short].find(label => textWidth(label) <= available) || '[среда]';
  const menuRoom = room - textWidth(badge);
  const effortText = fitText(level, Math.max(tight ? 1 : 2, menuRoom - 3), true);
  const modelText = fitText(shortName(model), menuRoom - textWidth(effortText), true);
  const menu = (id, x, value, label, options, compact = false) => ({
    id: 'composer-' + id + '-' + key, type: 'menu', openUp: true, compact,
    x, y: box.y, width: textWidth(value) + (compact ? 2 : 4),
    text: '[' + value + ']', label, options, disabled: !options.length,
  });
  const first = menu('model', box.x + edge, modelText, 'выбор модели', modelOptions);
  const second = menu('effort', first.x + first.width, effortText, 'уровень усердия', effortOptions, true);
  const dot = { id: 'composer-dot', type: 'text', x: second.x + second.width, y: box.y,
    width: separator.length, text: separator, color: box.color };
  const workspace = {
    id: 'composer-workspace-' + key, type: 'button', x: dot.x + dot.width, y: box.y,
    width: textWidth(badge), text: badge, label: 'выбор среды',
    onActivate: () => openWorkspace(session),
  };
  const items = [first, second, dot, workspace];
  if (gap) items.push({ id: 'composer-gap', type: 'text', x: workspace.x + workspace.width,
    y: box.y, width: gap, text: ' ' });
  return items;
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
