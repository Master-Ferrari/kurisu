import { fitText, textWidth, wrapWords } from '/app/framemono/index.js';
import { PALETTE } from './constants.js';
import {
  compareCoreVersion,
  compareSemver,
  detectDesktopPlatform,
  formatClientVersion,
  formatDateTimeFull,
  formatSelfUpdateStatus,
  isDesktopOutdated,
  isWebUiOutdated,
  latestDesktopVersion,
} from './formatters.js';
import { actionButton } from './ui-actions.js';
import { pluginThumbnail } from './plugin-thumbnails.js?v=clients1';
import { CLIENT_AGENT_PROMPT } from './clients-store.js?v=1.0.2';
import { CLIENT_SDK_VERSION, OFFICIAL_CLIENT_VERSION, WEB_VERSION } from '../sdk/version.js';

export function buildClientsModal(ctx, m) {
  const {
    state,
    draw,
    showNotice,
    getNative,
    downloadMediaFile,
    clientsStore,
    copyTextToClipboard,
    reloadApp,
  } = ctx;

  const cs = clientsStore?.state || { loading: false, catalog: [], drafts: [], official: null };
  const rows = clientsStore?.getRows?.() || { catalogRows: [], draftRows: [] };
  const officialVerRaw = cs.official?.webVersion ?? cs.official?.version;
  const officialVer =
    officialVerRaw && compareCoreVersion(officialVerRaw, OFFICIAL_CLIENT_VERSION) > 0
      ? String(officialVerRaw)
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
  const scrollW = Math.max(20, w - 3);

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
  const cardW = Math.max(18, scrollW - 1);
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

  const webOutdated = isWebUiOutdated(state, WEB_VERSION);

  // --- Card 1: Official Amadeus client & native shell update ---
  const compactCard = cardInnerW < 42;
  const thumbW = compactCard ? (cardInnerW < 28 ? 6 : 10) : 14;
  const thumbH = compactCard ? 2 : 3;
  const infoX = 2 + thumbW + (compactCard ? 1 : 2);
  const infoW = Math.max(10, cardW - 2 - infoX);

  {
    const top = cy;
    const first = top + 1;
    const box = {
      id: 'cli-card-official',
      type: 'box',
      x: 0,
      y: top,
      width: cardW,
      color: PALETTE.line,
      dividers: [],
    };
    scrollItems.push(box, {
      id: 'cli-thumb-official',
      type: 'image',
      x: 2,
      y: first,
      width: thumbW,
      height: thumbH,
      src: pluginThumbnail('amadeus-official'),
      fit: 'cover',
      label: 'Amadeus',
    });
    cy = first;

    const mobileVer =
      typeof navigator !== 'undefined'
        ? /\bAmadeus(?:Android|IOS)\/([\w.+-]+)/i.exec(navigator.userAgent || '')?.[1] || ''
        : '';
    const clientVer = isDesktop
      ? (state.desktopVersion || desktopLatest)
      : (mobileVer || desktopLatest);
    const headTitle = `Amadeus · v${formatClientVersion(clientVer, WEB_VERSION)}`;
    const statusTag = ' · активен';
    const verStatusText = desktopOutdated
      ? 'есть обновление клиента'
      : webOutdated
        ? 'нужно перезапустить UI'
        : 'установлена последняя версия';
    const verStatusColor = desktopOutdated || webOutdated ? PALETTE.amber : PALETTE.muted;
    const verStatusInline = ' · ' + verStatusText;
    const fitsInline = textWidth(headTitle) + textWidth(statusTag) + textWidth(verStatusInline) <= infoW;
    scrollItems.push({
      id: 'cli-off-title',
      type: 'rich',
      x: infoX,
      y: cy++,
      width: infoW,
      runs: [
        { text: fitText(headTitle, infoW, true), color: PALETTE.foreground, bold: true },
        { text: statusTag, color: PALETTE.positive },
        ...(fitsInline ? [{ text: verStatusInline, color: verStatusColor }] : []),
      ],
    });

    if (!fitsInline) {
      scrollItems.push({
        id: 'cli-off-ver-status',
        type: 'text',
        x: infoX,
        y: cy++,
        width: infoW,
        text: fitText(verStatusText, infoW, true),
        color: verStatusColor,
      });
    }

    const metaBits = ['официальный клиент', `веб ${WEB_VERSION}`, `sdk v${sdkVer}`];
    scrollItems.push({
      id: 'cli-off-meta',
      type: 'text',
      x: infoX,
      y: cy++,
      width: infoW,
      text: fitText(metaBits.join(' · '), infoW, true),
      color: PALETTE.muted,
    });

    cy = Math.max(cy, first + thumbH);

    if (desktopOutdated) {
      scrollItems.push({
        id: 'cli-off-upd-ver',
        type: 'rich',
        x: 2,
        y: cy++,
        width: cardInnerW,
        runs: [
          { text: 'клиент: ', color: PALETTE.muted },
          { text: desktopCurrent || 'старый', color: PALETTE.amber },
          { text: ' → новый: ', color: PALETTE.muted },
          { text: `v${desktopLatest}`, color: PALETTE.positive, bold: true },
        ],
      });
    }

    if (webOutdated) {
      const nextVer = Number(state.webLatestVersion || 0);
      const fromLbl = String(WEB_VERSION);
      const toLbl = nextVer ? String(nextVer) : '';
      scrollItems.push({
        id: 'cli-off-web-upd',
        type: 'rich',
        x: 2,
        y: cy++,
        width: cardInnerW,
        runs: [
          { text: 'веб: ', color: PALETTE.muted },
          { text: fromLbl, color: PALETTE.amber },
          ...(toLbl
            ? [
                { text: ' → новый: ', color: PALETTE.muted },
                { text: toLbl, color: PALETTE.positive, bold: true },
              ]
            : []),
        ],
      });
    }

    if (canSelfUpdate && (desktopOutdated || m.focusOfficial)) {
      box.dividers.push(cy++ - top);
      addButtonRow(
        [
          {
            id: 'upd-auto',
            text: fitText(upd.busy ? '[обновление…]' : '[↑ обновить и перезапустить]', cardInnerW, true),
            intent: 'success',
            disabled: Boolean(upd.busy),
            label: 'скачать обновление, заменить приложение и перезапустить Amadeus',
            onActivate: runSelfUpdate,
          },
        ],
        2,
        cardInnerW
      );
    }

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

    const manualDivY = cy++;
    box.dividers.push(manualDivY - top);
    const manualDivLabel = ` ${fitText('ручная загрузка', Math.max(4, cardInnerW - 2), true)} `;
    scrollItems.push({
      id: 'upd-manual-div',
      type: 'text',
      x: 2,
      y: manualDivY,
      width: textWidth(manualDivLabel),
      text: manualDivLabel,
      color: PALETTE.dim,
      bg: PALETTE.background,
    });

    const manualButtons = [
      { id: 'upd-win', plat: 'windows', file: 'Amadeus-Windows.exe', text: '[↓ windows .exe]' },
      { id: 'upd-mac-arm', plat: 'darwin-arm64', file: 'Amadeus-macOS-arm64.dmg', text: '[↓ macos apple silicon .dmg]' },
      { id: 'upd-mac-x64', plat: 'darwin-x64', file: 'Amadeus-macOS-x86_64.dmg', text: '[↓ macos intel .dmg]' },
      { id: 'upd-android', plat: 'android', file: 'Amadeus-Android.apk', text: '[↓ android .apk]' },
    ];
    for (const btn of manualButtons) {
      scrollItems.push({
        id: btn.id,
        type: 'button',
        x: 2,
        y: cy++,
        text: fitText(btn.text, cardInnerW, true),
        intent: !canSelfUpdate && curPlat === btn.plat ? 'success' : undefined,
        disabled: Boolean(upd.busy),
        onActivate: () => dlPlatform(btn.plat, btn.file),
      });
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
    const first = top + 1;
    const box = {
      id: `cli-card-${key}`,
      type: 'box',
      x: 0,
      y: top,
      width: cardW,
      color: PALETTE.line,
      dividers: [],
    };
    scrollItems.push(box, {
      id: `cli-thumb-${key}`,
      type: 'image',
      x: 2,
      y: first,
      width: thumbW,
      height: thumbH,
      src: pluginThumbnail(row.id, row.icon),
      fit: 'cover',
      label: row.name,
    });
    cy = first;

    const status = row.hasUpdate
      ? ' · есть обновление'
      : source === 'draft'
        ? ' · черновик'
        : row.installed
          ? ' · установлен'
          : '';
    const titleBase = `${row.name} · v${row.version}`;
    const statusFits = textWidth(titleBase) + textWidth(status) <= infoW;
    scrollItems.push({
      id: `cli-lbl-${key}`,
      type: 'rich',
      x: infoX,
      y: cy++,
      width: infoW,
      runs: [
        { text: fitText(titleBase, infoW, true), color: PALETTE.foreground },
        ...(status && statusFits ? [{ text: status, color: row.hasUpdate ? PALETTE.positive : PALETTE.muted }] : []),
      ],
    });

    const dateStr = formatDateTimeFull(row.updatedAt);
    const kindLabel = row.kind === 'standalone' ? 'вид: глобальный реворк' : 'вид: на базе официального';
    const baseVal = String(row.targetCoreVersion || officialVer).trim();
    const baseText = /^\d+$/.test(baseVal) ? `база /${baseVal}` : `база v${baseVal}`;
    const baseColor = row.behindOfficial ? PALETTE.negative : PALETTE.muted;
    const prefixText = [row.authorName || '—', dateStr].filter(Boolean).join(' · ');
    const sep = prefixText ? ' · ' : '';
    const baseW = textWidth(baseText);
    const sepW = textWidth(sep);
    let metaRuns;
    if (prefixText && textWidth(prefixText) + sepW + baseW <= infoW) {
      metaRuns = [
        { text: `${prefixText}${sep}`, color: PALETTE.muted },
        { text: baseText, color: baseColor },
      ];
    } else if (prefixText && infoW - sepW - baseW >= 6) {
      metaRuns = [
        { text: `${fitText(prefixText, infoW - sepW - baseW, true)}${sep}`, color: PALETTE.muted },
        { text: baseText, color: baseColor },
      ];
    } else {
      metaRuns = [{ text: fitText(baseText, infoW, true), color: baseColor }];
    }
    scrollItems.push({
      id: `cli-meta-${key}`,
      type: 'rich',
      x: infoX,
      y: cy++,
      width: infoW,
      runs: metaRuns,
    });

    scrollItems.push({
      id: `cli-kind-${key}`,
      type: 'text',
      x: infoX,
      y: cy++,
      width: infoW,
      text: fitText(kindLabel, infoW, true),
      color: PALETTE.dim,
    });

    const expanded = m.expandedKey === key;
    cy = Math.max(cy, first + thumbH);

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
          ? `переключиться на клиент «${row.name}»? быстрый откат в Amadeus: Ctrl+Shift+Alt+Backspace · витрина: Ctrl+Shift+Alt+0.`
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
      if (row.hasWebBundle !== false) {
        btns.push({
          id: `cli-open-${key}`,
          text: source === 'draft' ? '[открыть черновик]' : row.installed ? '[выбрать]' : '[установить и открыть]',
          intent: 'success',
          onActivate: () => {
            m.pendingAction = { key, action: 'activate' };
            draw();
          },
        });
      }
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

    const buildTargetsOrder = [
      { target: 'windows', label: 'windows .exe', ext: '.exe' },
      { target: 'darwin-arm64', label: 'macos apple silicon .dmg', ext: '.dmg' },
      { target: 'darwin-x64', label: 'macos intel .dmg', ext: '.dmg' },
      { target: 'android', label: 'android .apk', ext: '.apk' },
      { target: 'ios', label: 'ios .ipa', ext: '.ipa' },
    ];
    const availBuilds = buildTargetsOrder.filter((b) => row.builds && row.builds[b.target]);
    if (availBuilds.length) {
      const bDivY = cy++;
      box.dividers.push(bDivY - top);
      const bDivLabel = ` ${fitText('ручная загрузка', Math.max(4, cardInnerW - 2), true)} `;
      scrollItems.push({
        id: `cli-bdiv-${key}`,
        type: 'text',
        x: 2,
        y: bDivY,
        width: textWidth(bDivLabel),
        text: bDivLabel,
        color: PALETTE.dim,
        bg: PALETTE.background,
      });
      for (const b of availBuilds) {
        const filename = `${row.id}-${b.target}${b.ext}`;
        const url = `/app/api/clients/build?id=${encodeURIComponent(row.id)}&target=${encodeURIComponent(b.target)}&source=${encodeURIComponent(source)}`;
        scrollItems.push({
          id: `cli-dl-${key}-${b.target}`,
          type: 'button',
          x: 2,
          y: cy++,
          text: fitText(`[↓ ${b.label}]`, cardInnerW, true),
          intent: curPlat === b.target ? 'success' : undefined,
          onActivate: () => {
            downloadMediaFile({ name: filename, downloadUrl: url });
            showNotice(`загрузка ${filename} начата…`);
          },
        });
      }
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
  }

  // Dynamic height: fit content neatly without excess void, capped at 34 rows
  const contentHeight = Math.max(1, cy - 1);
  const h = Math.max(12, Math.min(state.rows - 4, contentHeight + 6, 34));
  const footDivY = h - 3;
  const scrollH = Math.max(4, footDivY - 3);

  // Modal header buttons: [перезапуск UI] [↻] [×]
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

  const titleText = 'клиент Amadeus';
  let reloadBtn = null;
  let rightEdge = refX;
  if (typeof reloadApp === 'function') {
    const fullReloadTxt = '[перезапуск UI]';
    const shortReloadTxt = '[↻ UI]';
    const availForReload = refX - 4 - textWidth(titleText);
    const reloadTxt = textWidth(fullReloadTxt) <= availForReload ? fullReloadTxt : shortReloadTxt;
    const reloadX = refX - 1 - textWidth(reloadTxt);
    if (reloadX >= 11) {
      reloadBtn = {
        id: 'cli-reload-ui',
        type: 'button',
        x: reloadX,
        y: 1,
        text: reloadTxt,
        intent: webOutdated ? 'success' : undefined,
        disabled: Boolean(upd.busy),
        buttonSurface: 'header',
        label: 'перезапустить UI Amadeus',
        onActivate: () => {
          state.modal = null;
          reloadApp();
        },
      };
      rightEdge = reloadX;
    }
  }
  const titleW = Math.max(8, rightEdge - 3);

  // Bottom centered prompt button
  const copied = state.copiedCodeKey === 'client-prompt';
  const rawPromptLabel = copied ? 'скопировано' : 'промпт создания альтернативного клиента';
  const promptTxt = `[${fitText(rawPromptLabel, Math.max(8, w - 6), true)}]`;
  const promptX = Math.max(2, Math.floor((w - textWidth(promptTxt)) / 2));

  const items = [
    {
      id: 'cli-box',
      type: 'box',
      x: 0,
      y: 0,
      width: w,
      height: h,
      color: PALETTE.muted,
      dividers: [2, footDivY],
    },
    {
      id: 'cli-title',
      type: 'text',
      x: 2,
      y: 1,
      width: titleW,
      text: fitText(titleText, titleW, true),
      color: PALETTE.foreground,
    },
    ...(reloadBtn ? [reloadBtn] : []),
    refBtn,
    {
      id: 'cli-close',
      type: 'button',
      x: closeX,
      y: 1,
      text: closeTxt,
      buttonSurface: 'header',
      label: 'закрыть окно клиента',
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
      width: scrollW,
      height: scrollH,
      contentHeight: Math.max(scrollH, contentHeight),
      items: scrollItems,
    },
    {
      id: 'cli-copy-prompt',
      type: 'button',
      x: promptX,
      y: h - 2,
      text: promptTxt,
      label: 'копировать промпт создания альтернативного клиента',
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
    label: 'клиент Amadeus',
    onDismiss: () => {
      if (state.selfUpdate?.busy) return;
      state.modal = null;
      draw();
    },
    items,
  };
}
