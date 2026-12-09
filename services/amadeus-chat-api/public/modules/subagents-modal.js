import { fitText, textWidth, wrapWords } from '/app/framemono/index.js';
import { PALETTE } from './constants.js';
import { formatElapsedCompact, formatShortTime } from './formatters.js';

function formatSubagentStatus(status) {
  if (status === 'running') return { icon: '●', label: 'работает', color: PALETTE.positive };
  if (status === 'done') return { icon: '✓', label: 'готов', color: PALETTE.muted };
  if (status === 'errored') return { icon: '×', label: 'ошибка', color: PALETTE.negative };
  return { icon: '○', label: 'остановлен', color: PALETTE.dim };
}

function formatSubagentTime(item) {
  const started = Number(item?.startedAt || 0);
  if (!started) return '';
  if (item?.status === 'running') {
    return formatElapsedCompact(started, 0);
  }
  const ended = Number(item?.endedAt || item?.updatedAt || 0);
  if (ended > started) {
    const sec = Math.max(1, Math.round((ended - started) / 1000));
    if (sec < 60) return `${sec}с`;
    const mins = Math.floor(sec / 60);
    const rem = sec % 60;
    return mins < 60 ? `${mins}м ${rem}с` : `${Math.floor(mins / 60)}ч ${mins % 60}м`;
  }
  return formatShortTime(started);
}

export function buildSubagentsModal(ctx, m, modalCloseBtn) {
  const { state, draw } = ctx;
  if (m.kind !== 'subagents') return null;

  const entry = state.subagentsBySession?.[m.sessionKey] || null;
  const list = Array.isArray(entry?.items) ? entry.items : [];
  const activeCount = entry ? Number(entry.active || 0) : list.filter((x) => x.status === 'running').length;
  const totalCount = entry ? Math.max(Number(entry.total || 0), list.length) : list.length;

  const w = Math.max(44, Math.min(state.cols - 4, 88));
  const h = Math.max(12, Math.min(state.rows - 4, 30));
  const x = Math.floor((state.cols - w) / 2);
  const y = Math.floor((state.rows - h) / 2);
  const innerW = w - 4;
  const footerDivY = h - 3;

  const items = [
    {
      id: 'sub-box',
      type: 'box',
      x: 0,
      y: 0,
      width: w,
      height: h,
      title: 'субагенты',
      color: PALETTE.positive,
      dividers: [2, footerDivY],
    },
    modalCloseBtn('sub-close', w),
  ];

  // Row 1: summary + dialog title
  const summaryRuns = [
    { text: 'активно: ', color: PALETTE.muted },
    { text: String(activeCount), color: activeCount > 0 ? PALETTE.positive : PALETTE.muted },
    { text: ` · всего: ${totalCount}`, color: PALETTE.muted },
  ];
  const sumW = summaryRuns.reduce((acc, r) => acc + textWidth(r.text), 0);
  if (m.sessionTitle && innerW - sumW > 8) {
    const titleFit = fitText(String(m.sessionTitle).toLowerCase(), innerW - sumW - 3, true);
    summaryRuns.push({ text: ` · ${titleFit}`, color: PALETTE.dim });
  }
  items.push({
    id: 'sub-summary',
    type: 'rich',
    x: 2,
    y: 1,
    width: innerW,
    runs: summaryRuns,
  });

  // Scrollable content area
  const scrollY = 3;
  const scrollH = Math.max(3, footerDivY - scrollY);
  const scrollW = Math.max(10, w - 2);
  const rowW = Math.max(10, scrollW - 3);
  const sItems = [];
  let ry = 0;

  if (m.loading && !list.length) {
    sItems.push({
      id: 'sub-loading',
      type: 'text',
      x: 1,
      y: ry++,
      width: rowW,
      text: 'загрузка…',
      color: PALETTE.muted,
    });
  } else if (m.error && !list.length) {
    sItems.push({
      id: 'sub-err',
      type: 'text',
      x: 1,
      y: ry++,
      width: rowW,
      text: fitText(String(m.error).toLowerCase(), rowW, true),
      color: PALETTE.negative,
    });
  } else if (!list.length) {
    sItems.push({
      id: 'sub-empty',
      type: 'text',
      x: 1,
      y: ry++,
      width: rowW,
      text: 'в этом диалоге ещё не запускались субагенты',
      color: PALETTE.muted,
    });
  } else {
    let hasApproxAgyRunning = false;
    list.forEach((sub, idx) => {
      const st = formatSubagentStatus(sub.status);
      if (sub.engine === 'agy' && sub.status === 'running' && !sub.statusExact) {
        hasApproxAgyRunning = true;
      }
      const timeStr = formatSubagentTime(sub);
      const timeW = timeStr ? textWidth(timeStr) + 2 : 0;

      const roleRaw = String(sub.role || sub.typeName || sub.externalId || sub.id || 'субагент').trim();
      const typeRaw = String(sub.typeName || '').trim();
      const modelRaw = String(sub.model || '').trim();
      const showType = typeRaw && typeRaw.toLowerCase() !== roleRaw.toLowerCase();

      const statusPrefix = `${st.icon} ${st.label}`;
      const prefixW = textWidth(statusPrefix) + 2;
      const availMeta = Math.max(8, rowW - prefixW - timeW);

      const metaParts = [roleRaw];
      if (showType) metaParts.push(typeRaw);
      if (modelRaw) metaParts.push(modelRaw);
      const metaText = fitText(metaParts.join(' · '), availMeta, true);

      const lineRuns = [
        { text: statusPrefix, color: st.color },
        { text: '  ', color: PALETTE.dim },
        { text: metaText, color: sub.status === 'running' ? PALETTE.foreground : PALETTE.muted },
      ];
      const usedW = prefixW + textWidth(metaText);
      if (timeStr && rowW > usedW + textWidth(timeStr) + 1) {
        lineRuns.push({
          text: ' '.repeat(Math.max(1, rowW - usedW - textWidth(timeStr))) + timeStr,
          color: sub.status === 'running' ? PALETTE.positive : PALETTE.dim,
        });
      }

      sItems.push({
        id: `sub-row-${idx}`,
        type: 'rich',
        x: 1,
        y: ry++,
        width: rowW,
        runs: lineRuns,
      });

      const detailRaw = String(sub.lastMessage || sub.taskPreview || '').replace(/\s+/g, ' ').trim();
      if (detailRaw) {
        const wrapped = wrapWords(detailRaw, Math.max(12, rowW - 3)).slice(0, 2);
        wrapped.forEach((ln, li) => {
          sItems.push({
            id: `sub-det-${idx}-${li}`,
            type: 'text',
            x: 3,
            y: ry++,
            width: Math.max(10, rowW - 2),
            text: ln,
            color: PALETTE.dim,
          });
        });
      }

      if (idx < list.length - 1) ry++;
    });

    if (hasApproxAgyRunning) {
      ry++;
      const noteLines = wrapWords('agy acp обновляет статус завершения воркеров по концу хода', rowW);
      noteLines.forEach((ln, ni) => {
        sItems.push({
          id: `sub-agy-note-${ni}`,
          type: 'text',
          x: 1,
          y: ry++,
          width: rowW,
          text: ln,
          color: PALETTE.dim,
        });
      });
    }
  }

  items.push({
    id: 'sub-scroll',
    type: 'scroll',
    x: 1,
    y: scrollY,
    width: scrollW,
    height: scrollH,
    label: 'список субагентов',
    contentRows: Math.max(1, ry),
    items: sItems,
  });

  // Footer row
  const closeTxt = '[закрыть]';
  items.push({
    id: 'sub-footer-close',
    type: 'button',
    x: Math.max(2, w - 2 - textWidth(closeTxt)),
    y: h - 2,
    text: closeTxt,
    label: 'закрыть список субагентов',
    onActivate: () => {
      state.modal = null;
      draw();
    },
  });

  return {
    id: 'modal-subagents',
    x,
    y,
    width: w,
    height: h,
    bg: PALETTE.overlayBg,
    items,
  };
}
