import { fitText, textWidth } from '/app/framemono/index.js';
import { PALETTE } from './constants.js';
import { pcDisplayName } from './workspace.js';
import { formatBytes, formatShortTime } from './formatters.js';

export function buildArtifactsPaneItems(ctx, rightX, panelTop, rightW, panelH, headerReserve = 0) {
  const {
    state,
    frame,
    draw,
    getCellMetrics,
    openArtifactsView,
    loadArtifacts,
    loadStorageDir,
    toggleStorageTreeNode,
    setStorageTreeCols,
    openFilePicker,
    openExplorerLink,
    getNative,
    downloadMediaFile,
  } = ctx;
  const items = [];
  const isStorage = state.rightView === 'storage';
  const tab = state.artifactsTab === 'files' ? 'files' : 'media';
  const dividers = isStorage ? [2, 4] : [2];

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
  const titleTxt = isStorage ? 'обзор сред' : rightW >= 62 ? 'артефакты' : 'арт.';
  items.push({ id: 'art-title', type: 'text', x: innerX, y: yHdr, width: Math.max(1, Math.min(textWidth(titleTxt), headerEnd - innerX - 4)), text: titleTxt, color: PALETTE.positive });

  let tx = innerX + textWidth(titleTxt) + 2;
  const splitStorage = isStorage && rightW >= 46;
  if (isStorage && !splitStorage) {
    const mode = state.storage.narrowMode === 'tree' ? 'tree' : 'content';
    const treeTabLbl = mode === 'tree' ? '[● дерево]' : '[дерево]';
    const listTabLbl = mode === 'content' ? '[● файлы]' : '[файлы]';
    if (tx + textWidth(treeTabLbl) + 1 + textWidth(listTabLbl) < headerEnd - 4) {
      items.push(
        {
          id: 'st-narrow-tree',
          type: 'button',
          x: tx,
          y: yHdr,
          text: treeTabLbl,
          color: mode === 'tree' ? PALETTE.positive : PALETTE.muted,
          onActivate: () => {
            state.storage.narrowMode = 'tree';
            draw();
          },
        },
        {
          id: 'st-narrow-list',
          type: 'button',
          x: tx + textWidth(treeTabLbl) + 1,
          y: yHdr,
          text: listTabLbl,
          color: mode === 'content' ? PALETTE.positive : PALETTE.muted,
          onActivate: () => {
            state.storage.narrowMode = 'content';
            draw();
          },
        }
      );
      tx += textWidth(treeTabLbl) + 1 + textWidth(listTabLbl) + 1;
    }
  } else if (!isStorage) {
    const tabsDef = [
      { id: 'media', label: 'медиа' },
      { id: 'files', label: 'упомянутые файлы' },
    ];
    for (const t of tabsDef) {
      const active = tab === t.id;
      const lbl = active ? `[● ${t.label}]` : `[${t.label}]`;
      const w = textWidth(lbl);
      if (tx + w < headerEnd - 4) {
        items.push({
          id: `art-tab-${t.id}`,
          type: 'button',
          x: tx,
          y: yHdr,
          text: lbl,
          color: active ? PALETTE.positive : PALETTE.muted,
          onActivate: () => openArtifactsView(t.id),
        });
        tx += w + 1;
      }
    }
  }

  const refTxt = '[↻]';
  const refX = Math.max(1, headerEnd - textWidth(refTxt));
  items.push({
    id: 'art-refresh',
    type: 'button',
    x: refX,
    y: yHdr,
    text: refTxt,
    color: PALETTE.muted,
    label: 'обновить',
    onActivate: () => (isStorage ? loadStorageDir(state.storage.currentRel || '.', '', state.storage.currentRoot || 'cloud') : loadArtifacts()),
  });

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
    const scrollH = Math.max(4, panelH - 4);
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
          bg: PALETTE.cardBg,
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
              state.modal = { kind: 'artifact-detail', artifact: art };
              draw();
            },
          });
        } else {
          scrollItems.push({
            id: `tile-loc-${idx}`,
            type: 'button',
            x: bx + 1,
            y: by + Math.floor(previewH / 2) + 1,
            width: tileW - 2,
            text: fitText('[📂 файл на пк]', tileW - 2, true),
            color: PALETTE.muted,
            onActivate: () => {
              state.modal = { kind: 'artifact-detail', artifact: art };
              draw();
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
            color: PALETTE.positive,
            bg: PALETTE.cardBg,
            onActivate: () => {
              state.modal = { kind: 'artifact-detail', artifact: art };
              draw();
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
            bg: PALETTE.cardBg,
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
    const scrollH = Math.max(4, panelH - 4);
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
        const icon = art.kind === 'audio' ? '♪ ' : '📄 ';

        scrollItems.push(
          {
            id: `af-btn-${idx}`,
            type: 'button',
            x: 2,
            y,
            width: nameW,
            fullHitWidth: true,
            text: `[${fitText(icon + (art.name || 'файл'), nameW - 2, true)}]`,
            color: PALETTE.positive,
            onActivate: () => {
              state.modal = { kind: 'artifact-detail', artifact: art };
              draw();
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

  // Environment Browser ('обзор сред') — vertical splitscreen: folder tree on left | selected folder contents on right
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
  const activePcMeta = isPcRoot ? pcRoots.find((r) => r.id === curRoot) || null : null;
  const nodeKeyOf = (r, rel) => (r === 'cloud' ? rel || '.' : `${r}::${rel || '.'}`);

  const yBar = panelTop + 3;
  const upBtn = st.parentRel !== null ? '[↑ вверх]' : '';
  const mkBtn = '[+ папка]';
  const ulBtn = '[↑ загрузить]';
  let rx = innerMax;

  if (!isPcRoot) {
    rx -= textWidth(ulBtn);
    items.push({
      id: 'st-exp-upfile',
      type: 'button',
      x: rx,
      y: yBar,
      text: ulBtn,
      color: PALETTE.positive,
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
      color: PALETTE.muted,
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
      color: PALETTE.muted,
      onActivate: () => loadStorageDir(st.parentRel || '.', '', curRoot),
    });
  }
  const pathStr = isPcRoot
    ? `💻 ${pcDisplayName(activePcMeta, state.me?.devices)}/${activePcMeta?.folderName || ''}${st.currentRel === '.' ? '' : '/' + st.currentRel}`
    : `📂 /${st.currentRel === '.' ? '' : st.currentRel}`;
  items.push({
    id: 'st-exp-path',
    type: 'text',
    x: innerX,
    y: yBar,
    width: Math.max(8, rx - innerX - 2),
    text: pathStr,
    color: PALETTE.foreground,
    marquee: true,
  });

  const scrollY = panelTop + 5;
  const scrollH = Math.max(4, panelH - 6);

  // Build recursive tree items (both folders AND files!) across cloud + all connected PC environments
  const buildTreeItems = (treeInnerW) => {
    const tItems = [];
    let ty = 1;
    const expanded = st.expandedDirs || { '.': true };
    const childrenMap = st.treeChildren || {};
    const filesMap = st.treeFiles || {};
    const loadingMap = st.treeLoading || {};
    const curRel = st.currentRel || '.';

    const visit = (rootId, rootLabel, relPath, label, depth) => {
      const isRoot = relPath === '.';
      const nKey = nodeKeyOf(rootId, relPath);
      const isSelected = curRoot === rootId && curRel === relPath;
      const isOpen = Boolean(expanded[nKey]);
      const bg = isSelected ? PALETTE.activeBg : undefined;
      const indent = Math.min(depth * 2, Math.max(0, treeInnerW - 10));
      const foldX = 1 + indent;
      const foldTxt = isOpen ? '[▾]' : '[▸]';
      const nameX = foldX + 4;
      const nameW = Math.max(4, treeInnerW - nameX);

      tItems.push(
        {
          id: `st-tfold-${nKey}`,
          type: 'button',
          x: foldX,
          y: ty,
          text: foldTxt,
          color: isSelected ? PALETTE.positive : PALETTE.muted,
          bg,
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
          color: isSelected ? PALETTE.positive : PALETTE.foreground,
          bg,
          onActivate: () => {
            st.expandedDirs[nKey] = true;
            if (!splitStorage) st.narrowMode = 'content';
            loadStorageDir(relPath, '', rootId);
          },
        }
      );
      ty++;

      if (isOpen) {
        if (loadingMap[nKey]) {
          tItems.push({
            id: `st-tload-${nKey}`,
            type: 'text',
            x: Math.min(treeInnerW - 5, foldX + 2),
            y: ty++,
            width: Math.max(4, treeInnerW - foldX - 2),
            text: 'загрузка…',
            color: PALETTE.dim,
          });
        } else {
          const kids = Array.isArray(childrenMap[nKey]) ? childrenMap[nKey] : [];
          for (const d of kids) {
            visit(rootId, rootLabel, d.relPath, d.name, depth + 1);
          }
          const dirFiles = Array.isArray(filesMap[nKey]) ? filesMap[nKey] : [];
          const fileIndent = Math.min((depth + 1) * 2, Math.max(0, treeInnerW - 8));
          const fileX = 1 + fileIndent;
          const fileW = Math.max(4, treeInnerW - fileX);
          const isPc = rootId.startsWith('pc:');
          dirFiles.forEach((f, fi) => {
            const fHl = Boolean(curRoot === rootId && st.highlightRel && st.highlightRel === f.relPath);
            const fBg = fHl ? PALETTE.activeBg : undefined;
            const icon = f.kind === 'image' ? '🖼 ' : f.kind === 'video' ? '▶ ' : f.kind === 'audio' ? '♪ ' : '📄 ';
            tItems.push({
              id: `st-tfile-${nKey}-${fi}`,
              type: 'button',
              x: fileX,
              y: ty++,
              width: fileW,
              fullHitWidth: true,
              text: icon + f.name,
              color: fHl ? PALETTE.positive : PALETTE.muted,
              bg: fBg,
              onActivate: () => {
                if (curRoot !== rootId || st.currentRel !== relPath) {
                  loadStorageDir(relPath, f.relPath, rootId);
                } else {
                  st.highlightRel = f.relPath;
                }
                if (!splitStorage) st.narrowMode = 'content';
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
                state.modal = { kind: 'artifact-detail', artifact: art };
                draw();
              },
            });
          });
        }
      }
    };

    visit('cloud', '/ сервер Amadeus', '.', '/', 0);
    for (const pcr of pcRoots) {
      ty++;
      const pcTitle = `💻 ${pcDisplayName(pcr, state.me?.devices)}${pcr.folderName ? ' · ' + pcr.folderName : ''}`;
      visit(pcr.id, pcTitle, '.', pcr.folderName || pcr.label, 0);
    }
    return { items: tItems, contentRows: Math.max(scrollH, ty + 1) };
  };

  // Build selected folder contents items
  const buildContentItems = (paneInnerW) => {
    const cItems = [];
    let y = 1;

    if (st.loading && !st.dirs.length && !st.files.length) {
      cItems.push({ id: 'se-load', type: 'text', x: 2, y: 1, width: Math.max(8, paneInnerW - 4), text: 'чтение обзора сред…', color: PALETTE.muted });
    } else if (st.error) {
      cItems.push({ id: 'se-err', type: 'text', x: 2, y: 1, width: Math.max(8, paneInnerW - 4), text: st.error, color: PALETTE.negative });
    } else if (!st.dirs.length && !st.files.length) {
      cItems.push({
        id: 'se-empty',
        type: 'text',
        x: 2,
        y: 1,
        width: Math.max(8, paneInnerW - 4),
        text: 'пусто',
        color: PALETTE.dim,
      });
    } else {
      st.dirs.forEach((d, idx) => {
        const delW = isPcRoot ? 0 : 3;
        const szTxt = isPcRoot ? '' : (paneInnerW >= 34 ? `${formatBytes(d.size)} · ${d.fileCount} ф.` : formatBytes(d.size));
        const szW = textWidth(szTxt);
        const showMeta = !isPcRoot && paneInnerW >= 26;
        const nameW = Math.max(8, paneInnerW - (showMeta ? szW + 2 : 0) - (delW ? delW + 1 : 0) - 3);
        cItems.push({
          id: `sed-${idx}`,
          type: 'button',
          x: 2,
          y,
          width: nameW,
          fullHitWidth: true,
          text: `[▸ ${d.name}/]`,
          color: PALETTE.positive,
          onActivate: () => loadStorageDir(d.relPath, '', curRoot),
        });
        if (showMeta) {
          cItems.push({
            id: `sedsz-${idx}`,
            type: 'text',
            x: paneInnerW - szW - delW - 3,
            y,
            width: szW,
            text: szTxt,
            color: PALETTE.muted,
          });
        }
        if (!isPcRoot) {
          cItems.push({
            id: `sedel-${idx}`,
            type: 'button',
            x: paneInnerW - delW - 1,
            y,
            text: '[X]',
            color: PALETTE.muted,
            intent: 'danger',
            label: `удалить папку ${d.name}`,
            onActivate: () => {
              state.modal = { kind: 'confirm-delete-storage', relPath: d.relPath, label: d.name + '/', isDir: true };
              draw();
            },
          });
        }
        y++;
      });

      if (st.dirs.length && st.files.length) y++;

      st.files.forEach((f, idx) => {
        const hl = st.highlightRel && st.highlightRel === f.relPath;
        const bg = hl ? PALETTE.activeBg : undefined;
        const dlW = 3;
        const canExp = isPcRoot && Boolean(getNative?.()?.openInExplorer);
        const rightActW = isPcRoot ? (canExp ? 4 : 0) : 3;
        const szTxt = f.size ? formatBytes(f.size) : '';
        const szW = textWidth(szTxt);
        const showSz = Boolean(szTxt) && paneInnerW >= 30;
        const nameW = Math.max(8, paneInnerW - (showSz ? szW + 2 : 0) - dlW - (rightActW ? rightActW + 1 : 0) - 4);
        const icon = f.kind === 'image' ? '🖼 ' : f.kind === 'video' ? '▶ ' : f.kind === 'audio' ? '♪ ' : '📄 ';
        cItems.push({
          id: `sef-${idx}`,
          type: 'button',
          x: 2,
          y,
          width: nameW,
          fullHitWidth: true,
          text: icon + f.name,
          color: hl ? PALETTE.positive : PALETTE.foreground,
          bg,
          onActivate: () => {
            const art = !isPcRoot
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
                  id: `${curRoot}:${f.relPath}`,
                  source: 'pc',
                  deviceId: f.deviceId,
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
            state.modal = { kind: 'artifact-detail', artifact: art };
            draw();
          },
        });
        if (showSz) {
          cItems.push({
            id: `sefsz-${idx}`,
            type: 'text',
            x: paneInnerW - szW - dlW - (rightActW ? rightActW + 1 : 0) - 3,
            y,
            width: szW,
            text: szTxt,
            color: PALETTE.muted,
            bg,
          });
        }
        cItems.push({
          id: `sefdl-${idx}`,
          type: 'button',
          x: paneInnerW - dlW - (rightActW ? rightActW + 1 : 0) - 1,
          y,
          text: '[↓]',
          color: PALETTE.muted,
          label: `скачать ${f.name}`,
          bg,
          onActivate: () => downloadMediaFile(f),
        });
        if (!isPcRoot) {
          cItems.push({
            id: `sefdel-${idx}`,
            type: 'button',
            x: paneInnerW - rightActW - 1,
            y,
            text: '[X]',
            color: PALETTE.muted,
            intent: 'danger',
            label: `удалить ${f.name}`,
            bg,
            onActivate: () => {
              state.modal = { kind: 'confirm-delete-storage', relPath: f.relPath, label: f.name, isDir: false };
              draw();
            },
          });
        } else if (canExp) {
          cItems.push({
            id: `sefexp-${idx}`,
            type: 'button',
            x: paneInnerW - rightActW - 1,
            y,
            text: '[📂]',
            color: PALETTE.muted,
            label: `открыть в проводнике ${f.name}`,
            bg,
            onActivate: () => openExplorerLink?.({ path: f.localPath || f.relPath, label: f.name }),
          });
        }
        y++;
      });
    }
    return { items: cItems, contentRows: Math.max(scrollH, y + 1) };
  };

  if (splitStorage) {
    const minTreeW = 16;
    const maxTreeW = Math.max(minTreeW, Math.floor((rightW - 3) * 0.48));
    const treeW = Math.max(minTreeW, Math.min(maxTreeW, Number(st.treeCols || 26)));
    const splitX = rightX + 1 + treeW;
    const contentX = splitX + 1;
    const contentScrollW = Math.max(18, rightX + rightW - contentX);
    const treeBuilt = buildTreeItems(Math.max(10, treeW - 1));
    const contentBuilt = buildContentItems(Math.max(14, contentScrollW - 1));

    items.push(
      {
        id: 'scroll-storage-tree',
        type: 'scroll',
        x: rightX + 1,
        y: scrollY,
        width: treeW,
        height: scrollH,
        label: 'дерево папок',
        contentRows: treeBuilt.contentRows,
        items: treeBuilt.items,
      },
      {
        id: 'storage-tree-splitter',
        type: 'splitter',
        x: splitX,
        y: scrollY,
        height: scrollH,
        color: PALETTE.line,
        onDrag: (colX) => {
          const nextW = colX - (rightX + 1);
          setStorageTreeCols(Math.max(minTreeW, Math.min(maxTreeW, nextW)));
        },
      },
      {
        id: 'scroll-artifacts',
        type: 'scroll',
        x: contentX,
        y: scrollY,
        width: contentScrollW,
        height: scrollH,
        label: 'содержимое папки',
        contentRows: contentBuilt.contentRows,
        items: contentBuilt.items,
      }
    );
  } else if (st.narrowMode === 'tree') {
    const treeBuilt = buildTreeItems(Math.max(12, innerW));
    items.push({
      id: 'scroll-storage-tree',
      type: 'scroll',
      x: scrollX,
      y: scrollY,
      width: scrollW,
      height: scrollH,
      label: 'дерево папок',
      contentRows: treeBuilt.contentRows,
      items: treeBuilt.items,
    });
  } else {
    const contentBuilt = buildContentItems(Math.max(14, innerW));
    items.push({
      id: 'scroll-artifacts',
      type: 'scroll',
      x: scrollX,
      y: scrollY,
      width: scrollW,
      height: scrollH,
      label: 'содержимое папки',
      contentRows: contentBuilt.contentRows,
      items: contentBuilt.items,
    });
  }
  return items;
}
