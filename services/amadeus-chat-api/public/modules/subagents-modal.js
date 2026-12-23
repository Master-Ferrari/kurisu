import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';
import { formatDateTimeFull, formatElapsedCompact, formatShortTime } from './formatters.js';

function formatSubagentStatus(status) {
  if (status === 'running') return { icon: '●', label: 'работает', color: PALETTE.amber };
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

function subagentDisplayName(sub) {
  return String(sub?.role || sub?.typeName || sub?.externalId || sub?.id || 'субагент').trim();
}

export function formatSubagentsBarRuns({
  engine = 'codex',
  active = 0,
  total = 0,
  availWidth = 80,
  listWidth = 0,
} = {}) {
  const activeCnt = Math.max(0, Number(active || 0));
  const totalCnt = Math.max(activeCnt, Number(total || 0));
  const inactiveCnt = Math.max(0, totalCnt - activeCnt);
  const engineName = engine === 'agy' ? 'antigravity' : engine === 'claude' ? 'claude' : 'codex';
  const activeColor = activeCnt > 0 ? PALETTE.amber : PALETTE.muted;
  const budget = Math.max(1, Number(availWidth || 0) - Number(listWidth || 0) - 1);

  const variants = [
    [
      { text: `нативные субагенты ${engineName}`, color: PALETTE.muted },
      { text: ' | ', color: PALETTE.dim },
      { text: 'активны:', color: PALETTE.muted },
      { text: String(activeCnt), color: activeColor },
      { text: ' · ', color: PALETTE.dim },
      { text: `неактивны:${inactiveCnt}`, color: PALETTE.muted },
    ],
    [
      { text: `субагенты ${engineName}`, color: PALETTE.muted },
      { text: ' | ', color: PALETTE.dim },
      { text: 'активны:', color: PALETTE.muted },
      { text: String(activeCnt), color: activeColor },
      { text: ' · ', color: PALETTE.dim },
      { text: `неактивны:${inactiveCnt}`, color: PALETTE.muted },
    ],
    [
      { text: 'субагенты', color: PALETTE.muted },
      { text: ' | ', color: PALETTE.dim },
      { text: 'активны:', color: PALETTE.muted },
      { text: String(activeCnt), color: activeColor },
      { text: ' · ', color: PALETTE.dim },
      { text: `неактивны:${inactiveCnt}`, color: PALETTE.muted },
    ],
    [
      { text: 'суб', color: PALETTE.muted },
      { text: ' | ', color: PALETTE.dim },
      { text: 'акт:', color: PALETTE.muted },
      { text: String(activeCnt), color: activeColor },
      { text: ' · ', color: PALETTE.dim },
      { text: `неакт:${inactiveCnt}`, color: PALETTE.muted },
    ],
    [
      { text: 'суб ', color: PALETTE.muted },
      { text: String(activeCnt), color: activeColor },
      { text: '·', color: PALETTE.dim },
      { text: String(inactiveCnt), color: PALETTE.muted },
    ],
  ];

  for (const runs of variants) {
    const width = runs.reduce((acc, r) => acc + textWidth(r.text), 0);
    if (width <= budget) return runs;
  }
  return variants[variants.length - 1];
}

export function buildSubagentsModal(ctx, m, modalCloseBtn) {
  const { state, draw, showNotice } = ctx;
  if (!m || m.kind !== 'subagents') return null;

  const entry = state.subagentsBySession?.[m.sessionKey] || null;
  const list = Array.isArray(entry?.items) ? entry.items : [];
  const activeCount = entry
    ? Number(entry.active || 0)
    : list.filter((x) => x.status === 'running').length;
  const totalCount = entry
    ? Math.max(Number(entry.total || 0), list.length)
    : list.length;

  const w = Math.max(44, Math.min(state.cols - 4, 92));
  const h = Math.max(14, Math.min(state.rows - 4, 32));
  const x = Math.floor((state.cols - w) / 2);
  const y = Math.floor((state.rows - h) / 2);
  const innerW = w - 6;

  const dismiss = () => {
    state.modal = null;
    draw();
  };

  const copyText = (txt, notice) => {
    const val = String(txt || '').trim();
    if (!val) return;
    if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
      navigator.clipboard.writeText(val).catch(() => {});
    }
    showNotice?.(notice);
  };

  const selected = m.selectedId ? list.find((it) => it.id === m.selectedId) || null : null;

  // --- DETAIL VIEW ---
  if (selected) {
    const st = formatSubagentStatus(selected.status);
    const name = subagentDisplayName(selected);
    const typeRaw = String(selected.typeName || '').trim();
    const showType = typeRaw && typeRaw.toLowerCase() !== name.toLowerCase();
    const modelRaw = String(selected.model || '').trim();
    const timeStr = formatSubagentTime(selected);
    const idStr = String(selected.externalId || selected.id || '').trim();
    const titleStr = fitText(name.toLowerCase(), Math.max(12, w - 12), true);

    const items = [
      {
        id: 'sub-det-box',
        type: 'box',
        x: 0,
        y: 0,
        width: w,
        height: h,
        title: titleStr,
        color: PALETTE.muted,
        dividers: [2, 4],
      },
      modalCloseBtn('sub-det-close', w),
    ];

    // Row 1: actions
    let tx = 3;
    const backTxt = '[← к списку]';
    items.push({
      id: 'sub-det-back',
      type: 'button',
      x: tx,
      y: 1,
      text: backTxt,
      label: 'вернуться к списку субагентов',
      onActivate: () => {
        m.selectedId = null;
        draw();
      },
    });
    tx += textWidth(backTxt) + 2;

    if (idStr) {
      const cpIdTxt = '[копировать id]';
      if (tx + textWidth(cpIdTxt) <= w - 3) {
        items.push({
          id: 'sub-det-cp-id',
          type: 'button',
          x: tx,
          y: 1,
          text: cpIdTxt,
          label: 'скопировать идентификатор субагента',
          onActivate: () => copyText(idStr, 'id субагента скопирован'),
        });
        tx += textWidth(cpIdTxt) + 1;
      }
    }

    const bodyToCopy = String(selected.lastMessage || selected.taskPreview || '').trim();
    if (bodyToCopy) {
      const cpTxt = selected.lastMessage ? '[копировать ответ]' : '[копировать задачу]';
      if (tx + textWidth(cpTxt) <= w - 3) {
        items.push({
          id: 'sub-det-cp-body',
          type: 'button',
          x: tx,
          y: 1,
          text: cpTxt,
          label: 'скопировать текст субагента',
          onActivate: () => copyText(bodyToCopy, 'текст скопирован'),
        });
      }
    }

    // Row 3: status + engine + model + elapsed
    const metaRuns = [
      { text: `${st.icon} ${st.label}`, color: st.color },
      { text: ` · ${selected.engine || 'codex'}`, color: PALETTE.muted },
    ];
    if (showType) metaRuns.push({ text: ` · ${typeRaw}`, color: PALETTE.dim });
    if (modelRaw) metaRuns.push({ text: ` · ${modelRaw}`, color: PALETTE.dim });
    if (timeStr) {
      metaRuns.push({
        text: ` · ${timeStr}`,
        color: selected.status === 'running' ? PALETTE.amber : PALETTE.dim,
      });
    }
    items.push({
      id: 'sub-det-meta',
      type: 'rich',
      x: 3,
      y: 3,
      width: innerW,
      runs: metaRuns,
    });

    // Scrollable details
    const scrollY = 5;
    const scrollH = Math.max(4, h - scrollY - 1);
    const scrollW = w - 2;
    const viewW = Math.max(12, scrollW - 4);
    const scrollItems = [];
    let ry = 0;

    const pushKv = (label, value, valColor = PALETTE.foreground) => {
      const cleanVal = String(value || '').trim();
      if (!cleanVal) return;
      const keyTxt = `${label}: `;
      const avail = Math.max(6, viewW - textWidth(keyTxt));
      scrollItems.push({
        id: `sub-kv-${ry}`,
        type: 'rich',
        x: 2,
        y: ry++,
        width: viewW,
        runs: [
          { text: keyTxt, color: PALETTE.dim },
          { text: fitText(cleanVal, avail, true), color: valColor },
        ],
      });
    };

    pushKv('имя', name, selected.status === 'running' ? PALETTE.amber : PALETTE.foreground);
    if (showType) pushKv('тип', typeRaw, PALETTE.muted);
    if (modelRaw) pushKv('модель', modelRaw, PALETTE.muted);
    if (idStr) pushKv('id', idStr, PALETTE.dim);
    if (selected.parentId) pushKv('родитель', selected.parentId, PALETTE.dim);
    if (selected.startedAt) pushKv('запущен', formatDateTimeFull(selected.startedAt), PALETTE.dim);
    if (selected.endedAt && selected.status !== 'running') {
      pushKv('завершён', formatDateTimeFull(selected.endedAt), PALETTE.dim);
    }

    const pushSection = (heading, text, color, prefix) => {
      const clean = String(text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').trim();
      if (!clean) return false;
      ry++;
      scrollItems.push({
        id: `${prefix}-hdr`,
        type: 'text',
        x: 2,
        y: ry++,
        width: viewW,
        text: heading,
        color: PALETTE.muted,
      });
      clean.split('\n').slice(0, 60).forEach((ln, li) => {
        const wrapped = wrapWords(ln || ' ', viewW);
        wrapped.forEach((wl, wi) => {
          scrollItems.push({
            id: `${prefix}-${li}-${wi}`,
            type: 'text',
            x: 2,
            y: ry++,
            width: viewW,
            ellipsis: false,
            marquee: false,
            text: wl,
            color,
          });
        });
      });
      return true;
    };

    const hasMsg = pushSection('последний ответ:', selected.lastMessage, PALETTE.foreground, 'sub-msg');
    const hasTask = pushSection('задача:', selected.taskPreview, PALETTE.foreground, 'sub-task');
    if (!hasMsg && !hasTask) {
      ry++;
      scrollItems.push({
        id: 'sub-no-detail',
        type: 'text',
        x: 2,
        y: ry++,
        width: viewW,
        text: 'подробности задачи не переданы движком',
        color: PALETTE.dim,
      });
    }

    if (selected.engine === 'agy' && selected.status === 'running' && !selected.statusExact) {
      ry++;
      wrapWords('agy acp обновляет статус завершения воркеров по концу хода', viewW).forEach((ln, ni) => {
        scrollItems.push({
          id: `sub-det-note-${ni}`,
          type: 'text',
          x: 2,
          y: ry++,
          width: viewW,
          text: ln,
          color: PALETTE.dim,
        });
      });
    }

    items.push({
      id: 'sub-det-scroll',
      type: 'scroll',
      x: 1,
      y: scrollY,
      width: scrollW,
      height: scrollH,
      label: 'подробности субагента',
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
      label: `субагент ${name}`,
      onDismiss: dismiss,
      items,
    };
  }

  // --- LIST VIEW ---
  const onlyActive = Boolean(m.onlyActive) && activeCount > 0;
  const visibleList = onlyActive ? list.filter((it) => it.status === 'running') : list;
  const showFilter = activeCount > 0 && activeCount < list.length;

  const items = [
    {
      id: 'sub-box',
      type: 'box',
      x: 0,
      y: 0,
      width: w,
      height: h,
      title: totalCount > 0 ? `субагенты: ${totalCount}` : 'субагенты',
      color: PALETTE.muted,
      dividers: [2],
    },
    modalCloseBtn('sub-close', w),
  ];

  // Row 1: summary + optional active-only filter button
  const filterTxt = onlyActive ? '[● только активные]' : '[только активные]';
  const filterW = showFilter ? textWidth(filterTxt) : 0;
  const sumBudget = showFilter && innerW >= filterW + 24 ? innerW - filterW - 2 : innerW;

  const summaryRuns = [
    { text: 'активно: ', color: PALETTE.muted },
    { text: String(activeCount), color: activeCount > 0 ? PALETTE.amber : PALETTE.muted },
    { text: ` · всего: ${totalCount}`, color: PALETTE.muted },
  ];
  const sumW = summaryRuns.reduce((acc, r) => acc + textWidth(r.text), 0);
  if (m.sessionTitle && sumBudget - sumW > 8) {
    const titleFit = fitText(String(m.sessionTitle).toLowerCase(), sumBudget - sumW - 3, true);
    summaryRuns.push({ text: ` · ${titleFit}`, color: PALETTE.dim });
  }
  items.push({
    id: 'sub-summary',
    type: 'rich',
    x: 3,
    y: 1,
    width: sumBudget,
    runs: summaryRuns,
  });

  if (showFilter && innerW >= filterW + 24) {
    items.push({
      id: 'sub-filter-active',
      type: 'button',
      x: w - 3 - filterW,
      y: 1,
      text: filterTxt,
      label: onlyActive ? 'показать всех субагентов' : 'показать только активных субагентов',
      onActivate: () => {
        m.onlyActive = !m.onlyActive;
        draw();
      },
    });
  }

  // Scrollable list area
  const scrollY = 3;
  const scrollH = Math.max(4, h - scrollY - 1);
  const scrollW = w - 2;
  const listInnerW = Math.max(12, scrollW - 4);
  const scrollItems = [];
  let ry = 0;

  if (m.loading && !list.length) {
    scrollItems.push({
      id: 'sub-loading',
      type: 'text',
      x: 2,
      y: ry++,
      width: listInnerW,
      text: 'загрузка…',
      color: PALETTE.muted,
    });
  } else if (m.error && !list.length) {
    scrollItems.push({
      id: 'sub-err',
      type: 'text',
      x: 2,
      y: ry++,
      width: listInnerW,
      text: fitText(String(m.error).toLowerCase(), listInnerW, true),
      color: PALETTE.negative,
    });
  } else if (!visibleList.length) {
    scrollItems.push({
      id: 'sub-empty',
      type: 'text',
      x: 2,
      y: ry++,
      width: listInnerW,
      text: onlyActive ? 'сейчас нет активных субагентов' : 'в этом диалоге ещё не запускались субагенты',
      color: PALETTE.muted,
    });
  } else {
    let hasApproxAgyRunning = false;
    visibleList.forEach((sub, idx) => {
      const st = formatSubagentStatus(sub.status);
      if (sub.engine === 'agy' && sub.status === 'running' && !sub.statusExact) {
        hasApproxAgyRunning = true;
      }

      const name = subagentDisplayName(sub);
      const typeRaw = String(sub.typeName || '').trim();
      const modelRaw = String(sub.model || '').trim();
      const showType = typeRaw && typeRaw.toLowerCase() !== name.toLowerCase();
      const timeStr = formatSubagentTime(sub);

      const rightText = timeStr ? `${st.label} · ${timeStr}` : st.label;
      const rightW = textWidth(rightText);
      const rightRuns = timeStr
        ? [
            { text: st.label, color: st.color },
            { text: ` · ${timeStr}`, color: sub.status === 'running' ? PALETTE.amber : PALETTE.dim },
          ]
        : [{ text: st.label, color: st.color }];

      const metaParts = [name];
      if (showType) metaParts.push(typeRaw);
      if (modelRaw) metaParts.push(modelRaw);
      const titleBudget = Math.max(8, listInnerW - rightW - 4);
      const btnText = `${st.icon} ${fitText(metaParts.join(' · '), titleBudget, true)}`;

      scrollItems.push(
        {
          id: `sub-btn-${idx}`,
          type: 'button',
          x: 2,
          y: ry,
          width: listInnerW,
          fullHitWidth: true,
          marquee: true,
          marqueeWidth: titleBudget + 2,
          text: btnText,
          color: sub.status === 'running' ? PALETTE.amber : PALETTE.muted,
          label: `субагент ${name}, ${st.label}`,
          onActivate: () => {
            m.selectedId = sub.id;
            draw();
          },
        },
        {
          id: `sub-st-${idx}`,
          type: 'rich',
          x: Math.max(3, listInnerW - rightW + 2),
          y: ry,
          width: rightW + 1,
          runs: rightRuns,
        }
      );

      const detailRaw = String(sub.lastMessage || sub.taskPreview || '').replace(/\s+/g, ' ').trim();
      if (detailRaw) {
        scrollItems.push({
          id: `sub-det-${idx}`,
          type: 'text',
          x: 4,
          y: ry + 1,
          width: Math.max(8, listInnerW - 3),
          text: fitText(detailRaw, Math.max(8, listInnerW - 3), true),
          color: PALETTE.dim,
        });
        ry += 3;
      } else {
        ry += 2;
      }
    });

    if (hasApproxAgyRunning) {
      const noteLines = wrapWords('agy acp обновляет статус завершения воркеров по концу хода', listInnerW);
      noteLines.forEach((ln, ni) => {
        scrollItems.push({
          id: `sub-agy-note-${ni}`,
          type: 'text',
          x: 2,
          y: ry++,
          width: listInnerW,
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
    label: totalCount > 0 ? `субагенты: ${totalCount}` : 'субагенты',
    onDismiss: dismiss,
    items,
  };
}
