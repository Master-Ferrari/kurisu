import { fitText, textWidth, wrapWords } from '/app/framemono/index.js';
import { PALETTE } from './constants.js';

export function buildDiffsModal(ctx, m, modalCloseBtn) {
  const {
    state,
    draw,
    api,
    showNotice,
    openStorageView,
    openExplorerLink,
  } = ctx;

  if (m.kind !== 'message-diffs' || !Array.isArray(m.diffs)) return null;

  const diffs = m.diffs;
  const selIdx = typeof m.selectedIdx === 'number' && m.selectedIdx >= 0 && m.selectedIdx < diffs.length ? m.selectedIdx : -1;
  const w = Math.max(44, Math.min(state.cols - 4, 96));
  const h = Math.max(14, Math.min(state.rows - 4, 34));
  const x = Math.floor((state.cols - w) / 2);
  const y = Math.floor((state.rows - h) / 2);
  const innerW = w - 4;

  const jumpToLocation = (d) => {
    if (!d) return;
    if (d.storageRel) {
      state.modal = null;
      openStorageView(d.storageDir || '.', d.storageRel);
      return;
    }
    if (d.explorerPath) {
      openExplorerLink({ path: d.explorerPath, label: d.name || d.displayPath || d.explorerPath });
      return;
    }
    if (d.path) {
      navigator.clipboard?.writeText(d.path).catch(() => {});
      showNotice(`путь скопирован: ${d.path}`);
    }
  };

  const loadFullFilePreview = async (d) => {
    if (!d?.vmAbsPath) return;
    const reqKey = `${selIdx}:${d.vmAbsPath}`;
    if (m.filePreview?.key === reqKey && (m.filePreview.loading || m.filePreview.loaded)) return;
    m.filePreview = { key: reqKey, loading: true, loaded: false, error: '', lines: [] };
    draw();
    try {
      const res = await api(`/app/api/artifact-text?path=${encodeURIComponent(d.vmAbsPath)}`);
      if (state.modal !== m || m.filePreview?.key !== reqKey) return;
      const raw = String(res?.content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const lines = raw ? raw.split('\n') : [];
      m.filePreview = { key: reqKey, loading: false, loaded: true, error: '', lines: lines.slice(0, 800), truncated: lines.length > 800 };
      draw();
    } catch (err) {
      if (state.modal !== m || m.filePreview?.key !== reqKey) return;
      m.filePreview = { key: reqKey, loading: false, loaded: true, error: err?.message || 'не удалось прочитать файл', lines: [] };
      draw();
    }
  };

  const makeStatRuns = (d) => {
    const runs = [];
    if (d.status === 'deleted') {
      runs.push({ text: 'удалён', color: PALETTE.negative, bold: true });
      if (d.removed > 0) runs.push({ text: ` -${d.removed}`, color: PALETTE.negative });
      return runs;
    }
    if (d.status === 'created') {
      runs.push({ text: 'создан', color: PALETTE.green });
      if (d.added > 0) runs.push({ text: ` +${d.added}`, color: PALETTE.green });
      return runs;
    }
    if (d.added > 0) runs.push({ text: `+${d.added}`, color: PALETTE.green });
    if (d.removed > 0) {
      if (runs.length) runs.push({ text: ' ', color: PALETTE.dim });
      runs.push({ text: `-${d.removed}`, color: PALETTE.negative });
    }
    if (!runs.length) runs.push({ text: 'изменён', color: PALETTE.muted });
    return runs;
  };

  const statPlainText = (d) => makeStatRuns(d).map((r) => r.text).join('');

  // --- PREVIEW VIEW (inside the same modal) ---
  if (selIdx >= 0) {
    const d = diffs[selIdx];
    const viewMode = m.viewMode === 'file' ? 'file' : 'diff';
    const canFullFile = Boolean(d.vmAbsPath && d.status !== 'deleted');
    const titleStr = fitText(d.name || d.displayPath || 'изменение', Math.max(12, w - 12), true);
    const items = [
      { id: 'df-box', type: 'box', x: 0, y: 0, width: w, height: h, title: titleStr, color: PALETTE.positive, dividers: [2, 4] },
      modalCloseBtn('df-close', w),
    ];

    // Row 1: back button + diff/file switcher + location jump
    let tx = 2;
    const backTxt = '[← к списку]';
    items.push({
      id: 'df-back',
      type: 'button',
      x: tx,
      y: 1,
      text: backTxt,
      color: PALETTE.muted,
      onActivate: () => {
        m.selectedIdx = -1;
        m.viewMode = 'diff';
        m.filePreview = null;
        draw();
      },
    });
    tx += textWidth(backTxt) + 2;

    if (canFullFile) {
      const diffTabTxt = viewMode === 'diff' ? '[● дифф]' : '[дифф]';
      const fileTabTxt = viewMode === 'file' ? '[● файл]' : '[файл]';
      items.push(
        {
          id: 'df-tab-diff',
          type: 'button',
          x: tx,
          y: 1,
          text: diffTabTxt,
          color: viewMode === 'diff' ? PALETTE.positive : PALETTE.muted,
          onActivate: () => {
            m.viewMode = 'diff';
            draw();
          },
        },
        {
          id: 'df-tab-file',
          type: 'button',
          x: tx + textWidth(diffTabTxt) + 1,
          y: 1,
          text: fileTabTxt,
          color: viewMode === 'file' ? PALETTE.positive : PALETTE.muted,
          onActivate: () => {
            m.viewMode = 'file';
            draw();
            loadFullFilePreview(d);
          },
        }
      );
      tx += textWidth(diffTabTxt) + 1 + textWidth(fileTabTxt) + 2;
    }

    const locTxt = d.storageRel ? '[в обзор сред]' : d.explorerPath ? '[найти в проводнике]' : '';
    if (locTxt) {
      const locW = textWidth(locTxt);
      const locX = Math.max(tx, w - 2 - locW);
      if (locX + locW <= w - 2) {
        items.push({
          id: 'df-loc',
          type: 'button',
          x: locX,
          y: 1,
          text: locTxt,
          color: PALETTE.positive,
          onActivate: () => jumpToLocation(d),
        });
      }
    }

    // Row 3: full file path (marquee) + colored +N -M / status
    const statRuns = makeStatRuns(d);
    const statW = textWidth(statPlainText(d));
    const pathW = Math.max(10, innerW - statW - 2);
    items.push(
      {
        id: 'df-path',
        type: 'text',
        x: 2,
        y: 3,
        width: pathW,
        text: d.displayPath || d.path || d.name || '',
        color: PALETTE.foreground,
      },
      {
        id: 'df-stat',
        type: 'rich',
        x: Math.max(2 + pathW + 1, w - 2 - statW),
        y: 3,
        width: statW,
        runs: statRuns,
      }
    );

    const scrollY = 5;
    const scrollH = Math.max(4, h - 6);
    const scrollW = w - 2;
    const lineW = Math.max(12, scrollW - 3);
    const scrollItems = [];
    let sy = 0;

    if (viewMode === 'file' && canFullFile) {
      const fp = m.filePreview;
      if (!fp || fp.loading) {
        scrollItems.push({ id: 'dff-load', type: 'text', x: 1, y: 0, width: lineW, text: 'загрузка файла…', color: PALETTE.muted });
        sy = 2;
      } else if (fp.error) {
        scrollItems.push({ id: 'dff-err', type: 'text', x: 1, y: 0, width: lineW, text: fp.error, color: PALETTE.negative });
        sy = 2;
      } else if (!fp.lines.length) {
        scrollItems.push({ id: 'dff-empty', type: 'text', x: 1, y: 0, width: lineW, text: 'файл пуст', color: PALETTE.dim });
        sy = 2;
      } else {
        const numW = String(fp.lines.length).length;
        fp.lines.forEach((ln, li) => {
          const prefix = String(li + 1).padStart(numW, ' ') + ' │ ';
          scrollItems.push({
            id: `dff-l-${li}`,
            type: 'text',
            x: 1,
            y: sy++,
            width: lineW,
            text: prefix + ln,
            color: PALETTE.foreground,
          });
        });
        if (fp.truncated) {
          scrollItems.push({ id: 'dff-trunc', type: 'text', x: 1, y: sy++, width: lineW, text: '… показаны первые 800 строк', color: PALETTE.dim });
        }
      }
    } else {
      const dLines = Array.isArray(d.lines) ? d.lines : [];
      if (!dLines.length) {
        const emptyTxt = d.status === 'deleted' ? 'файл был удалён.' : 'нет построчного диффа для этого файла.';
        scrollItems.push({ id: 'dfd-empty', type: 'text', x: 1, y: 0, width: lineW, text: emptyTxt, color: PALETTE.dim });
        sy = 2;
      } else {
        dLines.forEach((ln, li) => {
          const kind = ln.kind || 'ctx';
          const prefix = kind === 'add' ? '+ ' : kind === 'del' ? '- ' : kind === 'hunk' ? '' : '  ';
          const col =
            kind === 'add'
              ? PALETTE.green
              : kind === 'del'
                ? PALETTE.negative
                : kind === 'hunk'
                  ? PALETTE.amber
                  : PALETTE.muted;
          scrollItems.push({
            id: `dfd-l-${li}`,
            type: 'text',
            x: 1,
            y: sy++,
            width: lineW,
            text: prefix + String(ln.text ?? ''),
            color: col,
            ...(kind === 'hunk' ? { bg: PALETTE.codeBg } : {}),
          });
        });
        if (d.truncated) {
          scrollItems.push({ id: 'dfd-trunc', type: 'text', x: 1, y: sy++, width: lineW, text: '… показана часть изменений', color: PALETTE.dim });
        }
      }
    }

    items.push({
      id: 'df-preview-scroll',
      type: 'scroll',
      x: 1,
      y: scrollY,
      width: scrollW,
      height: scrollH,
      label: 'предпросмотр изменений',
      contentRows: Math.max(scrollH, sy + 1),
      items: scrollItems,
    });

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: d.name || 'предпросмотр изменений',
      onDismiss: () => {
        state.modal = null;
        draw();
      },
      items,
    };
  }

  // --- LIST VIEW ---
  let totalAdded = 0;
  let totalRemoved = 0;
  let createdCnt = 0;
  let deletedCnt = 0;
  for (const d of diffs) {
    totalAdded += Number(d.added || 0);
    totalRemoved += Number(d.removed || 0);
    if (d.status === 'created') createdCnt++;
    if (d.status === 'deleted') deletedCnt++;
  }

  const summaryRuns = [
    { text: `файлов: ${diffs.length}`, color: PALETTE.muted },
  ];
  if (totalAdded > 0) summaryRuns.push({ text: `  +${totalAdded}`, color: PALETTE.green });
  if (totalRemoved > 0) summaryRuns.push({ text: `  -${totalRemoved}`, color: PALETTE.negative });
  if (createdCnt > 0) summaryRuns.push({ text: `  · создано: ${createdCnt}`, color: PALETTE.dim });
  if (deletedCnt > 0) summaryRuns.push({ text: `  · удалено: ${deletedCnt}`, color: PALETTE.dim });

  const items = [
    {
      id: 'dfl-box',
      type: 'box',
      x: 0,
      y: 0,
      width: w,
      height: h,
      title: `изменения: ${diffs.length}`,
      color: PALETTE.positive,
      dividers: [2],
    },
    modalCloseBtn('dfl-close', w),
    {
      id: 'dfl-summary',
      type: 'rich',
      x: 2,
      y: 1,
      width: innerW,
      runs: summaryRuns,
    },
  ];

  const scrollY = 3;
  const scrollH = Math.max(4, h - 4);
  const scrollW = w - 2;
  const listInnerW = Math.max(16, scrollW - 2);
  const scrollItems = [];
  let ry = 0;

  diffs.forEach((d, idx) => {
    const statRuns = makeStatRuns(d);
    const statW = textWidth(statPlainText(d));
    const prevBtnTxt = '[просмотр]';
    const prevBtnW = textWidth(prevBtnTxt);
    const locBtnTxt = d.storageRel ? '[в обзор сред]' : d.explorerPath ? '[в проводнике]' : '';
    const locBtnW = locBtnTxt ? textWidth(locBtnTxt) : 0;
    const rightBtnsW = prevBtnW + (locBtnW ? 1 + locBtnW : 0);
    const wideSingleRow = listInnerW >= 62;

    if (wideSingleRow) {
      const locX = locBtnW ? listInnerW - locBtnW - 1 : listInnerW - 1;
      const prevX = locBtnW ? locX - 1 - prevBtnW : listInnerW - prevBtnW - 1;
      const statX = Math.max(12, prevX - 2 - statW);
      const nameW = Math.max(8, statX - 3);
      const icon = d.status === 'deleted' ? '✕ ' : d.status === 'created' ? '+ ' : '✎ ';
      scrollItems.push(
        {
          id: `dfl-name-${idx}`,
          type: 'button',
          x: 1,
          y: ry,
          width: nameW,
          fullHitWidth: true,
          text: icon + (d.displayPath || d.name || d.path),
          color: PALETTE.foreground,
          onActivate: () => {
            m.selectedIdx = idx;
            m.viewMode = 'diff';
            m.filePreview = null;
            draw();
          },
        },
        {
          id: `dfl-stat-${idx}`,
          type: 'rich',
          x: statX,
          y: ry,
          width: statW,
          runs: statRuns,
        },
        {
          id: `dfl-prev-${idx}`,
          type: 'button',
          x: prevX,
          y: ry,
          text: prevBtnTxt,
          color: PALETTE.positive,
          onActivate: () => {
            m.selectedIdx = idx;
            m.viewMode = 'diff';
            m.filePreview = null;
            draw();
          },
        }
      );
      if (locBtnTxt) {
        scrollItems.push({
          id: `dfl-loc-${idx}`,
          type: 'button',
          x: locX,
          y: ry,
          text: locBtnTxt,
          color: PALETTE.muted,
          onActivate: () => jumpToLocation(d),
        });
      }
      ry += 2;
    } else {
      // Compact 2-row card for narrow/mobile screens
      const nameW = Math.max(10, listInnerW - statW - 3);
      const icon = d.status === 'deleted' ? '✕ ' : d.status === 'created' ? '+ ' : '✎ ';
      scrollItems.push(
        {
          id: `dfl-name-${idx}`,
          type: 'button',
          x: 1,
          y: ry,
          width: nameW,
          fullHitWidth: true,
          text: icon + (d.displayPath || d.name || d.path),
          color: PALETTE.foreground,
          onActivate: () => {
            m.selectedIdx = idx;
            m.viewMode = 'diff';
            m.filePreview = null;
            draw();
          },
        },
        {
          id: `dfl-stat-${idx}`,
          type: 'rich',
          x: Math.max(1 + nameW + 1, listInnerW - statW - 1),
          y: ry,
          width: statW,
          runs: statRuns,
        },
        {
          id: `dfl-prev-${idx}`,
          type: 'button',
          x: 3,
          y: ry + 1,
          text: prevBtnTxt,
          color: PALETTE.positive,
          onActivate: () => {
            m.selectedIdx = idx;
            m.viewMode = 'diff';
            m.filePreview = null;
            draw();
          },
        }
      );
      if (locBtnTxt && 3 + prevBtnW + 1 + locBtnW <= listInnerW) {
        scrollItems.push({
          id: `dfl-loc-${idx}`,
          type: 'button',
          x: 3 + prevBtnW + 1,
          y: ry + 1,
          text: locBtnTxt,
          color: PALETTE.muted,
          onActivate: () => jumpToLocation(d),
        });
      }
      ry += 3;
    }
  });

  items.push({
    id: 'dfl-scroll',
    type: 'scroll',
    x: 1,
    y: scrollY,
    width: scrollW,
    height: scrollH,
    label: 'список изменённых файлов',
    contentRows: Math.max(scrollH, ry + 1),
    items: scrollItems,
  });

  return {
    id: 'modal-overlay',
    type: 'overlay',
    x,
    y,
    width: w,
    height: h,
    label: `изменения: ${diffs.length}`,
    onDismiss: () => {
      state.modal = null;
      draw();
    },
    items,
  };
}

export function buildExecsModal(ctx, m, modalCloseBtn) {
  const { state, draw, showNotice } = ctx;
  if (m.kind !== 'message-execs' || !Array.isArray(m.execs)) return null;

  const execs = m.execs;
  const selIdx = typeof m.selectedIdx === 'number' && m.selectedIdx >= 0 && m.selectedIdx < execs.length ? m.selectedIdx : -1;
  const w = Math.max(44, Math.min(state.cols - 4, 96));
  const h = Math.max(14, Math.min(state.rows - 4, 34));
  const x = Math.floor((state.cols - w) / 2);
  const y = Math.floor((state.rows - h) / 2);
  const innerW = w - 4;

  const copyText = (txt, notice) => {
    const val = String(txt || '');
    if (!val) return;
    if (navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(val).catch(() => {});
    }
    showNotice(notice);
  };

  const statusBadge = (ex) => {
    if (typeof ex.exitCode === 'number') {
      return ex.exitCode === 0
        ? { text: 'ok', color: PALETTE.green }
        : { text: `код ${ex.exitCode}`, color: PALETTE.negative };
    }
    if (ex.status === 'failed') return { text: 'ошибка', color: PALETTE.negative };
    if (ex.status === 'running') return { text: 'выполняется', color: PALETTE.amber };
    return { text: 'готово', color: PALETTE.muted };
  };

  // --- DETAIL VIEW ---
  if (selIdx >= 0) {
    const ex = execs[selIdx];
    const badge = statusBadge(ex);
    const tgt = ex.target === 'pc' ? 'pc' : 'vm';
    const fullOut = [ex.stdout, ex.stderr, ex.output].filter((s) => typeof s === 'string' && s.trim()).join('\n');
    const items = [
      { id: 'ex-box', type: 'box', x: 0, y: 0, width: w, height: h, title: `команда ${selIdx + 1}/${execs.length}`, color: PALETTE.positive, dividers: [2, 4] },
      modalCloseBtn('ex-close', w),
    ];

    let tx = 2;
    if (execs.length > 1) {
      const backTxt = '[← к списку]';
      items.push({
        id: 'ex-back',
        type: 'button',
        x: tx,
        y: 1,
        text: backTxt,
        color: PALETTE.muted,
        onActivate: () => {
          m.selectedIdx = -1;
          draw();
        },
      });
      tx += textWidth(backTxt) + 2;
    }
    const copyCmdTxt = '[копировать команду]';
    items.push({
      id: 'ex-cp-cmd',
      type: 'button',
      x: tx,
      y: 1,
      text: copyCmdTxt,
      color: PALETTE.positive,
      onActivate: () => copyText(ex.cmd, 'команда скопирована'),
    });
    tx += textWidth(copyCmdTxt) + 1;
    if (fullOut) {
      const copyOutTxt = '[копировать вывод]';
      if (tx + textWidth(copyOutTxt) <= w - 2) {
        items.push({
          id: 'ex-cp-out',
          type: 'button',
          x: tx,
          y: 1,
          text: copyOutTxt,
          color: PALETTE.muted,
          onActivate: () => copyText(fullOut, 'вывод скопирован'),
        });
      }
    }

    const metaParts = [tgt, badge.text];
    if (ex.cwd) metaParts.push(ex.cwd);
    items.push({
      id: 'ex-meta',
      type: 'rich',
      x: 2,
      y: 3,
      width: innerW,
      runs: [
        { text: `${tgt} · `, color: PALETTE.muted },
        { text: badge.text, color: badge.color, bold: badge.color === PALETTE.negative },
        ...(ex.cwd ? [{ text: ` · ${fitText(ex.cwd, Math.max(8, innerW - textWidth(tgt) - textWidth(badge.text) - 8), true)}`, color: PALETTE.dim }] : []),
      ],
    });

    const scrollY = 5;
    const scrollH = Math.max(4, h - scrollY - 1);
    const scrollW = w - 2;
    const viewW = Math.max(12, scrollW - 3);
    const scrollItems = [];
    let ry = 0;

    // Command block
    const cmdRawLines = String(ex.cmd || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
    cmdRawLines.forEach((cl, ci) => {
      const pref = ci === 0 ? '$ ' : '  ';
      const wrapped = wrapWords(pref + cl, viewW);
      wrapped.forEach((wl, wi) => {
        scrollItems.push({
          id: `ex-cmd-${ci}-${wi}`,
          type: 'text',
          x: 1,
          y: ry++,
          width: viewW,
          ellipsis: false,
          marquee: false,
          text: wl,
          color: PALETTE.positive,
          bg: PALETTE.codeBg,
        });
      });
    });
    ry++;

    const appendOutputSection = (label, rawText, color, prefixId) => {
      const clean = String(rawText || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trimEnd();
      if (!clean) return false;
      if (label) {
        scrollItems.push({ id: `${prefixId}-h`, type: 'text', x: 1, y: ry++, width: viewW, text: label, color: PALETTE.dim });
      }
      const lines = clean.split('\n').slice(0, 400);
      lines.forEach((ln, li) => {
        const wrapped = wrapWords(ln || ' ', viewW);
        wrapped.forEach((wl, wi) => {
          scrollItems.push({
            id: `${prefixId}-${li}-${wi}`,
            type: 'text',
            x: 1,
            y: ry++,
            width: viewW,
            ellipsis: false,
            marquee: false,
            text: wl,
            color,
          });
        });
      });
      ry++;
      return true;
    };

    const hadStdout = appendOutputSection(ex.stderr ? 'stdout:' : '', ex.stdout, PALETTE.foreground, 'ex-out');
    const hadStderr = appendOutputSection(ex.stdout ? 'stderr:' : '', ex.stderr, PALETTE.negative, 'ex-err');
    const hadRaw = !hadStdout && !hadStderr ? appendOutputSection('', ex.output, PALETTE.foreground, 'ex-raw') : false;
    if (!hadStdout && !hadStderr && !hadRaw) {
      scrollItems.push({ id: 'ex-empty', type: 'text', x: 1, y: ry++, width: viewW, text: '(нет вывода)', color: PALETTE.dim });
    }

    items.push({
      id: 'ex-scroll',
      type: 'scroll',
      x: 1,
      y: scrollY,
      width: scrollW,
      height: scrollH,
      label: 'вывод команды',
      contentRows: Math.max(scrollH, ry + 1),
      items: scrollItems,
    });

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'вывод команды',
      onDismiss: () => {
        state.modal = null;
        draw();
      },
      items,
    };
  }

  // --- LIST VIEW ---
  const items = [
    { id: 'exl-box', type: 'box', x: 0, y: 0, width: w, height: h, title: `команды: ${execs.length}`, color: PALETTE.positive, dividers: [2] },
    modalCloseBtn('exl-close', w),
    { id: 'exl-hint', type: 'text', x: 2, y: 1, width: innerW, text: 'выбери команду, чтобы посмотреть полный вывод', color: PALETTE.muted },
  ];

  const scrollY = 3;
  const scrollH = Math.max(4, h - scrollY - 1);
  const scrollW = w - 2;
  const listInnerW = Math.max(12, scrollW - 3);
  const scrollItems = [];
  let ry = 0;

  execs.forEach((ex, idx) => {
    const badge = statusBadge(ex);
    const tgt = ex.target === 'pc' ? 'pc' : 'vm';
    const firstLine = String(ex.cmd || '').split(/\r?\n/)[0].trim();
    const prefix = `${tgt} · ${badge.text}`;
    const cmdBudget = Math.max(10, listInnerW - textWidth(prefix) - 6);
    const cmdDisp = `$ ${fitText(firstLine, cmdBudget, true)}`;
    scrollItems.push(
      {
        id: `exl-btn-${idx}`,
        type: 'button',
        x: 1,
        y: ry,
        width: listInnerW,
        fullHitWidth: true,
        marquee: true,
        marqueeWidth: Math.max(10, listInnerW - textWidth(prefix) - 3),
        text: cmdDisp,
        color: PALETTE.positive,
        onActivate: () => {
          m.selectedIdx = idx;
          draw();
        },
      },
      {
        id: `exl-st-${idx}`,
        type: 'rich',
        x: Math.max(2, listInnerW - textWidth(prefix)),
        y: ry,
        width: textWidth(prefix) + 1,
        runs: [
          { text: `${tgt} · `, color: PALETTE.dim },
          { text: badge.text, color: badge.color },
        ],
      }
    );
    const outPreview = String(ex.stdout || ex.stderr || ex.output || '').trim().split(/\r?\n/)[0]?.trim() || '';
    if (outPreview) {
      scrollItems.push({
        id: `exl-out-${idx}`,
        type: 'text',
        x: 3,
        y: ry + 1,
        width: Math.max(8, listInnerW - 3),
        text: fitText(outPreview, Math.max(8, listInnerW - 3), true),
        color: PALETTE.dim,
      });
      ry += 3;
    } else {
      ry += 2;
    }
  });

  items.push({
    id: 'exl-scroll',
    type: 'scroll',
    x: 1,
    y: scrollY,
    width: scrollW,
    height: scrollH,
    label: 'список команд',
    contentRows: Math.max(scrollH, ry + 1),
    items: scrollItems,
  });

  return {
    id: 'modal-overlay',
    type: 'overlay',
    x,
    y,
    width: w,
    height: h,
    label: `команды: ${execs.length}`,
    onDismiss: () => {
      state.modal = null;
      draw();
    },
    items,
  };
}
