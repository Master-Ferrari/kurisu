import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';
import { formatDateTimeFull } from './formatters.js';

export const PLUGIN_AGENT_PROMPT = [
  'для создания и доработки клиентских плагинов Amadeus используй встроенный MCP-сервер `plugins`:',
  '- `read_plugin_guide` — сначала прочитай гайд по архитектуре, `window.Amadeus`, правилам UI и публикации;',
  '- `list_client_files` / `read_client_file` / `search_client_code` — чтение и поиск по исходникам клиента (`public/`);',
  '- `list_plugins` — список опубликованных плагинов (с `id` вернёт исходный JS-код);',
  '- `apply_plugin` — сразу применить JS-плагин на моём устройстве для живой проверки;',
  '- `publish_plugin` — опубликовать или обновить плагин на общей площадке (только по моей просьбе);',
  '- `remove_plugin` — убрать плагин локально или с площадки.',
].join('\n');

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
  const refTxt = '[↻]';
  const refX = Math.max(titleX + 2, headerEnd - textWidth(refTxt));

  const isPromptCopied = ctx.state?.copiedCodeKey === 'plugin-prompt';
  const fullCopyTxt = isPromptCopied ? '[скопировано]' : '[копировать промпт]';
  const shortCopyTxt = isPromptCopied ? '[✓]' : '[промпт]';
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
    color: PALETTE.positive,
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

  items.push({
    id: 'plg-refresh',
    type: 'button',
    x: refX,
    y: yHdr,
    text: refTxt,
    buttonSurface: 'header',
    label: 'обновить список плагинов',
    onActivate: () => void pluginRuntime.refreshCatalog(),
  });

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
    for (const row of rows) {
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

      if (!row.installed) {
        btns.push({
          id: `plg-inst-${row.id}`,
          text: isInstalling ? '[установка…]' : '[установить]',
          intent: 'positive',
          disabled: isInstalling,
          onActivate: () => void pluginRuntime.installFromCatalog(row.id),
        });
      } else {
        if (row.hasUpdate) {
          btns.push({
            id: `plg-upd-${row.id}`,
            text: isInstalling ? '[обновление…]' : '[обновить]',
            intent: 'positive',
            disabled: isInstalling,
            onActivate: () => void pluginRuntime.installFromCatalog(row.id),
          });
        }
        btns.push({
          id: `plg-tgl-${row.id}`,
          text: row.enabled ? '[выкл]' : '[вкл]',
          intent: !row.enabled ? 'positive' : undefined,
          onActivate: () => void pluginRuntime.setEnabled(row.id, !row.enabled),
        });
        btns.push({
          id: `plg-rm-${row.id}`,
          text: innerW >= textWidth('[убрать с устройства]') ? '[убрать с устройства]' : '[убрать]',
          label: 'убрать с устройства',
          intent: 'danger',
          onActivate: () => void pluginRuntime.removeLocal(row.id),
        });
      }

      const btnsW = btns.reduce((sum, b, idx) => sum + textWidth(b.text) + (idx > 0 ? 1 : 0), 0);
      const dateStr = formatDateTimeFull(row.updatedAt);
      const authorStr = row.authorName || '—';
      const metaTail = ` · ${authorStr} · ${dateStr}`;
      const nameColor = row.installed ? (row.enabled ? PALETTE.positive : PALETTE.muted) : PALETTE.foreground;

      const singleLineAvailW = innerW - btnsW - 2;
      if (singleLineAvailW >= 22) {
        const nameFitted = fitText(row.name, Math.max(6, singleLineAvailW - Math.min(textWidth(metaTail), 22)), true);
        const tailAvail = Math.max(1, singleLineAvailW - textWidth(nameFitted));
        scrollItems.push({
          id: `plg-lbl-${row.id}`,
          type: 'rich',
          x: 1,
          y: cy,
          width: singleLineAvailW,
          runs: [
            { text: nameFitted, color: nameColor },
            { text: fitText(metaTail, tailAvail, true), color: PALETTE.muted },
          ],
        });
        let bx = 1 + innerW - btnsW;
        for (const b of btns) {
          scrollItems.push({ ...b, type: 'button', x: bx, y: cy });
          bx += textWidth(b.text) + 1;
        }
        cy++;
      } else {
        const nameFitted = fitText(row.name, Math.max(6, innerW - Math.min(textWidth(metaTail), 16)), true);
        const tailAvail = Math.max(1, innerW - textWidth(nameFitted));
        scrollItems.push({
          id: `plg-lbl-${row.id}`,
          type: 'rich',
          x: 1,
          y: cy++,
          width: innerW,
          runs: [
            { text: nameFitted, color: nameColor },
            { text: fitText(metaTail, tailAvail, true), color: PALETTE.muted },
          ],
        });
        let bx = 1;
        for (const b of btns) {
          const bw = textWidth(b.text);
          if (bx > 1 && bx + bw > 1 + innerW) {
            cy++;
            bx = 1;
          }
          scrollItems.push({ ...b, type: 'button', x: bx, y: cy });
          bx += bw + 1;
        }
        cy++;
      }

      if (expanded) {
        const lines = wrapWords(row.description || 'описание пока не добавлено', innerW - 2);
        lines.forEach((text, i) => scrollItems.push({
          id: `plg-description-${row.id}-${i}`,
          type: 'text',
          x: 3,
          y: cy++,
          width: innerW - 2,
          text,
          color: PALETTE.muted,
        }));
      }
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
