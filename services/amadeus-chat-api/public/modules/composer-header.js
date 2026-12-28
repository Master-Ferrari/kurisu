import { fitText, textWidth } from '../framemono/grid.js';
import { modelsForEngine, selectedEffort } from './model-selection.js';
import { formatWorkspaceBadge } from './workspace.js';
import { sessionModelId } from './formatters.js';

const viewTitles = new Map([
  ['web-artifacts', 'пейджес'],
  ['snapshots', 'снапшоты'],
  ['console', 'консоль'], ['storage', 'обзор сред'], ['plugins', 'плагины'], ['artifacts', 'галерея'],
  ['viewer', 'вьювер'],
]);

export function viewTitle(pane) {
  return viewTitles.get(pane.rightView) || pane.pluginTitle || String(pane.rightView || '').replace(/^plugin:/, '');
}

const shortName = id => id.split('/').pop().replace(/^agy:/i, '');

export function paneComposer(pane, session, self, legacy, editing, levels, nodeUnavailable = Boolean(session?.nodeUnavailable)) {
  const view = pane.rightView;
  if (view !== 'chat') {
    return { kind: viewTitles.has(view) ? 'static' : 'plugin', title: viewTitle(pane),
      placeholder: view === 'console' && !editing ? 'заготовить команду' : 'ввод недоступен' };
  }
  if (self || legacy || !session || editing) {
    return { kind: 'static', title: self ? 'самочат' : legacy ? 'архив' : 'чат',
      placeholder: editing || !pane.activeKey ? 'ввод недоступен' : self ? 'написать' : 'написать Kurisu',
      transferable: Boolean(legacy && !editing) };
  }
  if (nodeUnavailable) {
    return { kind: 'static', title: 'нода недоступна', placeholder: 'черновик', transferable: true };
  }
  const model = sessionModelId(session, pane);
  const effort = selectedEffort(levels, pane.thinking);
  return { kind: 'llm', title: shortName(model) + ' · ' + (levels.length ? effort : '—'),
    placeholder: 'написать Kurisu', model, effort, levels };
}

export function composerHeaderBox(box, attachRows = 0) {
  const offset = Number(attachRows) > 0 ? Number(attachRows) : 0;
  return offset ? { ...box, y: box.y + offset } : box;
}

export function composerMenus(header, session, models, box, patch, devices, openWorkspace) {
  const { model, effort, levels } = header;
  const engine = session.engine === 'agy' || session.source === 'agy' ? 'agy' : session.engine === 'claude' || session.source === 'claude' ? 'claude' : 'codex';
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
  // Two menus take two bracket cells each, plus one space between them.
  const room = box.width - edge * 2 - 5 - separator.length;
  const full = formatWorkspaceBadge(session.workspace, devices, fitText);
  const short = full.replace('[среда:', '[');
  const level = levels.length ? effort : '—';
  const available = room - textWidth(shortName(model)) - textWidth(level);
  const badge = [full, short].find(label => textWidth(label) <= available) || '[среда]';
  const menuRoom = room - textWidth(badge);
  const effortText = fitText(level, Math.max(tight ? 1 : 2, menuRoom - 3), true);
  const modelText = fitText(shortName(model), menuRoom - textWidth(effortText), true);
  const menu = (id, x, value, label, options) => ({
    id: 'composer-' + id + '-' + key, type: 'menu', openUp: true, compact: true,
    x, y: box.y, width: textWidth(value) + 2,
    text: '[' + value + ']', label, options, disabled: !options.length,
  });
  const first = menu('model', box.x + edge, modelText, 'выбор модели', modelOptions);
  const space = { id: 'composer-space', type: 'text', x: first.x + first.width, y: box.y,
    width: 1, text: ' ' };
  const second = menu('effort', space.x + space.width, effortText, 'уровень усердия', effortOptions);
  const dot = { id: 'composer-dot', type: 'text', x: second.x + second.width, y: box.y,
    width: separator.length, text: separator, color: box.color };
  const workspace = {
    id: 'composer-workspace-' + key, type: 'button', x: dot.x + dot.width, y: box.y,
    width: textWidth(badge), text: badge, label: 'выбор среды',
    onActivate: () => openWorkspace(session),
  };
  return [first, space, second, dot, workspace];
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
