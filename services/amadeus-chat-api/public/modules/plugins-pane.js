import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';
import { pluginThumbnail } from './plugin-thumbnails.js?v=manifest1';
import { formatDateTimeFull } from './formatters.js';
import { formatPlatformName } from './plugin-manifest.js?v=llm1';
import { actionButton } from './ui-actions.js';

export const PLUGIN_AGENT_PROMPT =
  'для создания и доработки плагинов Amadeus запроси MCP `plugins` (через `request_mcp`, если ещё не подключён) и вызови `read_plugin_guide`.';

export const PLUGIN_SETTINGS_EVENT = 'amadeus:open-plugin-settings';

const SIDEBAR_SETTINGS = Object.freeze({
  obamify: 'obamify-settings',
  'personal-mascot': 'personal-mascot-open',
});

export const PLUGIN_SORT_FIELDS = Object.freeze(['updated', 'created', 'author']);

const SORT_LABELS = Object.freeze({
  updated: Object.freeze({ full: 'обновление', short: 'обн', menu: 'по обновлению', defaultDir: 'desc' }),
  created: Object.freeze({ full: 'загрузка', short: 'загр', menu: 'по загрузке', defaultDir: 'desc' }),
  author: Object.freeze({ full: 'автор', short: 'авт', menu: 'по автору', defaultDir: 'asc' }),
});

export function normalizePluginsSort(raw) {
  const by = raw && Object.hasOwn(SORT_LABELS, raw.by) ? raw.by : 'updated';
  const dir = raw?.dir === 'asc' || raw?.dir === 'desc' ? raw.dir : SORT_LABELS[by].defaultDir;
  return { by, dir };
}

function normalizeAuthor(raw) {
  const s = String(raw || '').trim().replace(/^@/, '').toLowerCase();
  return s === '—' ? '' : s;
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

function shortSummary(description) {
  const raw = String(description || '').trim();
  if (!raw) return 'описание пока не добавлено';
  const firstPara = raw.split(/\r?\n/)[0].replace(/\s+/g, ' ').trim();
  if (!firstPara) return 'описание пока не добавлено';
  return firstPara.split(/(?<=[.!?])\s+/, 1)[0] || firstPara;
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

function openPluginSettings(ctx, id) {
  if (typeof window !== 'undefined' && typeof CustomEvent === 'function') {
    const ev = new CustomEvent(PLUGIN_SETTINGS_EVENT, { detail: id, cancelable: true });
    if (!window.dispatchEvent(ev)) return;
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
      return;
    }
  }
  ctx.showNotice?.('настройки плагина недоступны');
}

function layoutHeaderControls({ span, isPromptCopied, sort, searchOpen }) {
  const meta = SORT_LABELS[sort.by];
  const arrow = sort.dir === 'asc' ? '↑' : '↓';

  const refShort = '[↻]';
  const refFull = '[обновить]';
  const copyShort = isPromptCopied ? '[✓]' : '[промпт]';
  const copyFull = isPromptCopied ? '[скопировано]' : '[копировать промпт]';
  const sortMin = `[${arrow}]`;
  const sortShort = `[${meta.short} ${arrow}]`;
  const sortFull = `[${meta.full} ${arrow}]`;
  const searchShort = '[⌕]';
  const searchFull = '[поиск]';

  const fullTitleW = textWidth('плагины');
  const minTitleW = Math.min(fullTitleW, Math.max(3, Math.min(4, span - 4)));

  let refText = refShort;
  let copyText = null;
  let sortText = null;
  let searchText = null;
  let titleReserve = minTitleW;

  const used = () => {
    const parts = [refText];
    if (copyText) parts.push(copyText);
    if (sortText) parts.push(sortText);
    if (searchText) parts.push(searchText);
    return titleReserve + parts.reduce((acc, s) => acc + 1 + textWidth(s), 0);
  };

  // Fit compact controls in priority order: refresh -> search -> sort -> copy prompt.
  if (used() + 1 + textWidth(searchShort) <= span) searchText = searchShort;
  if (used() + 1 + textWidth(sortMin) <= span) sortText = sortMin;
  if (used() + 1 + textWidth(copyShort) <= span) copyText = copyShort;

  // Progressively expand labels when width allows.
  if (titleReserve < fullTitleW && used() + (fullTitleW - titleReserve) <= span) {
    titleReserve = fullTitleW;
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
  if (used() + (textWidth(refFull) - textWidth(refText)) <= span) {
    refText = refFull;
  }

  return { refText, copyText, sortText, searchText, searchOpen };
}

function buildCardButtons(ctx, pane, row, innerW) {
  const { pluginRuntime } = ctx;
  const pState = pluginRuntime.state || {};
  const { id } = row;
  const busy = pState.changingId === id;
  const isInstalling = pState.installingId === id;
  const expanded = pane.pluginDescriptionId === id;
  const saved = Boolean(row.saved || row.installed);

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
    (action === 'remove' && saved) ||
    (action === 'unpublish' && row.canUnpublish) ||
    (action === 'publish' && row.localOnly);

  if (confirming) {
    const close = () => {
      pane.pluginAction = null;
      ctx.draw();
    };
    const cancelText = innerW >= 18 ? '[отмена]' : '[×]';
    const confirmText =
      action === 'publish'
        ? innerW >= 22
          ? '[опубликовать]'
          : innerW >= 14
            ? '[да]'
            : '[✓]'
        : innerW >= 18
          ? '[удалить]'
          : '[✓]';
    const prompt =
      action === 'publish'
        ? 'опубликовать код для всех пользователей Amadeus?'
        : action === 'unpublish'
          ? 'удалить из общего списка? установленные копии останутся на устройствах.'
          : row.localOnly
            ? 'удалить локальный плагин? его кода нет в общем списке.'
            : 'удалить только с этого устройства?';
    return {
      prompt,
      buttons: [
        {
          id: `plg-cancel-${id}`,
          text: cancelText,
          label: 'отмена',
          onActivate: close,
        },
        {
          id: `plg-confirm-${id}`,
          text: confirmText,
          label: action === 'publish' ? 'опубликовать' : 'удалить',
          intent: action === 'publish' ? 'success' : 'danger',
          disabled: Boolean(pState.changingId),
          onActivate: () => {
            close();
            if (action === 'publish') void pluginRuntime.publishLocal(row);
            else if (action === 'unpublish') void pluginRuntime.unpublish(row);
            else void pluginRuntime.removeLocal(id);
          },
        },
      ],
    };
  }

  const buttons = [];
  const hasSettings =
    Boolean(row.enabled) &&
    !row.issue &&
    (Boolean(row.hasSettings) || Object.hasOwn(SIDEBAR_SETTINGS, id));

  if (!saved) {
    buttons.push({
      id: `plg-inst-${id}`,
      text: isInstalling ? '[установка…]' : '[установить]',
      label: isInstalling ? 'установка…' : 'установить',
      intent: 'success',
      disabled: isInstalling,
      onActivate: () => void pluginRuntime.installFromCatalog(id),
    });
  } else {
    if (row.hasUpdate) {
      buttons.push({
        id: `plg-upd-${id}`,
        text: isInstalling ? '[обновление…]' : '[обновить]',
        label: isInstalling ? 'обновление…' : 'обновить',
        intent: 'success',
        disabled: isInstalling,
        onActivate: () => void pluginRuntime.installFromCatalog(id),
      });
    }
    const isSetup = Boolean(row.issue?.setup);
    const toggleText = row.starting
      ? '[запуск…]'
      : isSetup
        ? innerW >= 21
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
    buttons.push({
      id: `plg-tgl-${id}`,
      text: toggleText,
      label: toggleLabel,
      disabled: Boolean(row.starting),
      intent: !row.enabled || row.issue ? 'success' : undefined,
      onActivate: () => void pluginRuntime.setEnabled(id, !row.enabled),
    });
  }

  if (hasSettings) {
    buttons.push({
      id: `plg-settings-${id}`,
      text: '[настройки]',
      label: 'настройки плагина',
      onActivate: () => openPluginSettings(ctx, id),
    });
  }

  buttons.push({
    id: `plg-desc-${id}`,
    text: expanded ? '[свернуть]' : '[описание]',
    label: expanded ? 'свернуть описание' : 'описание',
    onActivate: () => {
      pane.pluginDescriptionId = expanded ? '' : id;
      ctx.draw();
    },
  });

  if (saved) {
    buttons.push({
      id: `plg-rm-${id}`,
      text: '[удалить]',
      label: 'удалить с устройства',
      intent: 'danger',
      disabled: busy,
      onActivate: () => ask('remove'),
    });
  }

  if (row.localOnly) {
    buttons.push({
      id: `plg-pub-${id}`,
      text: innerW >= 14 ? '[опубликовать]' : '[опубл.]',
      label: 'опубликовать',
      intent: 'success',
      disabled: Boolean(pState.changingId),
      onActivate: () => ask('publish'),
    });
  } else if (row.canUnpublish) {
    buttons.push({
      id: `plg-unpub-${id}`,
      text: innerW >= 13 ? '[из каталога]' : '[снять]',
      label: 'удалить из общего списка',
      intent: 'danger',
      disabled: Boolean(pState.changingId),
      onActivate: () => ask('unpublish'),
    });
  }

  return { prompt: '', buttons };
}

// FrameMono showcase card: pure monospace grid + cover image + bold title + readable buttons.
function renderPluginCard(items, row, buttons, { x, y: top, width, imageH, expanded, prompt, sortBy }) {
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

  addText('lbl', row.name || id, PALETTE.foreground, { bold: true });

  const description = row.description || 'описание пока не добавлено';
  if (prompt) {
    const count = addWrapped('prompt', prompt, PALETTE.foreground);
    if (count < 2) line += 2 - count;
  } else if (expanded) {
    addWrapped('description', description, PALETTE.foreground);
    if (row.manifest) {
      const m = row.manifest;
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
      if (summaryParts.length) {
        addWrapped('manifest', summaryParts.join(' · '), PALETTE.muted);
      }
    }
  } else {
    const summary = shortSummary(description);
    const wrapped = wrapWords(summary, innerW);
    if (wrapped[0]) {
      addText('summary-0', wrapped[0], PALETTE.muted);
    } else {
      line += 1;
    }
    if (wrapped.length > 1) {
      addText('summary-1', wrapped.slice(1).join(' '), PALETTE.muted);
    } else {
      line += 1;
    }
  }

  const incompatible = Boolean(row.compatibility && !row.compatibility.ok);
  if (!prompt && row.issue) {
    const prefix = row.issue.setup ? 'не готов · ' : 'ошибка запуска · ';
    addWrapped('issue', prefix + row.issue.message, row.issue.setup ? PALETTE.amber : PALETTE.negative);
  } else if (!prompt && incompatible && row.compatibility.reasons?.[0]) {
    addWrapped('compat', 'не подходит · ' + row.compatibility.reasons[0], PALETTE.negative);
  } else {
    const statusText = row.starting
      ? 'запуск…'
      : row.hasUpdate
        ? 'есть обновление'
        : row.enabled
          ? '● включён'
          : row.saved || row.installed
            ? '○ выключен'
            : incompatible
              ? 'недоступен'
              : '';
    const statusColor = row.starting || row.hasUpdate
      ? PALETTE.amber
      : row.enabled
        ? PALETTE.green
        : PALETTE.muted;
    if (statusText) addText('status', statusText, statusColor);
    else line += 1;
  }

  const author = row.authorName || '—';
  const dateTs = sortBy === 'created' ? row.createdAt || row.updatedAt : row.updatedAt;
  const dateStr = formatDateTimeFull(dateTs);
  addText('meta', formatMetaLine(author, dateStr, innerW), PALETTE.dim);

  box.dividers.push(line++ - top);

  let bx = innerX;
  for (const btn of buttons) {
    const bw = textWidth(btn.text);
    if (bx > innerX && bx + bw > innerX + innerW) {
      bx = innerX;
      line += 1;
    }
    items.push({ ...btn, type: 'button', x: bx, y: line });
    bx += bw + 1;
  }
  line += 1;

  box.height = line - top + 1;
  return { box, expanded: Boolean(expanded || prompt) };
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
  const hdr = layoutHeaderControls({ span, isPromptCopied, sort, searchOpen });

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

  let cursor = headerEnd;
  const headerControls = [];

  const refBtn = actionButton('refresh', {
    id: 'plg-refresh',
    x: 0,
    y: yHdr,
    room: textWidth(hdr.refText),
    onActivate: () => void pluginRuntime.refreshCatalog(),
  });
  refBtn.x = Math.max(titleX + 2, cursor - textWidth(refBtn.text));
  refBtn.buttonSurface = 'header';
  refBtn.label = 'обновить список плагинов';
  cursor = refBtn.x;
  headerControls.push(refBtn);

  if (hdr.copyText) {
    const copyX = cursor - 1 - textWidth(hdr.copyText);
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
    const sortX = cursor - 1 - textWidth(hdr.sortText);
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

  if (hdr.searchText) {
    const searchBtn = actionButton('search', {
      id: 'plg-search',
      x: 0,
      y: yHdr,
      room: textWidth(hdr.searchText),
      onActivate: toggleSearch,
    });
    const searchX = cursor - 1 - textWidth(searchBtn.text);
    cursor = searchX;
    searchBtn.x = searchX;
    searchBtn.buttonSurface = 'header';
    searchBtn.label = searchOpen ? 'скрыть поиск плагинов' : 'поиск по плагинам';
    if (searchOpen) searchBtn.color = PALETTE.amber;
    headerControls.push(searchBtn);
  }

  const titleW = Math.max(1, cursor - titleX - 1);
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
        const rowCards = [];
        for (let col = 0; col < columns && i + col < group.length; col++) {
          const row = group[i + col];
          const cardX = 1 + col * (cardW + gapX);
          const expanded = pane.pluginDescriptionId === row.id;
          const { prompt, buttons } = buildCardButtons(ctx, pane, row, innerCardW);
          rowCards.push(
            renderPluginCard(scrollItems, row, buttons, {
              x: cardX,
              y: rowTop,
              width: cardW,
              imageH,
              expanded,
              prompt,
              sortBy: sort.by,
            })
          );
        }
        const collapsedMaxH = Math.max(0, ...rowCards.filter((c) => !c.expanded).map((c) => c.box.height));
        let rowBottom = rowTop;
        for (const c of rowCards) {
          if (!c.expanded && collapsedMaxH > c.box.height) {
            c.box.height = collapsedMaxH;
          }
          const bottom = rowTop + c.box.height;
          if (bottom > rowBottom) rowBottom = bottom;
        }
        cy = rowBottom + 1;
      }
    };

    renderGroup(catalogRows);

    if (localRows.length) {
      scrollItems.push({
        id: 'plg-local-header',
        type: 'text',
        x: 1,
        y: cy++,
        width: gridW,
        text: fitText('локальные плагины', gridW, true),
        color: PALETTE.muted,
      });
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
