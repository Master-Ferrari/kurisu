import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';
import { pluginThumbnail } from './plugin-thumbnails.js?v=manifest1';
import { formatDateTimeFull } from './formatters.js';
import { formatPlatformName } from './plugin-manifest.js?v=manifest1';
import { actionButton } from './ui-actions.js';

export const PLUGIN_AGENT_PROMPT = [
  'для создания и доработки клиентских плагинов Amadeus используй встроенный MCP-сервер `plugins`:',
  '- `read_plugin_guide` — сначала изучи веб-справку (вики) интерфейса FrameMono и Amadeus, манифест разрешений/требований/обложек, API `window.Amadeus` и правила публикации;',
  '- `list_client_files` / `read_client_file` / `search_client_code` — чтение и поиск по исходникам клиента (`public/`);',
  '- `list_plugins` — список опубликованных плагинов (с `id` вернёт исходный JS-код и манифест);',
  '- `upload_plugin_native` — загрузить нативный исполняемый файл без SSH для управляемого плагина;',
  '- `install_local_plugin` — установить код только на моё устройство для отладки без публикации;',
  '- `apply_plugin` — применить JS-плагин или установить его из каталога по id;',
  '- `publish_plugin` — опубликовать или обновить плагин на общей площадке (только по моей просьбе);',
  '- `remove_plugin` — убрать плагин локально или с площадки.',
].join('\n');

// FrameMono coordinates are character cells. The thumbnail is about twice as
// wide as it is tall in pixels, with a compact crop for split panes.
function pluginCard(items, row, buttons, top, width, expanded, prompt) {
  const { id } = row;
  const left = 3;
  const available = width - 4;
  const wide = available >= 74;
  const compact = available < 42;
  const imageW = wide ? 18 : compact ? (available < 24 ? 6 : 9) : 14;
  const imageH = wide ? 4 : compact ? 2 : 3;
  const infoX = left + imageW + (compact ? 1 : 2);
  const actionW = wide ? 26 : available;
  const side = wide && !prompt;
  const infoW = left + available - infoX - (side ? actionW + 3 : 0);
  const first = top + 1;
  const box = {
    id: `plg-card-${id}`, type: 'box', x: 1, y: top, width,
    color: PALETTE.line, dividers: [],
  };
  items.push(box, {
    id: `plg-thumb-${id}`, type: 'image', x: left, y: first,
    width: imageW, height: imageH, src: pluginThumbnail(id, row.icon), fit: 'cover', label: row.name,
  });

  const text = (key, x, y, w, value, color) => items.push({
    id: `plg-${key}-${id}`, type: 'text', x, y, width: w, text: fitText(value, w, true), color,
  });
  const incompatible = Boolean(row.compatibility && !row.compatibility.ok);
  const state = row.issue ? 'не готов' : row.starting ? 'запуск' : row.hasUpdate ? 'есть обновление'
    : row.enabled ? 'включён' : row.saved || row.installed ? 'выключен' : incompatible ? 'недоступен' : '';
  const status = state ? '  · ' + state : '';
  const room = infoW - textWidth(row.name);
  const suffix = !compact && room >= textWidth(status) ? status : '';
  items.push({
    id: `plg-lbl-${id}`, type: 'rich', x: infoX, y: first, width: infoW,
    runs: [
      { text: fitText(row.name, infoW, true), color: PALETTE.foreground },
      { text: suffix, color: PALETTE.muted },
    ],
  });
  const author = row.authorName || '—';
  const date = formatDateTimeFull(row.updatedAt);
  const meta = author + ' · ' + date;
  const description = row.description || 'описание пока не добавлено';
  let y = first + imageH;
  if (compact) {
    text('author', infoX, first + 1, infoW, author, PALETTE.muted);
    const stamp = date + (textWidth(date + status) <= available ? status : '');
    text('date', left, y++, available, stamp, PALETTE.muted);
  }

  const lines = (key, value, color) => {
    wrapWords(value, available).forEach((line, i) => text(key + '-' + i, left, y++, available, line, color));
  };
  const preview = description.replace(/\s+/g, ' ').trim();
  if (!compact) {
    if (prompt || (expanded && side)) {
      const parts = wrapWords(prompt || description, infoW);
      const key = prompt ? 'prompt-' : 'description-';
      parts.forEach((line, i) => text(key + i, infoX, first + 1 + i, infoW, line, PALETTE.foreground));
      y = Math.max(y, first + parts.length + 2);
    } else if (!expanded) {
      const parts = wrapWords(preview, infoW);
      if (wide) text('summary', infoX, first + 1, infoW, parts.shift(), PALETTE.foreground);
      text('preview', infoX, y - 2, infoW, parts.join(' '), PALETTE.foreground);
    } else {
      text('author', infoX, first + 1, infoW, author, PALETTE.muted);
    }
    text('meta', infoX, y - 1, infoW, expanded && !side && !prompt ? date : meta, PALETTE.muted);
  } else if (prompt) {
    lines('prompt', prompt, PALETTE.foreground);
  } else if (!expanded) {
    text('preview', left, y++, available, preview, PALETTE.foreground);
  }

  // Stack the controls below the summary on small screens and during confirmation.
  if (!side) box.dividers.push(y++ - top);
  const actionX = side ? left + available - actionW : left;
  let by = side ? first : y;
  let group = [], used = 0;
  function flush() {
    let x = actionX + (side ? actionW - used : 0);
    for (const b of group) {
      items.push({ ...b, type: 'button', x, y: by });
      x += textWidth(b.text) + 1;
    }
    by++;
    group = [];
    used = 0;
  }
  for (const b of buttons) {
    const bw = textWidth(b.text);
    if (used && used + 1 + bw > actionW) flush();
    used += (used ? 1 : 0) + bw;
    group.push(b);
  }
  flush();
  y = Math.max(y, by);
  if (side) items.push({
    id: `plg-separator-${id}`, type: 'vline', x: actionX - 2, y: first,
    width: 1, height: y - first, color: PALETTE.line,
  });
  if (!prompt && row.issue) {
    lines('issue', (row.issue.setup ? 'не готов · ' : 'ошибка запуска · ') + row.issue.message, PALETTE.muted);
  } else if (!prompt && incompatible && row.compatibility.reasons?.[0]) {
    lines('compat', 'не подходит · ' + row.compatibility.reasons[0], PALETTE.muted);
  }
  if (expanded && !side && !prompt) {
    box.dividers.push(y++ - top);
    lines('description', description, PALETTE.foreground);
  }
  if (expanded && !prompt && row.manifest) {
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
      lines('manifest', summaryParts.join(' · '), PALETTE.muted);
    }
  }
  box.height = y - top + 1;
  return y + 1;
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
  const pState = pluginRuntime.state;
  const rows = pluginRuntime.getUnifiedList();

  const dividers = [2];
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

  const isPromptCopied = ctx.state?.copiedCodeKey === 'plugin-prompt';
  const fullCopyTxt = isPromptCopied ? '[скопировано]' : '[копировать промпт]';
  const shortCopyTxt = isPromptCopied ? '[✓]' : '[промпт]';
  const titleReserve = Math.max(8, textWidth('плагины') + 2);
  const availSpan = headerEnd - titleX - titleReserve;
  const copyReserve = headerEnd - (titleX + 4) >= textWidth(fullCopyTxt) + 4
    ? textWidth(fullCopyTxt) + 1
    : headerEnd - (titleX + 4) >= textWidth(shortCopyTxt) + 4
      ? textWidth(shortCopyTxt) + 1
      : 0;
  const refBtn = actionButton('refresh', {
    id: 'plg-refresh',
    x: 0,
    y: yHdr,
    room: Math.max(3, availSpan - copyReserve),
    onActivate: () => void pluginRuntime.refreshCatalog(),
  });
  const refX = Math.max(titleX + 2, headerEnd - textWidth(refBtn.text));
  refBtn.x = refX;
  refBtn.buttonSurface = 'header';
  refBtn.label = 'обновить список плагинов';

  const copyTxt =
    refX - 1 - textWidth(fullCopyTxt) >= titleX + 4
      ? fullCopyTxt
      : refX - 1 - textWidth(shortCopyTxt) >= titleX + 4
        ? shortCopyTxt
        : null;
  const rightEdge = copyTxt ? refX - 1 - textWidth(copyTxt) : refX;
  const titleW = Math.max(1, rightEdge - titleX - 1);

  items.push({
    id: 'plg-title',
    type: 'text',
    x: titleX,
    y: yHdr,
    width: titleW,
    text: fitText('плагины', titleW, true),
    color: PALETTE.foreground,
  });

  if (copyTxt) {
    items.push({
      id: 'plg-copy-prompt',
      type: 'button',
      x: rightEdge,
      y: yHdr,
      text: copyTxt,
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

  items.push(refBtn);

  const scrollX = 1;
  const scrollY = 3;
  const scrollW = Math.max(10, width - 1);
  const scrollH = Math.max(2, bodyBottom - scrollY);
  const innerW = Math.max(8, scrollW - 3);

  const scrollItems = [];
  let cy = 0;

  if (pState.catalogLoading && !rows.length) {
    scrollItems.push({
      id: 'plg-loading',
      type: 'text',
      x: 1,
      y: cy++,
      width: innerW,
      text: 'загрузка…',
      color: PALETTE.muted,
    });
  } else if (!rows.length) {
    scrollItems.push({
      id: 'plg-empty',
      type: 'text',
      x: 1,
      y: cy++,
      width: innerW,
      text: 'пусто',
      color: PALETTE.dim,
    });
  } else {
    let localHeader = false;
    for (const row of rows) {
      if (row.localOnly && !localHeader) {
        localHeader = true;
        if (cy) cy++;
        scrollItems.push({
          id: 'plg-local-header', type: 'text', x: 1, y: cy++, width: innerW,
          text: fitText('локальные плагины', innerW, true), color: PALETTE.muted,
        });
      }
      const ask = action => {
        pane.pluginAction = { action, id: row.id, version: row.version, sha256: row.sha256 };
        ctx.draw();
      };
      const buttonWidth = innerW - 4;
      const busy = pState.changingId === row.id;
      const isInstalling = pState.installingId === row.id;
      const expanded = pane.pluginDescriptionId === row.id;
      const btns = [{
        id: `plg-desc-${row.id}`,
        text: expanded ? '[свернуть]' : '[описание]',
        onActivate: () => {
          pane.pluginDescriptionId = expanded ? '' : row.id;
          ctx.draw();
        },
      }];

      const saved = row.saved || row.installed;
      if (!saved) {
        btns.push({
          id: `plg-inst-${row.id}`,
          text: isInstalling ? '[установка…]' : '[установить]',
          intent: 'success',
          disabled: isInstalling,
          onActivate: () => void pluginRuntime.installFromCatalog(row.id),
        });
      } else {
        if (row.hasUpdate) {
          btns.push({
            id: `plg-upd-${row.id}`,
            text: isInstalling ? '[обновление…]' : '[обновить]',
            intent: 'success',
            disabled: isInstalling,
            onActivate: () => void pluginRuntime.installFromCatalog(row.id),
          });
        }
        btns.push({
          id: `plg-tgl-${row.id}`,
          text: row.starting ? '[запуск…]' : row.issue?.setup
            ? (buttonWidth >= 21 ? '[завершить установку]' : '[настроить]')
            : row.issue ? '[повторить]' : row.enabled ? '[выкл]' : '[вкл]',
          disabled: row.starting,
          intent: !row.enabled ? 'success' : undefined,
          onActivate: () => void pluginRuntime.setEnabled(row.id, !row.enabled),
        });
        btns.push({
          id: `plg-rm-${row.id}`,
          text: buttonWidth >= textWidth('[удалить с устройства]') ? '[удалить с устройства]' : '[с устройства]',
          label: 'удалить с устройства',
          intent: 'danger',
          disabled: busy,
          onActivate: () => ask('remove'),
        });
      }

      if (row.localOnly) {
        btns.push({
          id: `plg-pub-${row.id}`, text: '[опубликовать]', intent: 'success',
          disabled: Boolean(pState.changingId), onActivate: () => ask('publish'),
        });
      } else if (row.canUnpublish) {
        btns.push({
          id: `plg-unpub-${row.id}`,
          text: buttonWidth >= textWidth('[удалить из общего списка]') ? '[удалить из общего списка]' : buttonWidth >= 18 ? '[из общего списка]' : '[из каталога]',
          label: 'удалить из общего списка', intent: 'danger',
          disabled: Boolean(pState.changingId), onActivate: () => ask('unpublish'),
        });
      }

      const pending = pane.pluginAction;
      const action = pending?.id === row.id && pending.version === row.version && pending.sha256 === row.sha256
        ? pending.action : '';
      const confirming = (action === 'remove' && saved) || (action === 'unpublish' && row.canUnpublish) ||
        (action === 'publish' && row.localOnly);
      if (confirming) {
        const close = () => { pane.pluginAction = null; ctx.draw(); };
        btns.length = 0;
        btns.push({
          id: `plg-cancel-${row.id}`, text: '[отмена]', onActivate: close,
        }, {
          id: `plg-confirm-${row.id}`, text: action === 'publish' ? '[опубликовать]' : '[удалить]',
          intent: action === 'publish' ? 'success' : 'danger',
          disabled: Boolean(pState.changingId),
          onActivate: () => {
            close();
            if (action === 'publish') void pluginRuntime.publishLocal(row);
            else if (action === 'unpublish') void pluginRuntime.unpublish(row);
            else void pluginRuntime.removeLocal(row.id);
          },
        });
      }

      const prompt = !confirming ? '' : action === 'publish' ? 'опубликовать код для всех пользователей Amadeus?'
        : action === 'unpublish' ? 'удалить из общего списка? установленные копии останутся на устройствах.'
        : row.localOnly ? 'удалить локальный плагин? его кода нет в общем списке.' : 'удалить только с этого устройства?';
      cy = pluginCard(scrollItems, row, btns, cy, innerW, expanded, prompt);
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
    contentRows: Math.max(scrollH, cy + 1),
    items: scrollItems,
  });

  if (sheet) items.push(...sheet.items);
  return items;
}
