import { fitText, textWidth } from '/app/framemono/index.js';
import { BRAILLE_SPINNER, PALETTE } from './constants.js';
import { formatShortTime, formatTokensShort } from './formatters.js';
import { parseMessageBlocks, renderMarkdownBlocksToItems } from './markdown.js';

function formatSubagentContext(sub) {
  const used = Number(sub?.contextUsed || 0);
  const limit = Number(sub?.contextLimit || 0);
  if (used <= 0 && limit <= 0) return '';
  if (used > 0 && limit > 0) {
    const pct = Math.min(100, Math.round((used / limit) * 100));
    return `контекст: ${formatTokensShort(used)}/${formatTokensShort(limit)} (${pct}%)`;
  }
  if (used > 0) return `контекст: ${formatTokensShort(used)} ток.`;
  return `окно: ${formatTokensShort(limit)}`;
}

const PRESET_DEFS = [
  { id: 'researcher', label: 'исследователь', engine: 'openclaw', mode: 'read-only' },
  { id: 'coder', label: 'разработчик', engine: 'openclaw', mode: 'write' },
  { id: 'reviewer', label: 'ревьюер', engine: 'openclaw', mode: 'read-only' },
  { id: 'artist', label: 'художник', engine: 'agy', mode: 'write' },
  { id: 'custom', label: 'своя задача', engine: 'openclaw', mode: 'read-only' },
];

function formatElapsed(startedAt, finishedAt) {
  const s = Number(startedAt || 0);
  if (!s) return '';
  const end = Number(finishedAt || 0) || Date.now();
  const sec = Math.max(0, Math.round((end - s) / 1000));
  if (sec < 60) return `${sec}с`;
  const m = Math.floor(sec / 60);
  return `${m}м ${sec % 60}с`;
}

export function buildSubagentsModal(ctx, m, modalCloseBtn) {
  const {
    state,
    draw,
    showNotice,
    loadSubagents,
    spawnSubagent,
    loadSubagentHistory,
    sendSubagentFollowUp,
    abortSubagent,
    insertSubagentOutputToChat,
    copyCode,
  } = ctx;

  const parentKey = state.activeKey || '';
  const list = parentKey && Array.isArray(state.subagentsByParent[parentKey]) ? state.subagentsByParent[parentKey] : [];
  const activeCount = list.filter((x) => x.status === 'running').length;
  const agyAllowed = Boolean(state.me?.agyEnabled);
  const view = m.view || 'list'; // 'list' | 'spawn' | 'detail'

  const w = Math.max(54, Math.min(state.cols - 4, 88));
  const h = Math.max(16, Math.min(state.rows - 4, 34));
  const x = Math.floor((state.cols - w) / 2);
  const y = Math.max(1, Math.floor((state.rows - h) / 2));

  const spin = BRAILLE_SPINNER[state.animFrame % BRAILLE_SPINNER.length];

  // --- View: Detail / Log ---
  if (view === 'detail') {
    const det = state.subagentDetail || {};
    const sub = list.find((s) => s.id === m.detailId) || det.subagent || null;
    const isRunning = sub?.status === 'running';
    const statusIcon = isRunning ? spin : sub?.status === 'done' ? '✓' : sub?.status === 'error' ? '✕' : '○';
    const statusColor = isRunning
      ? PALETTE.amber
      : sub?.status === 'done'
        ? PALETTE.green
        : sub?.status === 'error'
          ? PALETTE.negative
          : PALETTE.dim;
    const statusText = isRunning
      ? 'работает'
      : sub?.status === 'done'
        ? 'готово'
        : sub?.status === 'error'
          ? 'ошибка'
          : 'остановлено';

    const scrollW = Math.max(24, w - 4);
    const hasFollowUpBar = Boolean(sub?.canFollowUp && !isRunning);
    const footerH = hasFollowUpBar ? 6 : 4;
    const scrollH = Math.max(6, h - 5 - footerH);
    const bodyW = Math.max(18, scrollW - 3);
    const sItems = [];
    let sy = 0;

    if (det.loading && !det.messages?.length) {
      sItems.push({ id: 'sd-load', type: 'text', x: 1, y: sy++, width: bodyW, text: 'загрузка лога субагента…', color: PALETTE.muted });
    } else if (det.error) {
      sItems.push({ id: 'sd-err', type: 'text', x: 1, y: sy++, width: bodyW, text: `ошибка: ${det.error}`, color: PALETTE.negative, wrap: true, height: 2 });
    } else {
      const msgs = Array.isArray(det.messages) ? [...det.messages] : [];
      if (isRunning && sub?.outputText) {
        const last = msgs[msgs.length - 1];
        if (!last || last.role !== 'assistant' || last.text !== sub.outputText) {
          msgs.push({ role: 'assistant', text: sub.outputText, tools: sub.tools || [], streaming: true });
        }
      }
      if (!msgs.length && sub?.prompt) {
        msgs.push({ role: 'user', text: sub.prompt });
      }
      if (!msgs.length && sub?.outputText) {
        msgs.push({ role: 'assistant', text: sub.outputText });
      }
      msgs.forEach((msg, mi) => {
        const isU = msg.role === 'user';
        const who = isU ? 'задача' : sub?.role || 'субагент';
        const tStr = !isU && msg.tools?.length ? ` [${msg.tools.join(', ')}]` : '';
        sItems.push({
          id: `sd-h-${mi}`,
          type: 'text',
          x: 1,
          y: sy++,
          width: bodyW,
          text: fitText(`╭─ ${who}${tStr} ────────`, bodyW, true),
          color: PALETTE.dim,
        });
        const blocks = parseMessageBlocks(String(msg.text || ''));
        const rendered = renderMarkdownBlocksToItems(blocks, {
          idPrefix: `sd${mi}`,
          startY: sy,
          bodyX: 3,
          bodyW: Math.max(12, bodyW - 2),
          railColor: PALETTE.dim,
          baseTextColor: isU ? PALETTE.userAccent : PALETTE.foreground,
          copiedCodeKey: state.copiedCodeKey,
          onCopyCode: copyCode,
        });
        sItems.push(...rendered.items);
        sy = rendered.endY + 1;
      });
      if (sub?.error) {
        sItems.push({ id: 'sd-serr', type: 'text', x: 1, y: sy++, width: bodyW, text: `ошибка: ${sub.error}`, color: PALETTE.negative, wrap: true, height: 2 });
      }
    }

    const engTag = sub?.engine === 'agy' ? 'AGY' : 'openclaw';
    const ctxStr = formatSubagentContext(sub);
    const metaStr = [
      `${statusIcon} ${statusText}`,
      engTag,
      sub?.mode || 'read-only',
      ctxStr,
      formatElapsed(sub?.startedAt, sub?.finishedAt),
    ]
      .filter(Boolean)
      .join(' · ');
    const divY = h - footerH;
    const items = [
      {
        id: 'sd-box',
        type: 'box',
        x: 0,
        y: 0,
        width: w,
        height: h,
        title: fitText(`субагент · ${sub?.role || 'лог'}`, w - 14, true),
        color: PALETTE.positive,
        dividers: [3, divY],
      },
      {
        id: 'sd-ref',
        type: 'button',
        x: Math.max(2, w - 9),
        y: 0,
        text: '[↻]',
        color: PALETTE.muted,
        bg: PALETTE.overlayBg,
        label: 'обновить лог субагента',
        onActivate: () => sub?.id && loadSubagentHistory(sub.id),
      },
      modalCloseBtn('sd-close', w),
      {
        id: 'sd-back',
        type: 'button',
        x: 3,
        y: 2,
        text: '[← к списку]',
        color: PALETTE.muted,
        onActivate: () => {
          m.view = 'list';
          draw();
        },
      },
      {
        id: 'sd-meta',
        type: 'text',
        x: 17,
        y: 2,
        width: Math.max(10, w - 20),
        text: fitText(metaStr, Math.max(10, w - 20), true),
        color: statusColor,
      },
      {
        id: 'sd-scroll',
        type: 'scroll',
        x: 2,
        y: 4,
        width: scrollW,
        height: scrollH,
        label: 'лог субагента',
        contentRows: Math.max(scrollH, sy + 1),
        items: sItems,
      },
    ];

    if (hasFollowUpBar) {
      const sendFollow = async () => {
        const txt = String(m.followText || '').trim();
        if (!txt || m.busy) return;
        m.busy = true;
        draw();
        const ok = await sendSubagentFollowUp(sub.id, txt);
        m.busy = false;
        if (ok) m.followText = '';
        draw();
      };
      const sendTxt = m.busy ? '[…]' : '[отправить]';
      const sendW = textWidth(sendTxt);
      items.push(
        {
          id: 'sd-follow-in',
          type: 'input',
          x: 3,
          y: divY + 1,
          width: Math.max(14, w - sendW - 8),
          value: m.followText || '',
          placeholder: 'написать субагенту (уточнить или продолжить)…',
          label: 'сообщение субагенту',
          maxLength: 500,
          onInput: (v) => {
            m.followText = v;
          },
          onSubmit: sendFollow,
        },
        {
          id: 'sd-follow-btn',
          type: 'button',
          x: w - sendW - 3,
          y: divY + 1,
          text: sendTxt,
          disabled: Boolean(m.busy),
          color: PALETTE.positive,
          onActivate: sendFollow,
        }
      );
    }

    const actY = h - 2;
    let ax = 3;
    if (isRunning && sub?.id) {
      const stopTxt = '[стоп]';
      items.push({
        id: 'sd-stop',
        type: 'button',
        x: ax,
        y: actY,
        text: stopTxt,
        color: PALETTE.positive,
        intent: 'danger',
        onActivate: () => abortSubagent(sub.id),
      });
      ax += textWidth(stopTxt) + 2;
    }
    if (sub?.outputText) {
      const insTxt = '[вставить ответ в чат]';
      items.push({
        id: 'sd-insert',
        type: 'button',
        x: ax,
        y: actY,
        text: insTxt,
        color: PALETTE.positive,
        onActivate: () => insertSubagentOutputToChat(sub),
      });
      ax += textWidth(insTxt) + 2;
    }

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'лог субагента',
      onDismiss: () => {
        state.modal = null;
        draw();
      },
      items,
    };
  }

  // --- Shared Tabs Header for 'list' and 'spawn' ---
  const listTabTxt = view === 'list' ? `[● список (${list.length})]` : `[список (${list.length})]`;
  const spawnTabTxt = view === 'spawn' ? '[● + запустить]' : '[+ запустить]';
  const xListTab = 3;
  const xSpawnTab = xListTab + textWidth(listTabTxt) + 2;
  const limInfo = `активно: ${activeCount}/${state.subagentMaxConcurrent || 3}`;
  const limInfoW = textWidth(limInfo);

  const items = [
    {
      id: 'sa-box',
      type: 'box',
      x: 0,
      y: 0,
      width: w,
      height: h,
      title: 'субагенты',
      color: PALETTE.positive,
      dividers: [3],
    },
    {
      id: 'sa-ref',
      type: 'button',
      x: Math.max(2, w - 9),
      y: 0,
      text: '[↻]',
      color: PALETTE.muted,
      bg: PALETTE.overlayBg,
      label: 'обновить список субагентов',
      onActivate: () => loadSubagents(parentKey),
    },
    modalCloseBtn('sa-close', w),
    {
      id: 'sa-tab-list',
      type: 'button',
      x: xListTab,
      y: 2,
      text: listTabTxt,
      color: view === 'list' ? PALETTE.positive : PALETTE.muted,
      onActivate: () => {
        m.view = 'list';
        loadSubagents(parentKey);
        draw();
      },
    },
    {
      id: 'sa-tab-spawn',
      type: 'button',
      x: xSpawnTab,
      y: 2,
      text: spawnTabTxt,
      color: view === 'spawn' ? PALETTE.positive : PALETTE.muted,
      onActivate: () => {
        m.view = 'spawn';
        draw();
      },
    },
  ];
  if (w - limInfoW - 3 > xSpawnTab + textWidth(spawnTabTxt) + 2) {
    items.push({
      id: 'sa-lim',
      type: 'text',
      x: w - limInfoW - 3,
      y: 2,
      width: limInfoW,
      text: limInfo,
      color: activeCount > 0 ? PALETTE.amber : PALETTE.dim,
    });
  }

  // --- Tab: Spawn ---
  if (view === 'spawn') {
    const presetId = m.preset || 'researcher';
    const engine = m.engine || (presetId === 'artist' && agyAllowed ? 'agy' : 'openclaw');
    const mode = m.mode || (presetId === 'coder' || presetId === 'artist' ? 'write' : 'read-only');

    let curY = 5;
    items.push({ id: 'sp-plbl', type: 'text', x: 3, y: curY++, width: w - 6, text: 'роль / пресет:', color: PALETTE.muted });
    let px = 3;
    for (const pr of PRESET_DEFS) {
      if (pr.id === 'artist' && !agyAllowed) continue;
      const active = presetId === pr.id;
      const lbl = active ? `[● ${pr.label}]` : `[${pr.label}]`;
      const lw = textWidth(lbl);
      if (px + lw > w - 3) {
        curY++;
        px = 3;
      }
      items.push({
        id: `sp-pr-${pr.id}`,
        type: 'button',
        x: px,
        y: curY,
        text: lbl,
        color: active ? PALETTE.positive : PALETTE.muted,
        onActivate: () => {
          m.preset = pr.id;
          m.engine = pr.engine === 'agy' && agyAllowed ? 'agy' : 'openclaw';
          m.mode = pr.mode;
          draw();
        },
      });
      px += lw + 1;
    }
    curY += 2;

    // Engine & access mode row
    let ex = 3;
    items.push({ id: 'sp-elbl', type: 'text', x: ex, y: curY, width: 8, text: 'движок:', color: PALETTE.muted });
    ex += 8;
    const ocLbl = engine === 'openclaw' ? '[● openclaw]' : '[openclaw]';
    items.push({
      id: 'sp-eng-oc',
      type: 'button',
      x: ex,
      y: curY,
      text: ocLbl,
      color: engine === 'openclaw' ? PALETTE.positive : PALETTE.muted,
      onActivate: () => {
        m.engine = 'openclaw';
        draw();
      },
    });
    ex += textWidth(ocLbl) + 1;
    if (agyAllowed) {
      const agyLbl = engine === 'agy' ? '[● ◈ AGY]' : '[◈ AGY]';
      items.push({
        id: 'sp-eng-agy',
        type: 'button',
        x: ex,
        y: curY,
        text: agyLbl,
        color: engine === 'agy' ? PALETTE.positive : PALETTE.muted,
        onActivate: () => {
          m.engine = 'agy';
          draw();
        },
      });
      ex += textWidth(agyLbl) + 3;
    } else {
      ex += 2;
    }

    const roLbl = mode === 'read-only' ? '[● read-only]' : '[read-only]';
    const wrLbl = mode === 'write' ? '[● write]' : '[write]';
    if (ex + textWidth(roLbl) + 1 + textWidth(wrLbl) > w - 3) {
      curY++;
      ex = 3;
    }
    items.push(
      {
        id: 'sp-m-ro',
        type: 'button',
        x: ex,
        y: curY,
        text: roLbl,
        color: mode === 'read-only' ? PALETTE.positive : PALETTE.muted,
        onActivate: () => {
          m.mode = 'read-only';
          draw();
        },
      },
      {
        id: 'sp-m-wr',
        type: 'button',
        x: ex + textWidth(roLbl) + 1,
        y: curY,
        text: wrLbl,
        color: mode === 'write' ? PALETTE.positive : PALETTE.muted,
        onActivate: () => {
          m.mode = 'write';
          draw();
        },
      }
    );
    curY += 2;

    if (presetId === 'custom') {
      items.push(
        { id: 'sp-rlbl', type: 'text', x: 3, y: curY, width: 6, text: 'роль:', color: PALETTE.muted },
        {
          id: 'sp-role',
          type: 'input',
          x: 10,
          y: curY,
          width: Math.max(14, w - 13),
          value: m.role || '',
          placeholder: 'например: архитектор БД',
          label: 'роль субагента',
          maxLength: 48,
          onInput: (v) => {
            m.role = v;
          },
        }
      );
      curY += 2;
    }

    items.push({ id: 'sp-tlbl', type: 'text', x: 3, y: curY++, width: w - 6, text: 'задача для субагента:', color: PALETTE.muted });
    const taH = Math.max(4, h - curY - 4);
    const canSubmit = Boolean(String(m.prompt || '').trim()) && !m.busy;
    const doSpawn = async () => {
      const promptTxt = String(m.prompt || '').trim();
      if (!promptTxt || m.busy) {
        if (!promptTxt) showNotice('введи задачу для субагента');
        return;
      }
      m.busy = true;
      draw();
      const created = await spawnSubagent({
        parentSessionKey: parentKey,
        preset: presetId,
        role: presetId === 'custom' ? m.role || '' : '',
        engine,
        mode,
        prompt: promptTxt,
      });
      m.busy = false;
      if (created) {
        m.prompt = '';
        m.role = '';
        m.view = 'list';
      }
      draw();
    };

    items.push(
      {
        id: 'sp-prompt',
        type: 'textarea',
        x: 3,
        y: curY,
        width: w - 6,
        height: taH,
        value: m.prompt || '',
        noUnderline: true,
        placeholder: 'опиши подзадачу — субагент унаследует среду текущего чата…',
        label: 'задача субагента',
        onInput: (v) => {
          const had = Boolean(String(m.prompt || '').trim());
          m.prompt = v;
          const has = Boolean(v.trim());
          if (had !== has) draw();
        },
        onSubmit: doSpawn,
      },
      {
        id: 'sp-go',
        type: 'button',
        x: 3,
        y: h - 2,
        text: m.busy ? '[запуск…]' : '[запустить субагента]',
        disabled: !canSubmit,
        color: canSubmit ? PALETTE.positive : PALETTE.dim,
        onActivate: doSpawn,
      }
    );

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'запуск субагента',
      onDismiss: () => {
        if (m.busy) return;
        state.modal = null;
        draw();
      },
      items,
    };
  }

  // --- Tab: List ---
  const scrollW = Math.max(24, w - 4);
  const scrollH = Math.max(6, h - 6);
  const innerW = Math.max(20, scrollW - 2);
  const sItems = [];
  let sy = 0;

  if (!list.length) {
    sItems.push(
      { id: 'sal-empty1', type: 'text', x: 1, y: 1, width: innerW, text: 'в этом диалоге пока нет субагентов.', color: PALETTE.muted },
      { id: 'sal-empty2', type: 'text', x: 1, y: 3, width: innerW, text: 'нажми (+ запустить) выше — или попроси курису делегировать подзадачу в AGY/openclaw.', color: PALETTE.dim, wrap: true, height: 2 }
    );
    sy = 6;
  } else {
    list.forEach((sub, idx) => {
      const isRun = sub.status === 'running';
      const icon = isRun ? spin : sub.status === 'done' ? '✓' : sub.status === 'error' ? '✕' : '○';
      const stCol = isRun ? PALETTE.amber : sub.status === 'done' ? PALETTE.green : sub.status === 'error' ? PALETTE.negative : PALETTE.dim;
      const engStr = sub.engine === 'agy' ? 'AGY' : 'openclaw';
      const timeStr = isRun ? formatElapsed(sub.startedAt, 0) : formatShortTime(sub.finishedAt || sub.updatedAt);

      // Right-aligned action buttons on top line of card
      const btns = [];
      btns.push({
        id: `sal-log-${idx}`,
        text: '[лог]',
        color: PALETTE.positive,
        onActivate: () => {
          m.view = 'detail';
          m.detailId = sub.id;
          m.followText = '';
          loadSubagentHistory(sub.id);
          draw();
        },
      });
      if (isRun) {
        btns.push({
          id: `sal-stop-${idx}`,
          text: '[стоп]',
          color: PALETTE.positive,
          intent: 'danger',
          onActivate: () => abortSubagent(sub.id),
        });
      } else {
        if (sub.outputText) {
          btns.push({
            id: `sal-ins-${idx}`,
            text: '[в чат]',
            color: PALETTE.muted,
            onActivate: () => insertSubagentOutputToChat(sub),
          });
        }
      }

      let bx = innerW;
      for (let bi = btns.length - 1; bi >= 0; bi--) {
        const bw = textWidth(btns[bi].text);
        bx -= bw;
        sItems.push({
          id: btns[bi].id,
          type: 'button',
          x: bx,
          y: sy,
          text: btns[bi].text,
          color: btns[bi].color,
          ...(btns[bi].intent ? { intent: btns[bi].intent } : {}),
          onActivate: btns[bi].onActivate,
        });
        bx -= 1;
      }

      const headBudget = Math.max(12, bx - 1);
      const natTag = sub.native ? ' · авто' : '';
      const ctxTag = formatSubagentContext(sub);
      const headLine = fitText(
        `${icon} ${sub.role} · ${engStr} · ${sub.mode}${natTag}${ctxTag ? ' · ' + ctxTag : ''}${timeStr ? ' · ' + timeStr : ''}`,
        headBudget,
        true
      );
      sItems.push({
        id: `sal-h-${idx}`,
        type: 'text',
        x: 1,
        y: sy,
        width: headBudget,
        text: headLine,
        color: stCol,
      });
      sy++;

      const previewSrc = sub.error
        ? `ошибка: ${sub.error}`
        : sub.outputPreview
          ? sub.outputPreview
          : sub.prompt
            ? `задача: ${sub.prompt}`
            : '…';
      sItems.push({
        id: `sal-p-${idx}`,
        type: 'text',
        x: 3,
        y: sy++,
        width: Math.max(10, innerW - 4),
        text: fitText(previewSrc, Math.max(10, innerW - 4), true),
        color: sub.error ? PALETTE.negative : PALETTE.muted,
      });

      if (sub.tools?.length) {
        sItems.push({
          id: `sal-t-${idx}`,
          type: 'text',
          x: 3,
          y: sy++,
          width: Math.max(10, innerW - 4),
          text: fitText(`инструменты: ${sub.tools.join(', ')}`, Math.max(10, innerW - 4), true),
          color: PALETTE.dim,
        });
      }
      sy++;
    });
  }

  items.push({
    id: 'sa-scroll',
    type: 'scroll',
    x: 2,
    y: 4,
    width: scrollW,
    height: scrollH,
    label: 'список субагентов',
    contentRows: Math.max(scrollH, sy + 1),
    items: sItems,
  });

  return {
    id: 'modal-overlay',
    type: 'overlay',
    x,
    y,
    width: w,
    height: h,
    label: 'субагенты',
    onDismiss: () => {
      state.modal = null;
      draw();
    },
    items,
  };
}
