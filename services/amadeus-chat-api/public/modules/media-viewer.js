import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { createViewerZoomState, cycleViewerZoomPreset } from '../framemono/zoom-media.js';
import { PALETTE } from './constants.js';
import { formatBytes } from './formatters.js';
import { isVideoMedia } from './media-clipboard.js?v=1.0.0';

export { createViewerZoomState, cycleViewerZoomPreset };

export function createViewerState() {
  return {
    file: null,
    artifact: null,
    zoom: createViewerZoomState(),
    ownedBlobUrl: '',
  };
}

export function resolveArtifactMediaFile(art) {
  if (!art || typeof art !== 'object') return null;
  const isCloud = art.source === 'cloud';
  const previewUrl =
    art.url ||
    (!isCloud && art.localPath
      ? `/app/api/pc-file?path=${encodeURIComponent(art.localPath)}${art.deviceId ? '&deviceId=' + encodeURIComponent(art.deviceId) : ''}${art.shareId ? '&shareId=' + encodeURIComponent(art.shareId) : ''}${art.sessionKey ? '&sessionKey=' + encodeURIComponent(art.sessionKey) : ''}`
      : '');
  if (!previewUrl) return null;
  const isMedia =
    art.kind === 'image' ||
    art.kind === 'video' ||
    /^image\/|^video\//i.test(String(art.mime || '')) ||
    isVideoMedia({ ...art, url: previewUrl }) ||
    /\.(?:png|gif|jpe?g|webp|bmp|avif|svg)(?:$|[?#])/i.test(String(art.name || ''));
  if (!isMedia) return null;
  const dlUrl =
    art.downloadUrl ||
    (art.ownerDevice && previewUrl.startsWith('blob:') ? previewUrl : '') ||
    (previewUrl.includes('?') ? previewUrl + '&download=1' : previewUrl + '?download=1');
  const isVideo = isVideoMedia({ ...art, url: previewUrl });
  return {
    name: art.name || (isVideo ? 'видео' : 'изображение'),
    kind: isVideo ? 'video' : 'image',
    mime: art.mime || '',
    size: art.size || 0,
    url: previewUrl,
    downloadUrl: dlUrl,
  };
}

export function selectViewerPaneId({ panes, lastViewerPaneId = null, activePaneId = null, visibleIds = [] }) {
  if (!panes || typeof panes.get !== 'function') return null;
  if (lastViewerPaneId != null) {
    const last = panes.get(lastViewerPaneId);
    if (last && last.rightView === 'viewer') return lastViewerPaneId;
  }
  if (activePaneId != null) {
    const active = panes.get(activePaneId);
    if (active && active.rightView === 'viewer') return activePaneId;
  }
  for (const id of visibleIds || []) {
    const p = panes.get(id);
    if (p && p.rightView === 'viewer') return id;
  }
  for (const [id, p] of panes.entries()) {
    if (p && p.rightView === 'viewer') return id;
  }
  return null;
}

export function formatViewerStatus(percent, sizeBytes, maxWidth) {
  const limit = Math.floor(Number(maxWidth) || 0);
  if (limit < 3) return '';
  const hasPct = Number.isFinite(Number(percent)) && Number(percent) > 0;
  const pctStr = hasPct ? `${Math.round(Number(percent))}%` : '';
  const sz = sizeBytes ? formatBytes(sizeBytes) : '';
  const candidates = [];
  if (pctStr && sz) candidates.push(` ${pctStr} · ${sz} `);
  if (pctStr) candidates.push(` ${pctStr} `);
  if (!pctStr && sz) candidates.push(` ${sz} `);
  for (const cand of candidates) {
    if (textWidth(cand) <= limit) return cand;
  }
  return '';
}

function buildViewerBottomLeftItems({ prefix, y, maxWidth, leftBtnX, zoomState, sizeBytes, onCycle }) {
  const gapLimit = Math.floor(Number(maxWidth) || 0);
  const tightLimit = Number.isFinite(Number(leftBtnX)) ? Math.max(gapLimit, Math.floor(Number(leftBtnX)) - 2) : gapLimit;
  if (tightLimit < 3) return [];
  const rawPct = zoomState?.percent;
  const hasPct = Number.isFinite(Number(rawPct)) && Number(rawPct) > 0;
  const sz = sizeBytes ? formatBytes(sizeBytes) : '';
  const out = [];
  if (hasPct) {
    const pct = Math.round(Number(rawPct));
    const btnText = `[${pct}%]`;
    const btnW = textWidth(btnText);
    if (btnW <= tightLimit) {
      out.push({
        id: `${prefix}-zoom`,
        type: 'button',
        x: 2,
        y,
        text: btnText,
        bg: PALETTE.background,
        label: `масштаб ${pct}%`,
        onActivate: onCycle,
      });
      if (sz) {
        const szText = ` · ${sz} `;
        const szW = textWidth(szText);
        if (btnW + szW <= gapLimit) {
          out.push({
            id: `${prefix}-sz`,
            type: 'text',
            x: 2 + btnW,
            y,
            width: szW,
            text: szText,
            color: PALETTE.muted,
            bg: PALETTE.background,
          });
        }
      }
    }
    return out;
  }
  if (sz) {
    const szText = ` ${sz} `;
    const szW = textWidth(szText);
    if (szW <= gapLimit) {
      out.push({
        id: `${prefix}-sz`,
        type: 'text',
        x: 2,
        y,
        width: szW,
        text: szText,
        color: PALETTE.muted,
        bg: PALETTE.background,
      });
    }
  }
  return out;
}

function buildArtifactExtraOptions(ctx, art) {
  if (!art) return [];
  const { state, selectSession, openCloudLocationInStorage, openExplorerLink, draw } = ctx;
  const isCloud = art.source === 'cloud';
  const opts = [];
  if (art.sessionKey && selectSession) {
    opts.push({
      text: 'к диалогу',
      onActivate: async () => {
        if (state.modal) state.modal = null;
        await selectSession(art.sessionKey);
      },
    });
  }
  if (isCloud && art.inStorage !== false && openCloudLocationInStorage) {
    opts.push({
      text: 'открыть расположение',
      onActivate: () => openCloudLocationInStorage(art),
    });
  } else if (!isCloud && art.localPath && (!art.ownerDevice || art.ownerDevice === 'local') && openExplorerLink) {
    opts.push({
      text: 'открыть расположение',
      onActivate: () => openExplorerLink({ path: art.localPath, label: art.name }),
    });
  }
  if (isCloud) {
    opts.push({
      text: 'удалить',
      intent: 'danger',
      onActivate: () => {
        state.modal = { kind: 'confirm-delete-artifact', artifact: art };
        draw();
      },
    });
  }
  return opts;
}

function resolveModalTopControls(w, fullscreen, showDock) {
  const closeX = Math.max(2, w - 5);
  const fsFull = fullscreen ? '[❐ свернуть]' : '[⛶ фулскрин]';
  const fsShort = fullscreen ? '[❐]' : '[⛶]';
  const dockFull = '[встроить как окно]';
  const dockShort = '[в окно]';

  const attempts = showDock
    ? [
        { dock: dockFull, fs: fsFull },
        { dock: dockShort, fs: fsFull },
        { dock: dockShort, fs: fsShort },
        { dock: '', fs: fsShort },
      ]
    : [
        { dock: '', fs: fsFull },
        { dock: '', fs: fsShort },
      ];

  for (const cand of attempts) {
    const fsW = textWidth(cand.fs);
    const fsX = closeX - 1 - fsW;
    const dockW = cand.dock ? textWidth(cand.dock) : 0;
    const dockX = cand.dock ? fsX - 1 - dockW : fsX;
    const leftEdge = cand.dock ? dockX : fsX;
    if (leftEdge >= 10) {
      return { closeX, fsText: cand.fs, fsX, dockText: cand.dock, dockX, titleMaxW: Math.max(4, leftEdge - 4) };
    }
  }
  const fsW = textWidth(fsShort);
  const fsX = Math.max(2, closeX - 1 - fsW);
  return { closeX, fsText: fsShort, fsX, dockText: '', dockX: fsX, titleMaxW: Math.max(4, fsX - 4) };
}

function buildCopyLabel(state, f, isVideo, copyKey) {
  const isCopying = state.copyingMediaKey === copyKey;
  const isCopied = state.copiedCodeKey === copyKey;
  if (isCopying) return { text: '[копирование…]', disabled: true };
  if (isCopied) return { text: '[скопировано]', disabled: false };
  return { text: isVideo ? '[копировать кадр]' : '[копировать]', disabled: false };
}

export function buildViewerModalOverlay(ctx, m, { modalCloseBtn, modalFooterPair }) {
  const { state, draw, requestDraw, downloadMediaFile, copyMediaFile, embedModalInViewerPane, closeMediaModal } = ctx;
  const f = m.file;
  if (!f) return null;
  if (!m.viewer) m.viewer = createViewerZoomState();

  const isVideo = isVideoMedia(f);
  const mediaNodeId = isVideo ? 'mp-video' : 'mp-img';
  const fallbackLabel = isVideo ? 'видео' : 'изображение';
  const fullscreen = Boolean(m.fullscreen);
  const w = fullscreen ? Math.max(36, state.cols) : Math.max(36, Math.min(state.cols - 4, 86));
  const h = fullscreen ? Math.max(10, state.rows - 2) : Math.max(16, Math.min(state.rows - 4, 34));
  const x = fullscreen ? 0 : Math.floor((state.cols - w) / 2);
  const y = fullscreen ? 1 : Math.floor((state.rows - h) / 2);

  const dismiss = () => {
    if (closeMediaModal) {
      closeMediaModal(m);
    } else {
      state.modal = null;
      draw();
    }
  };

  const ctrl = resolveModalTopControls(w, fullscreen, true);
  const mediaPadX = fullscreen ? 1 : 2;
  const mediaPadY = fullscreen ? 1 : 2;

  const items = [
    {
      id: 'mp-box',
      type: 'box',
      x: 0,
      y: 0,
      width: w,
      height: h,
      title: fitText(f.name || fallbackLabel, ctrl.titleMaxW, true),
      color: PALETTE.muted,
    },
    modalCloseBtn('mp-close', w, dismiss),
    {
      id: 'mp-fullscreen',
      type: 'button',
      x: ctrl.fsX,
      y: 0,
      text: ctrl.fsText,
      bg: PALETTE.background,
      label: fullscreen ? 'свернуть из фулскрина' : 'фулскрин',
      onActivate: () => {
        m.fullscreen = !m.fullscreen;
        draw();
      },
    },
    ...(ctrl.dockText
      ? [
          {
            id: 'mp-dock',
            type: 'button',
            x: ctrl.dockX,
            y: 0,
            text: ctrl.dockText,
            bg: PALETTE.background,
            label: 'встроить как окно',
            onActivate: () => embedModalInViewerPane?.(m),
          },
        ]
      : []),
    {
      id: mediaNodeId,
      type: isVideo ? 'video' : 'image',
      zoomable: true,
      viewerState: m.viewer,
      x: mediaPadX,
      y: mediaPadY,
      width: Math.max(1, w - mediaPadX * 2),
      height: Math.max(1, h - mediaPadY * 2),
      src: f.url,
      fit: 'contain',
      ...(isVideo ? { controls: true, muted: false, preload: 'auto' } : {}),
      label: f.name || fallbackLabel,
      bg: PALETTE.background,
      onZoomChange: () => {
        if (requestDraw) requestDraw('content');
        else draw();
      },
    },
  ];

  const dlBtn = {
    id: 'mp-dl',
    text: '[↓ скачать]',
    label: `скачать ${f.name || 'файл'}`,
    onActivate: () => downloadMediaFile(f),
  };

  let footerItems;
  if (copyMediaFile && f.url) {
    const copyKey = `media:${f.url}`;
    const { text: copyText, disabled: isCopying } = buildCopyLabel(state, f, isVideo, copyKey);
    const copyBtn = {
      id: 'mp-cp',
      text: copyText,
      disabled: isCopying,
      label: isVideo ? 'скопировать текущий кадр в буфер' : 'скопировать изображение в буфер',
      onActivate: () => copyMediaFile(f, { nodeId: mediaNodeId, copyKey }),
    };
    footerItems = modalFooterPair(w, h, copyBtn, dlBtn, 'mp-act-dot');
  } else {
    const dlW = textWidth(dlBtn.text);
    footerItems = [{ ...dlBtn, type: 'button', x: Math.max(2, w - dlW - 2), y: h - 1, bg: PALETTE.background }];
  }

  let leftBtnX = footerItems.reduce((min, it) => Math.min(min, it.x), w - 2);
  const extraOpts = buildArtifactExtraOptions(ctx, m.artifact);
  if (extraOpts.length) {
    const moreText = '[···]';
    const moreW = textWidth(moreText);
    const moreX = leftBtnX - 3 - moreW;
    if (moreX >= 10) {
      footerItems.unshift(
        {
          id: 'mp-more',
          type: 'menu',
          openUp: true,
          compact: true,
          x: moreX,
          y: h - 1,
          text: moreText,
          bg: PALETTE.background,
          label: 'действия с файлом',
          options: extraOpts,
        },
        {
          id: 'mp-more-dot',
          type: 'text',
          x: moreX + moreW,
          y: h - 1,
          width: 3,
          text: ' · ',
          color: PALETTE.muted,
          bg: PALETTE.background,
        }
      );
      leftBtnX = moreX;
    }
  }

  items.push(
    ...buildViewerBottomLeftItems({
      prefix: 'mp',
      y: h - 1,
      maxWidth: leftBtnX - 3,
      leftBtnX,
      zoomState: m.viewer,
      sizeBytes: f.size,
      onCycle: () => {
        cycleViewerZoomPreset(m.viewer);
        draw();
      },
    })
  );

  items.push(...footerItems);
  return {
    id: 'modal-overlay',
    type: 'overlay',
    x,
    y,
    width: w,
    height: h,
    ...(fullscreen ? { scrimTopRows: 1, scrimBottomRows: 1 } : {}),
    label: f.name || fallbackLabel,
    onDismiss: dismiss,
    items,
  };
}

export function buildViewerPaneItems(ctx, pane, width, height, headerReserve = 0, headerInset = 0) {
  const { state, draw, requestDraw, downloadMediaFile, copyMediaFile } = ctx;
  const viewer = pane.viewer || (pane.viewer = createViewerState());
  const f = viewer.file;
  const items = [
    {
      id: 'box-viewer',
      type: 'box',
      x: 0,
      y: 0,
      width,
      height,
      color: PALETTE.line,
      dividers: [2],
    },
  ];

  const titleX = 2 + headerInset;
  let headerEnd = Math.max(titleX + 1, width - 2 - headerReserve);
  const extraOpts = buildArtifactExtraOptions(ctx, viewer.artifact);
  if (f?.url && extraOpts.length && headerEnd - titleX >= 10) {
    const moreText = '[···]';
    const moreW = textWidth(moreText);
    const moreX = headerEnd - moreW;
    items.push({
      id: 'vp-more',
      type: 'menu',
      compact: true,
      x: moreX,
      y: 1,
      text: moreText,
      buttonSurface: 'header',
      label: 'действия с файлом',
      options: extraOpts,
    });
    headerEnd = moreX - 1;
  }

  const titleW = Math.max(1, headerEnd - titleX);
  const rawTitle = f?.name || 'вьювер';
  items.push({
    id: 'vp-title',
    type: 'text',
    x: titleX,
    y: 1,
    width: titleW,
    text: fitText(rawTitle, titleW, true),
    color: PALETTE.foreground,
  });

  const bodyW = Math.max(1, width - 2);
  const bodyH = Math.max(1, height - 4);

  if (!f?.url) {
    const hintLines = wrapWords('выбери фото или видео в чате, галерее или обзоре сред', Math.max(10, bodyW - 4));
    const startY = 3 + Math.max(0, Math.floor((bodyH - hintLines.length) / 2));
    hintLines.forEach((line, idx) => {
      const lw = textWidth(line);
      items.push({
        id: `vp-empty-${idx}`,
        type: 'text',
        x: 1 + Math.max(1, Math.floor((bodyW - lw) / 2)),
        y: startY + idx,
        width: lw,
        text: line,
        color: PALETTE.dim,
      });
    });
    return items;
  }

  const isVideo = isVideoMedia(f);
  const mediaNodeId = isVideo ? 'vp-video' : 'vp-img';
  const fallbackLabel = isVideo ? 'видео' : 'изображение';
  if (!viewer.zoom) viewer.zoom = createViewerZoomState();

  items.push({
    id: mediaNodeId,
    type: isVideo ? 'video' : 'image',
    zoomable: true,
    viewerState: viewer.zoom,
    x: 1,
    y: 3,
    width: bodyW,
    height: bodyH,
    src: f.url,
    fit: 'contain',
    ...(isVideo ? { controls: true, muted: false, preload: 'auto' } : {}),
    label: f.name || fallbackLabel,
    bg: PALETTE.background,
    onZoomChange: () => {
      if (requestDraw) requestDraw('content');
      else draw();
    },
  });

  const footerY = height - 1;
  const copyKey = `media:${f.url}`;
  const { text: copyText, disabled: isCopying } = buildCopyLabel(state, f, isVideo, copyKey);
  const dlFull = '[↓ скачать]';
  const dlShort = '[↓]';
  const dlText = width >= 34 ? dlFull : dlShort;
  const dlW = textWidth(dlText);
  const dlX = Math.max(2, width - dlW - 2);
  let leftBtnX = dlX;

  const footerBtns = [];
  if (copyMediaFile && f.url) {
    const cpW = textWidth(copyText);
    const cpX = dlX - 3 - cpW;
    if (cpX >= 8) {
      footerBtns.push(
        {
          id: 'vp-cp',
          type: 'button',
          x: cpX,
          y: footerY,
          text: copyText,
          disabled: isCopying,
          bg: PALETTE.background,
          label: isVideo ? 'скопировать текущий кадр в буфер' : 'скопировать изображение в буфер',
          onActivate: () => copyMediaFile(f, { nodeId: mediaNodeId, copyKey, pane }),
        },
        {
          id: 'vp-act-dot',
          type: 'text',
          x: cpX + cpW,
          y: footerY,
          width: 3,
          text: ' · ',
          color: PALETTE.muted,
          bg: PALETTE.background,
        }
      );
      leftBtnX = cpX;
    }
  }
  footerBtns.push({
    id: 'vp-dl',
    type: 'button',
    x: dlX,
    y: footerY,
    text: dlText,
    bg: PALETTE.background,
    label: `скачать ${f.name || 'файл'}`,
    onActivate: () => downloadMediaFile(f),
  });

  items.push(
    ...buildViewerBottomLeftItems({
      prefix: 'vp',
      y: footerY,
      maxWidth: leftBtnX - 3,
      leftBtnX,
      zoomState: viewer.zoom,
      sizeBytes: f.size,
      onCycle: () => {
        cycleViewerZoomPreset(viewer.zoom);
        draw();
      },
    })
  );
  items.push(...footerBtns);
  return items;
}
