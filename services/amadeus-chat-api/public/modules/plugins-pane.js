import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';
import { pluginThumbnail } from './plugin-thumbnails.js?v=manifest1';
import { formatDateTimeFull } from './formatters.js';
import { formatPlatformName } from './plugin-manifest.js?v=media1';
import { actionButton } from './ui-actions.js';

export const PLUGIN_AGENT_PROMPT =
  'для создания и доработки плагинов Amadeus запроси MCP `plugins` (через `request_mcp`, если ещё не подключён) и вызови `read_plugin_guide`.';

export const PLUGIN_SETTINGS_EVENT = 'amadeus:open-plugin-settings';

const SIDEBAR_SETTINGS = Object.freeze({
  obamify: 'obamify-settings',
  'personal-mascot': 'personal-mascot-open',
});

export const PLUGIN_SORT_FIELDS = Object.freeze(['recommended', 'updated', 'created', 'author']);

const DESC_PREVIEW_ROWS = 3;

const SORT_LABELS = Object.freeze({
  recommended: Object.freeze({
    full: 'сортировка: сначала рекомендуемые',
    menu: 'сначала рекомендуемые',
    defaultDir: 'desc',
  }),
  updated: Object.freeze({
    full: 'сортировка: по дате обновления',
    menu: 'по дате обновления',
    defaultDir: 'desc',
  }),
  created: Object.freeze({
    full: 'сортировка: по дате загрузки',
    menu: 'по дате загрузки',
    defaultDir: 'desc',
  }),
  author: Object.freeze({
    full: 'сортировка: по автору',
    menu: 'по автору',
    defaultDir: 'asc',
  }),
});

export function normalizePluginsSort(raw) {
  const by = raw && Object.hasOwn(SORT_LABELS, raw.by) ? raw.by : 'recommended';
  const dir = raw?.dir === 'asc' || raw?.dir === 'desc' ? raw.dir : SORT_LABELS[by].defaultDir;
  return { by, dir };
}

function hasPluginTag(row, tag) {
  return Boolean(row && !row.localOnly && Array.isArray(row.tags) && row.tags.includes(tag));
}

function normalizeAuthor(raw) {
  const s = String(raw || '').trim().replace(/^@/, '').toLowerCase();
  return s === '—' ? '' : s;
}

function authorDisplayLabel(raw) {
  const s = String(raw || '').trim();
  return !s || s === '—' ? 'без автора' : s;
}

function matchesPluginQuery(row, tokens) {
  if (!tokens.length) return true;
  const hay = [row.name, row.id, row.authorName, row.description]
    .filter(Boolean)
    .join(' ')
    .toLowerCase();
  return tokens.every((tok) => hay.includes(tok));
}

function comparePlugins(a, b, sort) {
  const factor = sort.dir === 'asc' ? 1 : -1;
  if (sort.by === 'recommended') {
    const ra = hasPluginTag(a, 'recommended') ? 1 : 0;
    const rb = hasPluginTag(b, 'recommended') ? 1 : 0;
    if (ra !== rb) return (ra - rb) * factor;
    const upd = Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
    if (upd !== 0) return upd;
    return String(a.name || a.id || '').localeCompare(String(b.name || b.id || ''), 'ru');
  }
  if (sort.by === 'author') {
    const aa = normalizeAuthor(a.authorName);
    const ba = normalizeAuthor(b.authorName);
    if (!aa && !ba) {
      return Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
    }
    if (!aa) return 1;
    if (!ba) return -1;
    const cmp = aa.localeCompare(ba, 'ru');
    if (cmp !== 0) return cmp * factor;
    const upd = Number(b.updatedAt || 0) - Number(a.updatedAt || 0);
    if (upd !== 0) return upd;
    return String(a.name || a.id || '').localeCompare(String(b.name || b.id || ''), 'ru');
  }
  const ta = sort.by === 'created'
    ? Number(a.createdAt || a.updatedAt || 0)
    : Number(a.updatedAt || 0);
  const tb = sort.by === 'created'
    ? Number(b.createdAt || b.updatedAt || 0)
    : Number(b.updatedAt || 0);
  if (ta !== tb) return (ta - tb) * factor;
  return 0;
}

export function filterAndSortPlugins(rows, { query = '', sort = null } = {}) {
  const list = Array.isArray(rows) ? rows : [];
  const normSort = normalizePluginsSort(sort);
  const tokens = String(query || '')
    .trim()
    .toLowerCase()
    .split(/\s+/)
    .filter(Boolean);

  const catalog = [];
  const local = [];
  for (const row of list) {
    if (!row || !matchesPluginQuery(row, tokens)) continue;
    if (row.localOnly) local.push(row);
    else catalog.push(row);
  }
  catalog.sort((a, b) => comparePlugins(a, b, normSort));
  local.sort((a, b) => comparePlugins(a, b, normSort));
  return catalog.concat(local);
}

function formatMetaLine(author, dateStr, width) {
  const sep = ' · ';
  const full = author + sep + dateStr;
  if (textWidth(full) <= width) return full;
  const datePart = sep + dateStr;
  const datePartW = textWidth(datePart);
  if (width >= datePartW + 4) {
    return fitText(author, width - datePartW, true) + datePart;
  }
  return fitText(full, width, true);
}

function collectManifestSummary(row) {
  const m = row?.manifest;
  if (!m) return '';
  const summaryParts = [];
  if (Array.isArray(m.platforms) && m.platforms.length) {
    summaryParts.push('платформы: ' + m.platforms.map(formatPlatformName).join(', '));
  }
  if (Array.isArray(m.requires) && m.requires.length) {
    summaryParts.push('зависимости: ' + m.requires.join(', '));
  }
  if (Array.isArray(m.permissions) && m.permissions.length) {
    summaryParts.push('разрешения: ' + m.permissions.join(', '));
  }
  return summaryParts.join(' · ');
}

export function openLegacyPluginSettings(ctx, id) {
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    const ev = new CustomEvent(PLUGIN_SETTINGS_EVENT, { detail: id, cancelable: true });
    if (!window.dispatchEvent(ev)) return true;
  }
  const nodeId = SIDEBAR_SETTINGS[id];
  const frame = ctx.frame;
  if (nodeId && frame?.getNode) {
    const node =
      frame.getNode(nodeId) ||
      frame.getNode('scroll-sidebar-nav')?.view?.getNode?.(nodeId) ||
      frame.getNode('scroll-sessions')?.view?.getNode?.(nodeId);
    if (node?.item?.onActivate) {
      node.item.onActivate();
      return true;
    }
  }
  ctx.showNotice?.('настройки плагина недоступны');
  return false;
}

export function openPluginSettings(ctx, id) {
  if (ctx.pluginRuntime?.hasSettingsTab?.(id) && typeof ctx.openSettingsModal === 'function') {
    ctx.openSettingsModal(`plugin:${id}`);
    return;
  }
  openLegacyPluginSettings(ctx, id);
}

function layoutHeaderControls({
  span,
  isPromptCopied,
  sort,
  searchOpen,
  updateCount = 0,
  isUpdatingAll = false,
}) {
  const meta = SORT_LABELS[sort.by];
  const arrow = sort.dir === 'asc' ? '↑' : '↓';

  const showUpdate = updateCount > 0 || isUpdatingAll;
  const searchShort = '[⌕]';
  const searchFull = '[поиск]';
  const updShort = '[↻]';
  const updMid = isUpdatingAll ? '[↻…]' : `[↻ ${updateCount}]`;
  const updFull = isUpdatingAll ? '[обновление…]' : `[обновить: ${updateCount}]`;
  const copyShort = isPromptCopied ? '[✓]' : '[промпт]';
  const copyFull = isPromptCopied ? '[скопировано]' : '[копировать промпт]';
  const sortMin = `[${arrow}]`;
  const sortShort = '[сортировка]';
  const sortFull = `[${meta.full} ${arrow}]`;

  const fullTitleW = textWidth('плагины');
  const minTitleW = Math.min(fullTitleW, Math.max(3, Math.min(4, span - 4)));

  let updText = showUpdate ? updShort : null;
  let copyText = null;
  let sortText = null;
  let searchText = null;
  let titleReserve = minTitleW;

  const used = () => {
    const parts = [];
    if (updText) parts.push(updText);
    if (searchText) parts.push(searchText);
    if (copyText) parts.push(copyText);
    if (sortText) parts.push(sortText);
    return titleReserve + parts.reduce((acc, s) => acc + 1 + textWidth(s), 0);
  };

  if (used() + 1 + textWidth(searchShort) <= span) searchText = searchShort;
  if (used() + 1 + textWidth(sortMin) <= span) sortText = sortMin;
  if (used() + 1 + textWidth(copyShort) <= span) copyText = copyShort;

  if (titleReserve < fullTitleW && used() + (fullTitleW - titleReserve) <= span) {
    titleReserve = fullTitleW;
  }
  if (updText && used() + (textWidth(updFull) - textWidth(updText)) <= span) {
    updText = updFull;
  } else if (updText && used() + (textWidth(updMid) - textWidth(updText)) <= span) {
    updText = updMid;
  }
  if (copyText && used() + (textWidth(copyFull) - textWidth(copyText)) <= span) {
    copyText = copyFull;
  }
  if (sortText && used() + (textWidth(sortFull) - textWidth(sortText)) <= span) {
    sortText = sortFull;
  } else if (sortText && used() + (textWidth(sortShort) - textWidth(sortText)) <= span) {
    sortText = sortShort;
  }
  if (searchText && used() + (textWidth(searchFull) - textWidth(searchText)) <= span) {
    searchText = searchFull;
  }

  return { updText, copyText, sortText, searchText, searchOpen };
}

function buildCardActions(ctx, pane, row, innerW) {
  const { pluginRuntime } = ctx;
  const pState = pluginRuntime.state || {};
  const { id } = row;
  const busy = pState.changingId === id;
  const isInstalling = pState.installingId === id;
  const isUpdatingAll = Boolean(pState.updatingAll);
  const saved = Boolean(row.saved || row.installed);
  const canRemove = saved || Boolean(row.serverDraftOnly);

  const ask = (action) => {
    pane.pluginAction = { action, id, version: row.version, sha256: row.sha256 };
    ctx.draw();
  };

  const pending = pane.pluginAction;
  const action =
    pending?.id === id && pending.version === row.version && pending.sha256 === row.sha256
      ? pending.action
      : '';
  const confirming =
    (action === 'remove' && canRemove) ||
    (action === 'unpublish' && row.canUnpublish) ||
    (action === 'publish' && (row.localOnly || row.canPublishUpdate) && saved) ||
    (action === 'rollout' && !row.localOnly && row.canManageTags);

  if (confirming) {
    const close = () => {
      pane.pluginAction = null;
      ctx.draw();
    };
    const isPublishUpdate = action === 'publish' && !row.localOnly && Boolean(row.canPublishUpdate);
    const cancelText = innerW >= 18 ? '[отмена]' : '[×]';
    const confirmText =
      action === 'publish'
        ? isPublishUpdate
          ? innerW >= 20
            ? '[обновить]'
            : innerW >= 14
              ? '[да]'
              : '[✓]'
          : innerW >= 22
            ? '[опубликовать]'
            : innerW >= 14
              ? '[да]'
              : '[✓]'
        : action === 'rollout'
          ? innerW >= 20
            ? '[установить]'
            : innerW >= 14
              ? '[да]'
              : '[✓]'
          : innerW >= 18
            ? '[удалить]'
            : '[✓]';
    const prompt =
      action === 'publish'
        ? isPublishUpdate
          ? 'обновить плагин в общем списке для всех пользователей Amadeus?'
          : 'опубликовать код для всех пользователей Amadeus?'
        : action === 'rollout'
          ? 'установить плагин всем пользователям?'
          : action === 'unpublish'
            ? 'удалить из общего списка? установленные копии останутся на устройствах.'
            : row.serverDraftOnly
              ? 'удалить черновик плагина с сервера?'
              : row.localOnly
                ? 'удалить локальный плагин? его кода нет в общем списке.'
                : 'удалить только с этого устройства?';
    const isPositiveAction = action === 'publish' || action === 'rollout';
    return {
      prompt,
      primary: [
        {
          id: `plg-cancel-${id}`,
          text: cancelText,
          label: 'отмена',
          onActivate: close,
        },
        {
          id: `plg-confirm-${id}`,
          text: confirmText,
          label:
            action === 'publish'
              ? isPublishUpdate
                ? 'обновить в общем списке'
                : 'опубликовать'
              : action === 'rollout'
                ? 'установить всем'
                : 'удалить',
          intent: isPositiveAction ? 'success' : 'danger',
          disabled: Boolean(pState.changingId),
          onActivate: () => {
            close();
            if (action === 'publish') void pluginRuntime.publishLocal(row);
            else if (action === 'rollout') void pluginRuntime.rolloutPluginToAll?.(row);
            else if (action === 'unpublish') void pluginRuntime.unpublish(row);
            else void pluginRuntime.removeLocal(id);
          },
        },
      ],
      moreMenu: null,
    };
  }

  const hasSettings =
    Boolean(row.enabled) &&
    !row.issue &&
    (Boolean(row.hasSettings) || Object.hasOwn(SIDEBAR_SETTINGS, id));

  const menuOptions = [];
  if (hasSettings) {
    menuOptions.push({
      id: `plg-settings-${id}`,
      text: 'настройки',
      onActivate: () => openPluginSettings(ctx, id),
    });
  }
  if (!row.localOnly && row.canManageTags) {
    const isRecommended = hasPluginTag(row, 'recommended');
    const isPreinstalled = hasPluginTag(row, 'preinstalled');
    menuOptions.push(
      {
        id: `plg-tag-rec-${id}`,
        text: isRecommended ? '★ рекомендуемый' : '☆ рекомендуемый',
        disabled: Boolean(pState.changingId),
        onActivate: () => void pluginRuntime.togglePluginTag?.(row, 'recommended'),
      },
      {
        id: `plg-tag-pre-${id}`,
        text: isPreinstalled ? '● предустановленный' : '○ предустановленный',
        disabled: Boolean(pState.changingId),
        onActivate: () => void pluginRuntime.togglePluginTag?.(row, 'preinstalled'),
      },
      {
        id: `plg-rollout-${id}`,
        text: 'установить всем',
        disabled: Boolean(pState.changingId),
        onActivate: () => ask('rollout'),
      }
    );
  }
  if (saved) {
    menuOptions.push({
      id: `plg-rm-${id}`,
      text: 'удалить с устройства',
      intent: 'danger',
      disabled: busy,
      onActivate: () => ask('remove'),
    });
  } else if (row.serverDraftOnly) {
    menuOptions.push({
      id: `plg-rm-${id}`,
      text: 'удалить черновик',
      intent: 'danger',
      disabled: busy,
      onActivate: () => ask('remove'),
    });
  }
  if (row.localOnly && saved) {
    menuOptions.push({
      id: `plg-pub-${id}`,
      text: 'опубликовать',
      intent: 'success',
      disabled: Boolean(pState.changingId),
      onActivate: () => ask('publish'),
    });
  } else {
    if (row.canPublishUpdate && saved) {
      menuOptions.push({
        id: `plg-pub-${id}`,
        text: 'обновить в общем списке',
        intent: 'success',
        disabled: Boolean(pState.changingId),
        onActivate: () => ask('publish'),
      });
    }
    if (!row.localOnly && row.canUnpublish) {
      menuOptions.push({
        id: `plg-unpub-${id}`,
        text: 'удалить из общего списка',
        intent: 'danger',
        disabled: Boolean(pState.changingId),
        onActivate: () => ask('unpublish'),
      });
    }
  }

  const moreMenu = menuOptions.length
    ? {
        id: `plg-more-${id}`,
        type: 'menu',
        compact: true,
        text: '[···]',
        width: textWidth('[···]'),
        label: 'действия с плагином',
        options: menuOptions,
      }
    : null;

  const primary = [];
  const moreReserve = moreMenu ? moreMenu.width + 1 : 0;

  if (!saved) {
    primary.push({
      id: `plg-inst-${id}`,
      text: isInstalling ? '[установка…]' : '[установить]',
      label: isInstalling ? 'установка…' : 'установить',
      intent: 'success',
      disabled: isInstalling || isUpdatingAll,
      onActivate: () => void pluginRuntime.installFromCatalog(id),
    });
  } else {
    if (row.hasUpdate) {
      primary.push({
        id: `plg-upd-${id}`,
        text: isInstalling ? '[обновление…]' : '[обновить]',
        label: isInstalling ? 'обновление…' : 'обновить',
        intent: 'success',
        disabled: isInstalling || isUpdatingAll,
        onActivate: () => void pluginRuntime.installFromCatalog(id),
      });
    }
    const isSetup = Boolean(row.issue?.setup);
    const setupRoom = innerW - moreReserve - (row.hasUpdate ? textWidth(primary[0].text) + 1 : 0);
    const toggleText = row.starting
      ? '[запуск…]'
      : isSetup
        ? setupRoom >= 21
          ? '[завершить установку]'
          : innerW >= 11
            ? '[завершить]'
            : '[!]'
        : row.issue
          ? '[повторить]'
          : row.enabled
            ? '[выкл]'
            : '[вкл]';
    const toggleLabel = row.starting
      ? 'запуск…'
      : isSetup
        ? 'завершить установку'
        : row.issue
          ? 'повторить запуск'
          : row.enabled
            ? 'выключить'
            : 'включить';
    primary.push({
      id: `plg-tgl-${id}`,
      text: toggleText,
      label: toggleLabel,
      disabled: Boolean(row.starting),
      intent: !row.enabled || row.issue ? 'success' : undefined,
      onActivate: () => void pluginRuntime.setEnabled(id, !row.enabled),
    });
  }

  return { prompt: '', primary, moreMenu };
}

// FrameMono showcase card: fixed-height header + faded foldable body (incl. long
// issue/compat/description details) + centered divider toggle + 1-row footer.
function renderPluginCard(
  items,
  ctx,
  pane,
  row,
  { prompt, primary, moreMenu },
  { x, y: top, width, imageH, expanded, sortBy }
) {
  const { id } = row;
  const innerX = x + 2;
  const innerW = Math.max(4, width - 4);
  const box = {
    id: `plg-card-${id}`,
    type: 'box',
    x,
    y: top,
    width,
    color: PALETTE.line,
    dividers: [],
  };

  items.push(box, {
    id: `plg-thumb-${id}`,
    type: 'image',
    x: innerX,
    y: top + 1,
    width: innerW,
    height: imageH,
    src: pluginThumbnail(id, row.icon),
    fit: 'contain',
    label: row.name,
  });

  let line = top + 1 + imageH;
  const addText = (key, value, color, extra = null) => {
    items.push({
      id: `plg-${key}-${id}`,
      type: 'text',
      x: innerX,
      y: line++,
      width: innerW,
      text: fitText(value, innerW, true),
      color,
      ...(extra || {}),
    });
  };
  const addWrapped = (key, value, color) => {
    const wrapped = wrapWords(value, innerW);
    wrapped.forEach((part, i) => {
      items.push({
        id: `plg-${key}-${i}-${id}`,
        type: 'text',
        x: innerX,
        y: line++,
        width: innerW,
        text: fitText(part, innerW, true),
        color,
      });
    });
    return wrapped.length;
  };

  const isRecommended = hasPluginTag(row, 'recommended');
  const titleText = row.name || id;
  if (isRecommended && innerW >= 3) {
    const titleW = Math.max(1, innerW - 2);
    items.push(
      {
        id: `plg-lbl-${id}`,
        type: 'text',
        x: innerX,
        y: line,
        width: titleW,
        text: fitText(titleText, titleW, true),
        color: PALETTE.foreground,
        bold: true,
      },
      {
        id: `plg-rec-${id}`,
        type: 'text',
        x: innerX + innerW - 1,
        y: line,
        width: 1,
        text: '★',
        color: PALETTE.amber,
        label: 'рекомендуемый плагин',
      }
    );
    line++;
  } else {
    addText('lbl', titleText, PALETTE.foreground, { bold: true });
  }

  const author = row.authorName || '—';
  const dateTs = sortBy === 'created' ? row.createdAt || row.updatedAt : row.updatedAt;
  const dateStr = formatDateTimeFull(dateTs);
  const metaText = sortBy === 'author' ? dateStr : formatMetaLine(author, dateStr, innerW);
  addText('meta', metaText, PALETTE.dim);

  const incompatible = Boolean(row.compatibility && !row.compatibility.ok);
  const statusText = row.issue?.setup
    ? 'не готов'
    : row.issue
      ? 'ошибка запуска'
      : row.starting
        ? 'запуск…'
        : row.hasUpdate
          ? 'есть обновление'
          : row.canPublishUpdate
            ? row.enabled
              ? '● включён · черновик'
              : '○ выключен · черновик'
            : row.enabled
              ? '● включён'
              : row.saved || row.installed
                ? '○ выключен'
                : row.serverDraftOnly
                  ? 'черновик'
                  : incompatible
                    ? 'недоступен'
                    : '';
  const statusColor = row.issue?.setup || row.starting || row.hasUpdate || row.canPublishUpdate
    ? PALETTE.amber
    : row.issue
      ? PALETTE.negative
      : row.enabled
        ? PALETTE.green
        : PALETTE.muted;
  if (statusText) addText('status', statusText, statusColor);
  else line += 1;

  // All long text (issue/compat notes + description) belongs to the foldable body so
  // collapsed cards keep a uniform height and never stretch sibling cards.
  const bodyLines = [];
  if (!prompt && row.issue?.message) {
    const col = row.issue.setup ? PALETTE.amber : PALETTE.negative;
    wrapWords(row.issue.message, innerW).forEach((text, i) => {
      bodyLines.push({ id: `plg-issue-${i}-${id}`, text, color: col, isDetail: true });
    });
  } else if (!prompt && incompatible && row.compatibility.reasons?.[0]) {
    wrapWords(row.compatibility.reasons[0], innerW).forEach((text, i) => {
      bodyLines.push({ id: `plg-compat-${i}-${id}`, text, color: PALETTE.negative, isDetail: true });
    });
  }
  const description = row.description || 'описание пока не добавлено';
  const descLines = wrapWords(description, innerW);
  descLines.forEach((text, i) => {
    bodyLines.push({
      id: `plg-description-${i}-${id}`,
      collapsedId: `plg-summary-${i}-${id}`,
      text,
      color: null,
      isDetail: false,
    });
  });

  const manifestSummary = collectManifestSummary(row);
  const bodyOverflow = bodyLines.length > DESC_PREVIEW_ROWS;
  const canExpand = bodyOverflow || Boolean(manifestSummary);
  const isExpanded = Boolean(expanded && canExpand);

  if (prompt) {
    const count = addWrapped('prompt', prompt, PALETTE.foreground);
    if (count < DESC_PREVIEW_ROWS) line += DESC_PREVIEW_ROWS - count;
  } else if (isExpanded) {
    bodyLines.forEach((entry) => {
      items.push({
        id: entry.id,
        type: 'text',
        x: innerX,
        y: line++,
        width: innerW,
        text: fitText(entry.text, innerW, true),
        color: entry.color || PALETTE.foreground,
      });
    });
    if (manifestSummary) {
      addWrapped('manifest', manifestSummary, PALETTE.muted);
    }
  } else {
    const shown = bodyLines.slice(0, DESC_PREVIEW_ROWS);
    shown.forEach((entry, i) => {
      const alpha = bodyOverflow && i >= DESC_PREVIEW_ROWS - 2
        ? i === DESC_PREVIEW_ROWS - 1
          ? 0.40
          : 0.65
        : 1;
      items.push({
        id: entry.collapsedId || entry.id,
        type: 'text',
        x: innerX,
        y: line++,
        width: innerW,
        text: fitText(entry.text, innerW, !bodyOverflow),
        color: entry.color || PALETTE.muted,
        ...(alpha < 1 ? { alpha } : {}),
      });
    });
    if (shown.length < DESC_PREVIEW_ROWS) {
      line += DESC_PREVIEW_ROWS - shown.length;
    }
  }

  const dividerY = line++;
  box.dividers.push(dividerY - top);

  if (!prompt && canExpand) {
    const toggleText = isExpanded
      ? innerW >= 10
        ? '[свернуть]'
        : '[▴]'
      : innerW >= 20
        ? '[показать полностью]'
        : innerW >= 10
          ? '[показать]'
          : '[▾]';
    const toggleW = textWidth(toggleText);
    const toggleX = x + Math.max(1, Math.floor((width - toggleW) / 2));
    items.push({
      id: `plg-desc-${id}`,
      type: 'button',
      x: toggleX,
      y: dividerY,
      text: toggleText,
      color: PALETTE.muted,
      label: isExpanded ? 'свернуть описание' : 'показать полностью',
      onActivate: () => {
        pane.pluginDescriptionId = isExpanded ? '' : id;
        ctx.draw();
      },
    });
  }

  let bx = innerX;
  for (const btn of primary) {
    const bw = textWidth(btn.text);
    if (bx > innerX && bx + bw > innerX + innerW) {
      bx = innerX;
      line += 1;
    }
    items.push({ ...btn, type: 'button', x: bx, y: line });
    bx += bw + 1;
  }

  if (moreMenu) {
    const mw = moreMenu.width;
    const rightX = innerX + innerW - mw;
    if (bx <= rightX) {
      items.push({ ...moreMenu, x: rightX, y: line });
    } else {
      line += 1;
      items.push({ ...moreMenu, x: innerX, y: line });
    }
  }
  line += 1;

  box.height = line - top + 1;
  return top + box.height;
}

function pushSectionDivider(scrollItems, id, label, y, width) {
  const prefix = '──';
  const maxLbl = Math.max(1, width - textWidth(prefix) - 2);
  const badge = ' ' + fitText(label || 'без автора', maxLbl, true) + ' ';
  const fill = Math.max(0, width - textWidth(prefix) - textWidth(badge));
  scrollItems.push({
    id,
    type: 'rich',
    x: 1,
    y,
    width,
    runs: [
      { text: prefix, color: PALETTE.line },
      { text: badge, color: PALETTE.foreground, bold: true },
      ...(fill > 0 ? [{ text: '─'.repeat(fill), color: PALETTE.line }] : []),
    ],
  });
}

function groupByAuthor(rows) {
  const groups = [];
  for (const row of rows) {
    const key = normalizeAuthor(row.authorName);
    const last = groups[groups.length - 1];
    if (last && last.key === key) {
      last.rows.push(row);
    } else {
      groups.push({ key, label: authorDisplayLabel(row.authorName), rows: [row] });
    }
  }
  return groups;
}

export function buildPluginsPaneItems(
  ctx,
  pane,
  width,
  height,
  headerReserve = 0,
  headerInset = 0,
  sheet = null
) {
  const { pluginRuntime } = ctx;
  const pState = pluginRuntime.state || {};
  const allRows = pluginRuntime.getUnifiedList();

  const searchState = pane.pluginsSearch || { open: false, query: '' };
  const searchOpen = Boolean(searchState.open);
  const query = searchOpen ? String(searchState.query || '') : '';
  const sort = normalizePluginsSort(pane.pluginsSort);
  const rows = filterAndSortPlugins(allRows, { query, sort });

  const dividers = searchOpen ? [2, 4] : [2];
  if (sheet) dividers.push(sheet.dividerY);
  const bodyBottom = sheet ? sheet.dividerY : height - 1;

  const items = [
    {
      id: 'box-plugins',
      type: 'box',
      x: 0,
      y: 0,
      width,
      height,
      color: PALETTE.line,
      dividers,
    },
  ];

  const yHdr = 1;
  const titleX = 2 + headerInset;
  const headerEnd = Math.max(titleX + 4, width - 2 - headerReserve);
  const span = Math.max(4, headerEnd - titleX);

  const isPromptCopied = ctx.state?.copiedCodeKey === 'plugin-prompt';
  const updateCount = allRows.reduce(
    (acc, r) => acc + ((r?.saved || r?.installed) && r?.hasUpdate ? 1 : 0),
    0
  );
  const isUpdatingAll = Boolean(pState.updatingAll);
  const hdr = layoutHeaderControls({
    span,
    isPromptCopied,
    sort,
    searchOpen,
    updateCount,
    isUpdatingAll,
  });

  const selectSort = (field) => {
    const cur = normalizePluginsSort(pane.pluginsSort);
    if (cur.by === field) {
      pane.pluginsSort = { by: field, dir: cur.dir === 'asc' ? 'desc' : 'asc' };
    } else {
      pane.pluginsSort = { by: field, dir: SORT_LABELS[field].defaultDir };
    }
    ctx.draw();
  };

  const toggleSearch = () => {
    if (!pane.pluginsSearch) pane.pluginsSearch = { open: false, query: '' };
    if (pane.pluginsSearch.open) {
      pane.pluginsSearch.open = false;
      pane.pluginsSearch.query = '';
      ctx.draw();
    } else {
      pane.pluginsSearch.open = true;
      ctx.draw();
      if (typeof ctx.focusPluginsSearch === 'function') {
        ctx.focusPluginsSearch(pane);
      } else {
        setTimeout(() => ctx.frame?.focus?.('plg-search-in'), 0);
      }
    }
  };

  // Place controls right-to-left so search sits at the far right end:
  // [сортировка] [копировать промпт] [обновить: n] [поиск]
  let cursor = headerEnd;
  const headerControls = [];

  if (hdr.searchText) {
    const searchBtn = actionButton('search', {
      id: 'plg-search',
      x: 0,
      y: yHdr,
      room: textWidth(hdr.searchText),
      onActivate: toggleSearch,
    });
    const searchX = Math.max(titleX + 2, cursor - textWidth(searchBtn.text));
    cursor = searchX;
    searchBtn.x = searchX;
    searchBtn.buttonSurface = 'header';
    searchBtn.label = searchOpen ? 'скрыть поиск плагинов' : 'поиск по плагинам';
    if (searchOpen) searchBtn.color = PALETTE.amber;
    headerControls.push(searchBtn);
  }

  if (hdr.updText) {
    const updGap = headerControls.length ? 1 : 0;
    const updX = Math.max(titleX + 2, cursor - updGap - textWidth(hdr.updText));
    cursor = updX;
    headerControls.push({
      id: 'plg-update-all',
      type: 'button',
      x: updX,
      y: yHdr,
      text: hdr.updText,
      buttonSurface: 'header',
      intent: 'success',
      disabled: isUpdatingAll || Boolean(pState.installingId),
      label: isUpdatingAll
        ? 'обновление плагинов…'
        : `обновить установленные плагины: ${updateCount}`,
      onActivate: () => void pluginRuntime.updateAllInstalled?.(),
    });
  }

  if (hdr.copyText) {
    const copyGap = headerControls.length ? 1 : 0;
    const copyX = cursor - copyGap - textWidth(hdr.copyText);
    cursor = copyX;
    headerControls.push({
      id: 'plg-copy-prompt',
      type: 'button',
      x: copyX,
      y: yHdr,
      text: hdr.copyText,
      buttonSurface: 'header',
      label: 'копировать промпт для агента',
      onActivate: () => {
        if (typeof ctx.copyPluginPrompt === 'function') {
          ctx.copyPluginPrompt(PLUGIN_AGENT_PROMPT);
        } else if (typeof ctx.copyTextToClipboard === 'function') {
          ctx.copyTextToClipboard(PLUGIN_AGENT_PROMPT);
          ctx.showNotice?.('промпт для плагинов скопирован');
        } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
          navigator.clipboard.writeText(PLUGIN_AGENT_PROMPT).catch(() => {});
          ctx.showNotice?.('промпт для плагинов скопирован');
        }
      },
    });
  }

  if (hdr.sortText) {
    const arrow = sort.dir === 'asc' ? '↑' : '↓';
    const sortGap = headerControls.length ? 1 : 0;
    const sortX = cursor - sortGap - textWidth(hdr.sortText);
    cursor = sortX;
    headerControls.push({
      id: 'plg-sort',
      type: 'menu',
      compact: true,
      x: sortX,
      y: yHdr,
      text: hdr.sortText,
      width: textWidth(hdr.sortText),
      buttonSurface: 'header',
      label: `сортировка: ${SORT_LABELS[sort.by].menu} (${sort.dir === 'asc' ? 'по возрастанию' : 'по убыванию'})`,
      options: PLUGIN_SORT_FIELDS.map((field) => ({
        text:
          (sort.by === field ? '● ' : '  ') +
          SORT_LABELS[field].menu +
          (sort.by === field ? ' ' + arrow : ''),
        onActivate: () => selectSort(field),
      })),
    });
  }

  const titleW = Math.max(1, cursor - titleX - (headerControls.length ? 1 : 0));
  items.push({
    id: 'plg-title',
    type: 'text',
    x: titleX,
    y: yHdr,
    width: titleW,
    text: fitText('плагины', titleW, true),
    color: PALETTE.foreground,
  });
  for (let i = headerControls.length - 1; i >= 0; i--) {
    items.push(headerControls[i]);
  }

  if (searchOpen) {
    const syBar = 3;
    const barLeft = 2;
    const barRight = Math.max(barLeft + 6, width - 2);
    const barSpan = barRight - barLeft;
    const clearTxt = '[×]';
    const clearX = barRight - textWidth(clearTxt);
    const trimmed = query.trim();
    const cntStr = trimmed ? `${rows.length}/${allRows.length}` : '';
    const showCnt = Boolean(cntStr) && barSpan >= 18;
    const cntW = showCnt ? textWidth(cntStr) : 0;
    const cntX = showCnt ? clearX - 1 - cntW : clearX;
    const showLbl = barSpan >= 28;
    const lblTxt = 'найти:';
    const inX = showLbl ? barLeft + textWidth(lblTxt) + 1 : barLeft;
    const inRight = showCnt ? cntX - 1 : clearX - 1;
    const inW = Math.max(4, inRight - inX);

    if (showLbl) {
      items.push({
        id: 'plg-search-lbl',
        type: 'text',
        x: barLeft,
        y: syBar,
        width: textWidth(lblTxt),
        text: lblTxt,
        color: PALETTE.muted,
      });
    }
    items.push({
      id: 'plg-search-in',
      type: 'input',
      x: inX,
      y: syBar,
      width: inW,
      value: query,
      placeholder: 'поиск плагинов…',
      label: 'поиск по плагинам',
      maxLength: 80,
      onInput: (v) => {
        if (!pane.pluginsSearch) pane.pluginsSearch = { open: true, query: '' };
        pane.pluginsSearch.query = v;
        ctx.draw();
      },
    });
    if (showCnt) {
      items.push({
        id: 'plg-search-cnt',
        type: 'text',
        x: cntX,
        y: syBar,
        width: cntW,
        text: cntStr,
        color: rows.length > 0 ? PALETTE.foreground : PALETTE.dim,
      });
    }
    items.push({
      id: 'plg-search-clear',
      type: 'button',
      x: clearX,
      y: syBar,
      text: clearTxt,
      buttonSurface: 'header',
      label: trimmed ? 'очистить поиск' : 'закрыть поиск',
      onActivate: () => {
        if (!pane.pluginsSearch) return;
        if (pane.pluginsSearch.query) {
          pane.pluginsSearch.query = '';
          ctx.draw();
          if (typeof ctx.focusPluginsSearch === 'function') ctx.focusPluginsSearch(pane);
          else setTimeout(() => ctx.frame?.focus?.('plg-search-in'), 0);
        } else {
          pane.pluginsSearch.open = false;
          ctx.draw();
        }
      },
    });
  }

  const scrollX = 1;
  const scrollY = searchOpen ? 5 : 3;
  const scrollW = Math.max(10, width - 1);
  const scrollH = Math.max(2, bodyBottom - scrollY);
  const gridW = Math.max(8, scrollW - 3);

  const scrollItems = [];
  let cy = 0;

  if (pState.catalogLoading && !allRows.length) {
    scrollItems.push({
      id: 'plg-loading',
      type: 'text',
      x: 1,
      y: cy++,
      width: gridW,
      text: 'загрузка…',
      color: PALETTE.muted,
    });
  } else if (!allRows.length) {
    scrollItems.push({
      id: 'plg-empty',
      type: 'text',
      x: 1,
      y: cy++,
      width: gridW,
      text: 'пусто',
      color: PALETTE.dim,
    });
  } else if (!rows.length) {
    scrollItems.push({
      id: 'plg-search-empty',
      type: 'text',
      x: 1,
      y: cy++,
      width: gridW,
      text: fitText('ничего не найдено', gridW, true),
      color: PALETTE.muted,
    });
    cy += 1;
    const resetTxt = textWidth('[сбросить поиск]') <= gridW ? '[сбросить поиск]' : '[сбросить]';
    scrollItems.push({
      id: 'plg-search-reset',
      type: 'button',
      x: 1,
      y: cy++,
      text: resetTxt,
      label: 'сбросить поиск',
      onActivate: () => {
        if (pane.pluginsSearch) {
          pane.pluginsSearch.query = '';
          ctx.draw();
        }
      },
    });
  } else {
    const columns = gridW >= 118 ? 4 : gridW >= 88 ? 3 : gridW >= 58 ? 2 : 1;
    const gapX = 1;
    const cardW = Math.max(8, Math.floor((gridW - (columns - 1) * gapX) / columns));
    const innerCardW = Math.max(4, cardW - 4);
    const metrics = ctx.getCellMetrics?.() || ctx.frame || {};
    const cellWidth = Number(metrics.cellWidth) || 8;
    const cellHeight = Number(metrics.cellHeight) || 14;
    const imageH = Math.max(2, Math.min(7, Math.round((innerCardW * cellWidth) / (2.1 * cellHeight))));

    const catalogRows = rows.filter((r) => !r.localOnly);
    const localRows = rows.filter((r) => r.localOnly);

    const renderGroup = (group) => {
      for (let i = 0; i < group.length; i += columns) {
        const rowTop = cy;
        let rowBottom = rowTop;
        for (let col = 0; col < columns && i + col < group.length; col++) {
          const row = group[i + col];
          const cardX = 1 + col * (cardW + gapX);
          const expanded = pane.pluginDescriptionId === row.id;
          const actions = buildCardActions(ctx, pane, row, innerCardW);
          const bottom = renderPluginCard(scrollItems, ctx, pane, row, actions, {
            x: cardX,
            y: rowTop,
            width: cardW,
            imageH,
            expanded,
            sortBy: sort.by,
          });
          if (bottom > rowBottom) rowBottom = bottom;
        }
        cy = rowBottom + 1;
      }
    };

    if (sort.by === 'author' && catalogRows.length) {
      const groups = groupByAuthor(catalogRows);
      groups.forEach((grp, idx) => {
        pushSectionDivider(scrollItems, `plg-author-sep-${idx}`, grp.label, cy++, gridW);
        renderGroup(grp.rows);
      });
    } else {
      renderGroup(catalogRows);
    }

    if (localRows.length) {
      pushSectionDivider(scrollItems, 'plg-local-header', 'локальные плагины', cy++, gridW);
      renderGroup(localRows);
    }
  }

  items.push({
    id: 'scroll-plugins',
    type: 'scroll',
    x: scrollX,
    y: scrollY,
    width: scrollW,
    height: scrollH,
    label: 'список плагинов',
    contentRows: Math.max(scrollH, cy),
    items: scrollItems,
  });

  if (sheet) items.push(...sheet.items);
  return items;
}
