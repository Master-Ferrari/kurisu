import { fitText, textWidth, wrapWords } from '/app/framemono/index.js';
import { PALETTE } from './constants.js';
import {
  compareSemver,
  detectDesktopPlatform,
  formatDateTimeFull,
  formatSelfUpdateStatus,
  isDesktopOutdated,
  latestDesktopVersion,
} from './formatters.js';
import { actionButton } from './ui-actions.js';
import { CLIENT_AGENT_PROMPT } from './clients-store.js';
import { CLIENT_SDK_VERSION, OFFICIAL_CLIENT_VERSION } from '../sdk/version.js';

export function buildClientsModal(ctx, m) {
  const {
    state,
    draw,
    showNotice,
    getNative,
    downloadMediaFile,
    clientsStore,
    copyTextToClipboard,
  } = ctx;

  const cs = clientsStore?.state || { loading: false, catalog: [], drafts: [], official: null };
  const rows = clientsStore?.getRows?.() || { catalogRows: [], draftRows: [] };
  const officialVer =
    cs.official?.version && compareSemver(cs.official.version, OFFICIAL_CLIENT_VERSION) > 0
      ? cs.official.version
      : OFFICIAL_CLIENT_VERSION;
  const sdkVer =
    cs.official?.sdkVersion && compareSemver(cs.official.sdkVersion, CLIENT_SDK_VERSION) > 0
      ? cs.official.sdkVersion
      : CLIENT_SDK_VERSION;

  const native = getNative?.();
  const isDesktop = Boolean(native);
  const desktopLatest = latestDesktopVersion(state);
  const desktopOutdated = isDesktopOutdated(state, isDesktop);
  const desktopCurrent = state.desktopVersion ? `v${state.desktopVersion}` : '';
  const curPlat = detectDesktopPlatform(state);
  const canSelfUpdate =
    Boolean(native?.selfUpdate) &&
    (state.platform === 'windows' || state.platform === 'darwin');
  const upd = state.selfUpdate || {};

  const w = Math.min(state.cols - 4, 78);
  const h = Math.min(state.rows - 4, 34);
  const innerW = Math.max(20, w - 6);
  const scrollH = Math.max(6, h - 5);

  const dlPlatform = (plat, filename) => {
    if (state.selfUpdate?.busy) return;
    downloadMediaFile({
      name: filename,
      downloadUrl: `/app/api/desktop-installer?platform=${encodeURIComponent(plat)}`,
    });
    showNotice(`загрузка ${filename} начата…`);
  };

  const runSelfUpdate = async () => {
    if (!canSelfUpdate || state.selfUpdate?.busy) return;
    state.selfUpdate = {
      busy: true,
      stage: 'downloading',
      downloaded: 0,
      total: 0,
      percent: 0,
      message: 'подготовка загрузки…',
      error: '',
    };
    draw();
    try {
      await native.selfUpdate();
    } catch (err) {
      const errMsg = typeof err === 'string' ? err : err?.message || 'не удалось обновить Amadeus';
      state.selfUpdate = {
        busy: false,
        stage: 'error',
        downloaded: 0,
        total: 0,
        percent: 0,
        message: errMsg,
        error: errMsg,
      };
      draw();
    }
  };

  const scrollItems = [];
  let cy = 0;
  const cardW = Math.max(18, innerW - 1);
  const cardInnerW = Math.max(14, cardW - 4);

  function addWrapped(prefix, text, x, maxW, color) {
    for (const [i, line] of wrapWords(String(text || ''), maxW).entries()) {
      scrollItems.push({
        id: `${prefix}-${i}`,
        type: 'text',
        x,
        y: cy++,
        width: maxW,
        text: line,
        color,
      });
    }
  }

  function addButtonRow(buttons, x, maxW) {
    let bx = x;
    let used = 0;
    for (const b of buttons) {
      const bw = textWidth(b.text);
      if (used && used + 1 + bw > maxW) {
        cy++;
        bx = x;
        used = 0;
      }
      scrollItems.push({ ...b, type: 'button', x: bx, y: cy });
      bx += bw + 1;
      used += (used ? 1 : 0) + bw;
    }
    if (buttons.length) cy++;
  }

  // --- Card 1: Official Amadeus client & native shell update ---
  {
    const top = cy;
    const box = {
      id: 'cli-card-official',
      type: 'box',
      x: 0,
      y: top,
      width: cardW,
      color: PALETTE.line,
      dividers: [],
    };
    scrollItems.push(box);
    cy = top + 1;

    const statusTag = ' · активен';
    scrollItems.push({
      id: 'cli-off-title',
      type: 'rich',
      x: 2,
      y: cy++,
      width: cardInnerW,
      runs: [
        { text: `Amadeus · v${officialVer}`, color: PALETTE.foreground, bold: true },
        { text: statusTag, color: PALETTE.positive },
      ],
    });

    const metaBits = [`официальный клиент`, `sdk v${sdkVer}`];
    if (isDesktop && desktopCurrent) metaBits.push(`сборка пк ${desktopCurrent}`);
    scrollItems.push({
      id: 'cli-off-meta',
      type: 'text',
      x: 2,
      y: cy++,
      width: cardInnerW,
      text: fitText(metaBits.join(' · '), cardInnerW, true),
      color: PALETTE.muted,
    });

    if (desktopOutdated) {
      scrollItems.push({
        id: 'cli-off-upd-ver',
        type: 'rich',
        x: 2,
        y: cy++,
        width: cardInnerW,
        runs: [
          { text: 'сборка пк: ', color: PALETTE.muted },
          { text: desktopCurrent || 'старая', color: PALETTE.amber },
          { text: ' → новая: ', color: PALETTE.muted },
          { text: `v${desktopLatest}`, color: PALETTE.positive, bold: true },
        ],
      });
    }

    const showDownloads = Boolean(m.showDownloads || m.focusOfficial || desktopOutdated);
    const offBtns = [];
    if (canSelfUpdate && (desktopOutdated || m.focusOfficial)) {
      offBtns.push({
        id: 'upd-auto',
        text: fitText(upd.busy ? '[обновление…]' : '[↑ обновить и перезапустить]', cardInnerW, true),
        intent: 'success',
        disabled: Boolean(upd.busy),
        label: 'скачать обновление, заменить приложение и перезапустить Amadeus',
        onActivate: runSelfUpdate,
      });
    }
    offBtns.push({
      id: 'cli-off-dl-toggle',
      text: showDownloads ? '[скрыть сборки]' : '[сборки пк и android]',
      onActivate: () => {
        m.showDownloads = !showDownloads;
        m.focusOfficial = false;
        draw();
      },
    });
    box.dividers.push(cy++ - top);
    addButtonRow(offBtns, 2, cardInnerW);

    if (upd.error) {
      addWrapped('upd-err', upd.error, 2, cardInnerW, PALETTE.negative);
    } else if (upd.busy || upd.stage === 'restarting') {
      const barW = Math.max(8, Math.min(18, cardInnerW - 28));
      scrollItems.push({
        id: 'upd-progress',
        type: 'text',
        x: 2,
        y: cy++,
        width: cardInnerW,
        text: fitText(formatSelfUpdateStatus(upd, barW), cardInnerW, true),
        color: PALETTE.amber,
      });
    }

    if (showDownloads) {
      box.dividers.push(cy++ - top);
      scrollItems.push({
        id: 'upd-manual-lbl',
        type: 'text',
        x: 2,
        y: cy++,
        width: cardInnerW,
        text: fitText(`ручная загрузка сборок (актуальная пк v${desktopLatest}):`, cardInnerW, true),
        color: PALETTE.dim,
      });
      const manualButtons = [
        { id: 'upd-win', plat: 'windows', file: 'Amadeus-Windows.exe', text: '[↓ windows .exe]' },
        { id: 'upd-mac-arm', plat: 'darwin-arm64', file: 'Amadeus-macOS-arm64.dmg', text: '[↓ macos apple silicon]' },
        { id: 'upd-mac-x64', plat: 'darwin-x64', file: 'Amadeus-macOS-x86_64.dmg', text: '[↓ macos intel]' },
        { id: 'upd-android', plat: 'android', file: 'Amadeus-Android.apk', text: '[↓ android .apk]' },
      ];
      addButtonRow(
        manualButtons.map((btn) => ({
          id: btn.id,
          text: fitText(btn.text, cardInnerW, true),
          intent: !canSelfUpdate && curPlat === btn.plat ? 'success' : undefined,
          disabled: Boolean(upd.busy),
          onActivate: () => dlPlatform(btn.plat, btn.file),
        })),
        2,
        cardInnerW
      );
    }

    box.height = cy - top + 1;
    cy += 2;
  }

  // --- Showcase & Drafts ---
  if (cs.error) {
    addWrapped('cli-err', cs.error, 1, cardW - 2, PALETTE.muted);
    cy++;
  }

  function renderClientCard(row) {
    const source = row.source;
    const key = `${source}:${row.id}`;
    const top = cy;
    const box = {
      id: `cli-card-${key}`,
      type: 'box',
      x: 0,
      y: top,
      width: cardW,
      color: PALETTE.line,
      dividers: [],
    };
    scrollItems.push(box);
    cy = top + 1;

    const status = row.hasUpdate
      ? ' · есть обновление'
      : source === 'draft'
        ? ' · черновик'
        : row.installed
          ? ' · установлен'
          : '';
    scrollItems.push({
      id: `cli-lbl-${key}`,
      type: 'rich',
      x: 2,
      y: cy++,
      width: cardInnerW,
      runs: [
        { text: `${row.name} · v${row.version}`, color: PALETTE.foreground },
        { text: status, color: row.hasUpdate ? PALETTE.positive : PALETTE.muted },
      ],
    });

    const dateStr = formatDateTimeFull(row.updatedAt);
    const meta = [row.authorName || '—', dateStr, `база v${row.targetCoreVersion || officialVer}`].join(' · ');
    scrollItems.push({
      id: `cli-meta-${key}`,
      type: 'text',
      x: 2,
      y: cy++,
      width: cardInnerW,
      text: fitText(meta, cardInnerW, true),
      color: PALETTE.muted,
    });

    if (row.hasUpdate) {
      scrollItems.push({
        id: `cli-upd-ver-${key}`,
        type: 'rich',
        x: 2,
        y: cy++,
        width: cardInnerW,
        runs: [
          { text: 'текущая: ', color: PALETTE.muted },
          { text: `v${row.installedVersion || '?'}`, color: PALETTE.amber },
          { text: ' → новая: ', color: PALETTE.muted },
          { text: `v${row.version}`, color: PALETTE.positive, bold: true },
        ],
      });
    }

    if (row.behindOfficial) {
      scrollItems.push({
        id: `cli-lag-${key}`,
        type: 'text',
        x: 2,
        y: cy++,
        width: cardInnerW,
        text: fitText(`собран под v${row.targetCoreVersion} · можно обновить через MCP clients до v${officialVer}`, cardInnerW, true),
        color: PALETTE.dim,
      });
    }

    const expanded = m.expandedKey === key;
    if (!expanded && row.description) {
      scrollItems.push({
        id: `cli-prev-${key}`,
        type: 'text',
        x: 2,
        y: cy++,
        width: cardInnerW,
        text: fitText(row.description.replace(/\s+/g, ' ').trim(), cardInnerW, true),
        color: PALETTE.foreground,
      });
    }

    const pending = m.pendingAction && m.pendingAction.key === key ? m.pendingAction : null;
    const busy = cs.busyId === row.id;

    box.dividers.push(cy++ - top);

    if (pending) {
      const promptText =
        pending.action === 'activate'
          ? `переключиться на клиент «${row.name}»? вернуться в Amadeus можно через версию в шапке или Ctrl+Shift+Alt+0.`
          : pending.action === 'publish'
            ? `опубликовать «${row.name}» v${row.version} в общей витрине клиентов?`
            : pending.action === 'unpublish'
              ? `удалить «${row.name}» из общей витрины?`
              : `удалить черновик «${row.name}»?`;
      addWrapped(`cli-ask-${key}`, promptText, 2, cardInnerW, PALETTE.foreground);
      addButtonRow(
        [
          {
            id: `cli-confirm-${key}`,
            text:
              pending.action === 'activate'
                ? '[переключиться]'
                : pending.action === 'publish'
                  ? '[опубликовать]'
                  : '[удалить]',
            intent: pending.action === 'activate' || pending.action === 'publish' ? 'success' : undefined,
            disabled: busy,
            onActivate: () => {
              const act = pending.action;
              m.pendingAction = null;
              if (act === 'activate') {
                clientsStore.installAndActivate(row, source);
              } else if (act === 'publish') {
                void clientsStore.publishDraft(row, state.me?.owner);
              } else if (act === 'unpublish') {
                void clientsStore.unpublishCatalog(row, state.me?.owner);
              } else if (act === 'delete-draft') {
                void clientsStore.deleteDraft(row);
              }
            },
          },
          {
            id: `cli-cancel-${key}`,
            text: '[отмена]',
            onActivate: () => {
              m.pendingAction = null;
              draw();
            },
          },
        ],
        2,
        cardInnerW
      );
    } else {
      const btns = [
        {
          id: `cli-desc-${key}`,
          text: expanded ? '[свернуть]' : '[описание]',
          onActivate: () => {
            m.expandedKey = expanded ? '' : key;
            draw();
          },
        },
      ];
      if (row.hasUpdate) {
        btns.push({
          id: `cli-upd-${key}`,
          text: '[↑ обновить]',
          intent: 'success',
          onActivate: () => clientsStore.updateOnly(row, source),
        });
      }
      btns.push({
        id: `cli-open-${key}`,
        text: source === 'draft' ? '[открыть черновик]' : row.installed ? '[выбрать]' : '[установить и открыть]',
        intent: 'success',
        onActivate: () => {
          m.pendingAction = { key, action: 'activate' };
          draw();
        },
      });
      if (row.installed) {
        btns.push({
          id: `cli-rmloc-${key}`,
          text: '[с устройства]',
          onActivate: () => clientsStore.removeLocal(row.id),
        });
      }
      if (source === 'draft') {
        btns.push({
          id: `cli-pub-${key}`,
          text: '[опубликовать]',
          intent: 'success',
          disabled: Boolean(cs.busyId),
          onActivate: () => {
            m.pendingAction = { key, action: 'publish' };
            draw();
          },
        });
        btns.push({
          id: `cli-deldr-${key}`,
          text: '[удалить черновик]',
          disabled: Boolean(cs.busyId),
          onActivate: () => {
            m.pendingAction = { key, action: 'delete-draft' };
            draw();
          },
        });
      } else if (row.canUnpublish) {
        btns.push({
          id: `cli-unpub-${key}`,
          text: '[из витрины]',
          disabled: Boolean(cs.busyId),
          onActivate: () => {
            m.pendingAction = { key, action: 'unpublish' };
            draw();
          },
        });
      }
      addButtonRow(btns, 2, cardInnerW);
    }

    if (expanded) {
      box.dividers.push(cy++ - top);
      addWrapped(`cli-full-${key}`, row.description || 'описание пока не добавлено', 2, cardInnerW, PALETTE.foreground);
      if (row.changelog) {
        addWrapped(`cli-chg-${key}`, `изменения: ${row.changelog}`, 2, cardInnerW, PALETTE.muted);
      }
      if (row.fileCount) {
        scrollItems.push({
          id: `cli-files-${key}`,
          type: 'text',
          x: 2,
          y: cy++,
          width: cardInnerW,
          text: fitText(`id: ${row.id} · файлов: ${row.fileCount}`, cardInnerW, true),
          color: PALETTE.dim,
        });
      }
    }

    box.height = cy - top + 1;
    cy += 2;
  }

  if (cs.loading && !rows.catalogRows.length && !rows.draftRows.length) {
    scrollItems.push({
      id: 'cli-loading',
      type: 'text',
      x: 1,
      y: cy++,
      width: cardInnerW,
      text: 'загрузка витрины клиентов…',
      color: PALETTE.muted,
    });
  } else {
    if (rows.catalogRows.length) {
      scrollItems.push({
        id: 'cli-sec-catalog',
        type: 'text',
        x: 1,
        y: cy++,
        width: cardInnerW,
        text: 'витрина клиентов',
        color: PALETTE.muted,
      });
      for (const row of rows.catalogRows) renderClientCard(row);
    }
    if (rows.draftRows.length) {
      scrollItems.push({
        id: 'cli-sec-drafts',
        type: 'text',
        x: 1,
        y: cy++,
        width: cardInnerW,
        text: 'локальные черновики',
        color: PALETTE.muted,
      });
      for (const row of rows.draftRows) renderClientCard(row);
    }
    if (!rows.catalogRows.length && !rows.draftRows.length) {
      addWrapped(
        'cli-empty',
        'альтернативных клиентов пока нет · подключи встроенный MCP clients в чате и попроси агента собрать свой веб-интерфейс',
        1,
        cardW - 2,
        PALETTE.dim
      );
    }
  }

  // Modal header buttons: [копировать промпт] [↻] [×]
  const copied = state.copiedCodeKey === 'client-prompt';
  const closeTxt = '[×]';
  const refBtn = actionButton('refresh', {
    id: 'cli-refresh',
    x: 0,
    y: 1,
    room: 3,
    onActivate: () => void clientsStore?.refresh(),
  });
  const closeX = w - 2 - textWidth(closeTxt);
  const refX = closeX - 1 - textWidth(refBtn.text);
  refBtn.x = refX;
  refBtn.buttonSurface = 'header';
  refBtn.label = 'обновить список клиентов';

  const fullPromptTxt = copied ? '[скопировано]' : '[копировать промпт]';
  const shortPromptTxt = copied ? '[✓]' : '[промпт]';
  const promptTxt =
    refX - 1 - textWidth(fullPromptTxt) >= 24
      ? fullPromptTxt
      : refX - 1 - textWidth(shortPromptTxt) >= 16
        ? shortPromptTxt
        : null;
  const promptX = promptTxt ? refX - 1 - textWidth(promptTxt) : refX;
  const titleW = Math.max(8, promptX - 3);

  const items = [
    {
      id: 'cli-box',
      type: 'box',
      x: 0,
      y: 0,
      width: w,
      height: h,
      color: PALETTE.muted,
      dividers: [2],
    },
    {
      id: 'cli-title',
      type: 'text',
      x: 2,
      y: 1,
      width: titleW,
      text: fitText('клиенты и обновления Amadeus', titleW, true),
      color: PALETTE.foreground,
    },
    ...(promptTxt
      ? [
          {
            id: 'cli-copy-prompt',
            type: 'button',
            x: promptX,
            y: 1,
            text: promptTxt,
            buttonSurface: 'header',
            label: 'копировать промпт для MCP clients',
            onActivate: () => {
              state.copiedCodeKey = 'client-prompt';
              if (typeof copyTextToClipboard === 'function') {
                copyTextToClipboard(CLIENT_AGENT_PROMPT);
              } else if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
                navigator.clipboard.writeText(CLIENT_AGENT_PROMPT).catch(() => {});
              }
              showNotice('промпт для MCP clients скопирован');
              draw();
              setTimeout(() => {
                if (state.copiedCodeKey === 'client-prompt') {
                  state.copiedCodeKey = '';
                  draw();
                }
              }, 1600);
            },
          },
        ]
      : []),
    refBtn,
    {
      id: 'cli-close',
      type: 'button',
      x: closeX,
      y: 1,
      text: closeTxt,
      buttonSurface: 'header',
      label: 'закрыть окно клиентов',
      onActivate: () => {
        if (state.selfUpdate?.busy) return;
        state.modal = null;
        draw();
      },
    },
    {
      id: 'cli-scroll',
      type: 'scroll',
      x: 2,
      y: 3,
      width: innerW,
      height: scrollH,
      contentHeight: Math.max(scrollH, cy),
      items: scrollItems,
    },
  ];

  const x = Math.floor((state.cols - w) / 2);
  const y = Math.max(1, Math.floor((state.rows - h) / 2));
  return {
    id: 'modal-overlay',
    type: 'overlay',
    x,
    y,
    width: w,
    height: h,
    label: 'клиенты и обновления Amadeus',
    onDismiss: () => {
      if (state.selfUpdate?.busy) return;
      state.modal = null;
      draw();
    },
    items,
  };
}
