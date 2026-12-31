import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { createViewerZoomState, cycleViewerZoomPreset } from '../framemono/zoom-media.js';
import { PALETTE } from './constants.js';
import { formatBytes } from './formatters.js';
import { parseMessageBlocks, renderMarkdownBlocksToItems } from './markdown.js?v=3.0.12';
import { inferAttachmentKind } from './composer-attachments.js';
import { isVideoMedia } from './media-clipboard.js?v=1.0.0';

export { createViewerZoomState, cycleViewerZoomPreset };

const TEXT_FILE_EXT_RE =
  /\.(?:txt|md|markdown|json|jsonl|log|csv|tsv|yml|yaml|toml|ini|cfg|conf|env|js|mjs|cjs|ts|tsx|jsx|cs|csproj|sln|gd|tscn|tres|py|go|rs|c|cc|cpp|h|hpp|java|kt|rb|php|sh|bash|zsh|ps1|bat|cmd|sql|html|htm|css|scss|xml|gitignore|dockerfile|makefile)(?:$|[?#])/i;

const MAX_TEXT_PREVIEW_LINES = 1000;

export function createViewerState() {
  return {
    file: null,
    artifact: null,
    zoom: createViewerZoomState(),
    ownedBlobUrl: '',
  };
}

export function isTextViewerFile(file) {
  return Boolean(file && (file.viewerKind === 'text' || file.kind === 'text'));
}

export function isViewerModal(modal) {
  return Boolean(modal && (modal.kind === 'media-preview' || modal.kind === 'artifact-md'));
}

export function exitViewerFullscreen(modal, { closeMediaModal, setModal, draw } = {}) {
  if (!isViewerModal(modal) || !modal.fullscreen) return false;
  if (modal.fromPaneId != null) {
    if (closeMediaModal) {
      closeMediaModal(modal);
    } else {
      setModal?.(null);
      draw?.();
    }
    return true;
  }
  modal.fullscreen = false;
  draw?.();
  return true;
}

export function isMarkdownFile(file) {
  return /\.(?:md|markdown)(?:$|[?#])/i.test(String(file?.name || file?.title || ''));
}

function resolveArtifactPreviewUrl(art) {
  const isCloud = art.source === 'cloud';
  return (
    art.url ||
    (!isCloud && art.localPath
      ? `/app/api/pc-file?path=${encodeURIComponent(art.localPath)}${art.deviceId ? '&deviceId=' + encodeURIComponent(art.deviceId) : ''}${art.shareId ? '&shareId=' + encodeURIComponent(art.shareId) : ''}${art.sessionKey ? '&sessionKey=' + encodeURIComponent(art.sessionKey) : ''}`
      : '')
  );
}

function resolveArtifactDownloadUrl(art, previewUrl) {
  return (
    art.downloadUrl ||
    (art.ownerDevice && previewUrl.startsWith('blob:') ? previewUrl : '') ||
    (previewUrl ? (previewUrl.includes('?') ? previewUrl + '&download=1' : previewUrl + '?download=1') : '')
  );
}

export function resolveArtifactMediaFile(art) {
  if (!art || typeof art !== 'object') return null;
  const previewUrl = resolveArtifactPreviewUrl(art);
  if (!previewUrl) return null;
  const isAudio = art.kind === 'audio' ||
    inferAttachmentKind((art.name || previewUrl).split(/[?#]/)[0], art.mime) === 'audio';
  const isVideo = !isAudio && isVideoMedia({ ...art, url: previewUrl });
  if (!isAudio && !isVideo && art.kind !== 'image' && !/^image\//i.test(art.mime || '') &&
      !/\.(?:png|gif|jpe?g|webp|bmp|avif|svg)(?:$|[?#])/i.test(art.name || '')) return null;
  const dlUrl = resolveArtifactDownloadUrl(art, previewUrl);
  return {
    name: art.name || (isAudio ? 'аудио' : isVideo ? 'видео' : 'изображение'),
    kind: isAudio ? 'audio' : isVideo ? 'video' : 'image',
    mime: art.mime || '',
    size: art.size || 0,
    url: previewUrl,
    downloadUrl: dlUrl,
  };
}

export function resolveArtifactTextFile(art) {
  if (!art || typeof art !== 'object') return null;
  if (resolveArtifactMediaFile(art)) return null;
  const previewUrl = resolveArtifactPreviewUrl(art);
  if (!previewUrl) return null;
  const isText =
    art.kind === 'text' ||
    /^text\/|^application\/(?:json|xml|javascript|x-yaml|toml)/i.test(String(art.mime || '')) ||
    TEXT_FILE_EXT_RE.test(String(art.name || ''));
  if (!isText) return null;
  const dlUrl = resolveArtifactDownloadUrl(art, previewUrl);
  return {
    viewerKind: 'text',
    kind: 'text',
    name: art.name || 'файл',
    title: art.title || art.name || 'файл',
    mime: art.mime || '',
    size: art.size || 0,
    source: art.source || 'cloud',
    localPath: art.localPath || '',
    ownerDevice: art.ownerDevice || '',
    url: previewUrl,
    downloadUrl: dlUrl,
    loading: true,
    error: '',
    content: '',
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

function buildViewerBottomLeftItems({ prefix, y, maxWidth, leftBtnX, zoomState, sizeBytes, onCycle, showZoom = true }) {
  const gapLimit = Math.floor(Number(maxWidth) || 0);
  const tightLimit = Number.isFinite(Number(leftBtnX)) ? Math.max(gapLimit, Math.floor(Number(leftBtnX)) - 2) : gapLimit;
  if (tightLimit < 3) return [];
  const rawPct = showZoom ? zoomState?.percent : null;
  const hasPct = showZoom && Number.isFinite(Number(rawPct)) && Number(rawPct) > 0;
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

function buildArtifactExtraOptions(ctx, art, file = null) {
  const { state, selectSession, openCloudLocationInStorage, openExplorerLink, getNative, draw } = ctx;
  const opts = [];
  let hasExplorer = false;
  if (art) {
    const isCloud = art.source === 'cloud';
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
      hasExplorer = true;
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
  }
  if (
    !hasExplorer &&
    file?.source === 'pc' &&
    file.localPath &&
    (!file.ownerDevice || file.ownerDevice === 'local') &&
    openExplorerLink &&
    (!getNative || getNative()?.openInExplorer)
  ) {
    opts.unshift({
      text: 'в проводнике',
      onActivate: () => openExplorerLink({ path: file.localPath, label: file.name || file.title || 'файл' }),
    });
  }
  return opts;
}

function buildTextDocumentScrollItems(ctx, doc, { idPrefix, scrollW, scrollH }) {
  const { state, copyCode } = ctx;
  const bodyW = Math.max(12, scrollW - 3);
  const scrollItems = [];
  let contentRows = scrollH;
  const isMdDoc = isMarkdownFile(doc);

  if (doc.loading) {
    scrollItems.push({
      id: `${idPrefix}-load`,
      type: 'text',
      x: 1,
      y: 1,
      width: bodyW,
      text: 'загрузка файла…',
      color: PALETTE.muted,
    });
  } else if (doc.error) {
    const errLines = wrapWords(`ошибка: ${doc.error}`, bodyW);
    errLines.forEach((ln, i) => {
      scrollItems.push({
        id: `${idPrefix}-err-${i}`,
        type: 'text',
        x: 1,
        y: 1 + i,
        width: bodyW,
        text: ln,
        color: PALETTE.negative,
      });
    });
    contentRows = Math.max(scrollH, errLines.length + 2);
  } else if (isMdDoc) {
    const blocks = parseMessageBlocks(doc.content || '');
    const rendered = renderMarkdownBlocksToItems(blocks, {
      idPrefix,
      startY: 0,
      bodyX: 1,
      bodyW,
      railColor: null,
      baseTextColor: PALETTE.foreground,
      copiedCodeKey: state?.copiedCodeKey || null,
      onCopyCode: copyCode,
    });
    scrollItems.push(...rendered.items);
    contentRows = Math.max(scrollH, rendered.endY + 1);
  } else {
    const cleanText = String(doc.content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const rawLines = cleanText ? cleanText.split('\n') : [];
    let ry = 0;
    if (!rawLines.length) {
      scrollItems.push({
        id: `${idPrefix}-empty`,
        type: 'text',
        x: 1,
        y: ry++,
        width: bodyW,
        text: '(пустой файл)',
        color: PALETTE.dim,
      });
    } else {
      rawLines.slice(0, MAX_TEXT_PREVIEW_LINES).forEach((ln, li) => {
        const wrapped = wrapWords(ln || ' ', bodyW);
        wrapped.forEach((wl, wi) => {
          scrollItems.push({
            id: `${idPrefix}-ln-${li}-${wi}`,
            type: 'text',
            x: 1,
            y: ry++,
            width: bodyW,
            ellipsis: false,
            marquee: false,
            text: wl,
            color: PALETTE.foreground,
          });
        });
      });
      if (rawLines.length > MAX_TEXT_PREVIEW_LINES) {
        scrollItems.push({
          id: `${idPrefix}-more`,
          type: 'text',
          x: 1,
          y: ry++,
          width: bodyW,
          text: `… ещё строк: ${rawLines.length - MAX_TEXT_PREVIEW_LINES}`,
          color: PALETTE.dim,
        });
      }
    }
    contentRows = Math.max(scrollH, ry + 1);
  }

  if (!doc.loading && Array.isArray(doc.sources) && doc.sources.length && (doc.error || doc.sources.length > 1)) {
    const rows = doc.sources.length + 1;
    for (const item of scrollItems) item.y += rows;
    contentRows += rows;
    doc.sources.forEach((source, index) => {
      scrollItems.push({
        id: `${idPrefix}-source-${index}`,
        type: 'button',
        x: 1,
        y: index,
        width: bodyW,
        text: '[открыть · ' + fitText(source.label, Math.max(4, bodyW - 12), true) + ']',
        color: PALETTE.muted,
        onActivate: source.open,
      });
    });
  }

  return { items: scrollItems, contentRows };
}

function loopButton(prefix, viewer, draw, right, minX) {
  const full = '[↻ повтор]';
  const text = right - minX >= textWidth(full) ? full : '[↻]';
  return {
    id: `${prefix}-loop`,
    type: 'button',
    x: right - textWidth(text),
    y: prefix === 'mp' ? 0 : 1,
    text,
    color: viewer.loop ? PALETTE.positive : PALETTE.muted,
    bg: PALETTE.background,
    label: viewer.loop ? 'выключить повтор' : 'включить повтор',
    onActivate: () => {
      viewer.loop = !viewer.loop;
      draw();
    },
  };
}

function audioPlayer(id, file, viewer, x, y, width, height) {
  const rows = Math.min(3, height);
  return {
    id, type: 'audio', x, y: y + Math.floor((height - rows) / 2), width, height: rows,
    src: file.url, label: file.name || 'аудио', controls: true, muted: false, loop: viewer.loop,
  };
}

function resolveModalTopControls(w, fullscreen, showDock, playable) {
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
    if (leftEdge >= (playable ? 12 : 10)) {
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

function copyTextDocument(ctx, f, copyKey) {
  const { state, showNotice, copyTextToClipboard, draw } = ctx;
  const text = String(f?.content || '');
  if (!text) return;
  if (copyTextToClipboard) {
    copyTextToClipboard(text);
  } else {
    try {
      globalThis.navigator?.clipboard?.writeText(text).catch(() => {});
    } catch {}
  }
  state.copiedCodeKey = copyKey;
  showNotice?.('текст скопирован');
  draw();
  setTimeout(() => {
    if (state.copiedCodeKey === copyKey) {
      state.copiedCodeKey = null;
      draw();
    }
  }, 1600);
}

export function buildViewerModalOverlay(ctx, m, { modalCloseBtn, modalFooterPair }) {
  const { state, draw, requestDraw, downloadMediaFile, copyMediaFile, embedModalInViewerPane, closeMediaModal } = ctx;
  const f = m.file;
  if (!f) return null;

  const isText = isTextViewerFile(f);
  const isMd = isText && isMarkdownFile(f);
  const isAudio = f.kind === 'audio';
  const isVideo = !isText && !isAudio && isVideoMedia(f);
  if (!isText && !m.viewer) m.viewer = createViewerZoomState();

  const mediaNodeId = isVideo ? 'mp-video' : 'mp-img';
  const fallbackLabel = isText ? (isMd ? 'документ' : 'файл') : isAudio ? 'аудио' : isVideo ? 'видео' : 'изображение';
  const fullscreen = Boolean(m.fullscreen);
  const w = fullscreen
    ? Math.max(36, state.cols)
    : isText
      ? Math.max(40, Math.min(state.cols - 4, 92))
      : Math.max(36, Math.min(state.cols - 4, 86));
  const h = fullscreen
    ? Math.max(10, state.rows - 2)
    : isText
      ? Math.max(16, Math.min(state.rows - 4, 38))
      : Math.max(16, Math.min(state.rows - 4, 34));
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

  const playable = isVideo || isAudio;
  const ctrl = resolveModalTopControls(w, fullscreen, m.fromPaneId == null, playable);
  const loop = playable ? loopButton('mp', m.viewer, draw, ctrl.dockX - 1, 8) : null;
  const items = [
    {
      id: 'mp-box',
      type: 'box',
      x: 0,
      y: 0,
      width: w,
      height: h,
      title: fitText(f.title || f.name || fallbackLabel, loop ? loop.x - 4 : ctrl.titleMaxW, true),
      color: PALETTE.muted,
    },
    ...(loop ? [loop] : []),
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
        if (m.fullscreen) {
          exitViewerFullscreen(m, {
            closeMediaModal,
            setModal: (v) => { state.modal = v; },
            draw,
          });
        } else {
          m.fullscreen = true;
          draw();
        }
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
  ];

  if (isText) {
    const scrollY = fullscreen ? 1 : 2;
    const scrollH = Math.max(4, h - (fullscreen ? 2 : 4));
    const scrollW = Math.max(14, w - 1);
    const built = buildTextDocumentScrollItems(ctx, f, { idPrefix: 'mp-txt', scrollW, scrollH });
    items.push({
      id: 'mp-text-scroll',
      type: 'scroll',
      x: 1,
      y: scrollY,
      width: scrollW,
      height: scrollH,
      label: 'просмотр файла',
      contentRows: built.contentRows,
      items: built.items,
    });
  } else if (isAudio) {
    items.push(audioPlayer('mp-audio', f, m.viewer, 2, 1, w - 4, h - 2));
  } else {
    const mediaPadX = fullscreen ? 1 : 2;
    const mediaPadY = fullscreen ? 1 : 2;
    items.push({
      id: mediaNodeId,
      type: isVideo ? 'video' : 'image',
      zoomable: true,
      viewerState: m.viewer,
      loop: isVideo && m.viewer.loop,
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
    });
  }

  const canDownload = Boolean(f.downloadUrl || f.url || f.ownerDevice);
  const dlBtn = canDownload
    ? {
        id: 'mp-dl',
        text: '[↓ скачать]',
        label: `скачать ${f.name || 'файл'}`,
        onActivate: () => downloadMediaFile(f),
      }
    : null;

  let footerItems = [];
  if (isText) {
    const copyKey = `text:${f.url || f.localPath || f.name || 'file'}`;
    const isCopied = state.copiedCodeKey === copyKey;
    const canCopy = !f.loading && !f.error && Boolean(f.content);
    const copyBtn = {
      id: 'mp-cp',
      text: isCopied ? '[скопировано]' : isMd ? '[копировать md]' : '[копировать]',
      disabled: !canCopy,
      label: 'скопировать текст файла',
      onActivate: () => copyTextDocument(ctx, f, copyKey),
    };
    if (dlBtn) {
      footerItems = modalFooterPair(w, h, copyBtn, dlBtn, 'mp-act-dot');
    } else {
      const cpW = textWidth(copyBtn.text);
      footerItems = [{ ...copyBtn, type: 'button', x: Math.max(2, w - cpW - 2), y: h - 1, bg: PALETTE.background }];
    }
  } else if (!isAudio && copyMediaFile && f.url && dlBtn) {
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
  } else if (dlBtn) {
    const dlW = textWidth(dlBtn.text);
    footerItems = [{ ...dlBtn, type: 'button', x: Math.max(2, w - dlW - 2), y: h - 1, bg: PALETTE.background }];
  }

  let leftBtnX = footerItems.reduce((min, it) => Math.min(min, it.x), w - 2);
  const extraOpts = buildArtifactExtraOptions(ctx, m.artifact, f);
  if (extraOpts.length) {
    const moreText = '[···]';
    const moreW = textWidth(moreText);
    const hasRightBtns = footerItems.length > 0;
    const moreX = hasRightBtns ? leftBtnX - 3 - moreW : Math.max(2, w - moreW - 2);
    if (moreX >= (isText ? 2 : 10)) {
      if (hasRightBtns) {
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
      } else {
        footerItems.unshift({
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
        });
      }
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
      showZoom: !isText && !isAudio,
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
    label: f.title || f.name || fallbackLabel,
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

  const hasFile = Boolean(f && (isTextViewerFile(f) || f.url));
  const isText = isTextViewerFile(f);
  const isAudio = f?.kind === 'audio';
  const isVideo = !isText && !isAudio && isVideoMedia(f);
  const playable = isVideo || isAudio;
  if (hasFile && !isText && !viewer.zoom) viewer.zoom = createViewerZoomState();
  const titleX = 2 + headerInset;
  let headerEnd = Math.max(titleX + 1, width - 2 - headerReserve);
  const extraOpts = hasFile ? buildArtifactExtraOptions(ctx, viewer.artifact, f) : [];
  if (hasFile) {
    const fsFull = '[⛶ фулскрин]';
    const fsShort = '[⛶]';
    const moreW = extraOpts.length ? textWidth('[···]') : 0;
    const moreNeed = moreW ? moreW + 1 : 0;
    const avail = headerEnd - titleX - (playable ? 4 : 0);
    let fsText = '';
    if (avail >= textWidth(fsFull) + 1 + moreNeed + 6) {
      fsText = fsFull;
    } else if (avail >= textWidth(fsShort) + 1 + 3) {
      fsText = fsShort;
    }
    if (fsText) {
      const fsW = textWidth(fsText);
      const fsX = headerEnd - fsW;
      items.push({
        id: 'vp-fullscreen',
        type: 'button',
        x: fsX,
        y: 1,
        text: fsText,
        buttonSurface: 'header',
        label: 'фулскрин',
        onActivate: () => {
          if (ctx.openViewerFullscreen) {
            ctx.openViewerFullscreen(pane);
          } else {
            const isTextDoc = isTextViewerFile(f);
            state.modal = {
              kind: 'media-preview',
              file: f,
              artifact: viewer.artifact || null,
              ownedBlobUrl: viewer.ownedBlobUrl || '',
              fullscreen: true,
              fromPaneId: pane.paneId,
              viewer: isTextDoc ? null : createViewerZoomState(viewer.zoom),
              _viewerHandled: true,
            };
            draw();
          }
        },
      });
      headerEnd = fsX - 1;
    }
  }
  if (hasFile && playable && headerEnd - titleX >= 5) {
    const loop = loopButton('vp', viewer.zoom, draw, headerEnd, titleX + 4);
    items.push(loop);
    headerEnd = loop.x - 1;
  }
  if (hasFile && extraOpts.length && headerEnd - titleX >= 10) {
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
  const rawTitle = f?.title || f?.name || 'вьювер';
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

  if (!hasFile) {
    const hintLines = wrapWords('выбери файл, фото, аудио или видео в чате, галерее или обзоре сред', Math.max(10, bodyW - 4));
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

  const isMd = isText && isMarkdownFile(f);
  const mediaNodeId = isVideo ? 'vp-video' : 'vp-img';
  const fallbackLabel = isText ? (isMd ? 'документ' : 'файл') : isAudio ? 'аудио' : isVideo ? 'видео' : 'изображение';

  if (isText) {
    const scrollW = Math.max(10, width - 1);
    const built = buildTextDocumentScrollItems(ctx, f, { idPrefix: 'vp-txt', scrollW, scrollH: bodyH });
    items.push({
      id: 'vp-text-scroll',
      type: 'scroll',
      x: 1,
      y: 3,
      width: scrollW,
      height: bodyH,
      label: 'просмотр файла',
      contentRows: built.contentRows,
      items: built.items,
    });
  } else if (isAudio) {
    items.push(audioPlayer('vp-audio', f, viewer.zoom, 1, 3, bodyW, bodyH));
  } else {
    items.push({
      id: mediaNodeId,
      type: isVideo ? 'video' : 'image',
      zoomable: true,
      viewerState: viewer.zoom,
      loop: isVideo && viewer.zoom.loop,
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
  }

  const footerY = height - 1;
  const canDownload = Boolean(f.downloadUrl || f.url || f.ownerDevice);
  const dlFull = '[↓ скачать]';
  const dlShort = '[↓]';
  const dlText = width >= 34 ? dlFull : dlShort;
  const dlW = canDownload ? textWidth(dlText) : 0;
  const dlX = canDownload ? Math.max(2, width - dlW - 2) : width - 2;
  let leftBtnX = canDownload ? dlX : width - 2;

  const footerBtns = [];
  if (isText) {
    const copyKey = `text:${f.url || f.localPath || f.name || 'file'}`;
    const isCopied = state.copiedCodeKey === copyKey;
    const canCopy = !f.loading && !f.error && Boolean(f.content);
    const copyFull = isCopied ? '[скопировано]' : isMd ? '[копировать md]' : '[копировать]';
    const copyShort = isCopied ? '[скопировано]' : '[копировать]';
    const tryText = (txt) => {
      const wTxt = textWidth(txt);
      const xTxt = canDownload ? dlX - 3 - wTxt : Math.max(2, width - wTxt - 2);
      return xTxt >= 2 ? { text: txt, width: wTxt, x: xTxt } : null;
    };
    const chosen = tryText(copyFull) || tryText(copyShort);
    if (chosen) {
      footerBtns.push({
        id: 'vp-cp',
        type: 'button',
        x: chosen.x,
        y: footerY,
        text: chosen.text,
        disabled: !canCopy,
        bg: PALETTE.background,
        label: 'скопировать текст файла',
        onActivate: () => copyTextDocument(ctx, f, copyKey),
      });
      if (canDownload) {
        footerBtns.push({
          id: 'vp-act-dot',
          type: 'text',
          x: chosen.x + chosen.width,
          y: footerY,
          width: 3,
          text: ' · ',
          color: PALETTE.muted,
          bg: PALETTE.background,
        });
      }
      leftBtnX = chosen.x;
    }
  } else if (!isAudio && copyMediaFile && f.url) {
    const copyKey = `media:${f.url}`;
    const { text: copyText, disabled: isCopying } = buildCopyLabel(state, f, isVideo, copyKey);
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

  if (canDownload) {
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
  }

  items.push(
    ...buildViewerBottomLeftItems({
      prefix: 'vp',
      y: footerY,
      maxWidth: leftBtnX - 3,
      leftBtnX,
      zoomState: viewer.zoom,
      sizeBytes: f.size,
      showZoom: !isText && !isAudio,
      onCycle: () => {
        cycleViewerZoomPreset(viewer.zoom);
        draw();
      },
    })
  );
  items.push(...footerBtns);
  return items;
}
