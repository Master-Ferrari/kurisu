// Docked bottom sheet inside a pane for PC command approvals and agent form questions.
// Draws a horizontal divider inside the pane box and places the sheet below it.
// When collapsed, occupies exactly 1 divider row + 1 content row ("разрешение"/"вопрос" + [развернуть]).

function defaultTextWidth(str) {
  return [...String(str ?? '')].length;
}

function defaultFitText(str, maxW) {
  const s = String(str ?? '');
  if (maxW <= 0) return '';
  if (defaultTextWidth(s) <= maxW) return s;
  const chars = [...s];
  if (maxW === 1) return '…';
  return chars.slice(0, maxW - 1).join('') + '…';
}

function defaultWrapWords(str, width) {
  const maxW = Math.max(1, width);
  const out = [];
  for (const para of String(str ?? '').split('\n')) {
    if (!para) {
      out.push('');
      continue;
    }
    let line = '';
    for (const word of para.split(/\s+/)) {
      if (!word) continue;
      if (!line) {
        if (defaultTextWidth(word) <= maxW) {
          line = word;
        } else {
          const chars = [...word];
          for (let i = 0; i < chars.length; i += maxW) out.push(chars.slice(i, i + maxW).join(''));
        }
      } else if (defaultTextWidth(line) + 1 + defaultTextWidth(word) <= maxW) {
        line += ' ' + word;
      } else {
        out.push(line);
        if (defaultTextWidth(word) <= maxW) {
          line = word;
        } else {
          const chars = [...word];
          for (let i = 0; i < chars.length; i += maxW) {
            const chunk = chars.slice(i, i + maxW).join('');
            if (i + maxW < chars.length) out.push(chunk);
            else line = chunk;
          }
        }
      }
    }
    if (line) out.push(line);
  }
  return out.length ? out : [''];
}

function layoutButtonRows(buttons, startX, innerW) {
  const rows = [];
  let row = [];
  let x = startX;
  const maxX = startX + innerW;
  for (const btn of buttons) {
    const w = btn.width;
    if (row.length && x + w > maxX) {
      rows.push(row);
      row = [];
      x = startX;
    }
    row.push({ ...btn, x });
    x += w + 2;
  }
  if (row.length) rows.push(row);
  return rows;
}

export const QUESTION_SHEET_MAX_SCROLL_ROWS = 22;
export const QUESTION_SHEET_MAX_SHARE = 0.6;

export function buildPaneSheet(opts) {
  const {
    kind,
    width,
    height,
    minTopY = 4,
    collapsed = false,
    PALETTE,
    textWidth = defaultTextWidth,
    fitText = defaultFitText,
    wrapWords = defaultWrapWords,
    onToggleCollapse,
  } = opts;

  if (!kind || width < 14 || height < minTopY + 3) return null;

  const innerX = 2;
  const innerW = Math.max(8, width - 4);
  const rightEdge = width - 2;

  // Collapsed state: strictly 1 divider row + 1 content row ("вопрос"/"разрешение" + [развернуть])
  if (collapsed) {
    const dividerY = height - 3;
    if (dividerY < minTopY) return null;
    const rowY = dividerY + 1;
    const label = kind === 'approval' ? (opts.prompt?.kind === 'mcp' ? 'доступ к мсп' : 'разрешение') : 'вопрос';
    const expandTxt = '[развернуть]';
    const expandW = textWidth(expandTxt);
    const expandX = Math.max(innerX + 2, rightEdge - expandW);
    const labelW = Math.max(1, expandX - innerX - 1);
    return {
      kind,
      collapsed: true,
      dividerY,
      bodyHeight: 1,
      totalHeight: 2,
      items: [
        {
          id: 'sheet-collapsed-title',
          type: 'text',
          x: innerX,
          y: rowY,
          width: labelW,
          text: fitText(label, labelW, true),
          color: PALETTE.foreground,
        },
        {
          id: 'sheet-toggle',
          type: 'button',
          x: expandX,
          y: rowY,
          text: expandTxt,
          buttonSurface: 'header',
          label: 'развернуть ' + label,
          onActivate: onToggleCollapse,
        },
      ],
    };
  }

  // Max body rows so chat/pane content above stays readable
  const maxBodyH = Math.max(3, height - 2 - minTopY);
  const { sessionTitle, sessionRef, onOpenSession } = opts;
  const hasChatLink = kind === 'approval' && sessionTitle && sessionRef && typeof onOpenSession === 'function';
  const approvalTitle = opts.prompt?.kind === 'mcp' ? 'доступ к мсп' : 'разрешение';
  const compact = hasChatLink && innerW < textWidth(approvalTitle + ' · [] [свернуть]') + Math.min(6, textWidth(sessionTitle));
  const collapseTxt = compact ? '[−]' : '[свернуть]';
  const collapseW = textWidth(collapseTxt);
  const collapseX = Math.max(innerX + 2, rightEdge - collapseW);
  const headerAvailW = Math.max(1, collapseX - innerX - 1);

  if (kind === 'approval') {
    const { prompt, deviceDisplay = '', onDecision } = opts;
    if (!prompt) return null;

    const isMcp = prompt.kind === 'mcp';
    const showAutoBtn = !isMcp && !prompt.onceOnly && Boolean(prompt.sessionKey || !prompt.remote);
    const approveTxt = isMcp ? '[подключить]' : showAutoBtn ? '[разрешить 1 раз]' : '[разрешить]';
    const autoTxt = '[включить автоапрув]';
    const denyTxt = '[отклонить]';

    const rawButtons = [
      {
        id: 'ap-once',
        type: 'button',
        text: approveTxt,
        width: textWidth(approveTxt),
        buttonSurface: 'sheet',
        intent: 'success',
        disabled: Boolean(prompt.busy),
        onActivate: () => onDecision('once'),
      },
      ...(showAutoBtn
        ? [{
            id: 'ap-auto',
            type: 'button',
            text: autoTxt,
            width: textWidth(autoTxt),
            buttonSurface: 'sheet',
            disabled: Boolean(prompt.busy),
            onActivate: () => onDecision('session'),
          }]
        : []),
      {
        id: 'ap-deny',
        type: 'button',
        text: denyTxt,
        width: textWidth(denyTxt),
        buttonSurface: 'sheet',
        intent: 'danger',
        disabled: Boolean(prompt.busy),
        onActivate: () => onDecision('deny'),
      },
    ];
    const btnRows = layoutButtonRows(rawButtons, innerX, innerW);

    const cmdScrollW = Math.max(6, width - 3);
    const cmdLineW = Math.max(4, cmdScrollW - 3);
    const cmdLines = wrapWords(prompt.command || '', cmdLineW);

    const fixedRows = 1 + btnRows.length; // header + buttons
    const wantGap = maxBodyH >= fixedRows + 2 ? 1 : 0;
    const availCmdH = Math.max(1, Math.min(6, maxBodyH - fixedRows - wantGap));
    const cmdH = Math.max(1, Math.min(cmdLines.length, availCmdH));
    const bodyHeight = Math.min(maxBodyH, 1 + cmdH + wantGap + btnRows.length);
    const dividerY = height - 1 - bodyHeight - 1;
    if (dividerY < minTopY) return null;

    const hdrY = dividerY + 1;
    const separator = ' · ';
    const sepW = textWidth(separator);
    // Leave room for the separator and at least a bracketed ellipsis.
    const showLink = hasChatLink && headerAvailW >= sepW + 4;
    const title = fitText(approvalTitle, headerAvailW - (showLink ? sepW + 3 : 0), true);
    const titleW = textWidth(title);
    const items = [{
      id: 'sheet-title', type: 'rich', x: innerX, y: hdrY, width: titleW,
      runs: [{ text: title, color: PALETTE.foreground, bold: true }],
    }];
    let x = innerX + titleW;
    const endX = innerX + headerAvailW;
    if (showLink) {
      items.push({ id: 'ap-separator', type: 'text', x, y: hdrY, text: separator, color: PALETTE.muted });
      x += sepW;
      const text = '[' + fitText(sessionTitle, endX - x - 2, true) + ']';
      items.push({
        id: 'ap-session', type: 'link', x, y: hdrY, text, href: sessionRef,
        buttonSurface: 'header', label: 'открыть диалог ' + sessionTitle,
        onActivate: (event) => {
          event?.preventDefault();
          return onOpenSession(sessionRef);
        },
      });
      x += textWidth(text);
    }
    const meta = [!showLink && sessionTitle, deviceDisplay, prompt.root].filter(Boolean).join(separator);
    if (meta && endX - x > sepW + 1) {
      items.push({
        id: 'ap-meta', type: 'text', x, y: hdrY, width: endX - x,
        text: fitText(separator + meta, endX - x, true), color: PALETTE.muted,
      });
    }

    items.push(
      {
        id: 'sheet-toggle',
        type: 'button',
        x: collapseX,
        y: hdrY,
        text: collapseTxt,
        buttonSurface: 'header',
        label: 'свернуть разрешение',
        onActivate: onToggleCollapse,
      },
      {
        id: 'ap-command',
        type: 'scroll',
        x: innerX,
        y: hdrY + 1,
        width: cmdScrollW,
        height: cmdH,
        contentRows: Math.max(cmdH, cmdLines.length),
        label: 'команда',
        items: cmdLines.map((text, i) => ({
          id: `ap-cl-${i}`,
          type: 'text',
          x: 1,
          y: i,
          width: cmdLineW,
          text,
          color: PALETTE.codeInk,
        })),
      },
    );

    const btnStartY = height - 1 - btnRows.length;
    btnRows.forEach((row, ri) => {
      for (const b of row) {
        items.push({ ...b, y: btnStartY + ri });
      }
    });

    return {
      kind,
      collapsed: false,
      dividerY,
      bodyHeight,
      totalHeight: bodyHeight + 1,
      items,
    };
  }

  if (kind === 'question') {
    const { form, onSubmit, onDecline, onFocusInput, draw } = opts;
    if (!form || !Array.isArray(form.questions) || !form.questions.length) return null;

    if (!Array.isArray(form.otherChecked)) {
      form.otherChecked = form.questions.map(() => false);
    }

    // Integrate right scrollbar into the pane's right border (x=innerX, width=width-innerX -> rail at width-1)
    const scrollW = Math.max(8, width - innerX);
    const contentW = Math.max(6, scrollW - 2);
    const qW = contentW;
    const optW = Math.max(6, contentW - 1);
    const scrollItems = [];
    let sy = 0;

    form.questions.forEach((q, qi) => {
      const sel = form.answers[qi] || (q.multiSelect ? [] : '');
      const otherVal = form.others[qi] || '';
      const otherPicked = Boolean(form.otherChecked[qi]);
      const qTitle = `${form.questions.length > 1 ? `${qi + 1}. ` : ''}${q.question}${q.multiSelect ? ' · можно несколько' : ''}`;
      const qLines = wrapWords(qTitle, qW);
      qLines.forEach((ql, li) => {
        scrollItems.push({
          id: `aq-q-${qi}-${li}`,
          type: 'rich',
          x: 0,
          y: sy++,
          width: qW,
          runs: [{ text: ql, color: PALETTE.foreground, bold: true }],
        });
      });

      (q.options || []).forEach((opt, oi) => {
        const optLabel = (typeof opt === 'string' ? opt : String(opt?.label || opt?.title || '')).replace(/\r\n?/g, '\n');
        const optVal =
          Array.isArray(q.optionValues) && q.optionValues[oi] !== undefined
            ? String(q.optionValues[oi])
            : optLabel;
        const isPicked = q.multiSelect
          ? Array.isArray(sel) && (sel.includes(optVal) || sel.includes(optLabel))
          : !otherPicked && (sel === optVal || sel === optLabel);
        const prefix = q.multiSelect ? (isPicked ? '(✓) ' : '( ) ') : isPicked ? '(●) ' : '( ) ';
        const prefixW = textWidth(prefix);
        const optLabelW = Math.max(1, optW - prefixW);
        const wrappedOpt = wrapWords(optLabel, optLabelW);
        const indent = ' '.repeat(prefixW);
        const optText = wrappedOpt
          .map((line, li) => (li === 0 ? `${prefix}${line}` : `${indent}${line}`))
          .join('\n');
        scrollItems.push({
          id: `aq-opt-${qi}-${oi}`,
          type: 'button',
          x: 1,
          y: sy,
          width: optW,
          height: wrappedOpt.length,
          wrap: true,
          ellipsis: false,
          fullHitWidth: true,
          text: optText,
          label: `${prefix}${optLabel}`,
          buttonSurface: 'sheet',
          onActivate: () => {
            if (q.multiSelect) {
              const cur = Array.isArray(form.answers[qi]) ? [...form.answers[qi]] : [];
              const idx = cur.indexOf(optVal);
              if (idx >= 0) cur.splice(idx, 1);
              else cur.push(optVal);
              form.answers[qi] = cur;
            } else {
              form.answers[qi] = isPicked ? '' : optVal;
              form.otherChecked[qi] = false;
            }
            draw?.();
          },
        });
        sy += wrappedOpt.length;
      });

      if (q.allowOther !== false) {
        const otherBulletTxt = q.multiSelect
          ? otherPicked
            ? '(✓) другое:'
            : '( ) другое:'
          : otherPicked
            ? '(●) другое:'
            : '( ) другое:';
        const otherBulletW = textWidth(otherBulletTxt);
        scrollItems.push(
          {
            id: `aq-obtn-${qi}`,
            type: 'button',
            x: 1,
            y: sy,
            width: otherBulletW,
            text: otherBulletTxt,
            buttonSurface: 'sheet',
            label: `выбрать свой вариант для вопроса ${qi + 1}`,
            onActivate: () => {
              const next = !form.otherChecked[qi];
              form.otherChecked[qi] = next;
              if (next && !q.multiSelect) form.answers[qi] = '';
              draw?.();
              if (next) onFocusInput?.(`aq-other-${qi}`);
            },
          },
          {
            id: `aq-other-${qi}`,
            type: 'input',
            x: 1 + otherBulletW + 1,
            y: sy,
            width: Math.max(8, contentW - otherBulletW - 2),
            value: otherVal,
            placeholder: 'свой вариант…',
            label: `свой ответ на вопрос ${qi + 1}`,
            maxLength: 200,
            onInput: (v) => {
              form.others[qi] = v;
              const hasTxt = Boolean(String(v || '').trim());
              if (hasTxt && !form.otherChecked[qi]) {
                form.otherChecked[qi] = true;
                if (!q.multiSelect) form.answers[qi] = '';
                draw?.();
              } else if (!hasTxt && form.otherChecked[qi]) {
                form.otherChecked[qi] = false;
                draw?.();
              }
            },
          }
        );
        sy += 2;
      } else {
        sy += 1;
      }
    });

    const sendTxt = form.busy ? '[отправка…]' : '[отправить ответ]';
    const declineTxt = '[не буду отвечать]';
    const rawButtons = [
      {
        id: 'aq-send',
        type: 'button',
        text: sendTxt,
        width: textWidth(sendTxt),
        disabled: Boolean(form.busy),
        buttonSurface: 'sheet',
        intent: 'success',
        onActivate: onSubmit,
      },
      ...(onDecline
        ? [{
            id: 'aq-decline',
            type: 'button',
            text: declineTxt,
            width: textWidth(declineTxt),
            disabled: Boolean(form.busy),
            buttonSurface: 'sheet',
            intent: 'danger',
            onActivate: onDecline,
          }]
        : []),
    ];
    const btnRows = layoutButtonRows(rawButtons, innerX, innerW);

    const contentRows = Math.max(1, sy > 0 ? sy - 1 : 1);
    const fixedRows = 1 + btnRows.length;
    // Shared messages + question area spans rows (minTopY - 1)..(height - 2) => height - minTopY rows.
    // Keep total question sheet height (divider + header + scroll + gap + buttons) <= 60% of that shared area.
    const sharedRows = Math.max(0, height - minTopY);
    const maxShareTotalH = Math.floor(sharedRows * QUESTION_SHEET_MAX_SHARE);
    const maxQuestionBodyH = Math.min(maxBodyH, Math.max(fixedRows + 1, maxShareTotalH - 1));
    const wantGap = maxQuestionBodyH >= fixedRows + 2 ? 1 : 0;
    const maxScrollH = Math.max(
      1,
      Math.min(
        QUESTION_SHEET_MAX_SCROLL_ROWS,
        maxQuestionBodyH - fixedRows - wantGap,
      ),
    );
    const scrollH = Math.max(1, Math.min(contentRows, maxScrollH));
    const bodyHeight = Math.min(maxQuestionBodyH, 1 + scrollH + wantGap + btnRows.length);
    const dividerY = height - 1 - bodyHeight - 1;
    if (dividerY < minTopY) return null;

    const hdrY = dividerY + 1;
    const baseTitle = 'вопрос';
    const baseW = textWidth(baseTitle);
    const runs = [{ text: fitText(baseTitle, headerAvailW, true), color: PALETTE.foreground, bold: true }];
    if (form.questions.length > 1 && headerAvailW > baseW + 4) {
      runs.push({ text: fitText(` · ${form.questions.length}`, headerAvailW - baseW, true), color: PALETTE.muted });
    }

    const items = [
      {
        id: 'sheet-title',
        type: 'rich',
        x: innerX,
        y: hdrY,
        width: headerAvailW,
        runs,
      },
      {
        id: 'sheet-toggle',
        type: 'button',
        x: collapseX,
        y: hdrY,
        text: collapseTxt,
        buttonSurface: 'header',
        label: 'свернуть вопрос',
        onActivate: onToggleCollapse,
      },
      {
        id: 'aq-scroll',
        type: 'scroll',
        x: innerX,
        y: hdrY + 1,
        width: scrollW,
        height: scrollH,
        label: 'варианты ответа',
        contentRows: Math.max(scrollH, contentRows),
        items: scrollItems,
      },
    ];

    const btnStartY = height - 1 - btnRows.length;
    btnRows.forEach((row, ri) => {
      for (const b of row) {
        items.push({ ...b, y: btnStartY + ri });
      }
    });

    return {
      kind,
      collapsed: false,
      dividerY,
      bodyHeight,
      totalHeight: bodyHeight + 1,
      items,
    };
  }

  return null;
}
