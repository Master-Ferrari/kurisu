import { buildMessageSelectionRegion, fitButtonText, fitText, textWidth, wrapWords } from '/app/framemono/index.js';
import { BRAILLE_SPINNER, PALETTE } from './constants.js';
import { formatCountdownCompact } from './formatters.js';
import { chatRefLabel, parseMessageBlocks, renderMarkdownBlocksToItems } from './markdown.js?v=3.0.12';
import { highlightQuoteInMessageItems } from './message-quotes.js';
import { formatEventScheduleRu } from './event-schedule.js?v=1.0.0';

export function wrapSystemParagraphs(text, maxWidth) {
  const safeW = Math.max(8, Math.floor(Number(maxWidth) || 20));
  const raw = String(text ?? '');
  if (!raw.trim()) return [];
  const out = [];
  for (const para of raw.split('\n')) {
    if (!para.trim()) {
      out.push('');
      continue;
    }
    out.push(...wrapWords(para, safeW));
  }
  return out;
}

export function buildSystemCardFrameMetrics(trackW, maxBoxW, title, contentW, footerButtons = []) {
  const safeMaxBoxW = Math.max(18, Math.min(Math.max(18, trackW - 2), Math.floor(Number(maxBoxW) || 40)));
  const maxInnerW = Math.max(10, safeMaxBoxW - 4);
  const maxTitleW = Math.max(4, safeMaxBoxW - 6);
  const fittedTitle = fitText(String(title || '').trim(), maxTitleW, true);
  const titleMinW = fittedTitle ? textWidth(fittedTitle) + 6 : 6;
  const btns = Array.isArray(footerButtons) ? footerButtons.filter(Boolean) : [];
  const btnsTotalW = btns.reduce((acc, b, i) => acc + (b.width ?? textWidth(b.text || '')) + (i ? 1 : 0), 0);
  const btnMinW = btns.length ? btnsTotalW + 4 : 0;
  const clampedContentW = Math.max(0, Math.min(maxInnerW, Math.ceil(Number(contentW) || 0)));
  const boxW = Math.min(safeMaxBoxW, Math.max(10, clampedContentW + 4, titleMinW, btnMinW));
  const innerW = Math.max(1, boxW - 4);
  const boxX = Math.max(1, Math.floor((trackW - boxW) / 2));
  return { boxW, innerW, boxX, maxInnerW, fittedTitle, btns, btnsTotalW };
}

export function emitSystemCardTop(items, { topId, boxX, boxW, y, railColor, fittedTitle }) {
  let text;
  if (fittedTitle) {
    const titleRun = ` ${fittedTitle} `;
    const remTop = Math.max(2, boxW - 2 - textWidth(titleRun));
    const leftDashes = Math.floor(remTop / 2);
    const rightDashes = remTop - leftDashes;
    text = '╭' + '─'.repeat(leftDashes) + titleRun + '─'.repeat(rightDashes) + '╮';
  } else {
    text = '╭' + '─'.repeat(Math.max(0, boxW - 2)) + '╮';
  }
  items.push({ id: topId, type: 'text', x: boxX, y, width: boxW, text, color: railColor });
  return y + 1;
}

export function emitSystemCardBottom(items, { botId, boxX, boxW, y, railColor, btns, btnsTotalW }) {
  if (!btns.length) {
    items.push({
      id: botId,
      type: 'text',
      x: boxX,
      y,
      width: boxW,
      text: '╰' + '─'.repeat(Math.max(0, boxW - 2)) + '╯',
      color: railColor,
    });
    return y;
  }
  const remBot = Math.max(0, boxW - 2 - btnsTotalW);
  const leftBot = Math.floor(remBot / 2);
  const rightBot = remBot - leftBot;
  const leftTxt = '╰' + '─'.repeat(leftBot);
  const leftW = textWidth(leftTxt);
  items.push({
    id: `${botId}-l`,
    type: 'text',
    x: boxX,
    y,
    width: leftW,
    text: leftTxt,
    color: railColor,
  });
  let bx = boxX + leftW;
  btns.forEach((btn, bi) => {
    if (bi > 0) {
      items.push({
        id: `${botId}-sp-${bi}`,
        type: 'text',
        x: bx,
        y,
        width: 1,
        text: '─',
        color: railColor,
      });
      bx += 1;
    }
    const bw = btn.width ?? textWidth(btn.text || '');
    items.push({ ...btn, x: bx, y, width: bw });
    bx += bw;
  });
  const rightTxt = '─'.repeat(rightBot) + '╯';
  items.push({
    id: `${botId}-r`,
    type: 'text',
    x: bx,
    y,
    width: textWidth(rightTxt),
    text: rightTxt,
    color: railColor,
  });
  return y;
}

export function emitSystemCard(items, {
  idPrefix,
  topId = `${idPrefix}-top`,
  botId = `${idPrefix}-bot`,
  trackW,
  maxBoxW,
  y,
  title,
  rows,
  footerButtons = [],
  railColor = PALETTE.dim,
}) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const contentW = safeRows.reduce((mx, r) => Math.max(mx, Number(r?.width) || 0), 0);
  const metrics = buildSystemCardFrameMetrics(trackW, maxBoxW, title, contentW, footerButtons);
  const { boxW, boxX, fittedTitle, btns, btnsTotalW } = metrics;

  y = emitSystemCardTop(items, { topId, boxX, boxW, y, railColor, fittedTitle });
  const bodyStartY = y;
  safeRows.forEach((row, ri) => {
    items.push({
      id: `${idPrefix}-lr-${ri}`,
      type: 'text',
      x: boxX,
      y,
      width: 2,
      text: '│ ',
      color: railColor,
      innerRail: true,
    });
    const parts = Array.isArray(row?.parts) ? row.parts : [];
    for (const part of parts) {
      const { relX = 0, ...rest } = part;
      items.push({ ...rest, x: boxX + 2 + relX, y });
    }
    items.push({
      id: `${idPrefix}-rr-${ri}`,
      type: 'text',
      x: boxX + boxW - 2,
      y,
      width: 2,
      text: ' │',
      color: railColor,
      innerRail: true,
    });
    y++;
  });
  const footerY = y;
  emitSystemCardBottom(items, { botId, boxX, boxW, y, railColor, btns, btnsTotalW });
  return { endY: y, bodyStartY, footerY, ...metrics };
}

export function renderEventSystemCard(items, {
  idx,
  ev,
  state,
  trackW,
  systemMaxBoxW,
  y,
  railColor,
  openEventConfigModal,
}) {
  const maxInnerW = Math.max(10, systemMaxBoxW - 4);
  const textAvailW = Math.max(8, maxInnerW - 2);
  const schedText = String(ev.scheduleText || formatEventScheduleRu(ev.schedule) || 'событие').trim().toLowerCase();
  const isPaused = ev.enabled === false;
  const rem = !isPaused && ev.nextFireAt ? formatCountdownCompact(ev.nextFireAt) : '';
  const headKind = ev.recurring ? 'событие · повтор' : 'событие';
  const headTitle = isPaused
    ? `${headKind} · пауза`
    : rem
      ? `${headKind} · ${rem}`
      : headKind;

  const rows = [];
  const schedLines = wrapWords(schedText, textAvailW).slice(0, 2);
  const iconChar = isPaused ? '◦' : ev.recurring ? '↻' : '◇';
  const iconColor = isPaused ? PALETTE.dim : PALETTE.amber;
  schedLines.forEach((line, li) => {
    const lineW = textWidth(line);
    const parts = [];
    if (li === 0) {
      parts.push({ id: `ev-${idx}-ic`, type: 'text', relX: 0, width: 2, text: `${iconChar} `, color: iconColor });
    }
    parts.push({
      id: `ev-${idx}-sc-${li}`,
      type: 'text',
      relX: 2,
      width: lineW,
      text: line,
      color: isPaused ? PALETTE.dim : PALETTE.foreground,
    });
    rows.push({ width: 2 + lineW, parts });
  });

  const noteText = String(ev.label || ev.prompt || '').replace(/\s+/g, ' ').trim().toLowerCase();
  if (noteText) {
    const noteLines = wrapWords(noteText, textAvailW).slice(0, 3);
    noteLines.forEach((line, li) => {
      const lineW = textWidth(line);
      rows.push({
        width: 2 + lineW,
        parts: [{
          id: `ev-${idx}-nt-${li}`,
          type: 'text',
          relX: 2,
          width: lineW,
          text: line,
          color: isPaused ? PALETTE.dim : PALETTE.muted,
        }],
      });
    });
  }

  const footerButtons = !state.snapshotMode && openEventConfigModal
    ? [{
        id: `ev-${idx}-cfg`,
        type: 'button',
        text: '[настроить]',
        color: PALETTE.muted,
        label: 'настроить событие',
        onActivate: () => openEventConfigModal(state.activeKey, ev),
      }]
    : [];

  return emitSystemCard(items, {
    idPrefix: `ev-${idx}`,
    trackW,
    maxBoxW: systemMaxBoxW,
    y,
    title: headTitle,
    rows,
    footerButtons,
    railColor,
  });
}

export function renderWaitSystemCard(items, {
  idx,
  wait,
  cancelWait,
  state,
  trackW,
  systemMaxBoxW,
  y,
  railColor,
  liveIndicatorIds,
  openChatRef,
}) {
  const spin = BRAILLE_SPINNER[state.animFrame % BRAILLE_SPINNER.length];
  const maxInnerW = Math.max(10, systemMaxBoxW - 4);
  const rowAvailW = Math.max(8, maxInnerW - 2);

  const footerButtons = [];
  let headTitle = 'ожидание';
  const rows = [];

  if (wait.kind === 'question' || wait.kind === 'mcp' || wait.kind === 'timer') {
    const noteLines = [];
    if (wait.kind === 'question' || wait.kind === 'mcp') {
      headTitle = wait.kind === 'mcp' ? 'доступ к мсп' : 'вопрос';
      const promptLine =
        wait.kind === 'mcp' && wait.name
          ? `ожидание ответа · ${String(wait.name).trim().toLowerCase()}`
          : 'ожидание ответа';
      noteLines.push(...wrapWords(promptLine, rowAvailW).slice(0, 2));
    } else {
      const rem = formatCountdownCompact(wait.fireAt) || 'скоро';
      headTitle = `таймер · ${rem}`;
      const noteText = String(wait.label || wait.prompt || '').replace(/\s+/g, ' ').trim().toLowerCase() || 'таймер';
      noteLines.push(...wrapWords(noteText, rowAvailW).slice(0, 3));
    }
    noteLines.forEach((line, li) => {
      const lineW = textWidth(line);
      const parts = [];
      if (li === 0) {
        const spinId = `wait-${idx}-tspin`;
        liveIndicatorIds.push(spinId);
        parts.push({
          id: spinId,
          type: 'text',
          relX: 0,
          width: 2,
          text: `${spin} `,
          color: PALETTE.amber,
          _liveMeta: { kind: 'waitSpin' },
        });
      }
      parts.push({
        id: `wait-${idx}-tn-${li}`,
        type: 'text',
        relX: 2,
        width: lineW,
        text: line,
        color: PALETTE.muted,
      });
      rows.push({ width: 2 + lineW, parts });
    });
  } else {
    const targets = Array.isArray(wait.targets) ? wait.targets : [];
    const total = targets.length;
    const sessionKey = state.activeKey;
    if (total && wait.id && sessionKey && !state.snapshotMode && cancelWait) {
      const label = total > 1 ? 'отвязать все' : 'отвязать';
      footerButtons.push({
        id: `wait-${idx}-detach`,
        type: 'button',
        text: `(${label})`,
        label,
        color: PALETTE.muted,
        onActivate: () => cancelWait(sessionKey, wait.id),
      });
    }
    const doneCount = targets.filter((t) => t.done).length;
    headTitle = total > 1 ? `ожидание · ${doneCount}/${total}` : 'ожидание';
    targets.forEach((t, ti) => {
      const isErr = t.status === 'error' || t.status === 'deleted' || t.status === 'aborted';
      const linkUrl = String(t.messageRef || t.ref || '').trim();
      const parsedLinkLabel = linkUrl ? chatRefLabel(linkUrl) : null;
      const rawLinkLabel = parsedLinkLabel || `(${String(t.title || 'диалог').trim()})`;
      const liveFromSse = !t.done && t.sessionKey ? String(state.liveStatusBySession?.[t.sessionKey] || '').trim() : '';
      const statusRaw = String(liveFromSse || t.liveStatus || (t.done ? 'готово' : 'думает…')).trim().toLowerCase();
      const linkMaxW = statusRaw ? Math.max(8, Math.floor(rowAvailW * 0.55)) : rowAvailW;
      const fittedLink = fitButtonText(rawLinkLabel, linkMaxW, true);
      const linkW = textWidth(fittedLink);
      const sep = statusRaw ? ' · ' : '';
      const statusAvailW = Math.max(0, rowAvailW - linkW - textWidth(sep));
      const fittedStatus = statusAvailW >= 4 && statusRaw ? fitText(statusRaw, statusAvailW, true) : '';
      const parts = [];
      if (t.done) {
        parts.push({
          id: `wait-${idx}-ic-${ti}`,
          type: 'text',
          relX: 0,
          width: 2,
          text: `${isErr ? '✕' : '✓'} `,
          color: isErr ? PALETTE.negative : PALETTE.green,
        });
      } else {
        const spinId = `wait-${idx}-sp-${ti}`;
        liveIndicatorIds.push(spinId);
        parts.push({
          id: spinId,
          type: 'text',
          relX: 0,
          width: 2,
          text: `${spin} `,
          color: PALETTE.amber,
          _liveMeta: { kind: 'waitSpin' },
        });
      }
      if (!state.snapshotMode && linkUrl && openChatRef) {
        parts.push({
          id: `wait-${idx}-lnk-${ti}`,
          type: 'button',
          buttonGroup: Symbol(),
          relX: 2,
          width: Math.max(1, linkW),
          fullHitWidth: true,
          text: rawLinkLabel,
          color: PALETTE.muted,
          label: `открыть ссылку ${rawLinkLabel}`,
          onActivate: () => openChatRef(linkUrl),
        });
      } else {
        parts.push({
          id: `wait-${idx}-lnk-${ti}`,
          type: 'text',
          relX: 2,
          width: Math.max(1, linkW),
          text: fittedLink,
          color: PALETTE.muted,
        });
      }
      let rowW = 2 + linkW;
      if (fittedStatus) {
        const stW = textWidth(sep) + textWidth(fittedStatus);
        parts.push({
          id: `wait-${idx}-st-${ti}`,
          type: 'rich',
          relX: 2 + linkW,
          width: stW,
          runs: [
            { text: sep, color: PALETTE.dim },
            { text: fittedStatus, color: t.done ? (isErr ? PALETTE.negative : PALETTE.dim) : PALETTE.amber },
          ],
        });
        rowW += stW;
      }
      rows.push({ width: rowW, parts });
    });
  }

  return emitSystemCard(items, {
    idPrefix: `wait-${idx}`,
    footerButtons,
    trackW,
    maxBoxW: systemMaxBoxW,
    y,
    title: headTitle,
    rows,
    railColor,
  });
}

export function renderCompactionSystemCard(items, {
  idx,
  m,
  isLastItem,
  state,
  activeSession,
  cancelTransferDialog,
  openTransferDialogModal,
  trackW,
  systemMaxBoxW,
  y,
  railColor,
  liveIndicatorIds,
}) {
  const isTransfer = m.kind === 'transfer';
  const isQuota = m.kind === 'quota';
  const curSess = isTransfer || isQuota ? activeSession?.() : null;
  const pt = curSess?.pendingTransfer;
  const canCancelTransfer =
    isTransfer &&
    isLastItem &&
    Boolean(pt && pt.fromNodeId && pt.fromEngine && (!pt.noticeEntryId || pt.noticeEntryId === m.entryId)) &&
    !state.streamingRunId;
  const cancelBusy = Boolean(canCancelTransfer && state.cancellingTransferKey === curSess?.key);
  const cancelTxt = cancelBusy ? '[отмена…]' : '[отмена]';
  const maxInnerW = Math.max(10, systemMaxBoxW - 4);
  const rawText = String(m.text || m.liveStatus || '').trim();
  const bodyText = isTransfer
    ? rawText.replace(/^переезд\s*:\s*/i, '').trim() || rawText
    : rawText;
  const headTitle = isQuota ? 'квота' : isTransfer ? 'переезд' : 'контекст';
  const rows = [];

  if (!isTransfer && m.streaming) {
    const spin = m.liveSpin || BRAILLE_SPINNER[state.animFrame % BRAILLE_SPINNER.length];
    const liveLines = wrapSystemParagraphs(bodyText || 'сжатие контекста…', Math.max(8, maxInnerW - 2));
    liveLines.forEach((line, li) => {
      const lineW = textWidth(line);
      const parts = [];
      if (li === 0) {
        const spinId = `compact-${idx}-spin`;
        liveIndicatorIds.push(spinId);
        parts.push({
          id: spinId,
          type: 'text',
          relX: 0,
          width: 2,
          text: `${spin} `,
          color: PALETTE.amber,
          _liveMeta: { kind: 'waitSpin' },
        });
      }
      parts.push({
        id: `compact-${idx}-${li}`,
        type: 'text',
        relX: 2,
        width: lineW,
        text: line,
        color: PALETTE.muted,
      });
      rows.push({ width: 2 + lineW, parts });
    });
  } else {
    const lines = wrapSystemParagraphs(isQuota ? bodyText.toLowerCase() : bodyText, maxInnerW);
    lines.forEach((line, li) => {
      const lineW = textWidth(line);
      rows.push({
        width: lineW,
        parts: [{
          id: `compact-${idx}-${li}`,
          type: 'text',
          relX: 0,
          width: lineW,
          text: line,
          color: PALETTE.muted,
        }],
      });
    });
  }

  const footerButtons = canCancelTransfer
    ? [{
        id: `transfer-cancel-${idx}`,
        type: 'button',
        text: cancelTxt,
        color: PALETTE.muted,
        disabled: cancelBusy,
        label: 'отменить переезд',
        onActivate: () => cancelTransferDialog?.(curSess.key, m.entryId),
      }]
    : [];
  if (isQuota && isLastItem && curSess?.key && !state.snapshotMode && !state.streamingRunId &&
      !curSess.key.startsWith('self:') && openTransferDialogModal) {
    footerButtons.push({
      id: `quota-transfer-${idx}`,
      type: 'button',
      text: '[переехать]',
      color: PALETTE.positive,
      label: 'переехать',
      onActivate: () => openTransferDialogModal(curSess),
    });
  }

  return emitSystemCard(items, {
    idPrefix: `compact-${idx}`,
    trackW,
    maxBoxW: systemMaxBoxW,
    y,
    title: headTitle,
    rows,
    footerButtons,
    railColor,
  });
}

export function renderInteractionAnswerSystemCard(items, {
  idx,
  m,
  msgNum,
  state,
  trackW,
  systemMaxBoxW,
  y,
  railColor,
  menuOpts,
  searchHighlight,
  highlightQuote,
  rowMapEntry,
  copyCode,
  openInlineOrCardLink,
  measureRenderedItemsWidth,
  applyMessageTextBg,
  msgStartItem,
}) {
  const maxInnerW = Math.max(10, systemMaxBoxW - 4);
  const headTitle = m.kind === 'mcp_decision' ? 'доступ к мсп' : 'вопрос';
  const displayRawText = String(m.text || '');
  const rawBlocks = parseMessageBlocks(displayRawText, { allowUnclosedFence: false });
  let bStart = 0;
  let bEnd = rawBlocks.length;
  while (bEnd - bStart > 1 && rawBlocks[bStart].kind === 'line' && !rawBlocks[bStart].text.trim()) bStart++;
  while (bEnd - bStart > 1 && rawBlocks[bEnd - 1].kind === 'line' && !rawBlocks[bEnd - 1].text.trim()) bEnd--;
  const blocks = bStart === 0 && bEnd === rawBlocks.length ? rawBlocks : rawBlocks.slice(bStart, bEnd);

  const headerY = y;
  const bodyStartY = y + 1;
  const rendered = renderMarkdownBlocksToItems(blocks, {
    idPrefix: `m${idx}`,
    startY: bodyStartY,
    bodyX: 0,
    bodyW: maxInnerW,
    railColor: null,
    baseTextColor: PALETTE.foreground,
    copiedCodeKey: state.copiedCodeKey,
    onCopyCode: copyCode,
    onCollectLink: () => {},
    onOpenLink: (url, label) => openInlineOrCardLink(url, label, m),
    searchHighlight,
    isStreaming: false,
    messageFiles: m.files || null,
  });
  const measuredW = measureRenderedItemsWidth(rendered.items);
  const footerButtons = menuOpts
    ? [{
        id: `mact-${idx}`,
        type: 'menu',
        compact: true,
        text: '[···]',
        options: menuOpts,
        label: 'действия с сообщением',
        color: railColor,
      }]
    : [];
  const metrics = buildSystemCardFrameMetrics(trackW, systemMaxBoxW, headTitle, measuredW, footerButtons);
  const { boxW, boxX, fittedTitle, btns, btnsTotalW } = metrics;

  emitSystemCardTop(items, { topId: `mh-${idx}`, boxX, boxW, y: headerY, railColor, fittedTitle });
  const firstBodyItem = items.length;
  const bodyEndY = Math.max(bodyStartY + 1, rendered.endY);
  for (let ry = bodyStartY; ry < bodyEndY; ry++) {
    items.push({
      id: `mlr-${idx}-${ry}`,
      type: 'text',
      x: boxX,
      y: ry,
      width: 2,
      text: '│ ',
      color: railColor,
      innerRail: true,
    });
  }
  for (let k = 0; k < rendered.items.length; k++) {
    const it = rendered.items[k];
    if (it.type === 'rich' && Array.isArray(it.runs)) {
      items.push({ ...it, x: (Number(it.x) || 0) + boxX + 2, runs: it.runs.map((r) => ({ ...r })) });
    } else {
      items.push({ ...it, x: (Number(it.x) || 0) + boxX + 2 });
    }
  }
  for (let ry = bodyStartY; ry < bodyEndY; ry++) {
    items.push({
      id: `mrr-${idx}-${ry}`,
      type: 'text',
      x: boxX + boxW - 2,
      y: ry,
      width: 2,
      text: ' │',
      color: railColor,
      innerRail: true,
    });
  }
  if (highlightQuote) {
    const qRes = highlightQuoteInMessageItems(
      items,
      firstBodyItem,
      items.length,
      highlightQuote,
      PALETTE.selectionBg || PALETTE.activeBg || PALETTE.amber
    );
    if (qRes.matched) rowMapEntry.quoteRow = qRes.firstRow;
  }
  const endBodyItem = items.length;
  const footerY = bodyEndY;
  emitSystemCardBottom(items, { botId: `mf-${idx}`, boxX, boxW, y: footerY, railColor, btns, btnsTotalW });
  applyMessageTextBg(items, msgStartItem, PALETTE.background);
  items.push(
    buildMessageSelectionRegion({
      id: `msel-${idx}`,
      items,
      firstBodyItem,
      endBodyItem,
      headerY,
      bodyStartY,
      footerY,
      footerEndY: footerY + 1,
      alignRight: false,
      railX: boxX,
      msgIdx: idx,
      msgNum,
      entryId: m.entryId || '',
      measure: textWidth,
    })
  );
  return { endY: footerY, bodyStartY, footerY, ...metrics };
}
