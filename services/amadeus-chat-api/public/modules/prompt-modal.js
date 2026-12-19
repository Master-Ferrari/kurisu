import { fitText, textWidth, wrapWords } from '../framemono/grid.js';
import { PALETTE } from './constants.js';
import { actionButton } from './ui-actions.js';
import {
  DEFAULT_PROMPT_HASHES,
  DEFAULT_PROMPT_TEMPLATES,
  MAX_PROMPT_TEMPLATE_LEN,
  PROMPT_TAGS,
  hashPromptTemplate,
  renderPromptTemplate,
} from './prompt-templates.js?v=1.0.6';

function countBracketDelta(line) {
  let delta = 0;
  let inQuote = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inQuote) {
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '"') {
        inQuote = false;
      }
      continue;
    }
    if (ch === '"') {
      inQuote = true;
    } else if (ch === '[') {
      delta += 1;
    } else if (ch === ']') {
      delta -= 1;
    }
  }
  return delta;
}

function modalCloseBtn(id, w, onActivate) {
  return (
    actionButton('close', { id, x: w - 5, y: 0, room: 3, onActivate }) || {
      id,
      type: 'button',
      x: w - 5,
      y: 0,
      text: '[×]',
      label: 'закрыть',
      bg: PALETTE.background,
      onActivate,
    }
  );
}

function modalFooterPair(w, h, cancel, ok, dotId = 'sp-act-dot') {
  const okW = textWidth(ok.text);
  const cancelW = textWidth(cancel.text);
  let okX = Math.max(2, w - okW - 2);
  let dotX = okX - 3;
  let cancelX = dotX - cancelW;
  let dotText = ' · ';
  let dotW = 3;
  if (cancelX < 2) {
    cancelX = 2;
    if (cancelX + cancelW + 3 + okW <= w - 1) {
      dotX = cancelX + cancelW;
      okX = dotX + 3;
    } else if (cancelX + cancelW + 1 + okW <= w - 1) {
      dotText = '·';
      dotW = 1;
      dotX = cancelX + cancelW;
      okX = dotX + 1;
    } else {
      dotText = '';
      okX = Math.max(cancelX + cancelW + 1, w - okW - 1);
    }
  }
  const res = [{ ...cancel, type: 'button', x: cancelX, y: h - 1, bg: PALETTE.background }];
  if (dotText) {
    res.push({
      id: dotId,
      type: 'text',
      x: dotX,
      y: h - 1,
      width: dotW,
      text: dotText,
      color: PALETTE.muted,
      bg: PALETTE.background,
    });
  }
  res.push({ ...ok, type: 'button', x: okX, y: h - 1, bg: PALETTE.background });
  return res;
}

function buildLocalPreviewFallback(slot, template, simulateChanges, engine = 'codex') {
  const sampleValues = {};
  for (const t of PROMPT_TAGS) {
    if (t.id === 'сообщение' || t.block) continue;
    if (slot === 'step') {
      if (t.id === 'автоназвание') {
        sampleValues[t.id] = '';
      } else if (t.dynamicInStep && !simulateChanges) {
        sampleValues[t.id] = '';
      } else {
        sampleValues[t.id] = t.sample;
      }
    } else {
      sampleValues[t.id] = t.sample;
    }
  }
  return renderPromptTemplate(template, sampleValues, {
    messageText: 'Привет, проверь пожалуйста задачу.',
    engine,
  });
}

function insertTagIntoEditor(m, tagOrToken, draw) {
  const token = typeof tagOrToken === 'string' ? tagOrToken : String(tagOrToken?.token || '');
  const closeToken = typeof tagOrToken === 'object' && tagOrToken?.closeToken ? String(tagOrToken.closeToken) : '';
  const slot = m.slot === 'step' ? 'step' : 'start';
  const cur = String(m.draft?.[slot] ?? '');
  let next = cur;
  let nextCaret = null;

  if (typeof document !== 'undefined' && m.mode === 'editor') {
    const el = document.querySelector('textarea[data-fm-id="sp-editor"]');
    if (el && typeof el.selectionStart === 'number' && typeof el.selectionEnd === 'number') {
      const start = Math.max(0, Math.min(cur.length, el.selectionStart));
      const end = Math.max(start, Math.min(cur.length, el.selectionEnd));
      const before = cur.slice(0, start);
      const selected = cur.slice(start, end);
      const after = cur.slice(end);
      const needLeadNl = before.length > 0 && !before.endsWith('\n') && !before.endsWith(' ');
      if (closeToken) {
        const inner = selected ? `\n${selected}\n` : '\n\n';
        const ins = (needLeadNl ? '\n' : '') + token + inner + closeToken;
        next = (before + ins + after).slice(0, MAX_PROMPT_TEMPLATE_LEN);
        const insideOffset = (needLeadNl ? 1 : 0) + token.length + 1 + selected.length;
        nextCaret = Math.min(next.length, start + insideOffset);
      } else {
        const ins = (needLeadNl ? '\n' : '') + token;
        next = (before + ins + after).slice(0, MAX_PROMPT_TEMPLATE_LEN);
        nextCaret = Math.min(next.length, start + ins.length);
      }
    }
  }

  if (next === cur) {
    const trimmedRight = cur.replace(/[ \t]+$/, '');
    const sep = trimmedRight.length === 0 ? '' : trimmedRight.endsWith('\n') ? '' : '\n';
    const body = closeToken ? `${token}\n\n${closeToken}` : token;
    next = (trimmedRight + sep + body).slice(0, MAX_PROMPT_TEMPLATE_LEN);
  }

  m.draft[slot] = next;
  m.mode = 'editor';
  m.previewKey = '';
  draw();

  if (nextCaret !== null && typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => {
      const el = document.querySelector('textarea[data-fm-id="sp-editor"]');
      if (el) {
        try {
          el.focus();
          el.setSelectionRange(nextCaret, nextCaret);
        } catch {}
      }
    });
  }
}

export function buildPromptTemplatesModal(ctx, m) {
  const { state, api, draw, showNotice, activeSession } = ctx;
  const defaults = m.defaults || DEFAULT_PROMPT_TEMPLATES;
  const defaultHashes =
    m.defaultHashes && typeof m.defaultHashes === 'object'
      ? {
          start: String(m.defaultHashes.start || hashPromptTemplate(defaults.start)),
          step: String(m.defaultHashes.step || hashPromptTemplate(defaults.step)),
        }
      : defaults === DEFAULT_PROMPT_TEMPLATES
        ? DEFAULT_PROMPT_HASHES
        : {
            start: hashPromptTemplate(defaults.start),
            step: hashPromptTemplate(defaults.step),
          };
  const tags = Array.isArray(m.tags) && m.tags.length ? m.tags : PROMPT_TAGS;
  const slot = m.slot === 'step' ? 'step' : 'start';
  const mode = m.mode || 'editor';
  const draft = m.draft || { start: defaults.start, step: defaults.step };
  const initial = m.initial || { start: defaults.start, step: defaults.step };
  const initialBaseHashes = {
    start: String(m.initialBaseHashes?.start ?? m.baseHashes?.start ?? defaultHashes.start),
    step: String(m.initialBaseHashes?.step ?? m.baseHashes?.step ?? defaultHashes.step),
  };
  const baseHashes = {
    start: String(m.baseHashes?.start ?? initialBaseHashes.start),
    step: String(m.baseHashes?.step ?? initialBaseHashes.step),
  };
  const curText = String(draft[slot] ?? '');

  const isAdmin = Boolean(state.me?.isAdmin || state.me?.role === 'admin');
  const isDirty =
    String(draft.start ?? '') !== String(initial.start ?? '') ||
    String(draft.step ?? '') !== String(initial.step ?? '');
  const isDiffFromDefaults =
    String(draft.start ?? '') !== String(defaults.start ?? '') ||
    String(draft.step ?? '') !== String(defaults.step ?? '');
  const isSlotCustom = curText !== String(defaults[slot] ?? '');
  const effectiveSlotBaseHash =
    curText === String(initial[slot] ?? '') ? initialBaseHashes[slot] : baseHashes[slot];
  const hasSlotDefaultUpdate =
    isSlotCustom && Boolean(effectiveSlotBaseHash) && effectiveSlotBaseHash !== defaultHashes[slot];

  const w = Math.max(32, Math.min(state.cols - 4, 108));
  const h = Math.max(16, Math.min(state.rows - 2, 34));
  const x = Math.floor((state.cols - w) / 2);
  const y = Math.max(1, Math.floor((state.rows - h) / 2));
  const maxTagBtnW = tags.reduce(
    (maxW, tag) => Math.max(maxW, textWidth(`[● ${tag.token}]`)),
    16
  );
  const twoCol = w >= Math.max(66, Math.min(22, maxTagBtnW) + 44);

  const dismiss = () => {
    if (m.saving) return;
    state.modal = null;
    draw();
  };

  const requestLivePreview = () => {
    const sim = m.simulateChanges !== false;
    const sess = activeSession?.();
    const sessionKey = sess && !sess.legacy ? sess.key : '';
    const cacheKey = `${slot}|${sim ? 1 : 0}|${sessionKey}|${curText}`;
    if (m.previewKey === cacheKey || m.previewReqKey === cacheKey) return;
    m.previewReqKey = cacheKey;
    m.previewLoading = true;
    m.previewError = '';
    const reqId = (m.previewSeq = (m.previewSeq || 0) + 1);
    api('/app/api/prompt-templates/preview', {
      method: 'POST',
      body: JSON.stringify({
        slot,
        template: curText,
        sessionKey,
        clientId: state.clientId || '',
        simulateChanges: sim,
      }),
    })
      .then((res) => {
        if (state.modal !== m || m.previewSeq !== reqId) return;
        m.previewKey = cacheKey;
        m.previewReqKey = '';
        m.previewLoading = false;
        m.previewData = res;
        draw();
      })
      .catch((err) => {
        if (state.modal !== m || m.previewSeq !== reqId) return;
        m.previewReqKey = '';
        m.previewLoading = false;
        m.previewError = err?.message || 'не удалось загрузить предпросмотр';
        draw();
      });
  };

  if (mode === 'preview' && !m.loading) {
    requestLivePreview();
  }

  const commitSave = async () => {
    if (m.saving || m.loading || !isDirty) return;
    m.saving = true;
    m.savingMode = 'self';
    m.error = '';
    draw();
    const saveBaseHashes = {
      start:
        String(draft.start ?? '') === String(initial.start ?? '')
          ? initialBaseHashes.start
          : baseHashes.start,
      step:
        String(draft.step ?? '') === String(initial.step ?? '')
          ? initialBaseHashes.step
          : baseHashes.step,
    };
    try {
      const res = await api('/app/api/prompt-templates', {
        method: 'POST',
        body: JSON.stringify({
          start: String(draft.start ?? ''),
          step: String(draft.step ?? ''),
          baseHashes: saveBaseHashes,
        }),
      });
      if (state.modal === m) {
        m.saving = false;
        m.savingMode = '';
        if (res.defaults) {
          m.defaults = { ...res.defaults };
        }
        m.initial = { start: res.start, step: res.step };
        m.draft = { start: res.start, step: res.step };
        if (res.baseHashes) {
          m.initialBaseHashes = { ...res.baseHashes };
          m.baseHashes = { ...res.baseHashes };
        }
        if (res.defaultHashes) {
          m.defaultHashes = { ...res.defaultHashes };
        }
        state.modal = null;
      }
      showNotice(res.isCustom ? 'системный промпт сохранён' : 'восстановлен стандартный промпт');
      draw();
    } catch (err) {
      if (state.modal === m) {
        m.saving = false;
        m.savingMode = '';
        m.error = err?.message || 'ошибка сохранения';
        draw();
      }
    }
  };

  const commitSaveAll = async () => {
    if (!isAdmin || m.saving || m.loading || !isDiffFromDefaults) return;
    m.saving = true;
    m.savingMode = 'all';
    m.error = '';
    draw();
    try {
      const res = await api('/app/api/prompt-templates/defaults', {
        method: 'POST',
        body: JSON.stringify({
          start: String(draft.start ?? ''),
          step: String(draft.step ?? ''),
        }),
      });
      if (state.modal === m) {
        m.saving = false;
        m.savingMode = '';
        if (res.defaults) {
          m.defaults = { ...res.defaults };
        }
        m.initial = { start: res.start, step: res.step };
        m.draft = { start: res.start, step: res.step };
        if (res.baseHashes) {
          m.initialBaseHashes = { ...res.baseHashes };
          m.baseHashes = { ...res.baseHashes };
        }
        if (res.defaultHashes) {
          m.defaultHashes = { ...res.defaultHashes };
        }
        state.modal = null;
      }
      showNotice('системный промпт сохранён для всех');
      draw();
    } catch (err) {
      if (state.modal === m) {
        m.saving = false;
        m.savingMode = '';
        m.error = err?.message || 'ошибка сохранения для всех';
        draw();
      }
    }
  };

  const resetActiveSlot = () => {
    if (m.saving || m.loading || !isSlotCustom) return;
    m.draft[slot] = defaults[slot];
    m.baseHashes = { ...baseHashes, [slot]: defaultHashes[slot] };
    m.previewKey = '';
    draw();
  };

  // Layout geometry
  const innerW = w - 4;
  const adminPrefix = 'админ: ';
  const adminPrefixW = textWidth(adminPrefix);
  const saveAllTxt = m.savingMode === 'all' ? '[сохранение…]' : '[сохранить для всех]';
  const adminFullW = adminPrefixW + textWidth(saveAllTxt);
  const adminOwnRow = isAdmin && innerW < adminFullW + 24;
  const rightW = twoCol ? Math.min(Math.max(18, maxTagBtnW + 2), Math.floor(innerW * 0.25)) : innerW;
  const leftW = twoCol ? Math.max(24, innerW - rightW - 1) : w - 2;
  const sepX = 2 + leftW - 1;
  const rightX = sepX + 2;
  const toolbarY = 2;
  const modeOnSameRow = w >= 62;
  const modeY = modeOnSameRow ? toolbarY : toolbarY + 1;
  const showStepSimRow = slot === 'step' && mode === 'preview';
  const subY = modeY + 1;
  const divY = showStepSimRow ? subY + 1 : modeY + 1;
  const bodyY = divY + 1;
  const adminY = h - 2;
  const footerInfoY = adminOwnRow ? h - 3 : h - 2;
  const footerDivY = footerInfoY - 1;
  const bodyH = Math.max(4, footerDivY - bodyY);

  const items = [
    {
      id: 'sp-box',
      type: 'box',
      x: 0,
      y: 0,
      width: w,
      height: h,
      title: fitText('системный промпт Amadeus', Math.max(10, w - 10), true),
      color: PALETTE.muted,
      dividers: [divY, footerDivY],
    },
    modalCloseBtn('sp-close', w, dismiss),
  ];

  // Slot tabs
  const startLabel = slot === 'start' ? '[● на старт]' : '[на старт]';
  const stepLabel = slot === 'step' ? '[● на шаг]' : '[на шаг]';
  const startW = textWidth(startLabel);
  items.push(
    {
      id: 'sp-tab-start',
      type: 'button',
      x: 2,
      y: toolbarY,
      text: startLabel,
      label: 'шаблон на старт диалога',
      color: slot === 'start' ? PALETTE.foreground : PALETTE.muted,
      bold: slot === 'start',
      onActivate: () => {
        if (m.slot === 'start') return;
        m.slot = 'start';
        m.previewKey = '';
        draw();
      },
    },
    {
      id: 'sp-tab-step',
      type: 'button',
      x: 2 + startW + 1,
      y: toolbarY,
      text: stepLabel,
      label: 'шаблон на каждый шаг',
      color: slot === 'step' ? PALETTE.foreground : PALETTE.muted,
      bold: slot === 'step',
      onActivate: () => {
        if (m.slot === 'step') return;
        m.slot = 'step';
        m.previewKey = '';
        draw();
      },
    }
  );

  // Mode buttons (right aligned on wide, second row on narrow)
  const modeButtons = [
    { id: 'editor', txt: mode === 'editor' ? '[● редактор]' : '[редактор]', label: 'режим редактора' },
    { id: 'preview', txt: mode === 'preview' ? '[● предпросмотр]' : '[предпросмотр]', label: 'режим предпросмотра' },
    ...(!twoCol
      ? [{ id: 'tags', txt: mode === 'tags' ? '[● теги]' : '[теги]', label: 'список тегов' }]
      : []),
  ];
  const totalModeW = modeButtons.reduce((acc, b, i) => acc + textWidth(b.txt) + (i > 0 ? 1 : 0), 0);
  let mx = modeOnSameRow ? Math.max(2 + startW + textWidth(stepLabel) + 3, w - 2 - totalModeW) : 2;
  for (const mb of modeButtons) {
    items.push({
      id: `sp-mode-${mb.id}`,
      type: 'button',
      x: mx,
      y: modeY,
      text: mb.txt,
      label: mb.label,
      color: mode === mb.id ? PALETTE.foreground : PALETTE.muted,
      bold: mode === mb.id,
      onActivate: () => {
        m.mode = mb.id;
        if (mb.id === 'preview') m.previewKey = '';
        draw();
      },
    });
    mx += textWidth(mb.txt) + 1;
  }

  // Contextual step preview toggle (only when viewing step preview)
  if (showStepSimRow) {
    const simOn = m.simulateChanges !== false;
    const simTxt = simOn ? '[при смене среды]' : '[обычный шаг]';
    const simW = textWidth(simTxt);
    const hintText = fitText(
      simOn ? 'показано как при смене среды и с файлами' : 'показано как на обычном шаге без смены среды',
      Math.max(8, innerW - simW - 2),
      true
    );
    items.push(
      {
        id: 'sp-sim-toggle',
        type: 'button',
        x: 2,
        y: subY,
        text: simTxt,
        label: 'переключить режим предпросмотра шага',
        onActivate: () => {
          m.simulateChanges = !simOn;
          m.previewKey = '';
          draw();
        },
      },
      {
        id: 'sp-sub',
        type: 'text',
        x: 2 + simW + 1,
        y: subY,
        width: Math.max(8, innerW - simW - 1),
        text: hintText,
        color: PALETTE.dim,
      }
    );
  }

  // Helper to build compact clickable tag list items
  const buildTagsScrollItems = (listW) => {
    const out = [];
    let ry = 0;
    const btnMaxW = Math.max(10, listW);
    tags.forEach((tag, idx) => {
      const used = curText.includes(tag.token);
      const innerBtn = used ? `● ${tag.token}` : `+ ${tag.token}`;
      const btnText = `[${fitText(innerBtn, Math.max(4, btnMaxW - 2), true)}]`;
      out.push({
        id: `sp-tag-btn-${idx}`,
        type: 'button',
        x: 0,
        y: ry++,
        text: btnText,
        label: tag.desc ? `вставить ${tag.token} — ${tag.desc}` : `вставить ${tag.token}`,
        color: used ? PALETTE.foreground : PALETTE.muted,
        onActivate: () => insertTagIntoEditor(m, tag, draw),
      });
    });
    return { scrollItems: out, contentRows: Math.max(1, ry) };
  };

  // Vertical column divider painted BEFORE editor/preview so their embedded scrollbar rail overlays it
  if (twoCol && !m.loading) {
    items.push({
      id: 'sp-vsep-top',
      type: 'text',
      x: sepX,
      y: divY,
      width: 1,
      text: '┬',
      color: PALETTE.muted,
      bg: PALETTE.background,
    });
    for (let sy = bodyY; sy < footerDivY; sy++) {
      items.push({
        id: `sp-vsep-${sy}`,
        type: 'text',
        x: sepX,
        y: sy,
        width: 1,
        text: '│',
        color: PALETTE.muted,
      });
    }
    items.push({
      id: 'sp-vsep-bot',
      type: 'text',
      x: sepX,
      y: footerDivY,
      width: 1,
      text: '┴',
      color: PALETTE.muted,
      bg: PALETTE.background,
    });
  }

  // Main body
  if (m.loading) {
    items.push({
      id: 'sp-loading',
      type: 'text',
      x: 2,
      y: bodyY + 1,
      width: innerW,
      text: 'загрузка шаблонов…',
      color: PALETTE.muted,
    });
  } else if (mode === 'editor') {
    items.push({
      id: 'sp-editor',
      type: 'textarea',
      x: 2,
      y: bodyY,
      width: leftW,
      height: bodyH,
      noUnderline: true,
      enterNewline: true,
      placeholder: 'текст промпта и [теги]…',
      label: slot === 'start' ? 'шаблон на старт' : 'шаблон на шаг',
      value: curText,
      onInput: (val) => {
        m.draft[slot] = String(val ?? '').slice(0, MAX_PROMPT_TEMPLATE_LEN);
        m.previewKey = '';
        draw();
      },
    });
  } else if (mode === 'preview') {
    const simOn = m.simulateChanges !== false;
    const sess = activeSession?.();
    const sessionKey = sess && !sess.legacy ? sess.key : '';
    const expectedKey = `${slot}|${simOn ? 1 : 0}|${sessionKey}|${curText}`;
    const hasFreshLive = m.previewKey === expectedKey && m.previewData;
    const previewText = hasFreshLive
      ? String(m.previewData.rendered ?? '')
      : buildLocalPreviewFallback(slot, curText, simOn, sess?.engine || 'codex');

    const previewItems = [];
    let py = 0;
    const prevW = Math.max(12, leftW - 2);
    const metaLine = m.previewLoading
      ? 'обновление живого предпросмотра…'
      : hasFreshLive && m.previewData.hasLiveSession
        ? `живой предпросмотр · ${m.previewData.sessionTitle || 'текущий чат'} · ${m.previewData.engine}`
        : m.previewError
          ? `пример предпросмотра · ${m.previewError}`
          : `пример предпросмотра · ${m.previewData?.engine || 'codex'}`;
    previewItems.push({
      id: 'sp-prev-meta',
      type: 'text',
      x: 0,
      y: py++,
      width: prevW,
      text: fitText(metaLine, prevW, true),
      color: PALETTE.dim,
    });
    py += 1;

    if (!previewText.trim()) {
      previewItems.push({
        id: 'sp-prev-empty',
        type: 'text',
        x: 0,
        y: py++,
        width: prevW,
        text: 'пусто — отправится только сообщение пользователя',
        color: PALETTE.dim,
      });
    } else {
      const rawLines = previewText.split('\n');
      let lineIdx = 0;
      let bracketDepth = 0;
      for (const rawLine of rawLines) {
        if (!rawLine.trim()) {
          py += 1;
          bracketDepth = 0;
          continue;
        }
        const trimmed = rawLine.trimStart();
        const startsBlock = bracketDepth === 0 && trimmed.startsWith('[');
        const isBracketBlock = bracketDepth > 0 || startsBlock;
        if (isBracketBlock) {
          bracketDepth = Math.max(0, bracketDepth + countBracketDelta(rawLine));
        }
        const leadIndent = rawLine.length - trimmed.length;
        const isBullet = /^- /.test(trimmed);
        const wrapped =
          isBullet && prevW >= 12
            ? wrapWords(trimmed.slice(2), Math.max(8, prevW - leadIndent - 2)).map(
                (l, i) => ' '.repeat(leadIndent) + (i === 0 ? '- ' : '  ') + l
              )
            : wrapWords(rawLine, prevW);
        for (const wl of wrapped) {
          previewItems.push({
            id: `sp-prev-l-${lineIdx++}`,
            type: 'text',
            x: 0,
            y: py++,
            width: prevW,
            text: wl,
            color: isBracketBlock ? PALETTE.muted : PALETTE.foreground,
          });
        }
      }
    }

    items.push({
      id: 'sp-preview-scroll',
      type: 'scroll',
      x: 2,
      y: bodyY,
      width: leftW,
      height: bodyH,
      label: 'предпросмотр системного промпта',
      contentRows: Math.max(bodyH, py),
      items: previewItems,
    });
  } else if (!twoCol && mode === 'tags') {
    const { scrollItems, contentRows } = buildTagsScrollItems(innerW);
    items.push({
      id: 'sp-tags-scroll',
      type: 'scroll',
      x: 2,
      y: bodyY,
      width: innerW,
      height: bodyH,
      label: 'список тегов',
      contentRows: Math.max(bodyH, contentRows),
      items: scrollItems,
    });
  }

  // Right column: compact clickable tag list on wide screens
  if (twoCol && !m.loading) {
    const { scrollItems, contentRows } = buildTagsScrollItems(rightW);
    items.push({
      id: 'sp-tags-scroll',
      type: 'scroll',
      x: rightX,
      y: bodyY,
      width: rightW,
      height: bodyH,
      label: 'список тегов',
      contentRows: Math.max(bodyH, contentRows),
      items: scrollItems,
    });
  }

  // Status line above footer (+ admin save-for-all control)
  const adminX = isAdmin ? Math.max(2, w - 2 - adminFullW) : w;
  const statusW = isAdmin && !adminOwnRow ? Math.max(8, adminX - 4) : innerW;
  const statusTxt = m.error
    ? m.error
    : m.saving
      ? m.savingMode === 'all'
        ? 'сохранение для всех…'
        : 'сохранение…'
      : isDirty
        ? `${curText.length} симв. · есть несохранённые изменения`
        : isSlotCustom && hasSlotDefaultUpdate
          ? `${curText.length} симв. · свой шаблон · стандарт обновлён`
          : isSlotCustom
            ? `${curText.length} симв. · свой шаблон`
            : `${curText.length} симв. · стандартный шаблон`;
  items.push({
    id: 'sp-status',
    type: 'text',
    x: 2,
    y: footerInfoY,
    width: statusW,
    text: fitText(statusTxt, statusW, true),
    color: m.error ? PALETTE.negative : PALETTE.dim,
  });

  if (isAdmin) {
    items.push(
      {
        id: 'sp-admin-label',
        type: 'text',
        x: adminX,
        y: adminY,
        width: adminPrefixW,
        text: adminPrefix,
        color: PALETTE.muted,
      },
      {
        id: 'sp-save-all',
        type: 'button',
        x: adminX + adminPrefixW,
        y: adminY,
        text: saveAllTxt,
        label: 'сохранить системный промпт как стандарт для всех',
        intent: 'success',
        disabled: Boolean(m.saving || m.loading || !isDiffFromDefaults),
        onActivate: commitSaveAll,
      }
    );
  }

  // Footer buttons: left [сбросить] / [сбросить и обновить], right [отмена] · [сохранить]
  const footerPair = modalFooterPair(
    w,
    h,
    { id: 'sp-cancel', text: '[отмена]', label: 'отмена', disabled: Boolean(m.saving), onActivate: dismiss },
    {
      id: 'sp-save',
      text: m.savingMode === 'self' ? '[сохранение…]' : '[сохранить]',
      label: 'сохранить системный промпт',
      intent: 'success',
      disabled: Boolean(m.saving || m.loading || !isDirty),
      onActivate: commitSave,
    },
    'sp-act-dot'
  );
  const cancelX = footerPair[0]?.x ?? w;
  const resetRoom = Math.max(0, cancelX - 3);
  const resetTxt = hasSlotDefaultUpdate
    ? resetRoom >= textWidth('[сбросить и обновить]')
      ? '[сбросить и обновить]'
      : resetRoom >= textWidth('[обновить]')
        ? '[обновить]'
        : '[сброс]'
    : resetRoom >= textWidth('[сбросить]')
      ? '[сбросить]'
      : '[сброс]';
  items.push({
    id: 'sp-reset',
    type: 'button',
    x: 2,
    y: h - 1,
    text: resetTxt,
    label: hasSlotDefaultUpdate
      ? 'сбросить текущую вкладку и обновить до нового стандарта'
      : 'сбросить текущую вкладку к стандарту',
    ...(hasSlotDefaultUpdate ? { intent: 'success' } : {}),
    disabled: Boolean(m.saving || m.loading || !isSlotCustom),
    bg: PALETTE.background,
    onActivate: resetActiveSlot,
  });
  items.push(...footerPair);

  return {
    id: 'modal-overlay',
    type: 'overlay',
    x,
    y,
    width: w,
    height: h,
    label: 'системный промпт Amadeus',
    onDismiss: dismiss,
    items,
  };
}
