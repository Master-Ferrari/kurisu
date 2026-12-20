import { fitText, textWidth } from '../framemono/index.js';
import { PALETTE } from './constants.js';
import { ownerRoots } from './owner-files.js';
import { pcDisplayName } from './workspace.js';
import { formatBytes, formatShortTime } from './formatters.js';
import { actionButton } from './ui-actions.js';
import { resolveArtifactMediaFile, resolveArtifactTextFile } from './media-viewer.js';

export function buildArtifactsPaneItems(ctx, rightX, panelTop, rightW, panelH, headerReserve = 0, headerInset = 0, sheet = null) {
  const {
    state,
    frame,
    draw,
    getCellMetrics,
    openArtifactsView,
    loadArtifacts,
    loadStorageDir,
    toggleStorageTreeNode,
    openFilePicker,
    openExplorerLink,
    getNative,
    downloadMediaFile,
  } = ctx;
  function openArtifact(art) {
    if (art.source === 'pc' && /^(?:[a-z]:[\\/]|\/)/i.test(art.localPath || '') && !art.url && ctx.openMarkdownArtifactByPath) {
      const local = state.pcMount;
      const target = getNative?.()?.ownerFile && art.deviceId && art.deviceId === local?.deviceId ? 'local' : art.deviceId;
      ctx.openMarkdownArtifactByPath(art.localPath, art.name, target || '');
      return;
    }
    const mediaFile = resolveArtifactMediaFile(art);
    if (mediaFile && ctx.openMediaViewer) {
      ctx.openMediaViewer(mediaFile, { artifact: art });
      return;
    }
    const textFile = resolveArtifactTextFile(art);
    if (textFile && ctx.openMediaViewer) {
      ctx.openMediaViewer(textFile, { artifact: art });
      return;
    }
    state.modal = { kind: 'artifact-detail', artifact: art };
    draw();
  }
  const items = [];
  const isStorage = state.rightView === 'storage';
  const tab = state.artifactsTab === 'files' ? 'files' : 'media';
  const dividers = isStorage ? [2, 4] : [2];
  if (sheet) dividers.push(sheet.dividerY);
  const bodyPanelH = sheet ? sheet.dividerY + 1 : panelH;

  items.push({
    id: 'box-artifacts',
    type: 'box',
    x: rightX,
    y: panelTop,
    width: rightW,
    height: panelH,
    color: PALETTE.line,
    dividers,
  });

  // Single header row: title (+ tabs for artifacts) + quota + refresh
  const yHdr = panelTop + 1;
  const innerX = rightX + 2;
  const innerMax = rightX + rightW - 2;
  const headerEnd = innerMax - headerReserve;
  const titleX = innerX + headerInset;
  const titleTxt = isStorage ? 'обзор сред' : headerEnd - titleX >= 15 ? 'галерея' : 'гал.';
  const tabs = isStorage ? [] : [{ id: 'media', label: 'медиа' }, { id: 'files', label: 'упомянутые файлы' }];
  const selected = tab;
  const selectTab = openArtifactsView;
  const tabText = t => `[${t.id === selected ? '● ' : ''}${t.label}]`;
  const fullTabsW = tabs.reduce((sum, t) => sum + textWidth(tabText(t)) + 1, 0);
  const titleReserve = Math.max(8, textWidth(titleTxt)) + (tabs.length ? 2 : 1);
  const hdrSpan = headerEnd - titleX;
  const refRoom = tabs.length
    ? (hdrSpan - titleReserve - fullTabsW >= 3
        ? Math.max(3, hdrSpan - titleReserve - fullTabsW)
        : Math.max(3, hdrSpan - titleReserve - 4))
    : Math.max(3, hdrSpan - titleReserve);
  const refBtn = actionButton('refresh', {
    id: 'art-refresh',
    x: 0,
    y: yHdr,
    room: refRoom,
    onActivate: () => (isStorage ? loadStorageDir(state.storage.currentRel || '.', '', state.storage.currentRoot || 'cloud') : loadArtifacts()),
  });
  const refX = Math.max(1, headerEnd - textWidth(refBtn.text));
  refBtn.x = refX;
  refBtn.buttonSurface = 'header';
  const titleW = Math.max(1, Math.min(textWidth(titleTxt), refX - titleX - (tabs.length ? 5 : 1)));
  items.push({ id: 'art-title', type: 'text', x: titleX, y: yHdr, width: titleW,
    text: titleTxt, color: PALETTE.foreground });

  let tx = Math.min(titleX + titleW + 2, refX - 3);
  if (tabs.length && tx + fullTabsW > refX) {
    items.push({ id: 'pane-tabs', type: 'menu', compact: true, x: tx, y: yHdr, text: '[▾]',
      label: 'вкладки', buttonSurface: 'header', options: tabs.map(t => ({
        text: (t.id === selected ? '● ' : '') + t.label, onActivate: () => selectTab(t.id),
      })) });
    tx += 4;
  } else {
    for (const t of tabs) {
      const text = tabText(t);
      items.push({ id: 'pane-tab-' + t.id, type: 'button', x: tx, y: yHdr, text,
        buttonSurface: 'header', onActivate: () => selectTab(t.id) });
      tx += textWidth(text) + 1;
    }
  }

  items.push(refBtn);

  const u = state.artifactsUsage || { usedBytes: 0, quotaBytes: 2 * 1024 * 1024 * 1024 };
  const quotaTxt = `${formatBytes(u.usedBytes)} / ${formatBytes(u.quotaBytes)}`;
  const qW = textWidth(quotaTxt);
  if (refX - qW - 2 > tx) {
    items.push({
      id: 'art-quota',
      type: 'text',
      x: refX - qW - 2,
      y: yHdr,
      width: qW,
      text: quotaTxt,
      color: u.usedBytes / Math.max(1, u.quotaBytes) > 0.85 ? PALETTE.amber : PALETTE.muted,
    });
  }

  const scrollX = rightX + 1;
  const scrollW = Math.max(20, rightW - 1);
  const innerW = scrollW - 1;

  if (!isStorage && tab === 'media') {
    const scrollY = panelTop + 3;
    const scrollH = Math.max(4, bodyPanelH - 4);
    const mediaList = state.artifacts.filter((a) => a.kind === 'image' || a.kind === 'video');
    const scrollItems = [];
    let contentRows = scrollH;

    if (state.artifactsLoading && !mediaList.length) {
      scrollItems.push({ id: 'art-m-load', type: 'text', x: 2, y: 1, width: innerW - 4, text: 'загрузка медиа…', color: PALETTE.muted });
    } else if (!mediaList.length) {
      scrollItems.push({
        id: 'art-m-empty',
        type: 'text',
        x: 2,
        y: 1,
        width: innerW - 4,
        text: 'пусто',
        color: PALETTE.dim,
      });
    } else {
      const m = getCellMetrics();
      const tileH = 10; // ~160px tall at 14pt
      const tileW = Math.max(16, Math.min(24, Math.round((tileH * m.cellHeight) / Math.max(1, m.cellWidth))));
      const gapX = 1;
      const gapY = 1;
      const perRow = Math.max(1, Math.floor((innerW - 2 + gapX) / (tileW + gapX)));

      mediaList.forEach((art, idx) => {
        const colIdx = idx % perRow;
        const rowIdx = Math.floor(idx / perRow);
        const bx = 1 + colIdx * (tileW + gapX);
        const by = 1 + rowIdx * (tileH + gapY);
        const isCloud = art.source === 'cloud';
        const tag = isCloud ? 'облако' : 'пк';
        const prefix = art.kind === 'video' ? '▶ ' : '';
        const capW = Math.max(6, tileW - 2);
        const capTxt = fitText(prefix + (art.name || 'медиа'), capW, true);

        scrollItems.push({
          id: `tile-box-${idx}`,
          type: 'box',
          x: bx,
          y: by,
          width: tileW,
          height: tileH,
          color: PALETTE.line,
        });

        const previewH = Math.max(3, tileH - 4);
        if (isCloud && art.url) {
          scrollItems.push({
            id: `tile-med-${idx}`,
            type: art.kind === 'video' ? 'video' : 'image',
            x: bx + 1,
            y: by + 1,
            width: tileW - 2,
            height: previewH,
            src: art.url,
            fit: 'cover',
            muted: true,
            controls: false,
            label: art.name || 'медиа',
            bg: PALETTE.background,
            onActivate: () => {
              openArtifact(art);
            },
          });
        } else {
          scrollItems.push({
            id: `tile-loc-${idx}`,
            type: 'button',
            x: bx + 1,
            y: by + Math.floor(previewH / 2) + 1,
            width: tileW - 2,
            text: fitText('[⌘ файл на пк]', tileW - 2, true),
            onActivate: () => {
              openArtifact(art);
            },
          });
        }

        scrollItems.push(
          {
            id: `tile-cap-${idx}`,
            type: 'button',
            x: bx + 1,
            y: by + tileH - 3,
            width: capW,
            fullHitWidth: true,
            text: capTxt,
              onActivate: () => {
              openArtifact(art);
            },
          },
          {
            id: `tile-sub-${idx}`,
            type: 'text',
            x: bx + 1,
            y: by + tileH - 2,
            width: capW,
            text: fitText(`${tag}${art.size ? ' · ' + formatBytes(art.size) : ''}`, capW, true),
            color: PALETTE.dim,
            }
        );
      });

      const totalRows = Math.ceil(mediaList.length / perRow);
      contentRows = Math.max(scrollH, 1 + totalRows * (tileH + gapY) + 1);
    }

    items.push({
      id: 'scroll-artifacts',
      type: 'scroll',
      x: scrollX,
      y: scrollY,
      width: scrollW,
      height: scrollH,
      label: 'галерея медиа',
      contentRows,
      items: scrollItems,
    });
    return items;
  }

  if (!isStorage && tab === 'files') {
    const scrollY = panelTop + 3;
    const scrollH = Math.max(4, bodyPanelH - 4);
    const fileList = state.artifacts.filter((a) => a.kind !== 'image' && a.kind !== 'video');
    const scrollItems = [];
    let y = 1;

    if (state.artifactsLoading && !fileList.length) {
      scrollItems.push({ id: 'art-f-load', type: 'text', x: 2, y: 1, width: innerW - 4, text: 'загрузка файлов…', color: PALETTE.muted });
    } else if (!fileList.length) {
      scrollItems.push({
        id: 'art-f-empty',
        type: 'text',
        x: 2,
        y: 1,
        width: innerW - 4,
        text: 'пусто',
        color: PALETTE.dim,
      });
    } else {
      fileList.forEach((art, idx) => {
        const isCloud = art.source === 'cloud';
        const tag = isCloud ? '[облако]' : '[пк]';
        const sz = art.size ? formatBytes(art.size) : '';
        const dt = art.createdAt ? formatShortTime(art.createdAt) : '';
        const rightMeta = [tag, sz, dt].filter(Boolean).join(' ');
        const metaW = textWidth(rightMeta);
        const nameW = Math.max(12, innerW - metaW - 5);
        const icon = art.kind === 'audio' ? '♪ ' : '≡ ';

        scrollItems.push(
          {
            id: `af-btn-${idx}`,
            type: 'button',
            x: 2,
            y,
            width: nameW,
            fullHitWidth: true,
            text: `[${fitText(icon + (art.name || 'файл'), nameW - 2, true)}]`,
            onActivate: () => {
              openArtifact(art);
            },
          },
          {
            id: `af-meta-${idx}`,
            type: 'text',
            x: Math.max(2 + nameW + 1, innerW - metaW - 1),
            y,
            width: metaW,
            text: rightMeta,
            color: PALETTE.muted,
          }
        );
        const dlgTitle = art.sessionTitle || (state.sessions.find((s) => s.key === art.sessionKey)?.title) || '';
        if (dlgTitle) {
          scrollItems.push({
            id: `af-dlg-${idx}`,
            type: 'text',
            x: 4,
            y: y + 1,
            width: Math.max(10, innerW - 6),
            text: `диалог: ${fitText(dlgTitle, Math.max(10, innerW - 16), true)}`,
            color: PALETTE.dim,
          });
          y += 3;
        } else {
          y += 2;
        }
      });
    }

    items.push({
      id: 'scroll-artifacts',
      type: 'scroll',
      x: scrollX,
      y: scrollY,
      width: scrollW,
      height: scrollH,
      label: 'список файлов',
      contentRows: Math.max(scrollH, y + 1),
      items: scrollItems,
    });
    return items;
  }

  // One tree owns the full width, including file metadata and actions.
  const st = state.storage;
  const curRoot = st.currentRoot || 'cloud';
  const isPcRoot = curRoot.startsWith('pc:');
  const pcRoots = (() => {
    if (Array.isArray(st.pcRoots) && st.pcRoots.length) return st.pcRoots;
    const devs = Array.isArray(state.me?.activeDevices) ? state.me.activeDevices : [];
    return devs
      .filter((d) => d && d.id)
      .map((d) => ({
        id: `pc:${d.id}`,
        deviceId: d.id,
        bindingId: d.bindingId || '',
        label: d.label || d.shortId || 'пк',
        folderName: d.folderName || 'project',
      }));
  })();
  const allRoots = [...ownerRoots(state.me?.devices, state.pcMount, getNative?.()), ...pcRoots];
  const activePcMeta = isPcRoot ? allRoots.find((r) => r.id === curRoot) || null : null;
  const nodeKeyOf = (r, rel) => (r === 'cloud' ? rel || '.' : `${r}::${rel || '.'}`);

  const yBar = panelTop + 3;
  const compact = rightW < 47;
  const upBtn = st.parentRel !== null ? (compact ? '[↑]' : '[↑ вверх]') : '';
  const mkBtn = compact ? '[+]' : '[+ папка]';
  const ulBtn = compact ? '[⇧]' : '[↑ загрузить]';
  let rx = innerMax;

  if (!isPcRoot) {
    rx -= textWidth(ulBtn);
    items.push({
      id: 'st-exp-upfile',
      type: 'button',
      x: rx,
      y: yBar,
      text: ulBtn,
      buttonSurface: 'header',
      label: 'загрузить файл в эту папку',
      onActivate: () => openFilePicker('storage'),
    });
    rx -= 1 + textWidth(mkBtn);
    items.push({
      id: 'st-exp-mkdir',
      type: 'button',
      x: rx,
      y: yBar,
      text: mkBtn,
      label: 'создать папку',
      buttonSurface: 'header',
      onActivate: () => {
        state.modal = { kind: 'storage-mkdir', name: '' };
        draw();
        setTimeout(() => frame.focus('smk-in'), 0);
      },
    });
  }
  if (upBtn) {
    rx -= 1 + textWidth(upBtn);
    items.push({
      id: 'st-exp-up',
      type: 'button',
      x: rx,
      y: yBar,
      text: upBtn,
      label: 'вверх на одну папку',
      buttonSurface: 'header',
      onActivate: () => loadStorageDir(st.parentRel || '.', '', curRoot),
    });
  }
  const pathStr = isPcRoot
    ? `⌘ ${pcDisplayName(activePcMeta, state.me?.devices)}/${activePcMeta?.folderName || ''}${st.currentRel === '.' ? '' : '/' + st.currentRel}`
    : `▸ /${st.currentRel === '.' ? '' : st.currentRel}`;
  items.push({
    id: 'st-exp-path',
    type: 'text',
    x: innerX,
    y: yBar,
    width: Math.max(1, rx - innerX - 2),
    text: pathStr,
    color: PALETTE.foreground,
    marquee: true,
  });

  const scrollY = panelTop + 5;
  const scrollH = Math.max(4, bodyPanelH - 6);

  const tree = [];
  let ty = 1;
  const note = (id, x, text, color = PALETTE.dim) => {
    tree.push({ id, type: 'text', x, y: ty++, width: innerW - x, text, color });
  };
  if (st.error) note('se-err', 1, st.error, PALETTE.negative);
  else if (st.loading) note('se-load', 1, 'чтение обзора сред…', PALETTE.muted);

  // Reserve space from the right before sizing the name, even at deep indentation.
  function rowEnd(id, root, entry, isDir, start) {
    let end = innerW;
    const action = (suffix, text, label, onActivate, intent) => {
      const width = textWidth(text);
      end -= width;
      tree.push({ id: id + suffix, type: 'button', x: end, y: ty, width, text, label, onActivate, intent });
      end--;
    };
    if (root === 'cloud') {
      const label = entry.name + (isDir ? '/' : '');
      action('-del', '[×]', 'удалить ' + label, () => {
        state.modal = { kind: 'confirm-delete-storage', relPath: entry.relPath, label, isDir };
        draw();
      }, 'danger');
    } else if (!isDir && (!entry.ownerDevice || entry.ownerDevice === 'local') && getNative?.()?.openInExplorer) {
      action('-explorer', '[▸]', 'открыть в проводнике ' + entry.name, () =>
        openExplorerLink?.({ path: entry.localPath || entry.relPath, label: entry.name }));
    }
    if (!isDir) action('-download', '[↓]', 'скачать ' + entry.name, () => downloadMediaFile(entry));
    if (entry.size != null && (!isDir || root === 'cloud')) {
      const count = isDir && entry.fileCount != null && end - start >= 34 ? ' · ' + entry.fileCount + ' ф.' : '';
      const text = formatBytes(entry.size) + count;
      const width = textWidth(text);
      if (end - start >= width + 13) {
        end -= width;
        tree.push({ id: id + '-size', type: 'text', x: end, y: ty, width, text, color: PALETTE.muted });
        end -= 2;
      }
    }
    return end;
  }

  const expanded = st.expandedDirs || { '.': true };
  const childrenMap = st.treeChildren || {};
  const filesMap = st.treeFiles || {};
  const loadingMap = st.treeLoading || {};
  const curRel = st.currentRel || '.';

  const visit = (rootId, rootLabel, relPath, label, depth, dir) => {
    const isRoot = relPath === '.';
    const nKey = nodeKeyOf(rootId, relPath);
    const isSelected = curRoot === rootId && curRel === relPath;
    const isOpen = Boolean(expanded[nKey]);
    const foldX = 1 + Math.min(depth * 2, Math.max(0, innerW - 16));
    const foldTxt = isOpen ? '[▾]' : '[▸]';
    const nameX = foldX + 4;
    const end = isRoot ? innerW : rowEnd('st-dir-' + nKey, rootId, dir, true, nameX);
    const nameW = end - nameX;

    tree.push(
      {
        id: `st-tfold-${nKey}`,
        type: 'button',
        x: foldX,
        y: ty,
        text: foldTxt,
        label: isOpen ? `свернуть ${label}` : `развернуть ${label}`,
        onActivate: () => toggleStorageTreeNode(relPath, rootId),
      },
      {
        id: `st-tname-${nKey}`,
        type: 'button',
        x: nameX,
        y: ty,
        width: nameW,
        fullHitWidth: true,
        text: isRoot ? rootLabel : `${label}/`,
        color: isSelected ? PALETTE.foreground : PALETTE.muted,
        onActivate: () => {
          if (isSelected) return toggleStorageTreeNode(relPath, rootId);
          loadStorageDir(relPath, '', rootId);
        },
      }
    );
    ty++;

    if (isOpen) {
      if (loadingMap[nKey]) {
        note('st-tload-' + nKey, foldX + 2, 'загрузка…');
      } else if (st.treeErrors?.[nKey]) {
        note('st-terr-' + nKey, foldX + 2, st.treeErrors[nKey], PALETTE.negative);
      } else {
        const kids = Array.isArray(childrenMap[nKey]) ? childrenMap[nKey] : [];
        const dirFiles = Array.isArray(filesMap[nKey]) ? filesMap[nKey] : [];
        if (!kids.length && !dirFiles.length && !st.loading && !st.error) {
          note('st-empty-' + nKey, foldX + 2, 'пусто');
        }
        for (const d of kids) visit(rootId, rootLabel, d.relPath, d.name, depth + 1, d);
        const fileX = 1 + Math.min((depth + 1) * 2, Math.max(0, innerW - 16));
        const isPc = rootId.startsWith('pc:');
        dirFiles.forEach((f, fi) => {
          const fileW = rowEnd(`st-file-${nKey}-${fi}`, rootId, f, false, fileX) - fileX;
          const fHl = Boolean(curRoot === rootId && st.highlightRel && st.highlightRel === f.relPath);
          const icon = f.kind === 'image' ? '⊞ ' : f.kind === 'video' ? '▶ ' : f.kind === 'audio' ? '♪ ' : '≡ ';
          tree.push({
            id: `st-tfile-${nKey}-${fi}`,
            type: 'button',
            x: fileX,
            y: ty++,
            width: fileW,
            fullHitWidth: true,
            text: icon + f.name,
            color: fHl ? PALETTE.foreground : PALETTE.muted,
            onActivate: () => {
              if (curRoot !== rootId || st.currentRel !== relPath) {
                loadStorageDir(relPath, f.relPath, rootId);
              } else {
                st.highlightRel = f.relPath;
              }
              if (f.ownerDevice) {
                ctx.openMarkdownArtifactByPath(f.localPath, f.name, f.ownerDevice);
                return;
              }
              const art = !isPc
                ? state.artifacts.find((a) => a.source === 'cloud' && a.relPath === f.relPath) || {
                    id: f.token || f.relPath,
                    source: 'cloud',
                    inStorage: true,
                    name: f.name,
                    kind: f.kind,
                    mime: f.mime,
                    size: f.size,
                    relPath: f.relPath,
                    dirRel: f.dirRel,
                    url: f.url,
                    downloadUrl: f.downloadUrl,
                    createdAt: f.mtime,
                  }
                : {
                    id: `${rootId}:${f.relPath}`,
                    source: 'pc',
                    deviceId: f.deviceId,
                    shareId: f.shareId,
                    deviceLabel: f.deviceLabel,
                    folderName: f.folderName,
                    name: f.name,
                    kind: f.kind,
                    mime: f.mime,
                    size: f.size,
                    relPath: f.relPath,
                    localPath: f.localPath || f.relPath,
                    url: f.url,
                    downloadUrl: f.downloadUrl,
                    createdAt: f.mtime,
                  };
              openArtifact(art);
            },
          });
        });
      }
    }
  };

  visit('cloud', '/ сервер Amadeus', '.', '/', 0);
  for (const pcr of allRoots) {
    ty++;
    const pcTitle = `⌘ ${pcDisplayName(pcr, state.me?.devices)}${pcr.folderName ? ' · ' + pcr.folderName : ''}`;
    visit(pcr.id, pcTitle, '.', pcr.folderName || pcr.label, 0);
  }
  items.push({
    id: 'scroll-artifacts', type: 'scroll', x: scrollX, y: scrollY,
    width: scrollW, height: scrollH, label: 'папки и файлы',
    contentRows: Math.max(scrollH, ty + 1), items: tree,
  });
  return items;
}
