import { fitText, textWidth } from '/app/framemono/index.js';
import { PALETTE } from './constants.js';
import { formatBytes, formatShortTime } from './formatters.js';

export function buildArtifactsPaneItems(ctx, rightX, panelTop, rightW, panelH) {
  const {
    state,
    frame,
    draw,
    getCellMetrics,
    openArtifactsView,
    loadArtifacts,
    loadStorageDir,
    openFilePicker,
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
  const titleTxt = isStorage ? 'хранилище' : rightW >= 62 ? 'артефакты' : 'арт.';
  items.push({ id: 'art-title', type: 'text', x: innerX, y: yHdr, width: textWidth(titleTxt), text: titleTxt, color: PALETTE.positive });

  let tx = innerX + textWidth(titleTxt) + 2;
  if (!isStorage) {
    const tabsDef = [
      { id: 'media', label: 'медиа' },
      { id: 'files', label: 'упомянутые файлы' },
    ];
    for (const t of tabsDef) {
      const active = tab === t.id;
      const lbl = active ? `[● ${t.label}]` : `[${t.label}]`;
      const w = textWidth(lbl);
      if (tx + w < innerMax - 4) {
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
  const refX = innerMax - textWidth(refTxt);
  items.push({
    id: 'art-refresh',
    type: 'button',
    x: refX,
    y: yHdr,
    text: refTxt,
    color: PALETTE.muted,
    label: 'обновить',
    onActivate: () => (isStorage ? loadStorageDir(state.storage.currentRel || '.') : loadArtifacts()),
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
        text: 'пока нет изображений и видео. прикрепи файл в чат или попроси курису создать картинку.',
        wrap: true,
        height: 2,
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
        text: 'других файлов пока нет.',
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

  // Tab 3: Storage Explorer ('storage')
  const st = state.storage;
  const yBar = panelTop + 3;
  const upBtn = st.parentRel !== null ? '[↑ вверх]' : '';
  const mkBtn = '[+ папка]';
  const ulBtn = '[↑ загрузить]';
  let rx = innerMax;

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
  if (upBtn) {
    rx -= 1 + textWidth(upBtn);
    items.push({
      id: 'st-exp-up',
      type: 'button',
      x: rx,
      y: yBar,
      text: upBtn,
      color: PALETTE.muted,
      onActivate: () => loadStorageDir(st.parentRel || '.', ''),
    });
  }
  const pathStr = `📂 /${st.currentRel === '.' ? '' : st.currentRel}`;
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
  const scrollItems = [];
  let y = 1;

  if (st.loading && !st.dirs.length && !st.files.length) {
    scrollItems.push({ id: 'se-load', type: 'text', x: 2, y: 1, width: innerW - 4, text: 'чтение хранилища…', color: PALETTE.muted });
  } else if (st.error) {
    scrollItems.push({ id: 'se-err', type: 'text', x: 2, y: 1, width: innerW - 4, text: st.error, color: PALETTE.negative });
  } else if (!st.dirs.length && !st.files.length) {
    scrollItems.push({ id: 'se-empty', type: 'text', x: 2, y: 1, width: innerW - 4, text: 'папка пуста. перетащи сюда файлы или нажми (↑ загрузить).', color: PALETTE.dim });
  } else {
    st.dirs.forEach((d, idx) => {
      const delW = 3;
      const szTxt = `${formatBytes(d.size)} · ${d.fileCount} ф.`;
      const szW = textWidth(szTxt);
      const nameW = Math.max(10, innerW - szW - delW - 6);
      scrollItems.push(
        {
          id: `sed-${idx}`,
          type: 'button',
          x: 2,
          y,
          width: nameW,
          fullHitWidth: true,
          text: `[▸ ${fitText(d.name + '/', nameW - 4, true)}]`,
          color: PALETTE.positive,
          onActivate: () => loadStorageDir(d.relPath, ''),
        },
        {
          id: `sedsz-${idx}`,
          type: 'text',
          x: innerW - szW - delW - 3,
          y,
          width: szW,
          text: szTxt,
          color: PALETTE.muted,
        },
        {
          id: `sedel-${idx}`,
          type: 'button',
          x: innerW - delW - 1,
          y,
          text: '[X]',
          color: PALETTE.muted,
          intent: 'danger',
          label: `удалить папку ${d.name}`,
          onActivate: () => {
            state.modal = { kind: 'confirm-delete-storage', relPath: d.relPath, label: d.name + '/', isDir: true };
            draw();
          },
        }
      );
      y++;
    });

    if (st.dirs.length && st.files.length) y++;

    st.files.forEach((f, idx) => {
      const hl = st.highlightRel && st.highlightRel === f.relPath;
      const bg = hl ? PALETTE.activeBg : undefined;
      const dlW = 3;
      const delW = 3;
      const szTxt = formatBytes(f.size);
      const szW = textWidth(szTxt);
      const nameW = Math.max(10, innerW - szW - dlW - delW - 7);
      const icon = f.kind === 'image' ? '🖼 ' : f.kind === 'video' ? '▶ ' : f.kind === 'audio' ? '♪ ' : '📄 ';
      scrollItems.push(
        {
          id: `sef-${idx}`,
          type: 'button',
          x: 2,
          y,
          width: nameW,
          fullHitWidth: true,
          text: fitText(icon + f.name, nameW, true),
          color: hl ? PALETTE.positive : PALETTE.foreground,
          bg,
          onActivate: () => {
            const art = state.artifacts.find((a) => a.source === 'cloud' && a.relPath === f.relPath) || {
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
            };
            state.modal = { kind: 'artifact-detail', artifact: art };
            draw();
          },
        },
        {
          id: `sefsz-${idx}`,
          type: 'text',
          x: innerW - szW - dlW - delW - 4,
          y,
          width: szW,
          text: szTxt,
          color: PALETTE.muted,
          bg,
        },
        {
          id: `sefdl-${idx}`,
          type: 'button',
          x: innerW - dlW - delW - 2,
          y,
          text: '[↓]',
          color: PALETTE.muted,
          label: `скачать ${f.name}`,
          bg,
          onActivate: () => downloadMediaFile(f),
        },
        {
          id: `sefdel-${idx}`,
          type: 'button',
          x: innerW - delW - 1,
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
        }
      );
      y++;
    });
  }

  items.push({
    id: 'scroll-artifacts',
    type: 'scroll',
    x: scrollX,
    y: scrollY,
    width: scrollW,
    height: scrollH,
    label: 'файлы хранилища',
    contentRows: Math.max(scrollH, y + 1),
    items: scrollItems,
  });
  return items;
}
