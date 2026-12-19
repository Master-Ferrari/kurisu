import { fitText, textWidth, wrapWords } from '/app/framemono/index.js';
import { modelPicker } from './model-selection.js';
import { actionButton } from './ui-actions.js';
import { formatWorkspaceBadge, sameWorkspace } from './workspace.js';
import { PALETTE } from './constants.js';
import { formatTokensShort } from './formatters.js';
import { parseMessageBlocks, renderMarkdownBlocksToItems } from './markdown.js?v=3.0.12';
import { cloneMcpList, formatMcpBadge, sameMcpSelection } from './mcp-modal.js?v=3.0.2';

export const PERMISSION_MODES = [
  { id: 'readonly', label: 'только чтение', readOnly: true, autoApprove: false },
  { id: 'ask', label: 'спрашивать', readOnly: false, autoApprove: false },
  { id: 'allow', label: 'вседозволенность', readOnly: false, autoApprove: true },
];

export function permissionModeOf(obj) {
  if (obj?.readOnly) return PERMISSION_MODES[0];
  if (obj?.autoApprove) return PERMISSION_MODES[2];
  return PERMISSION_MODES[1];
}

export function getUnreadProjectSessions(sessions, projectId, isWorking = null) {
  if (!Array.isArray(sessions) || !projectId) return [];
  const byKey = new Map(sessions.map((s) => [s.key, s]));
  return sessions.filter((s) => {
    if (!s?.key || !s.unread) return false;
    if (typeof isWorking === 'function' && isWorking(s)) return false;
    const root = (s.parentKey && byKey.get(s.parentKey)) || s;
    return root.projectId === projectId;
  });
}

function introFields(modal, y, width, draw, opts = {}) {
  const {
    height = 3,
    labelWidth = width,
    gap = 1,
    onSubmit,
  } = opts;
  return [
    { id: 'intro-label', type: 'text', x: 3, y, width: labelWidth, text: 'вступительные слова', color: PALETTE.muted },
    {
      id: 'intro-input',
      type: 'textarea',
      x: 3,
      y: y + gap,
      width,
      height,
      noUnderline: true,
      enterNewline: true,
      placeholder: 'добавить вступительные слова…',
      label: 'вступительные слова',
      value: modal.introWords || '',
      onInput: (value) => {
        modal.introWords = value;
        draw();
      },
      ...(onSubmit ? { onSubmit } : {}),
    },
  ];
}

function modalFooterPair(w, h, cancel, ok, dotId = 'm-act-dot') {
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
    res.push({ id: dotId, type: 'text', x: dotX, y: h - 1, width: dotW, text: dotText, color: PALETTE.muted, bg: PALETTE.background });
  }
  res.push({ ...ok, type: 'button', x: okX, y: h - 1, bg: PALETTE.background });
  return res;
}

function buildDialogDefaultsSection({
  state,
  m,
  draw,
  w,
  startY,
  prefix,
  nodeMenu,
  openProjectWorkspacePicker,
  openProjectMcpPicker,
  hintGapWhenRoom = true,
}) {
  const fieldWidth = w - 6;
  const paired = fieldWidth >= 50;
  const leftWidth = paired ? Math.floor(fieldWidth / 2) + 1 : fieldWidth;
  const secondX = paired ? 3 + leftWidth + 2 : 3;
  const rightWidth = w - 3 - secondX;
  const fitButton = (text, width = fieldWidth) => `[${fitText(text.slice(1, -1), width - 2, true)}]`;

  const nodes = state.nodes || [];
  const node = nodes.find((n) => n.id === m.nodeId) || nodes[0];
  const nodeId = node?.id || m.nodeId || 'nd1';
  const models = nodeId === 'nd1' ? state.models : state.nodeModels?.[nodeId] || [];
  const canCodex = node?.engines ? node.engines.includes('codex') : state.me?.codexEnabled !== false;
  const canAgy = node?.engines ? node.engines.includes('agy') : Boolean(state.me?.agyEnabled);
  const canSwitchEngine = canCodex && canAgy;
  const engine = canSwitchEngine
    ? m.engine === 'agy'
      ? 'agy'
      : 'openclaw'
    : canAgy
      ? 'agy'
      : 'openclaw';

  const availableEngines = node?.engines?.length
    ? node.engines
    : [...(canCodex ? ['codex'] : []), ...(canAgy ? ['agy'] : [])];

  const picker = typeof nodeMenu === 'function'
    ? nodeMenu(nodes, nodeId, (id) => {
        m.nodeId = id;
        m.model = '';
        m.thinkingLevel = '';
        draw();
      })
    : null;
  const engineLabel = engine === 'agy' ? '[движок:agy]' : '[движок:cdx]';

  const { effectiveModel, modelName, curThink, modelOptions, thinkOptions } =
    modelPicker(models, engine, m, draw);
  const modelLbl = fitButton(`[модель:${modelName}]`, leftWidth);
  const modelMenuW = textWidth(modelLbl);
  const thinkLbl = fitButton(`[усердие:${curThink}]`, rightWidth);
  const thinkMenuW = textWidth(thinkLbl);

  const ws = m.workspace || { mode: 'none' };
  const wsShort = fitButton(formatWorkspaceBadge(ws, state.me?.devices, fitText), leftWidth);
  const mcps = cloneMcpList(m.mcps);
  const mcpShort = fitButton(formatMcpBadge(mcps, state.me?.devices, fitText), rightWidth);

  const curMirrorTg = m.mirrorTelegram !== undefined ? Boolean(m.mirrorTelegram) : true;
  const curPerm = permissionModeOf(m);
  const tgBtnTxt = `[${leftWidth < 24 ? 'тг' : 'дублировать в тг'}: ${curMirrorTg ? 'вкл' : 'выкл'}]`;
  const permission = `[дозволенность:${curPerm.label}]`;
  const permBtnTxt = textWidth(permission) <= rightWidth
    ? permission
    : fitButton(`[права:${curPerm.label}]`, rightWidth);
  const permMenuW = textWidth(permBtnTxt);
  const permOptions = PERMISSION_MODES.map((pm) => ({
    text: (pm.id === curPerm.id ? '● ' : '  ') + pm.label,
    onActivate: () => {
      m.readOnly = pm.readOnly;
      m.autoApprove = pm.autoApprove;
      draw();
    },
  }));

  const readIntroWords = m.readIntroWords !== false;
  const introState = readIntroWords ? 'вкл' : 'выкл';
  const introText = `[читать вступительное слово проекта: ${introState}]`;
  const introLabel = textWidth(introText) <= fieldWidth
    ? introText
    : fitButton(`[вступление: ${introState}]`);

  const hint = node && !node.online
    ? 'нода недоступна'
    : node && nodeId !== 'nd1' && !state.nodeModels?.[nodeId]
      ? 'загрузка моделей…'
      : engine === 'agy'
        ? 'agy не поддерживает откат сообщений'
        : '';

  const splitNode = picker && !paired;
  const engineX = picker ? secondX : 3;
  const nodeY = startY;
  const engineY = nodeY + (splitNode ? 1 : 0);
  const modelY = engineY + 1;
  const thinkY = modelY + (paired ? 0 : 1);
  const modelDividerY = thinkY + 1;
  const wsY = modelDividerY + 1;
  const mcpY = wsY + (paired ? 0 : 1);
  const tgY = mcpY + 1;
  const permY = tgY + (paired ? 0 : 1);
  const introY = permY + 1;
  const hintY = hint
    ? introY + (hintGapWhenRoom && introY + 4 < state.rows ? 2 : 1)
    : introY;
  const endY = hint ? hintY : introY;

  const items = [];
  if (picker) {
    items.push({ ...picker, id: `${prefix}-node`, x: 3, y: nodeY, label: 'нода диалога' });
  }
  items.push(
    {
      id: `${prefix}-engine`,
      type: 'menu',
      compact: true,
      x: engineX,
      y: engineY,
      width: textWidth(engineLabel),
      text: engineLabel,
      label: 'движок диалога',
      options: availableEngines.map((e) => ({
        text: (engine === (e === 'agy' ? 'agy' : 'openclaw') ? '● ' : '  ') + (e === 'agy' ? 'agy' : 'cdx'),
        onActivate: () => {
          m.engine = e === 'agy' ? 'agy' : 'openclaw';
          m.model = '';
          m.thinkingLevel = '';
          draw();
        },
      })),
    },
    {
      id: `${prefix}-model`,
      type: 'menu',
      compact: true,
      x: 3,
      y: modelY,
      width: modelMenuW,
      text: modelLbl,
      label: 'модель диалога',
      options: modelOptions,
    },
    {
      id: `${prefix}-think`,
      type: 'menu',
      compact: true,
      x: secondX,
      y: thinkY,
      width: thinkMenuW,
      text: thinkLbl,
      label: 'уровень усердия',
      options: thinkOptions,
    },
    {
      id: `${prefix}-ws`,
      type: 'button',
      x: 3,
      y: wsY,
      text: wsShort,
      label: 'выбрать среду диалога',
      onActivate: () => openProjectWorkspacePicker?.(m),
    },
    {
      id: `${prefix}-mcp`,
      type: 'button',
      x: secondX,
      y: mcpY,
      text: mcpShort,
      label: 'выбрать мсп для диалога',
      onActivate: () => openProjectMcpPicker?.(m),
    },
    {
      id: `${prefix}-tg`,
      type: 'button',
      x: 3,
      y: tgY,
      text: tgBtnTxt,
      onActivate: () => {
        m.mirrorTelegram = !curMirrorTg;
        draw();
      },
    },
    {
      id: `${prefix}-perm`,
      type: 'menu',
      compact: true,
      x: secondX,
      y: permY,
      width: permMenuW,
      text: permBtnTxt,
      label: 'дозволенность',
      options: permOptions,
    },
    {
      id: `${prefix}-intro`,
      type: 'button',
      x: 3,
      y: introY,
      text: introLabel,
      label: `читать вступительное слово проекта: ${introState}`,
      onActivate: () => {
        m.readIntroWords = !readIntroWords;
        draw();
      },
    },
    ...(hint
      ? [
          {
            id: `${prefix}-hint`,
            type: 'text',
            x: 3,
            y: hintY,
            width: fieldWidth,
            text: fitText(hint, fieldWidth, true),
            color: PALETTE.muted,
          },
        ]
      : [])
  );

  return {
    items,
    modelDividerY,
    endY,
    values: {
      nodeId,
      engine,
      effectiveModel,
      curThink,
      ws,
      mcps,
      curMirrorTg,
      readIntroWords,
      curPerm,
    },
  };
}

export function buildProjectsOrConvModal(ctx, m, modalCloseBtn, nodeMenu = null) {
  const {
    state,
    frame,
    draw,
    showNotice,
    createCustomProject,
    renameCustomProject,
    saveProjectSettings,
    saveUngroupedDefaults,
    refreshNodes,
    deleteCustomProject,
    markProjectRead,
    isSessionWorking,
    moveSessionToProject,
    openProjectWorkspacePicker,
    openProjectMcpPicker,
    openConversationLink,
    copyCode,
  } = ctx;

  // 0a. Ungrouped ("БЕЗ ПРОЕКТА") menu modal — ONLY (настроить стандартный чат)
  if (m.kind === 'ungrouped-menu') {
    const w = Math.min(state.cols - 4, 48);
    const h = 7;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));
    const defs = state.ungroupedDefaults || {};
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'без проекта',
      onDismiss: () => {
        state.modal = null;
        draw();
      },
      items: [
        {
          id: 'um-box',
          type: 'box',
          x: 0,
          y: 0,
          width: w,
          height: h,
          title: 'без проекта',
          color: PALETTE.muted,
        },
        modalCloseBtn('um-close', w),
        {
          id: 'um-def',
          type: 'button',
          x: 3,
          y: 3,
          text: '[настроить стандартный чат]',
          onActivate: () => {
            refreshNodes?.().catch(() => {});
            state.modal = {
              kind: 'project-defaults',
              isUngrouped: true,
              projectId: '',
              nodeId: defs.nodeId || 'nd1',
              workspace: defs.workspace ? { ...defs.workspace } : { mode: 'none' },
              mcps: cloneMcpList(defs.mcps),
              engine: defs.engine || (defs.model?.startsWith('agy/') ? 'agy' : 'openclaw'),
              model: defs.model || '',
              thinkingLevel: defs.thinkingLevel || '',
              mirrorTelegram: defs.mirrorTelegram !== undefined ? Boolean(defs.mirrorTelegram) : true,
              readIntroWords: defs.readIntroWords !== false,
              readOnly: Boolean(defs.readOnly),
              autoApprove: Boolean(!defs.readOnly && defs.autoApprove),
              busy: false,
            };
            draw();
          },
        },
      ],
    };
  }

  // 0. Project actions menu modal (opened by project header (···))
  if (m.kind === 'project-menu') {
    const proj = (state.projects || []).find((p) => p.id === m.projectId);
    if (!proj) return null;
    m.introWords ??= proj.introWords || '';
    const isIntroDirty = m.introWords !== (proj.introWords || '');
    const saveIntro = async () => {
      if (m.busy || m.introWords === (proj.introWords || '')) return;
      const text = m.introWords;
      m.busy = true;
      draw();
      const saved = await saveProjectSettings(proj.id, { introWords: text });
      if (saved && m.introWords === text) m.introWords = text.trim();
      m.busy = false;
      draw();
    };
    const allInProjCount = (state.sessions || []).filter((s) => s.projectId === proj.id).length;
    const unreadSessions = getUnreadProjectSessions(state.sessions, proj.id, isSessionWorking);
    const w = Math.min(state.cols - 4, 68);
    const innerW = Math.max(12, w - 6);

    const renTxt = '[переименовать]';
    const defTxt = '[настроить стандартный чат]';
    const saveTxt = '[сохранить]';
    const readTxt = '[прочесть]';
    const disTxt = '[расформировать]';
    const delTxt = '[удалить вместе с чатами]';

    const topInline = textWidth(renTxt) + 2 + textWidth(defTxt) <= innerW;
    const saveInline = textWidth('вступительные слова') + 2 + textWidth(saveTxt) <= innerW;

    const botTexts = [readTxt, disTxt, delTxt];
    const botPos = [];
    let bx = 3;
    let brow = 0;
    for (const txt of botTexts) {
      const bw = textWidth(txt);
      if (bx > 3 && bx + bw > w - 3) {
        brow += 1;
        bx = 3;
      }
      botPos.push({ x: bx, row: brow });
      bx += bw + 2;
    }

    const topRows = topInline ? 1 : 2;
    const div1 = 1 + topRows;
    const introHeaderY = div1 + 1;
    const introGap = 1;
    const introInputY = introHeaderY + introGap;
    const saveExtra = saveInline ? 0 : 1;
    const botRows = brow + 1;
    const fixedH = introInputY + saveExtra + botRows + 2;
    const introH = Math.max(4, Math.min(10, state.rows - 4 - fixedH));
    const div2 = introInputY + introH + saveExtra;
    const botY = div2 + 1;
    const h = div2 + botRows + 2;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));

    const saveX = saveInline ? w - 3 - textWidth(saveTxt) : 3;
    const saveY = saveInline ? introHeaderY : introInputY + introH;
    const introLabelW = saveInline ? Math.max(8, saveX - 5) : innerW;

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: `проект ${proj.name}`,
      onDismiss: () => {
        state.modal = null;
        draw();
      },
      items: [
        {
          id: 'pm-box',
          type: 'box',
          x: 0,
          y: 0,
          width: w,
          height: h,
          title: fitText(`проект · ${proj.name}`, w - 10, true),
          color: PALETTE.muted,
          dividers: [div1, div2],
        },
        modalCloseBtn('pm-close', w),
        {
          id: 'pm-ren',
          type: 'button',
          x: 3,
          y: 1,
          text: renTxt,
          onActivate: () => {
            state.modal = { kind: 'project-rename', projectId: proj.id, name: proj.name || '' };
            draw();
            setTimeout(() => frame.focus('pc-input'), 0);
          },
        },
        {
          id: 'pm-def',
          type: 'button',
          x: topInline ? 3 + textWidth(renTxt) + 2 : 3,
          y: topInline ? 1 : 2,
          text: defTxt,
          onActivate: () => {
            refreshNodes?.().catch(() => {});
            state.modal = {
              kind: 'project-defaults',
              projectId: proj.id,
              nodeId: proj.defaults?.nodeId || 'nd1',
              workspace: proj.defaults?.workspace ? { ...proj.defaults.workspace } : { mode: 'none' },
              mcps: cloneMcpList(proj.defaults?.mcps),
              engine: proj.defaults?.engine || (proj.defaults?.model?.startsWith('agy/') ? 'agy' : 'openclaw'),
              model: proj.defaults?.model || '',
              thinkingLevel: proj.defaults?.thinkingLevel || '',
              mirrorTelegram: proj.defaults?.mirrorTelegram !== undefined ? Boolean(proj.defaults.mirrorTelegram) : true,
              readIntroWords: proj.defaults?.readIntroWords !== false,
              readOnly: Boolean(proj.defaults?.readOnly),
              autoApprove: Boolean(!proj.defaults?.readOnly && proj.defaults?.autoApprove),
              busy: false,
            };
            draw();
          },
        },
        ...introFields(m, introHeaderY, innerW, draw, {
          height: introH,
          labelWidth: introLabelW,
          gap: introGap,
          onSubmit: saveIntro,
        }),
        {
          id: 'pm-save-intro',
          type: 'button',
          x: saveX,
          y: saveY,
          text: saveTxt,
          disabled: m.busy || !isIntroDirty,
          onActivate: saveIntro,
        },
        {
          id: 'pm-read',
          type: 'button',
          x: botPos[0].x,
          y: botY + botPos[0].row,
          text: readTxt,
          disabled: m.busy || !unreadSessions.length,
          onActivate: async () => {
            if (m.busy || !unreadSessions.length || typeof markProjectRead !== 'function') return;
            if (!isIntroDirty) {
              state.modal = null;
              draw();
              await markProjectRead(proj.id);
              return;
            }
            m.busy = true;
            draw();
            try {
              await markProjectRead(proj.id);
            } finally {
              m.busy = false;
              draw();
            }
          },
        },
        {
          id: 'pm-dis',
          type: 'button',
          x: botPos[1].x,
          y: botY + botPos[1].row,
          text: disTxt,
          onActivate: async () => {
            state.modal = null;
            draw();
            await deleteCustomProject(proj.id, 'dissolve');
          },
        },
        {
          id: 'pm-del',
          type: 'button',
          x: botPos[2].x,
          y: botY + botPos[2].row,
          text: delTxt,
          intent: 'danger',
          onActivate: () => {
            state.modal = {
              kind: 'project-delete-confirm',
              projectId: proj.id,
              name: proj.name || '',
              chatCount: allInProjCount,
            };
            draw();
          },
        },
      ],
    };
  }

  // 1a. Create a custom project group WITH default chat settings (нода, движок, модель, усердие, среда, мсп, тг, права, вступление)
  if (m.kind === 'project-create') {
    const w = Math.min(state.cols - 4, 66);
    const x = Math.floor((state.cols - w) / 2);
    const lblY = 1;
    const inputY = 2;
    const nameDividerY = inputY + 1;
    const defaultsSec = buildDialogDefaultsSection({
      state,
      m,
      draw,
      w,
      startY: nameDividerY + 1,
      prefix: 'pc',
      nodeMenu,
      openProjectWorkspacePicker,
      openProjectMcpPicker,
      hintGapWhenRoom: false,
    });
    const {
      nodeId,
      engine,
      effectiveModel,
      curThink,
      curMirrorTg,
      readIntroWords,
      curPerm,
    } = defaultsSec.values;

    const submit = async () => {
      if (m.busy) return;
      const name = String(m.name || '').trim();
      if (!name) {
        showNotice('введи название проекта');
        setTimeout(() => frame.focus('pc-input'), 0);
        return;
      }
      m.busy = true;
      draw();
      await createCustomProject(name, {
        nodeId,
        workspace: m.workspace || { mode: 'none' },
        mcps: cloneMcpList(m.mcps),
        engine,
        model: effectiveModel,
        thinkingLevel: curThink,
        mirrorTelegram: curMirrorTg,
        readIntroWords,
        readOnly: curPerm.readOnly,
        autoApprove: curPerm.autoApprove,
      }, m.introWords || '');
      state.modal = null;
      draw();
    };

    const introDividerY = defaultsSec.endY + 1;
    const introY = introDividerY + 1;
    const introH = Math.max(2, Math.min(5, state.rows - 4 - (introY + 2)));
    const totalH = introY + 1 + introH + 1;
    const y = Math.max(1, Math.floor((state.rows - totalH) / 2));
    const createText = m.busy ? '[создание…]' : '[создать]';
    const dismissCreate = () => {
      if (m.busy) return;
      state.modal = null;
      draw();
    };

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: totalH,
      label: 'новый проект',
      onDismiss: dismissCreate,
      items: [
        {
          id: 'pc-box',
          type: 'box',
          x: 0,
          y: 0,
          width: w,
          height: totalH,
          title: fitText('новый проект', Math.max(8, w - 10), true),
          color: PALETTE.muted,
          dividers: [nameDividerY, defaultsSec.modelDividerY, introDividerY],
        },
        { ...modalCloseBtn('pc-close', w, dismissCreate), disabled: Boolean(m.busy) },
        { id: 'pc-lbl', type: 'text', x: 3, y: lblY, width: w - 6, text: 'название проекта:', color: PALETTE.muted },
        {
          id: 'pc-input',
          type: 'input',
          x: 3,
          y: inputY,
          width: w - 6,
          value: m.name || '',
          label: 'название проекта',
          maxLength: 60,
          onInput: (v) => {
            m.name = v;
          },
          onSubmit: submit,
        },
        ...defaultsSec.items,
        ...introFields(m, introY, w - 6, draw, { height: introH }),
        ...modalFooterPair(
          w,
          totalH,
          { id: 'pc-cancel', text: '[отмена]', disabled: Boolean(m.busy), onActivate: dismissCreate },
          { id: 'pc-ok', text: createText, intent: 'success', disabled: Boolean(m.busy), onActivate: submit },
          'pc-act-dot'
        ),
      ],
    };
  }

  // 1b. Rename a custom project group
  if (m.kind === 'project-rename') {
    const isRename = true;
    const w = Math.min(state.cols - 4, 56);
    const h = 7;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));
    const submit = async () => {
      const name = String(m.name || '').trim();
      if (!name) {
        showNotice('введи название проекта');
        return;
      }
      const pid = m.projectId || '';
      state.modal = null;
      draw();
      if (isRename) {
        await renameCustomProject(pid, name);
      } else {
        await createCustomProject(name);
      }
    };
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: isRename ? 'переименовать проект' : 'новый проект',
      onDismiss: () => {
        state.modal = null;
        draw();
      },
      items: [
        {
          id: 'pc-box',
          type: 'box',
          x: 0,
          y: 0,
          width: w,
          height: h,
          title: isRename ? 'переименовать проект' : 'новый проект',
          color: PALETTE.muted,
        },
        modalCloseBtn('pc-close', w),
        { id: 'pc-lbl', type: 'text', x: 3, y: 2, width: w - 6, text: 'название проекта:', color: PALETTE.muted },
        {
          id: 'pc-input',
          type: 'input',
          x: 3,
          y: 4,
          width: w - 6,
          value: m.name || '',
          label: 'название проекта',
          maxLength: 60,
          onInput: (v) => {
            m.name = v;
          },
          onSubmit: submit,
        },
        ...modalFooterPair(
          w,
          h,
          { id: 'pc-cancel', text: '[отмена]', onActivate: () => { state.modal = null; draw(); } },
          { id: 'pc-ok', text: isRename ? '[сохранить]' : '[создать]', intent: 'success', onActivate: submit },
          'pc-act-dot'
        ),
      ],
    };
  }

  // 2. Configure default chat settings (нода, движок, модель, усердие, среда, мсп, тг, права, вступление) for a project or ungrouped chats
  if (m.kind === 'project-defaults') {
    const isUngrouped = Boolean(m.isUngrouped);
    const proj = isUngrouped ? null : (state.projects || []).find((p) => p.id === m.projectId);
    if (!isUngrouped && !proj) return null;

    const w = Math.min(state.cols - 4, 66);
    const fieldWidth = w - 6;
    const hintTop = isUngrouped
      ? 'новые чаты без проекта будут автоматически наследовать:'
      : 'новые чаты в этом проекте будут автоматически наследовать:';
    const hintTopLines = wrapWords(hintTop, fieldWidth);
    const topDividerY = 1 + hintTopLines.length;

    const defaultsSec = buildDialogDefaultsSection({
      state,
      m,
      draw,
      w,
      startY: topDividerY + 1,
      prefix: 'pd',
      nodeMenu,
      openProjectWorkspacePicker,
      openProjectMcpPicker,
      hintGapWhenRoom: true,
    });
    const {
      nodeId,
      engine,
      effectiveModel,
      curThink,
      ws,
      mcps,
      curMirrorTg,
      readIntroWords,
      curPerm,
    } = defaultsSec.values;

    const h = defaultsSec.endY + 2;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));

    if (!m.initialDefaults) {
      m.initialDefaults = {
        nodeId,
        workspace: ws ? { ...ws } : { mode: 'none' },
        mcps: cloneMcpList(mcps),
        engine,
        model: effectiveModel,
        thinkingLevel: curThink,
        mirrorTelegram: curMirrorTg,
        readIntroWords,
        readOnly: curPerm.readOnly,
        autoApprove: curPerm.autoApprove,
      };
    }

    const init = m.initialDefaults;
    const initPerm = permissionModeOf(init);
    const isChanged = !(
      (init.nodeId || 'nd1') === nodeId &&
      sameWorkspace(init.workspace, ws) &&
      sameMcpSelection(init.mcps, mcps, state.me?.devices) &&
      (init.engine || 'openclaw') === engine &&
      (init.model || '') === effectiveModel &&
      init.thinkingLevel === curThink &&
      Boolean(init.mirrorTelegram !== undefined ? init.mirrorTelegram : true) === curMirrorTg &&
      Boolean(init.readIntroWords !== false) === readIntroWords &&
      initPerm.id === curPerm.id
    );

    const dismissPd = () => {
      if (m.busy) return;
      state.modal = null;
      draw();
    };

    const save = async () => {
      if (m.busy || !isChanged) return;
      m.busy = true;
      draw();
      const payload = {
        nodeId,
        workspace: m.workspace || { mode: 'none' },
        mcps: cloneMcpList(m.mcps),
        engine,
        model: effectiveModel,
        thinkingLevel: curThink,
        mirrorTelegram: curMirrorTg,
        readIntroWords,
        readOnly: curPerm.readOnly,
        autoApprove: curPerm.autoApprove,
      };
      if (isUngrouped) {
        await saveUngroupedDefaults(payload);
      } else {
        await saveProjectSettings(proj.id, { defaults: payload });
      }
      state.modal = null;
      draw();
    };

    const applyTxt = m.busy ? '[применение…]' : '[применить]';

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'настроить стандартный чат',
      onDismiss: dismissPd,
      items: [
        {
          id: 'pd-box',
          type: 'box',
          x: 0,
          y: 0,
          width: w,
          height: h,
          title: fitText(isUngrouped ? 'стандартный чат · без проекта' : `стандартный чат · ${proj.name}`, Math.max(10, w - 10), true),
          color: PALETTE.muted,
          dividers: [topDividerY, defaultsSec.modelDividerY],
        },
        { ...modalCloseBtn('pd-close', w, dismissPd), disabled: Boolean(m.busy) },
        ...hintTopLines.map((line, i) => ({
          id: i === 0 ? 'pd-hint-top' : `pd-hint-top-${i}`,
          type: 'text',
          x: 3,
          y: 1 + i,
          width: fieldWidth,
          text: line,
          color: PALETTE.muted,
        })),
        ...defaultsSec.items,
        ...modalFooterPair(
          w,
          h,
          { id: 'pd-cancel', text: '[отмена]', disabled: Boolean(m.busy), label: 'отмена', onActivate: dismissPd },
          {
            id: 'pd-save',
            text: applyTxt,
            intent: 'success',
            disabled: Boolean(m.busy) || !isChanged,
            label: 'применить настройки стандартного чата',
            onActivate: save,
          },
          'pd-act-dot'
        ),
      ],
    };
  }

  // 3. Confirm delete project WITH all its chats
  if (m.kind === 'project-delete-confirm') {
    const w = Math.min(state.cols - 4, 60);
    const h = 7;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));
    const cnt = Number(m.chatCount || 0);
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'удалить проект с чатами',
      onDismiss: () => {
        state.modal = null;
        draw();
      },
      items: [
        { id: 'pdc-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'удалить проект вместе с чатами', color: PALETTE.muted },
        modalCloseBtn('pdc-close', w),
        {
          id: 'pdc-txt1',
          type: 'text',
          x: 3,
          y: 2,
          width: w - 6,
          text: `удалить проект «${fitText(m.name || '', w - 26, true)}»?`,
          color: PALETTE.foreground,
        },
        {
          id: 'pdc-txt2',
          type: 'text',
          x: 3,
          y: 4,
          width: w - 6,
          text: cnt > 0 ? `будут безвозвратно удалены чаты внутри: ${cnt} шт.` : 'в проекте сейчас нет чатов.',
          color: cnt > 0 ? PALETTE.negative : PALETTE.muted,
        },
        ...modalFooterPair(
          w,
          h,
          { id: 'pdc-cancel', text: '[отмена]', onActivate: () => { state.modal = null; draw(); } },
          {
            id: 'pdc-ok',
            text: '[удалить всё]',
            intent: 'danger',
            onActivate: async () => {
              const pid = m.projectId;
              state.modal = null;
              draw();
              await deleteCustomProject(pid, 'with_chats');
            },
          },
          'pdc-act-dot'
        ),
      ],
    };
  }

  // 4. Move session to a custom project (or remove from project)
  if (m.kind === 'move-to-project') {
    const projects = Array.isArray(state.projects) ? state.projects : [];
    const curPid = m.currentProjectId || '';
    const w = Math.min(state.cols - 4, 56);
    const listRows = Math.min(12, Math.max(3, projects.length + 2));
    const h = listRows + 6;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));
    const sItems = [];
    let sy = 0;

    const pick = async (pid) => {
      const sk = m.sessionKey;
      state.modal = null;
      draw();
      await moveSessionToProject(sk, pid);
    };

    sItems.push({
      id: 'mtp-none',
      type: 'button',
      x: 1,
      y: sy++,
      width: w - 8,
      fullHitWidth: true,
      text: (!curPid ? '● ' : '  ') + 'без проекта',
      color: !curPid ? PALETTE.foreground : PALETTE.muted,
      onActivate: () => pick(''),
    });

    projects.forEach((p, idx) => {
      const active = curPid === p.id;
      sItems.push({
        id: `mtp-p-${idx}`,
        type: 'button',
        x: 1,
        y: sy++,
        width: w - 8,
        fullHitWidth: true,
        text: fitText((active ? '● ' : '  ') + p.name, w - 10, true),
        color: active ? PALETTE.foreground : PALETTE.muted,
        onActivate: () => pick(p.id),
      });
    });

    if (!projects.length) {
      sItems.push({
        id: 'mtp-empty',
        type: 'text',
        x: 1,
        y: sy++,
        width: w - 8,
        text: 'нет проектов',
        color: PALETTE.dim,
      });
    }

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'переместить диалог в проект',
      onDismiss: () => {
        state.modal = null;
        draw();
      },
      items: [
        { id: 'mtp-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'переместить в проект', color: PALETTE.muted },
        modalCloseBtn('mtp-close', w),
        {
          id: 'mtp-scroll',
          type: 'scroll',
          x: 2,
          y: 2,
          width: w - 4,
          height: listRows,
          label: 'выбор проекта',
          contentRows: Math.max(listRows, sy + 1),
          items: sItems,
        },
        {
          id: 'mtp-new',
          type: 'button',
          x: 3,
          y: h - 2,
          text: '[+ новый проект]',
          onActivate: () => {
            refreshNodes?.().catch(() => {});
            state.modal = {
              kind: 'project-create',
              name: '',
              nodeId: 'nd1',
              workspace: { mode: 'none' },
              mcps: [],
              engine: 'openclaw',
              model: '',
              thinkingLevel: '',
              mirrorTelegram: true,
              readIntroWords: true,
              readOnly: false,
              autoApprove: false,
              busy: false,
            };
            draw();
            setTimeout(() => frame.focus('pc-input'), 0);
          },
        },
      ],
    };
  }

  // 5. Viewer modal for [label](conversation://<uuid>) links
  if (m.kind === 'conversation-view') {
    const w = Math.max(50, Math.min(state.cols - 4, 88));
    const h = Math.max(16, Math.min(state.rows - 4, 34));
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));
    const scrollW = Math.max(24, w - 4);
    const scrollH = Math.max(6, h - 6);
    const bodyW = Math.max(18, scrollW - 3);
    const sItems = [];
    let sy = 0;

    if (m.loading) {
      sItems.push({ id: 'cv-load', type: 'text', x: 1, y: sy++, width: bodyW, text: 'загрузка разговора…', color: PALETTE.muted });
    } else if (m.error) {
      sItems.push({ id: 'cv-err', type: 'text', x: 1, y: sy++, width: bodyW, text: `ошибка: ${m.error}`, color: PALETTE.negative, wrap: true, height: 3 });
    } else {
      const msgs = Array.isArray(m.messages) ? m.messages : [];
      if (!msgs.length) {
        sItems.push({ id: 'cv-empty', type: 'text', x: 1, y: sy++, width: bodyW, text: 'нет сообщений', color: PALETTE.dim });
      }
      msgs.forEach((msg, mi) => {
        const isU = msg.role === 'user';
        const who = isU ? 'задача' : 'субагент';
        sItems.push({
          id: `cv-h-${mi}`,
          type: 'text',
          x: 1,
          y: sy++,
          width: bodyW,
          text: fitText(`╭─ ${who} ────────`, bodyW, true),
          color: PALETTE.dim,
        });
        const blocks = parseMessageBlocks(String(msg.text || ''));
        const rendered = renderMarkdownBlocksToItems(blocks, {
          idPrefix: `cv${mi}`,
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
    }

    const used = Number(m.contextUsed || 0);
    const ctxPart = used > 0 ? `контекст: ${formatTokensShort(used)}` : '';
    const metaStr = [m.model || '', ctxPart, m.convId ? m.convId.slice(0, 8) : ''].filter(Boolean).join(' · ');

    const cvRefRight = Math.max(5, w - 8);
    const cvRefBtn = actionButton('refresh', {
      id: 'cv-ref',
      x: 0,
      y: 0,
      room: Math.max(3, cvRefRight - 28),
      onActivate: () => openConversationLink(m.convId, m.label),
    });
    cvRefBtn.x = Math.max(2, cvRefRight - textWidth(cvRefBtn.text));
    cvRefBtn.bg = PALETTE.background;
    cvRefBtn.label = 'обновить разговор';

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'просмотр разговора',
      onDismiss: () => {
        state.modal = null;
        draw();
      },
      items: [
        {
          id: 'cv-box',
          type: 'box',
          x: 0,
          y: 0,
          width: w,
          height: h,
          title: fitText(`разговор · ${m.title || m.label || ''}`, Math.max(8, cvRefBtn.x - 5), true),
          color: PALETTE.muted,
          dividers: [3],
        },
        cvRefBtn,
        {
          id: 'cv-hdr-dot',
          type: 'text',
          x: Math.max(5, w - 8),
          y: 0,
          width: 3,
          text: ' · ',
          color: PALETTE.muted,
          bg: PALETTE.background,
        },
        modalCloseBtn('cv-close', w),
        {
          id: 'cv-meta',
          type: 'text',
          x: 3,
          y: 2,
          width: Math.max(10, w - 6),
          text: fitText(metaStr || 'разговор агента', Math.max(10, w - 6), true),
          color: PALETTE.muted,
        },
        {
          id: 'cv-scroll',
          type: 'scroll',
          x: 2,
          y: 4,
          width: scrollW,
          height: scrollH,
          label: 'сообщения разговора',
          contentRows: Math.max(scrollH, sy + 1),
          items: sItems,
        },
      ],
    };
  }

  return null;
}
