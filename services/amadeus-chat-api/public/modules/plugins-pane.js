import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';
import { formatBytes } from './formatters.js';
import {
  PLUGIN_RULES_SECTIONS,
  PLUGIN_STARTER_TEMPLATES,
  buildVibeCoderPrompt,
  validatePluginSource,
} from './plugin-rules.js';

const MODE_LABELS = Object.freeze({
  framemono: 'сетка',
  canvas: 'холст',
  iframe: 'виджет',
  hybrid: 'гибрид',
});

function layoutButtonsWrap(buttons, startX, maxW) {
  const rows = [];
  let cur = [];
  let x = 0;
  for (const btn of buttons) {
    if (!btn || !btn.text) continue;
    const w = textWidth(btn.text);
    if (cur.length && x + w > maxW) {
      rows.push(cur);
      cur = [];
      x = 0;
    }
    cur.push({ ...btn, x: startX + x, width: w });
    x += w + 1;
  }
  if (cur.length) rows.push(cur);
  return rows;
}

export function buildPluginsHubPaneItems(
  ctx,
  pane,
  width,
  height,
  headerReserve = 0,
  headerInset = 0,
  sheet = null
) {
  const {
    pluginRuntime,
    draw,
    showNotice,
    openPluginPane,
    openInNewPane,
    openPluginSourceModal,
    pickPluginJsFile,
    startPluginVibeCodingChat,
    copyCode,
  } = ctx;

  const pState = pluginRuntime.state;
  const tab = ['catalog', 'installed', 'studio', 'rules'].includes(pState.tab) ? pState.tab : 'catalog';
  const installedList = pluginRuntime.listInstalled();
  const updatesCnt = pluginRuntime.countUpdatesAvailable();

  const dividers = [2];
  if (sheet) dividers.push(sheet.dividerY);
  const bodyBottom = sheet ? sheet.dividerY : height - 1;
  const bodyH = Math.max(2, bodyBottom - 3);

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
  const innerX = 2;
  const innerMax = width - 2;
  const headerEnd = Math.max(innerX + 4, innerMax - headerReserve);
  const titleX = innerX + headerInset;
  const titleTxt = headerEnd - titleX >= 62 ? 'плагины' : 'плг.';
  const refTxt = '[↻]';
  const refX = Math.max(innerX + 2, headerEnd - textWidth(refTxt));

  const instLabel = installedList.length
    ? updatesCnt > 0
      ? `на устройстве:${installedList.length} ↑${updatesCnt}`
      : `на устройстве:${installedList.length}`
    : 'на устройстве';

  const tabs = [
    { id: 'catalog', label: 'площадка' },
    { id: 'installed', label: instLabel },
    { id: 'studio', label: 'мастерская' },
    { id: 'rules', label: 'правила' },
  ];
  const selectTab = (nextId) => {
    pState.tab = nextId;
    if (nextId === 'catalog' && !pState.catalog.length && !pState.catalogLoading) {
      void pluginRuntime.refreshCatalog();
    }
    if (nextId === 'studio' && !pState.studioValidation) {
      pState.studioValidation = validatePluginSource(pState.studioCode);
    }
    draw();
  };
  const tabBtnText = (t) => `[${t.id === tab ? '● ' : ''}${t.label}]`;

  const titleW = Math.max(1, Math.min(textWidth(titleTxt), refX - titleX - 5));
  items.push({
    id: 'plg-hub-title',
    type: 'text',
    x: titleX,
    y: yHdr,
    width: titleW,
    text: titleTxt,
    color: PALETTE.positive,
  });

  let tx = Math.min(titleX + titleW + 2, refX - 4);
  const totalTabsW = tabs.reduce((sum, t) => sum + textWidth(tabBtnText(t)) + 1, 0);
  if (tx + totalTabsW > refX) {
    const activeTabObj = tabs.find((t) => t.id === tab) || tabs[0];
    const compactMenuTxt =
      refX - tx >= textWidth(`[${activeTabObj.label} ▾]`) + 1 ? `[${activeTabObj.label} ▾]` : '[▾]';
    items.push({
      id: 'plg-hub-tabs-menu',
      type: 'menu',
      compact: true,
      x: tx,
      y: yHdr,
      text: compactMenuTxt,
      label: 'разделы плагинов',
      buttonSurface: 'header',
      options: tabs.map((t) => ({
        text: (t.id === tab ? '● ' : '  ') + t.label,
        onActivate: () => selectTab(t.id),
      })),
    });
  } else {
    for (const t of tabs) {
      const text = tabBtnText(t);
      items.push({
        id: 'plg-hub-tab-' + t.id,
        type: 'button',
        x: tx,
        y: yHdr,
        text,
        buttonSurface: 'header',
        onActivate: () => selectTab(t.id),
      });
      tx += textWidth(text) + 1;
    }
  }

  items.push({
    id: 'plg-hub-refresh',
    type: 'button',
    x: refX,
    y: yHdr,
    text: refTxt,
    buttonSurface: 'header',
    label: 'обновить каталог плагинов',
    onActivate: () => void pluginRuntime.refreshCatalog(),
  });

  const scrollX = 1;
  const scrollW = Math.max(12, width - 1);
  const contentW = Math.max(10, scrollW - 3);

  // --- TAB 1: SHARED MARKETPLACE ("площадка") ---
  if (tab === 'catalog') {
    const searchY = 3;
    const searchLbl = 'поиск:';
    const searchInX = 2 + textWidth(searchLbl) + 1;
    const clearTxt = pState.searchQuery ? '[×]' : '';
    const clearW = clearTxt ? textWidth(clearTxt) + 1 : 0;
    const searchInW = Math.max(8, Math.min(38, width - 4 - searchInX - clearW));

    items.push(
      {
        id: 'plg-cat-search-lbl',
        type: 'text',
        x: 2,
        y: searchY,
        width: textWidth(searchLbl),
        text: searchLbl,
        color: PALETTE.muted,
      },
      {
        id: 'plg-cat-search-in',
        type: 'input',
        x: searchInX,
        y: searchY,
        width: searchInW,
        value: pState.searchQuery || '',
        placeholder: 'название, тег или автор…',
        label: 'поиск по площадке плагинов',
        maxLength: 80,
        onInput: (v) => {
          pState.searchQuery = v;
          draw();
        },
      }
    );
    if (clearTxt) {
      items.push({
        id: 'plg-cat-search-clear',
        type: 'button',
        x: searchInX + searchInW + 1,
        y: searchY,
        text: clearTxt,
        intent: 'danger',
        label: 'очистить поиск',
        onActivate: () => {
          pState.searchQuery = '';
          draw();
        },
      });
    }

    const q = (pState.searchQuery || '').trim().toLowerCase();
    const filtered = pState.catalog.filter((item) => {
      if (!q) return true;
      return (
        String(item.name || '').toLowerCase().includes(q) ||
        String(item.id || '').toLowerCase().includes(q) ||
        String(item.description || '').toLowerCase().includes(q) ||
        String(item.authorName || '').toLowerCase().includes(q) ||
        (item.tags || []).some((t) => String(t).toLowerCase().includes(q))
      );
    });

    const countInfo = `модулей: ${filtered.length}`;
    const infoX = width - 2 - textWidth(countInfo);
    if (infoX > searchInX + searchInW + clearW + 2) {
      items.push({
        id: 'plg-cat-cnt',
        type: 'text',
        x: infoX,
        y: searchY,
        width: textWidth(countInfo),
        text: countInfo,
        color: PALETTE.muted,
      });
    }

    const listY = 5;
    const listH = Math.max(2, bodyBottom - listY);
    const scrollItems = [];
    let cy = 0;

    if (pState.catalogLoading && !pState.catalog.length) {
      scrollItems.push({
        id: 'cat-loading',
        type: 'text',
        x: 1,
        y: cy++,
        width: contentW,
        text: 'загрузка общей площадки…',
        color: PALETTE.muted,
      });
    } else if (pState.catalogError && !pState.catalog.length) {
      scrollItems.push({
        id: 'cat-err',
        type: 'text',
        x: 1,
        y: cy++,
        width: contentW,
        text: fitText('ошибка: ' + pState.catalogError, contentW, true),
        color: PALETTE.negative,
      });
    } else if (!filtered.length) {
      scrollItems.push({
        id: 'cat-empty',
        type: 'text',
        x: 1,
        y: cy++,
        width: contentW,
        text: q ? 'ничего не найдено по запросу' : 'площадка пока пуста — опубликуй первый модуль в мастерской',
        color: PALETTE.dim,
      });
    } else {
      filtered.forEach((item, idx) => {
        const localInst = pluginRuntime.getInstalled(item.id);
        const updateCat = pluginRuntime.hasUpdateInCatalog(item.id);
        const modeTxt = MODE_LABELS[item.renderMode] || item.renderMode || 'сетка';
        const isInstalling = pState.installingId === item.id;

        scrollItems.push({
          id: `cat-hdr-${item.id}`,
          type: 'rich',
          x: 1,
          y: cy++,
          width: contentW,
          runs: [
            { text: item.name, color: PALETTE.positive },
            {
              text: fitText(
                ` · v${item.version} · ${item.authorName} · ${modeTxt} · скачиваний: ${item.downloads || 0}`,
                Math.max(8, contentW - textWidth(item.name)),
                true
              ),
              color: PALETTE.muted,
            },
          ],
        });

        const metaParts = [...(item.tags || []), formatBytes(item.sizeBytes || 0), `id:${item.id}`];
        if (localInst && !updateCat) metaParts.unshift('установлен на этом устройстве');
        scrollItems.push({
          id: `cat-meta-${item.id}`,
          type: 'text',
          x: 1,
          y: cy++,
          width: contentW,
          text: fitText(metaParts.join(' · '), contentW, true),
          color: localInst && !updateCat ? PALETTE.green : PALETTE.dim,
        });

        for (const [li, line] of wrapWords(item.description || '', contentW).slice(0, 3).entries()) {
          scrollItems.push({
            id: `cat-desc-${item.id}-${li}`,
            type: 'text',
            x: 1,
            y: cy++,
            width: contentW,
            text: line,
            color: PALETTE.foreground,
          });
        }

        const btns = [];
        if (isInstalling) {
          btns.push({ id: `cat-inst-${item.id}`, text: '[установка…]', disabled: true });
        } else if (updateCat) {
          btns.push({
            id: `cat-upd-${item.id}`,
            text: `[обновить до v${item.version}]`,
            intent: 'positive',
            onActivate: () => void pluginRuntime.installFromCatalog(item.id),
          });
        } else if (!localInst) {
          btns.push({
            id: `cat-inst-${item.id}`,
            text: '[установить]',
            intent: 'positive',
            onActivate: () => void pluginRuntime.installFromCatalog(item.id),
          });
        }

        if (localInst && localInst.manifest?.surfaces?.pane !== false) {
          btns.push({
            id: `cat-open-${item.id}`,
            text: '[открыть]',
            intent: !updateCat ? 'positive' : undefined,
            onActivate: () => openPluginPane(item.id, { newPane: false }),
          });
          btns.push({
            id: `cat-open-split-${item.id}`,
            text: '[в окно]',
            onActivate: () => openInNewPane(() => openPluginPane(item.id, { newPane: false })),
          });
        }

        btns.push({
          id: `cat-src-${item.id}`,
          text: '[исходник]',
          onActivate: () => void openPluginSourceModal(item.id),
        });

        if (item.canManage) {
          btns.push({
            id: `cat-edit-${item.id}`,
            text: '[в мастерскую]',
            onActivate: async () => {
              try {
                const src = await pluginRuntime.getPluginSource(item.id);
                if (src?.code) {
                  pState.studioCode = src.code;
                  pState.studioValidation = validatePluginSource(src.code);
                  pState.tab = 'studio';
                  draw();
                }
              } catch (err) {
                showNotice('не удалось загрузить исходник: ' + err.message);
              }
            },
          });
          btns.push({
            id: `cat-del-${item.id}`,
            text: '[удалить с площадки]',
            intent: 'danger',
            onActivate: () => void pluginRuntime.deleteFromCatalog(item.id),
          });
        }

        for (const row of layoutButtonsWrap(btns, 1, contentW)) {
          for (const b of row) {
            scrollItems.push({ ...b, type: 'button', y: cy });
          }
          cy++;
        }

        if (idx < filtered.length - 1) {
          scrollItems.push({
            id: `cat-div-${item.id}`,
            type: 'text',
            x: 1,
            y: cy++,
            width: contentW,
            text: '─'.repeat(Math.max(4, contentW)),
            color: PALETTE.line,
          });
        }
      });
    }

    items.push({
      id: 'scroll-plugins-catalog',
      type: 'scroll',
      x: scrollX,
      y: listY,
      width: scrollW,
      height: listH,
      label: 'каталог плагинов площадки',
      contentRows: Math.max(listH, cy + 1),
      items: scrollItems,
    });
  }

  // --- TAB 2: LOCAL DEVICE PLUGINS ("на устройстве") ---
  else if (tab === 'installed') {
    const listY = 3;
    const listH = Math.max(2, bodyBottom - listY);
    const scrollItems = [];
    let cy = 0;

    for (const [hi, line] of wrapWords(
      `плагины и их данные хранятся локально только на этом устройстве · установлено: ${installedList.length}`,
      contentW
    ).entries()) {
      scrollItems.push({
        id: `inst-note-${hi}`,
        type: 'text',
        x: 1,
        y: cy++,
        width: contentW,
        text: line,
        color: PALETTE.muted,
      });
    }
    cy++;

    if (!installedList.length) {
      scrollItems.push({
        id: 'inst-empty',
        type: 'text',
        x: 1,
        y: cy++,
        width: contentW,
        text: 'на этом устройстве пока нет установленных модулей',
        color: PALETTE.dim,
      });
      cy++;
      const goCatTxt = '[перейти на площадку]';
      const goStuTxt = '[открыть мастерскую]';
      for (const row of layoutButtonsWrap(
        [
          { id: 'inst-go-cat', text: goCatTxt, intent: 'positive', onActivate: () => selectTab('catalog') },
          { id: 'inst-go-stu', text: goStuTxt, onActivate: () => selectTab('studio') },
        ],
        1,
        contentW
      )) {
        for (const b of row) scrollItems.push({ ...b, type: 'button', y: cy });
        cy++;
      }
    } else {
      installedList.forEach((inst, idx) => {
        const live = pluginRuntime.getLive(inst.id);
        const updateCat = pluginRuntime.hasUpdateInCatalog(inst.id);
        const statusLabel = !inst.enabled
          ? 'выключен'
          : live?.error
            ? 'ошибка'
            : inst.isLocalDraft
              ? 'локальный черновик'
              : 'активен';

        scrollItems.push({
          id: `inst-hdr-${inst.id}`,
          type: 'rich',
          x: 1,
          y: cy++,
          width: contentW,
          runs: [
            { text: inst.manifest.name, color: inst.enabled ? PALETTE.positive : PALETTE.muted },
            {
              text: fitText(
                ` · v${inst.version} · ${inst.authorName} · ${statusLabel}`,
                Math.max(8, contentW - textWidth(inst.manifest.name)),
                true
              ),
              color: live?.error ? PALETTE.negative : PALETTE.muted,
            },
          ],
        });

        if (live?.error) {
          for (const [ei, eline] of wrapWords('ошибка выполнения: ' + live.error, contentW).slice(0, 2).entries()) {
            scrollItems.push({
              id: `inst-err-${inst.id}-${ei}`,
              type: 'text',
              x: 1,
              y: cy++,
              width: contentW,
              text: eline,
              color: PALETTE.negative,
            });
          }
        } else {
          for (const [di, dline] of wrapWords(inst.manifest.description || '', contentW).slice(0, 2).entries()) {
            scrollItems.push({
              id: `inst-desc-${inst.id}-${di}`,
              type: 'text',
              x: 1,
              y: cy++,
              width: contentW,
              text: dline,
              color: PALETTE.foreground,
            });
          }
        }

        const btns = [];
        if (updateCat) {
          btns.push({
            id: `inst-upd-${inst.id}`,
            text: `[обновить до v${updateCat.version}]`,
            intent: 'positive',
            onActivate: () => void pluginRuntime.installFromCatalog(inst.id),
          });
        }
        if (inst.enabled && inst.manifest?.surfaces?.pane !== false) {
          btns.push({
            id: `inst-open-${inst.id}`,
            text: '[открыть]',
            intent: !updateCat ? 'positive' : undefined,
            onActivate: () => openPluginPane(inst.id, { newPane: false }),
          });
          btns.push({
            id: `inst-split-${inst.id}`,
            text: '[в окно]',
            onActivate: () => openInNewPane(() => openPluginPane(inst.id, { newPane: false })),
          });
        }
        btns.push({
          id: `inst-toggle-${inst.id}`,
          text: inst.enabled ? '[выключить]' : '[включить]',
          intent: !inst.enabled ? 'positive' : undefined,
          onActivate: () => void pluginRuntime.setPluginEnabled(inst.id, !inst.enabled),
        });
        if (inst.manifest?.surfaces?.pane !== false) {
          btns.push({
            id: `inst-pin-${inst.id}`,
            text: inst.pinSidebar ? '[в сайдбаре:да]' : '[в сайдбаре:нет]',
            onActivate: () => pluginRuntime.togglePinSidebar(inst.id),
          });
        }
        btns.push(
          {
            id: `inst-src-${inst.id}`,
            text: '[исходник]',
            onActivate: () => void openPluginSourceModal(inst.id),
          },
          {
            id: `inst-clr-${inst.id}`,
            text: '[сброс данных]',
            onActivate: () => pluginRuntime.clearPluginData(inst.id),
          },
          {
            id: `inst-rm-${inst.id}`,
            text: '[удалить]',
            intent: 'danger',
            onActivate: () => void pluginRuntime.uninstallFromDevice(inst.id),
          }
        );

        for (const row of layoutButtonsWrap(btns, 1, contentW)) {
          for (const b of row) scrollItems.push({ ...b, type: 'button', y: cy });
          cy++;
        }

        if (idx < installedList.length - 1) {
          scrollItems.push({
            id: `inst-div-${inst.id}`,
            type: 'text',
            x: 1,
            y: cy++,
            width: contentW,
            text: '─'.repeat(Math.max(4, contentW)),
            color: PALETTE.line,
          });
        }
      });
    }

    items.push({
      id: 'scroll-plugins-installed',
      type: 'scroll',
      x: scrollX,
      y: listY,
      width: scrollW,
      height: listH,
      label: 'установленные на устройстве плагины',
      contentRows: Math.max(listH, cy + 1),
      items: scrollItems,
    });
  }

  // --- TAB 3: WORKSHOP & PUBLISHER ("мастерская") ---
  else if (tab === 'studio') {
    const innerW = Math.max(12, width - 4);
    let curY = 3;

    const tplBtns = [
      {
        id: 'stu-tpl-grid',
        text: '[шаблон:сетка]',
        onActivate: () => {
          pState.studioCode = PLUGIN_STARTER_TEMPLATES.framemono;
          pState.studioValidation = validatePluginSource(pState.studioCode);
          draw();
        },
      },
      {
        id: 'stu-tpl-canvas',
        text: '[шаблон:холст]',
        onActivate: () => {
          pState.studioCode = PLUGIN_STARTER_TEMPLATES.canvas;
          pState.studioValidation = validatePluginSource(pState.studioCode);
          draw();
        },
      },
      {
        id: 'stu-tpl-iframe',
        text: '[шаблон:виджет]',
        onActivate: () => {
          pState.studioCode = PLUGIN_STARTER_TEMPLATES.iframe;
          pState.studioValidation = validatePluginSource(pState.studioCode);
          draw();
        },
      },
      {
        id: 'stu-load-file',
        text: '[загрузить .js]',
        onActivate: () => pickPluginJsFile(),
      },
    ];
    for (const row of layoutButtonsWrap(tplBtns, 2, innerW).slice(0, 2)) {
      for (const b of row) items.push({ ...b, type: 'button', y: curY });
      curY++;
    }

    const actionBtns = [
      {
        id: 'stu-validate',
        text: pState.validating ? '[проверка…]' : '[проверить правила]',
        disabled: pState.validating,
        onActivate: () => void pluginRuntime.validateInStudio(pState.studioCode),
      },
      {
        id: 'stu-test-local',
        text: '[тест локально]',
        onActivate: () => void pluginRuntime.installLocalDraft(pState.studioCode, { openAfter: true }),
      },
      {
        id: 'stu-publish',
        text: pState.publishing ? '[публикация…]' : '[опубликовать]',
        intent: 'positive',
        disabled: pState.publishing,
        onActivate: () => void pluginRuntime.publishFromStudio(pState.studioCode),
      },
    ];
    const actionRows = layoutButtonsWrap(actionBtns, 2, innerW);

    const val = pState.studioValidation || validatePluginSource(pState.studioCode);
    const valLines = [];
    if (val.ok && val.manifest) {
      const updNote = val.isUpdate ? ` · обновление v${val.currentVersion} → v${val.manifest.version}` : '';
      valLines.push({
        color: PALETTE.green,
        text: fitText(
          `✓ правила пройдены · ${val.manifest.id} · v${val.manifest.version} · ${val.manifest.name}${updNote}`,
          innerW,
          true
        ),
      });
      for (const w of (val.warnings || []).slice(0, 1)) {
        for (const wl of wrapWords('! ' + w, innerW).slice(0, 2)) {
          valLines.push({ color: PALETTE.amber, text: wl });
        }
      }
    } else {
      for (const err of (val.errors || ['код содержит ошибки']).slice(0, 2)) {
        for (const el of wrapWords('× ' + err, innerW).slice(0, 2)) {
          valLines.push({ color: PALETTE.negative, text: el });
        }
      }
    }

    const bottomNeeded = actionRows.length + Math.min(3, valLines.length) + 1;
    const editorBoxY = curY;
    const editorBoxH = Math.max(5, bodyBottom - editorBoxY - bottomNeeded);

    items.push(
      {
        id: 'stu-editor-box',
        type: 'box',
        x: 1,
        y: editorBoxY,
        width: Math.max(8, width - 2),
        height: editorBoxH,
        color: PALETTE.line,
      },
      {
        id: 'plugin-studio-editor',
        type: 'textarea',
        nativeText: true,
        enterNewline: true,
        noUnderline: true,
        x: 2,
        y: editorBoxY + 1,
        width: Math.max(6, width - 4),
        height: Math.max(3, editorBoxH - 2),
        value: pState.studioCode,
        placeholder: 'вставь код ES-модуля плагина…',
        label: 'код плагина в мастерской',
        onInput: (v) => {
          pState.studioCode = v;
          pState.studioValidation = validatePluginSource(v);
          draw();
        },
      }
    );

    let vy = editorBoxY + editorBoxH;
    for (const [vi, vline] of valLines.slice(0, 3).entries()) {
      if (vy >= bodyBottom - actionRows.length) break;
      items.push({
        id: `stu-val-${vi}`,
        type: 'text',
        x: 2,
        y: vy++,
        width: innerW,
        text: vline.text,
        color: vline.color,
      });
    }

    let ay = Math.max(vy, bodyBottom - actionRows.length);
    for (const row of actionRows) {
      if (ay >= bodyBottom) break;
      for (const b of row) items.push({ ...b, type: 'button', y: ay });
      ay++;
    }
  }

  // --- TAB 4: DESIGN & PUBLICATION RULES ("правила") ---
  else {
    const listY = 3;
    const listH = Math.max(2, bodyBottom - listY);
    const scrollItems = [];
    let cy = 0;

    const topBtns = [
      {
        id: 'rules-copy-prompt',
        text: '[копировать промт для агента]',
        intent: 'positive',
        onActivate: () => {
          copyCode('plugin-vibe-prompt', buildVibeCoderPrompt());
          showNotice('промт со спецификацией плагина скопирован — скорми его любому агенту');
        },
      },
      {
        id: 'rules-vibe-chat',
        text: '[вайбкодить с Kurisu]',
        onActivate: () => startPluginVibeCodingChat(buildVibeCoderPrompt()),
      },
    ];
    for (const row of layoutButtonsWrap(topBtns, 1, contentW)) {
      for (const b of row) scrollItems.push({ ...b, type: 'button', y: cy });
      cy++;
    }
    cy++;

    for (const [si, sec] of PLUGIN_RULES_SECTIONS.entries()) {
      scrollItems.push({
        id: `rule-sec-${si}`,
        type: 'text',
        x: 1,
        y: cy++,
        width: contentW,
        text: fitText(sec.title, contentW, true),
        color: PALETTE.positive,
      });
      for (const [bi, bullet] of sec.bullets.entries()) {
        const lines = wrapWords(bullet, Math.max(8, contentW - 2));
        lines.forEach((line, li) => {
          scrollItems.push({
            id: `rule-b-${si}-${bi}-${li}`,
            type: 'text',
            x: 1,
            y: cy++,
            width: contentW,
            text: (li === 0 ? '· ' : '  ') + line,
            color: PALETTE.foreground,
          });
        });
      }
      cy++;
    }

    items.push({
      id: 'scroll-plugins-rules',
      type: 'scroll',
      x: scrollX,
      y: listY,
      width: scrollW,
      height: listH,
      label: 'правила дизайна и публикации плагинов',
      contentRows: Math.max(listH, cy + 1),
      items: scrollItems,
    });
  }

  if (sheet) items.push(...sheet.items);
  return items;
}

export function buildRunningPluginPaneItems(
  ctx,
  pane,
  width,
  height,
  headerReserve = 0,
  headerInset = 0,
  sheet = null,
  active = true
) {
  const { pluginRuntime, openPluginsView, draw } = ctx;
  const pluginId = pane.activePluginId || '';
  const dividers = [2];
  if (sheet) dividers.push(sheet.dividerY);
  const bodyBottom = sheet ? sheet.dividerY : height - 1;
  const bodyW = Math.max(4, width - 2);
  const bodyH = Math.max(2, bodyBottom - 3);

  const rendered = pluginRuntime.renderPluginPaneBody(pluginId, {
    paneId: pane.paneId,
    active,
    offsetX: 1,
    offsetY: 3,
    width: bodyW,
    height: bodyH,
  });

  const items = [
    {
      id: 'box-plugin-run',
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

  const backTxt = headerEnd - titleX >= 36 ? '[плагины]' : '[плг]';
  let rightCursor = headerEnd - textWidth(backTxt);
  items.push({
    id: 'plg-run-back',
    type: 'button',
    x: Math.max(titleX + 2, rightCursor),
    y: yHdr,
    text: backTxt,
    buttonSurface: 'header',
    label: 'открыть список плагинов',
    onActivate: () => openPluginsView(),
  });

  for (const act of (rendered.headerActions || []).slice().reverse()) {
    const aw = textWidth(act.text);
    if (rightCursor - aw - 1 <= titleX + 8) break;
    rightCursor -= aw + 1;
    items.push({
      id: act.id,
      type: 'button',
      x: rightCursor,
      y: yHdr,
      text: act.text,
      buttonSurface: 'header',
      onActivate: act.onActivate,
    });
  }

  const titleW = Math.max(1, rightCursor - titleX - 1);
  items.push({
    id: 'plg-run-title',
    type: 'text',
    x: titleX,
    y: yHdr,
    width: titleW,
    text: fitText(rendered.title || pluginId || 'плагин', titleW, true),
    color: PALETTE.positive,
  });

  if (rendered.loading) {
    items.push({
      id: 'plg-run-loading',
      type: 'text',
      x: 2,
      y: 4,
      width: Math.max(4, bodyW - 2),
      text: 'загрузка модуля…',
      color: PALETTE.muted,
    });
  } else if (rendered.disabled) {
    items.push(
      {
        id: 'plg-run-disabled',
        type: 'text',
        x: 2,
        y: 4,
        width: Math.max(4, bodyW - 2),
        text: 'модуль выключен на этом устройстве',
        color: PALETTE.muted,
      },
      {
        id: 'plg-run-enable',
        type: 'button',
        x: 2,
        y: 6,
        text: '[включить]',
        intent: 'positive',
        onActivate: () => void pluginRuntime.setPluginEnabled(pluginId, true),
      }
    );
  } else if (rendered.error) {
    let ey = 4;
    const ew = Math.max(6, bodyW - 2);
    items.push({
      id: 'plg-run-err-hdr',
      type: 'text',
      x: 2,
      y: ey++,
      width: ew,
      text: 'ошибка выполнения плагина:',
      color: PALETTE.negative,
    });
    for (const [li, line] of wrapWords(rendered.error, ew).slice(0, 4).entries()) {
      items.push({
        id: `plg-run-err-ln-${li}`,
        type: 'text',
        x: 2,
        y: ey++,
        width: ew,
        text: line,
        color: PALETTE.muted,
      });
    }
    ey++;
    const errBtns = [
      {
        id: 'plg-run-reload',
        text: '[перезапустить]',
        intent: 'positive',
        onActivate: () => void pluginRuntime.activatePlugin(pluginId),
      },
      {
        id: 'plg-run-off',
        text: '[выключить]',
        onActivate: () => {
          void pluginRuntime.setPluginEnabled(pluginId, false);
          draw();
        },
      },
    ];
    for (const row of layoutButtonsWrap(errBtns, 2, ew)) {
      for (const b of row) items.push({ ...b, type: 'button', y: ey });
      ey++;
    }
  } else {
    items.push(...rendered.items);
  }

  if (sheet) items.push(...sheet.items);
  return items;
}

export function buildPluginModalOverlay(ctx, modal) {
  const { state, draw, showNotice, copyCode, pluginRuntime, downloadPluginJsFile } = ctx;
  if (!modal) return null;

  if (modal.kind === 'plugin-source') {
    const cols = state.cols;
    const rows = state.rows;
    const w = Math.max(28, Math.min(cols - 4, 88));
    const h = Math.max(14, Math.min(rows - 4, 34));
    const x = Math.floor((cols - w) / 2);
    const y = Math.max(1, Math.floor((rows - h) / 2));
    const dismiss = () => {
      state.modal = null;
      draw();
    };

    const codeLines = String(modal.code || '').split('\n');
    const scrollW = w - 2;
    const innerW = Math.max(8, scrollW - 3);
    const lineItems = codeLines.map((ln, idx) => ({
      id: `psrc-ln-${idx}`,
      type: 'text',
      x: 1,
      y: idx,
      width: innerW,
      text: fitText(`${String(idx + 1).padStart(3, ' ')} │ ${ln}`, innerW, false),
      color: PALETTE.codeInk,
    }));

    const items = [
      {
        id: 'psrc-box',
        type: 'box',
        x: 0,
        y: 0,
        width: w,
        height: h,
        fill: ' ',
        bg: PALETTE.overlayBg,
        color: PALETTE.positive,
        dividers: [2, h - 3],
      },
      {
        id: 'psrc-title',
        type: 'text',
        x: 2,
        y: 1,
        width: Math.max(4, w - 8),
        text: fitText(`исходник · ${modal.name || modal.id} · v${modal.version || '1.0.0'}`, Math.max(4, w - 8), true),
        color: PALETTE.positive,
      },
      {
        id: 'psrc-close',
        type: 'button',
        x: w - 5,
        y: 1,
        text: '[×]',
        intent: 'danger',
        label: 'закрыть исходник',
        onActivate: dismiss,
      },
      {
        id: 'psrc-scroll',
        type: 'scroll',
        x: 1,
        y: 3,
        width: scrollW,
        height: Math.max(3, h - 6),
        label: 'исходный код плагина',
        contentRows: Math.max(h - 6, lineItems.length),
        items: lineItems,
      },
    ];

    const copyKey = `plugin-src:${modal.id}`;
    const copyTxt = state.copiedCodeKey === copyKey ? '[скопировано]' : '[копировать]';
    const footBtns = [
      {
        id: 'psrc-copy',
        text: copyTxt,
        intent: 'positive',
        onActivate: () => copyCode(copyKey, modal.code || ''),
      },
      {
        id: 'psrc-fork',
        text: '[в мастерскую]',
        onActivate: () => {
          pluginRuntime.state.studioCode = modal.code || '';
          pluginRuntime.state.studioValidation = validatePluginSource(modal.code || '');
          pluginRuntime.state.tab = 'studio';
          state.modal = null;
          ctx.openPluginsView?.('studio');
          showNotice('код открыт в мастерской');
        },
      },
      {
        id: 'psrc-dl',
        text: '[скачать .js]',
        onActivate: () => downloadPluginJsFile?.(`${modal.id || 'plugin'}.mjs`, modal.code || ''),
      },
    ];
    let fx = 2;
    for (const b of footBtns) {
      const bw = textWidth(b.text);
      if (fx + bw > w - 2) break;
      items.push({ ...b, type: 'button', x: fx, y: h - 2 });
      fx += bw + 1;
    }

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      background: PALETTE.overlayBg,
      label: 'исходный код плагина',
      onDismiss: dismiss,
      items,
    };
  }

  if (modal.kind === 'plugin-custom') {
    const cols = state.cols;
    const rows = state.rows;
    const w = Math.max(26, Math.min(cols - 4, 72));
    const h = Math.max(12, Math.min(rows - 4, 26));
    const x = Math.floor((cols - w) / 2);
    const y = Math.max(1, Math.floor((rows - h) / 2));
    const dismiss = () => {
      state.modal = null;
      draw();
    };

    const built = pluginRuntime.renderPluginModalBody(modal.pluginId, modal.data, {
      offsetX: 2,
      offsetY: 3,
      width: Math.max(6, w - 4),
      height: Math.max(4, h - 4),
      close: dismiss,
    });

    const items = [
      {
        id: 'pcust-box',
        type: 'box',
        x: 0,
        y: 0,
        width: w,
        height: h,
        fill: ' ',
        bg: PALETTE.overlayBg,
        color: PALETTE.positive,
        dividers: [2],
      },
      {
        id: 'pcust-title',
        type: 'text',
        x: 2,
        y: 1,
        width: Math.max(4, w - 8),
        text: fitText(built.title || 'плагин', Math.max(4, w - 8), true),
        color: PALETTE.positive,
      },
      {
        id: 'pcust-close',
        type: 'button',
        x: w - 5,
        y: 1,
        text: '[×]',
        intent: 'danger',
        label: 'закрыть окно плагина',
        onActivate: dismiss,
      },
    ];
    if (built.error) {
      items.push({
        id: 'pcust-err',
        type: 'text',
        x: 2,
        y: 4,
        width: Math.max(4, w - 4),
        text: fitText('ошибка: ' + built.error, Math.max(4, w - 4), true),
        color: PALETTE.negative,
      });
    } else {
      items.push(...built.items);
    }

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      background: PALETTE.overlayBg,
      label: built.title || 'модальное окно плагина',
      onDismiss: dismiss,
      items,
    };
  }

  return null;
}
