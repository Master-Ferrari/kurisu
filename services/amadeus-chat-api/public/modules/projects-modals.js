import { fitText, textWidth, wrapWords } from '/app/framemono/index.js';
import { formatWorkspaceSummary, pcDisplayName, sameWorkspace } from './workspace.js';
import { PALETTE } from './constants.js';
import { formatTokensShort } from './formatters.js';
import { parseMessageBlocks, renderMarkdownBlocksToItems } from './markdown.js?v=3.0.8';
import { cloneMcpList, formatMcpSummary, sameMcpSelection } from './mcp-modal.js?v=3.0.2';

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

export function buildProjectsOrConvModal(ctx, m, modalCloseBtn) {
  const {
    state,
    frame,
    draw,
    showNotice,
    createCustomProject,
    renameCustomProject,
    saveProjectSettings,
    saveUngroupedDefaults,
    deleteCustomProject,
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
          color: PALETTE.positive,
        },
        modalCloseBtn('um-close', w),
        {
          id: 'um-def',
          type: 'button',
          x: 3,
          y: 3,
          text: '[настроить стандартный чат]',
          onActivate: () => {
            state.modal = {
              kind: 'project-defaults',
              isUngrouped: true,
              projectId: '',
              workspace: defs.workspace ? { ...defs.workspace } : { mode: 'none' },
              mcps: cloneMcpList(defs.mcps),
              engine: defs.engine || (defs.model?.startsWith('agy/') ? 'agy' : 'openclaw'),
              model: defs.model || '',
              thinkingLevel: defs.thinkingLevel || '',
              mirrorTelegram: defs.mirrorTelegram !== undefined ? Boolean(defs.mirrorTelegram) : true,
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
    const w = Math.min(state.cols - 4, 68);
    const innerW = Math.max(12, w - 6);

    const renTxt = '[переименовать]';
    const defTxt = '[настроить стандартный чат]';
    const saveTxt = '[сохранить]';
    const disTxt = '[расформировать]';
    const delTxt = '[удалить вместе с чатами]';

    const topInline = textWidth(renTxt) + 2 + textWidth(defTxt) <= innerW;
    const saveInline = textWidth('вступительные слова') + 2 + textWidth(saveTxt) <= innerW;
    const botInline = textWidth(disTxt) + 2 + textWidth(delTxt) <= innerW;

    const topRows = topInline ? 1 : 3;
    const div1 = topRows + 3;
    const introHeaderY = div1 + 2;
    const introGap = saveInline ? 2 : 1;
    const introInputY = introHeaderY + introGap;
    const botRows = botInline ? 1 : 3;
    const fixedH = introInputY + (saveInline ? 1 : 3) + botRows + 4;
    const introH = Math.max(4, Math.min(10, state.rows - 4 - fixedH));
    const div2 = introInputY + introH + (saveInline ? 1 : 3);
    const botY = div2 + 2;
    const h = div2 + botRows + 4;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));

    const saveX = saveInline ? w - 3 - textWidth(saveTxt) : 3;
    const saveY = saveInline ? introHeaderY : introInputY + introH + 1;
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
          color: PALETTE.positive,
          dividers: [div1, div2],
        },
        modalCloseBtn('pm-close', w),
        {
          id: 'pm-ren',
          type: 'button',
          x: 3,
          y: 2,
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
          y: topInline ? 2 : 4,
          text: defTxt,
          onActivate: () => {
            state.modal = {
              kind: 'project-defaults',
              projectId: proj.id,
              workspace: proj.defaults?.workspace ? { ...proj.defaults.workspace } : { mode: 'none' },
              mcps: cloneMcpList(proj.defaults?.mcps),
              engine: proj.defaults?.engine || (proj.defaults?.model?.startsWith('agy/') ? 'agy' : 'openclaw'),
              model: proj.defaults?.model || '',
              thinkingLevel: proj.defaults?.thinkingLevel || '',
              mirrorTelegram: proj.defaults?.mirrorTelegram !== undefined ? Boolean(proj.defaults.mirrorTelegram) : true,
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
          id: 'pm-dis',
          type: 'button',
          x: 3,
          y: botY,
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
          x: botInline ? 3 + textWidth(disTxt) + 2 : 3,
          y: botInline ? botY : botY + 2,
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

  // 1a. Create a custom project group WITH default chat settings (среда, движок, модель, усердие, дублировать в тг)
  if (m.kind === 'project-create') {
    const canCodex = state.me?.codexEnabled !== false;
    const canAgy = Boolean(state.me?.agyEnabled);
    const canSwitchEngine = canCodex && canAgy;
    const curEngine = canSwitchEngine
      ? m.engine === 'agy'
        ? 'agy'
        : 'openclaw'
      : canAgy
        ? 'agy'
        : 'openclaw';
    const curMirrorTg = m.mirrorTelegram !== undefined ? Boolean(m.mirrorTelegram) : true;
    const w = Math.min(state.cols - 4, 68);
    const x = Math.floor((state.cols - w) / 2);

    const ws = m.workspace || { mode: 'none' };
    const wsLabel = formatWorkspaceSummary(ws, state.me?.devices);

    const curModelId = m.model || '';
    const allModels = (state.models || []).filter((mm) =>
      curEngine === 'agy' ? mm.engine === 'agy' || String(mm.id || '').startsWith('agy/') : mm.engine !== 'agy' && !String(mm.id || '').startsWith('agy/')
    );
    const curModelObj = allModels.find(mm => mm.id === curModelId);
    const defaultModel = curEngine === 'agy' ? allModels[0] : allModels.find(mm => mm.isDefault) || allModels[0];
    const defaultModelId = defaultModel?.id || (curEngine === 'agy' ? 'agy/gemini-4-neon' : 'openai/gpt-6.3-astra');
    const defaultModelName = defaultModelId.split('/').pop();
    const modelName = curModelObj ? curModelObj.id.split('/').pop() : defaultModelName;
    const modelLbl = `[модель:${fitText(modelName, Math.min(22, w - 13), true)}]`;
    const modelMenuW = textWidth(modelLbl);
    const modelOptions = [
      {
        text: (!curModelObj ? '● ' : '  ') + 'авто · ' + defaultModelName,
        onActivate: () => {
          m.model = '';
          draw();
        },
      },
      ...allModels.map((mm) => ({
        text: (mm.id === curModelId ? '● ' : '  ') + String(mm.shortId || mm.id).replace(/^agy:/i, ''),
        onActivate: () => {
          m.model = mm.id;
          if (m.thinkingLevel && Array.isArray(mm.thinkingOptions) && mm.thinkingOptions.length && !mm.thinkingOptions.includes(m.thinkingLevel)) {
            m.thinkingLevel = '';
          }
          draw();
        },
      })),
    ];

    const modelThinking = (curModelObj || defaultModel)?.thinkingOptions;
    const thinkChoices =
      modelThinking?.length
        ? modelThinking
        : ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
    const curThink = m.thinkingLevel || '';
    const defaultThink = 'medium';
    const thinkLbl = `[усердие:${curThink || defaultThink}]`;
    const thinkMenuW = textWidth(thinkLbl);
    const thinkOptions = [
      {
        text: (!curThink ? '● ' : '  ') + 'авто · ' + defaultThink,
        onActivate: () => {
          m.thinkingLevel = '';
          draw();
        },
      },
      ...thinkChoices.map((lvl) => ({
        text: (lvl === curThink ? '● ' : '  ') + lvl,
        onActivate: () => {
          m.thinkingLevel = lvl;
          draw();
        },
      })),
    ];

    const curPerm = permissionModeOf(m);
    const permLbl = `[дозволенность:${fitText(curPerm.label, Math.max(8, w - 22), true)}]`;
    const permMenuW = textWidth(permLbl);
    const permOptions = PERMISSION_MODES.map((pm) => ({
      text: (pm.id === curPerm.id ? '● ' : '  ') + pm.label,
      onActivate: () => {
        m.readOnly = pm.readOnly;
        m.autoApprove = pm.autoApprove;
        draw();
      },
    }));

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
        workspace: m.workspace || { mode: 'none' },
        mcps: cloneMcpList(m.mcps),
        engine: curEngine,
        model: curModelObj ? m.model || '' : '',
        thinkingLevel: m.thinkingLevel || '',
        mirrorTelegram: curMirrorTg,
        readOnly: curPerm.readOnly,
        autoApprove: curPerm.autoApprove,
      }, m.introWords || '');
      state.modal = null;
      draw();
    };

    const mcps = cloneMcpList(m.mcps);
    const mcpLabel = formatMcpSummary(mcps, state.me?.devices);
    const wsBtnTxt = '[выбрать среду]';
    const mcpBtnTxt = '[выбрать мсп]';
    const wsClearTxt = '[сбросить]';
    const tgBtnTxt = `[дублировать в тг: ${curMirrorTg ? 'вкл' : 'выкл'}]`;
    const twoColMenus = 3 + modelMenuW + 2 + thinkMenuW <= w - 3;
    const twoColTgPerm = 3 + textWidth(tgBtnTxt) + 2 + permMenuW <= w - 3;
    const ocBtnTxt = curEngine === 'openclaw' ? '[● codex]' : '[codex]';
    const agyBtnTxt = curEngine === 'agy' ? '[● antigravity]' : '[antigravity]';
    const codexX = 11 + textWidth(ocBtnTxt) <= w - 2 ? 11 : 3;
    const codexY = codexX === 11 ? 14 : 15;
    const agyInlineX = codexX + textWidth(ocBtnTxt) + 2;
    const agyInline = agyInlineX + textWidth(agyBtnTxt) <= w - 2;
    const agyY = agyInline ? codexY : codexY + 1;
    const modelY = canSwitchEngine ? agyY + 2 : 14;
    const tgY = modelY + (twoColMenus ? 2 : 4);
    const permY = twoColTgPerm ? tgY : tgY + 2;
    const introY = permY + 2;
    const introH = Math.max(3, Math.min(6, state.rows - 4 - (introY + 3)));
    const totalH = introY + introH + 3;
    const y = Math.max(1, Math.floor((state.rows - totalH) / 2));
    const createText = m.busy ? '[создание…]' : '[создать]';
    const cancelText = '[отменить]';
    const cancelX = w - textWidth(cancelText) - 2;

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: totalH,
      label: 'новый проект',
      onDismiss: () => {
        if (m.busy) return;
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
          height: totalH,
          title: fitText('новый проект', cancelX - 5, true),
          color: PALETTE.positive,
        },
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
        {
          id: 'pc-def-hdr',
          type: 'text',
          x: 3,
          y: 6,
          width: w - 6,
          text: 'настройки новых чатов по умолчанию:',
          color: PALETTE.dim,
        },
        {
          id: 'pc-ws-lbl',
          type: 'text',
          x: 3,
          y: 8,
          width: w - 6,
          text: `среда: ${fitText(wsLabel, Math.max(10, w - 14), true)}`,
          color: ws.mode !== 'none' ? PALETTE.green : PALETTE.foreground,
        },
        {
          id: 'pc-ws-pick',
          type: 'button',
          x: 3,
          y: 9,
          text: wsBtnTxt,
          onActivate: () => openProjectWorkspacePicker(m),
        },
        ...(ws.mode !== 'none'
          ? [
              {
                id: 'pc-ws-clr',
                type: 'button',
                x: 3 + textWidth(wsBtnTxt) + 2,
                y: 9,
                text: wsClearTxt,
                onActivate: () => {
                  m.workspace = { mode: 'none' };
                  draw();
                },
              },
            ]
          : []),
        {
          id: 'pc-mcp-lbl',
          type: 'text',
          x: 3,
          y: 11,
          width: w - 6,
          text: `мсп: ${fitText(mcpLabel, Math.max(10, w - 12), true)}`,
          color: mcps.length ? PALETTE.green : PALETTE.foreground,
        },
        {
          id: 'pc-mcp-pick',
          type: 'button',
          x: 3,
          y: 12,
          text: mcpBtnTxt,
          onActivate: () => openProjectMcpPicker?.(m),
        },
        ...(mcps.length
          ? [
              {
                id: 'pc-mcp-clr',
                type: 'button',
                x: 3 + textWidth(mcpBtnTxt) + 2,
                y: 12,
                text: wsClearTxt,
                onActivate: () => {
                  m.mcps = [];
                  draw();
                },
              },
            ]
          : []),
        ...(canSwitchEngine
          ? [
              { id: 'pc-eng-lbl', type: 'text', x: 3, y: 14, width: 8, text: 'движок:', color: PALETTE.muted },
              {
                id: 'pc-eng-oc',
                type: 'button',
                x: codexX,
                y: codexY,
                text: ocBtnTxt,
                onActivate: () => {
                  m.engine = 'openclaw';
                  if (String(m.model || '').startsWith('agy/')) m.model = '';
                  draw();
                },
              },
              {
                id: 'pc-eng-agy',
                type: 'button',
                x: agyInline ? agyInlineX : 3,
                y: agyY,
                text: agyBtnTxt,
                onActivate: () => {
                  m.engine = 'agy';
                  if (m.model && !String(m.model).startsWith('agy/')) m.model = '';
                  draw();
                },
              },
            ]
          : []),
        {
          id: 'pc-model',
          type: 'menu',
          compact: true,
          x: 3,
          y: modelY,
          width: modelMenuW,
          text: modelLbl,
          label: `модель: ${modelName}`,
          options: modelOptions,
        },
        {
          id: 'pc-think',
          type: 'menu',
          compact: true,
          x: twoColMenus ? 3 + modelMenuW + 2 : 3,
          y: twoColMenus ? modelY : modelY + 2,
          width: thinkMenuW,
          text: thinkLbl,
          label: `усердие: ${curThink || defaultThink}`,
          options: thinkOptions,
        },
        ...introFields(m, introY, w - 6, draw, { height: introH }),
        {
          id: 'pc-tg',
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
          id: 'pc-perm',
          type: 'menu',
          compact: true,
          x: twoColTgPerm ? 3 + textWidth(tgBtnTxt) + 2 : 3,
          y: permY,
          width: permMenuW,
          text: permLbl,
          label: `дозволенность: ${curPerm.label}`,
          options: permOptions,
        },
        {
          id: 'pc-ok',
          type: 'button',
          x: w - textWidth(createText) - 2,
          y: totalH - 1,
          text: createText,
          disabled: Boolean(m.busy),
          onActivate: submit,
        },
        {
          id: 'pc-cancel',
          type: 'button',
          x: cancelX,
          y: 0,
          text: cancelText,
          disabled: Boolean(m.busy),
          intent: 'danger',
          onActivate: () => {
            state.modal = null;
            draw();
          },
        },
      ],
    };
  }

  // 1b. Rename a custom project group
  if (m.kind === 'project-rename') {
    const isRename = true;
    const w = Math.min(state.cols - 4, 56);
    const h = 10;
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
          color: PALETTE.positive,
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
        {
          id: 'pc-ok',
          type: 'button',
          x: 3,
          y: 7,
          text: isRename ? '[сохранить]' : '[создать]',
          onActivate: submit,
        },
        {
          id: 'pc-cancel',
          type: 'button',
          x: 18,
          y: 7,
          text: '[отмена]',
          intent: 'danger',
          onActivate: () => {
            state.modal = null;
            draw();
          },
        },
      ],
    };
  }

  // 2. Configure default chat settings (среда, движок, модель, усердие, дублировать в тг) for a project or ungrouped chats
  if (m.kind === 'project-defaults') {
    const isUngrouped = Boolean(m.isUngrouped);
    const proj = isUngrouped ? null : (state.projects || []).find((p) => p.id === m.projectId);
    if (!isUngrouped && !proj) return null;
    const canCodex = state.me?.codexEnabled !== false;
    const canAgy = Boolean(state.me?.agyEnabled);
    const canSwitchEngine = canCodex && canAgy;
    const curEngine = canSwitchEngine
      ? m.engine === 'agy'
        ? 'agy'
        : 'openclaw'
      : canAgy
        ? 'agy'
        : 'openclaw';
    const curMirrorTg = m.mirrorTelegram !== undefined ? Boolean(m.mirrorTelegram) : true;
    const curPerm = permissionModeOf(m);
    const w = Math.min(state.cols - 4, 68);
    const ocBtnTxt = curEngine === 'openclaw' ? '[● codex]' : '[codex]';
    const agyBtnTxt = curEngine === 'agy' ? '[● antigravity]' : '[antigravity]';
    const codexX = 11 + textWidth(ocBtnTxt) <= w - 2 ? 11 : 3;
    const codexY = codexX === 11 ? 10 : 11;
    const agyInlineX = codexX + textWidth(ocBtnTxt) + 2;
    const agyInline = agyInlineX + textWidth(agyBtnTxt) <= w - 2;
    const agyY = agyInline ? codexY : codexY + 1;
    const warningLines = curEngine === 'agy' ? wrapWords('agy не поддерживает откат сообщений', w - 6) : [];
    const modelY = canSwitchEngine ? agyY + warningLines.length + 2 : 10;
    const h = modelY + 9;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));

    const ws = m.workspace || { mode: 'none' };
    const wsLabel = formatWorkspaceSummary(ws, state.me?.devices);
    const mcps = cloneMcpList(m.mcps);
    const mcpLabel = formatMcpSummary(mcps, state.me?.devices);

    const curModelId = m.model || '';
    const allModels = (state.models || []).filter((mm) =>
      curEngine === 'agy' ? mm.engine === 'agy' || String(mm.id || '').startsWith('agy/') : mm.engine !== 'agy' && !String(mm.id || '').startsWith('agy/')
    );
    const curModelObj = allModels.find((mm) => mm.id === curModelId) || null;
    const effectiveModel = curModelObj ? curModelId : '';
    const curModelShort = curModelObj
      ? curModelId.includes('/')
        ? curModelId.split('/').pop()
        : curModelId
      : 'по умолчанию';

    if (!m.initialDefaults) {
      m.initialDefaults = {
        workspace: ws ? { ...ws } : { mode: 'none' },
        mcps: cloneMcpList(mcps),
        engine: curEngine,
        model: effectiveModel,
        thinkingLevel: m.thinkingLevel || '',
        mirrorTelegram: curMirrorTg,
        readOnly: curPerm.readOnly,
        autoApprove: curPerm.autoApprove,
      };
    }

    const init = m.initialDefaults;
    const initPerm = permissionModeOf(init);
    const isChanged = !(
      sameWorkspace(init.workspace, ws) &&
      sameMcpSelection(init.mcps, mcps, state.me?.devices) &&
      (init.engine || 'openclaw') === curEngine &&
      (init.model || '') === effectiveModel &&
      (init.thinkingLevel || '') === (m.thinkingLevel || '') &&
      Boolean(init.mirrorTelegram !== undefined ? init.mirrorTelegram : true) === curMirrorTg &&
      initPerm.id === curPerm.id
    );

    const modelLbl = `[модель:${fitText(curModelShort, 22, true)}]`;
    const modelOptions = [
      {
        text: (!curModelId ? '● ' : '  ') + 'по умолчанию',
        onActivate: () => {
          m.model = '';
          draw();
        },
      },
      ...allModels.map((mm) => ({
        text: (mm.id === curModelId ? '● ' : '  ') + String(mm.shortId || mm.id).replace(/^agy:/i, ''),
        onActivate: () => {
          m.model = mm.id;
          if (m.thinkingLevel && Array.isArray(mm.thinkingOptions) && mm.thinkingOptions.length && !mm.thinkingOptions.includes(m.thinkingLevel)) {
            m.thinkingLevel = '';
          }
          draw();
        },
      })),
    ];

    const defaultModel = curEngine === 'agy' ? allModels[0] : allModels.find((mm) => mm.isDefault) || allModels[0];
    const thinkChoices =
      (curModelObj || defaultModel)?.thinkingOptions?.length
        ? (curModelObj || defaultModel).thinkingOptions
        : ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
    const curThink = m.thinkingLevel || '';
    const thinkLbl = `[усердие:${curThink || 'по умолчанию'}]`;
    const thinkOptions = [
      {
        text: (!curThink ? '● ' : '  ') + 'по умолчанию',
        onActivate: () => {
          m.thinkingLevel = '';
          draw();
        },
      },
      ...thinkChoices.map((lvl) => ({
        text: (lvl === curThink ? '● ' : '  ') + lvl,
        onActivate: () => {
          m.thinkingLevel = lvl;
          draw();
        },
      })),
    ];

    const permLbl = `[дозволенность:${fitText(curPerm.label, Math.max(8, w - 22), true)}]`;
    const permOptions = PERMISSION_MODES.map((pm) => ({
      text: (pm.id === curPerm.id ? '● ' : '  ') + pm.label,
      onActivate: () => {
        m.readOnly = pm.readOnly;
        m.autoApprove = pm.autoApprove;
        draw();
      },
    }));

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
        workspace: m.workspace || { mode: 'none' },
        mcps: cloneMcpList(m.mcps),
        engine: curEngine,
        model: effectiveModel,
        thinkingLevel: m.thinkingLevel || '',
        mirrorTelegram: curMirrorTg,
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

    const wsBtnTxt = `[выбрать среду]`;
    const mcpBtnTxt = `[выбрать мсп]`;
    const wsClearTxt = `[сбросить]`;
    const borderCol = PALETTE.positive;
    const cancelTxt = '[отмена]';
    const cancelW = textWidth(cancelTxt);
    const cancelX = Math.max(2, w - cancelW - 2);
    const applyTxt = m.busy ? '[применение…]' : '[применить]';
    const applyW = textWidth(applyTxt);
    const applyX = Math.max(2, w - applyW - 2);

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
          title: fitText(isUngrouped ? 'стандартный чат · без проекта' : `стандартный чат · ${proj.name}`, Math.max(10, cancelX - 4), true),
          color: borderCol,
        },
        {
          id: 'pd-cancel',
          type: 'button',
          x: cancelX,
          y: 0,
          text: cancelTxt,
          disabled: Boolean(m.busy),
          intent: 'danger',
          bg: PALETTE.overlayBg,
          label: 'отмена',
          onActivate: dismissPd,
        },
        {
          id: 'pd-hint',
          type: 'text',
          x: 3,
          y: 2,
          width: w - 6,
          text: isUngrouped
            ? 'новые чаты без проекта будут автоматически наследовать:'
            : 'новые чаты в этом проекте будут автоматически наследовать:',
          color: PALETTE.muted,
        },
        {
          id: 'pd-ws-lbl',
          type: 'text',
          x: 3,
          y: 4,
          width: w - 6,
          text: `среда: ${wsLabel}`,
          marquee: true,
          color: ws.mode !== 'none' ? PALETTE.green : PALETTE.foreground,
        },
        {
          id: 'pd-ws-pick',
          type: 'button',
          x: 3,
          y: 5,
          text: wsBtnTxt,
          onActivate: () => openProjectWorkspacePicker(m),
        },
        ...(ws.mode !== 'none'
          ? [
              {
                id: 'pd-ws-clear',
                type: 'button',
                x: 3 + textWidth(wsBtnTxt) + 2,
                y: 5,
                text: wsClearTxt,
                onActivate: () => {
                  m.workspace = { mode: 'none' };
                  draw();
                },
              },
            ]
          : []),
        {
          id: 'pd-mcp-lbl',
          type: 'text',
          x: 3,
          y: 7,
          width: w - 6,
          text: `мсп: ${mcpLabel}`,
          marquee: true,
          color: mcps.length ? PALETTE.green : PALETTE.foreground,
        },
        {
          id: 'pd-mcp-pick',
          type: 'button',
          x: 3,
          y: 8,
          text: mcpBtnTxt,
          onActivate: () => openProjectMcpPicker?.(m),
        },
        ...(mcps.length
          ? [
              {
                id: 'pd-mcp-clear',
                type: 'button',
                x: 3 + textWidth(mcpBtnTxt) + 2,
                y: 8,
                text: wsClearTxt,
                onActivate: () => {
                  m.mcps = [];
                  draw();
                },
              },
            ]
          : []),
        ...(canSwitchEngine
          ? [
              { id: 'pd-eng-lbl', type: 'text', x: 3, y: 10, width: 8, text: 'движок:', color: PALETTE.muted },
              {
                id: 'pd-eng-oc',
                type: 'button',
                x: codexX,
                y: codexY,
                text: ocBtnTxt,
                onActivate: () => {
                  m.engine = 'openclaw';
                  if (String(m.model || '').startsWith('agy/')) m.model = '';
                  draw();
                },
              },
              {
                id: 'pd-eng-agy',
                type: 'button',
                x: agyInline ? agyInlineX : 3,
                y: agyY,
                text: agyBtnTxt,
                onActivate: () => {
                  m.engine = 'agy';
                  if (m.model && !String(m.model).startsWith('agy/')) m.model = '';
                  draw();
                },
              },
            ]
          : []),
        ...warningLines.map((text, i) => ({
          id: `pd-agy-warn-${i}`, type: 'text', x: 3, y: agyY + 1 + i, text, color: PALETTE.amber,
        })),
        {
          id: 'pd-model',
          type: 'menu',
          compact: true,
          x: 3,
          y: modelY,
          text: modelLbl,
          label: 'модель по умолчанию',
          options: modelOptions,
        },
        {
          id: 'pd-think',
          type: 'menu',
          compact: true,
          x: 3,
          y: modelY + 2,
          text: thinkLbl,
          label: 'усердие по умолчанию',
          options: thinkOptions,
        },
        {
          id: 'pd-perm',
          type: 'menu',
          compact: true,
          x: 3,
          y: modelY + 4,
          text: permLbl,
          label: 'дозволенность по умолчанию',
          options: permOptions,
        },
        {
          id: 'pd-tg',
          type: 'button',
          x: 3,
          y: modelY + 6,
          text: `[дублировать в тг: ${curMirrorTg ? 'вкл' : 'выкл'}]`,
          onActivate: () => {
            m.mirrorTelegram = !curMirrorTg;
            draw();
          },
        },
        ...(isChanged || m.busy
          ? [
              {
                id: 'pd-save',
                type: 'button',
                x: applyX,
                y: h - 1,
                text: applyTxt,
                disabled: Boolean(m.busy),
                bg: PALETTE.overlayBg,
                label: 'применить настройки стандартного чата',
                onActivate: save,
              },
            ]
          : []),
      ],
    };
  }

  // 3. Confirm delete project WITH all its chats
  if (m.kind === 'project-delete-confirm') {
    const w = Math.min(state.cols - 4, 60);
    const h = 10;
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
        { id: 'pdc-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'удалить проект вместе с чатами', color: PALETTE.negative },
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
        {
          id: 'pdc-ok',
          type: 'button',
          x: 3,
          y: 7,
          text: '[удалить всё]',
          intent: 'danger',
          onActivate: async () => {
            const pid = m.projectId;
            state.modal = null;
            draw();
            await deleteCustomProject(pid, 'with_chats');
          },
        },
        {
          id: 'pdc-cancel',
          type: 'button',
          x: 20,
          y: 7,
          text: '[отмена]',
          onActivate: () => {
            state.modal = null;
            draw();
          },
        },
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
      bg: !curPid ? PALETTE.activeBg : undefined,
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
        bg: active ? PALETTE.activeBg : undefined,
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
        { id: 'mtp-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'переместить в проект', color: PALETTE.positive },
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
            state.modal = { kind: 'project-create', name: '' };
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
          title: fitText(`разговор · ${m.title || m.label || ''}`, w - 14, true),
          color: PALETTE.positive,
          dividers: [3],
        },
        {
          id: 'cv-ref',
          type: 'button',
          x: Math.max(2, w - 9),
          y: 0,
          text: '[↻]',
          bg: PALETTE.overlayBg,
          label: 'обновить разговор',
          onActivate: () => openConversationLink(m.convId, m.label),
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
