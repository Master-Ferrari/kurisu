import { fitText, textWidth } from '/app/framemono/index.js';
import { PALETTE } from './constants.js';
import { formatTokensShort } from './formatters.js';
import { parseMessageBlocks, renderMarkdownBlocksToItems } from './markdown.js';

export function buildProjectsOrConvModal(ctx, m, modalCloseBtn) {
  const {
    state,
    frame,
    draw,
    showNotice,
    createCustomProject,
    renameCustomProject,
    saveProjectDefaults,
    saveUngroupedDefaults,
    deleteCustomProject,
    moveSessionToProject,
    openProjectWorkspacePicker,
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
          color: PALETTE.positive,
          onActivate: () => {
            state.modal = {
              kind: 'project-defaults',
              isUngrouped: true,
              projectId: '',
              workspace: defs.workspace ? { ...defs.workspace } : { mode: 'none' },
              engine: defs.engine || (defs.model?.startsWith('agy/') ? 'agy' : 'openclaw'),
              model: defs.model || '',
              thinkingLevel: defs.thinkingLevel || '',
              mirrorTelegram: defs.mirrorTelegram !== undefined ? Boolean(defs.mirrorTelegram) : true,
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
    const allInProjCount = (state.sessions || []).filter((s) => s.projectId === proj.id).length;
    const w = Math.min(state.cols - 4, 48);
    const h = 13;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));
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
        },
        modalCloseBtn('pm-close', w),
        {
          id: 'pm-ren',
          type: 'button',
          x: 3,
          y: 2,
          text: '[переименовать]',
          color: PALETTE.positive,
          onActivate: () => {
            state.modal = { kind: 'project-rename', projectId: proj.id, name: proj.name || '' };
            draw();
            setTimeout(() => frame.focus('pc-input'), 0);
          },
        },
        {
          id: 'pm-def',
          type: 'button',
          x: 3,
          y: 4,
          text: '[настроить стандартный чат]',
          color: PALETTE.positive,
          onActivate: () => {
            state.modal = {
              kind: 'project-defaults',
              projectId: proj.id,
              workspace: proj.defaults?.workspace ? { ...proj.defaults.workspace } : { mode: 'none' },
              engine: proj.defaults?.engine || (proj.defaults?.model?.startsWith('agy/') ? 'agy' : 'openclaw'),
              model: proj.defaults?.model || '',
              thinkingLevel: proj.defaults?.thinkingLevel || '',
              mirrorTelegram: proj.defaults?.mirrorTelegram !== undefined ? Boolean(proj.defaults.mirrorTelegram) : true,
              busy: false,
            };
            draw();
          },
        },
        {
          id: 'pm-dis',
          type: 'button',
          x: 3,
          y: 7,
          text: '[расформировать]',
          color: PALETTE.muted,
          onActivate: async () => {
            state.modal = null;
            draw();
            await deleteCustomProject(proj.id, 'dissolve');
          },
        },
        {
          id: 'pm-del',
          type: 'button',
          x: 3,
          y: 9,
          text: '[удалить вместе с чатами]',
          color: PALETTE.muted,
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
    const canAgy = Boolean(state.me?.agyEnabled);
    const curEngine = m.engine === 'agy' && canAgy ? 'agy' : 'openclaw';
    const curMirrorTg = m.mirrorTelegram !== undefined ? Boolean(m.mirrorTelegram) : true;
    const engRowH = canAgy ? 2 : 0;
    const w = Math.min(state.cols - 4, 68);
    const h = 20 + engRowH;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));

    const ws = m.workspace || { mode: 'none' };
    const wsLabel =
      ws.mode === 'pc'
        ? `${ws.deviceLabel || 'ПК'}\\${ws.name || 'папка'}`
        : ws.mode === 'vm'
          ? `сервер Amadeus/${ws.relPath || '.'}`
          : 'без среды';

    const curModelId = m.model || '';
    const allModels = (state.models || []).filter((mm) =>
      curEngine === 'agy' ? mm.engine === 'agy' || String(mm.id || '').startsWith('agy/') : mm.engine !== 'agy' && !String(mm.id || '').startsWith('agy/')
    );
    const curModelObj = allModels.find((mm) => mm.id === curModelId) || null;
    const curModelShort = curModelObj
      ? curModelId.includes('/')
        ? curModelId.split('/').pop()
        : curModelId
      : 'по умолчанию';
    const modelLbl = `[модель:${fitText(curModelShort, Math.max(10, Math.min(22, w - 18)), true)}]`;
    const modelMenuW = textWidth(modelLbl) + 2;
    const modelOptions = [
      {
        text: (!curModelId ? '● ' : '  ') + 'по умолчанию',
        onActivate: () => {
          m.model = '';
          draw();
        },
      },
      ...allModels.map((mm) => ({
        text: (mm.id === curModelId ? '● ' : '  ') + (mm.shortId || mm.id),
        onActivate: () => {
          m.model = mm.id;
          if (m.thinkingLevel && Array.isArray(mm.thinkingOptions) && mm.thinkingOptions.length && !mm.thinkingOptions.includes(m.thinkingLevel)) {
            m.thinkingLevel = '';
          }
          draw();
        },
      })),
    ];

    const thinkChoices =
      curModelObj?.thinkingOptions?.length
        ? curModelObj.thinkingOptions
        : ['low', 'medium', 'high', 'xhigh', 'max'];
    const curThink = m.thinkingLevel || '';
    const thinkLbl = `[усердие:${curThink || 'по умолчанию'}]`;
    const thinkMenuW = textWidth(thinkLbl) + 2;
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
        engine: curEngine,
        model: curModelObj ? m.model || '' : '',
        thinkingLevel: m.thinkingLevel || '',
        mirrorTelegram: curMirrorTg,
      });
      state.modal = null;
      draw();
    };

    const wsBtnTxt = '[выбрать среду]';
    const wsClearTxt = '[сбросить]';
    const twoColMenus = 3 + modelMenuW + 2 + thinkMenuW <= w - 3;
    const modelY = 11 + engRowH;
    const totalH = twoColMenus ? h : h + 2;
    const ocBtnTxt = curEngine === 'openclaw' ? '[● openclaw]' : '[openclaw]';
    const agyBtnTxt = curEngine === 'agy' ? '[● AGY]' : '[AGY]';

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
          title: 'новый проект',
          color: PALETTE.positive,
          dividers: [totalH - 4],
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
          placeholder: 'например: бэкенд или учёба',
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
          color: PALETTE.positive,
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
                color: PALETTE.muted,
                onActivate: () => {
                  m.workspace = { mode: 'none' };
                  draw();
                },
              },
            ]
          : []),
        ...(canAgy
          ? [
              { id: 'pc-eng-lbl', type: 'text', x: 3, y: 11, width: 8, text: 'движок:', color: PALETTE.muted },
              {
                id: 'pc-eng-oc',
                type: 'button',
                x: 11,
                y: 11,
                text: ocBtnTxt,
                color: curEngine === 'openclaw' ? PALETTE.positive : PALETTE.muted,
                onActivate: () => {
                  m.engine = 'openclaw';
                  if (String(m.model || '').startsWith('agy/')) m.model = '';
                  draw();
                },
              },
              {
                id: 'pc-eng-agy',
                type: 'button',
                x: 11 + textWidth(ocBtnTxt) + 2,
                y: 11,
                text: agyBtnTxt,
                color: curEngine === 'agy' ? PALETTE.positive : PALETTE.muted,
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
          x: 3,
          y: modelY,
          width: modelMenuW,
          text: modelLbl,
          color: curModelObj ? PALETTE.positive : PALETTE.muted,
          label: 'модель по умолчанию',
          options: modelOptions,
        },
        {
          id: 'pc-think',
          type: 'menu',
          x: twoColMenus ? 3 + modelMenuW + 2 : 3,
          y: twoColMenus ? modelY : modelY + 2,
          width: thinkMenuW,
          text: thinkLbl,
          color: curThink ? PALETTE.positive : PALETTE.muted,
          label: 'усердие по умолчанию',
          options: thinkOptions,
        },
        {
          id: 'pc-tg',
          type: 'button',
          x: 3,
          y: twoColMenus ? modelY + 2 : modelY + 4,
          text: curMirrorTg ? '[☑ дублировать в тг]' : '[☐ дублировать в тг]',
          color: curMirrorTg ? PALETTE.positive : PALETTE.muted,
          onActivate: () => {
            m.mirrorTelegram = !curMirrorTg;
            draw();
          },
        },
        {
          id: 'pc-ok',
          type: 'button',
          x: 3,
          y: totalH - 2,
          text: m.busy ? '[создание…]' : '[создать]',
          disabled: Boolean(m.busy),
          color: PALETTE.positive,
          onActivate: submit,
        },
        {
          id: 'pc-cancel',
          type: 'button',
          x: 18,
          y: totalH - 2,
          text: '[отмена]',
          disabled: Boolean(m.busy),
          color: PALETTE.muted,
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
          placeholder: 'например: бэкенд или учёба',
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
          color: PALETTE.positive,
          onActivate: submit,
        },
        {
          id: 'pc-cancel',
          type: 'button',
          x: 18,
          y: 7,
          text: '[отмена]',
          color: PALETTE.muted,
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
    const canAgy = Boolean(state.me?.agyEnabled);
    const curEngine = m.engine === 'agy' && canAgy ? 'agy' : 'openclaw';
    const curMirrorTg = m.mirrorTelegram !== undefined ? Boolean(m.mirrorTelegram) : true;
    const engRowH = canAgy ? 2 : 0;
    const w = Math.min(state.cols - 4, 68);
    const h = Math.max(12, Math.min(state.rows - 2, 14 + engRowH));
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));

    const ws = m.workspace || { mode: 'none' };
    const wsLabel =
      ws.mode === 'pc'
        ? [ws.deviceLabel || 'пк', ws.localPath || ws.name].filter(Boolean).join(' · ') || 'пк'
        : ws.mode === 'vm'
          ? (ws.relPath && ws.relPath !== '.' ? `сервер Amadeus/${ws.relPath}` : 'сервер Amadeus/')
          : 'без среды';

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
        engine: curEngine,
        model: effectiveModel,
        thinkingLevel: m.thinkingLevel || '',
        mirrorTelegram: curMirrorTg,
      };
    }

    const normRel = (r) => {
      const cleaned = String(r || '.').trim().replace(/^\/+|\/+$/g, '');
      return !cleaned || cleaned === '.' ? '.' : cleaned;
    };
    const normLocalPath = (p) => {
      const s = String(p || '').trim().replace(/[\\/]+$/, '').replace(/\\/g, '/');
      return /^[a-zA-Z]:/.test(s) ? s.toLowerCase() : s;
    };
    const sameWs = (a, b) => {
      const ma = a?.mode || 'none';
      const mb = b?.mode || 'none';
      if (ma !== mb) return false;
      if (ma === 'none') return true;
      if (ma === 'vm') {
        const absA = String(a.absPath || '').trim().replace(/\/+$/, '');
        const absB = String(b.absPath || '').trim().replace(/\/+$/, '');
        if (absA && absB) return absA === absB;
        const rA = String(a.rootId || '').trim();
        const rB = String(b.rootId || '').trim();
        return (!rA || !rB || rA === rB) && normRel(a.relPath) === normRel(b.relPath);
      }
      if (ma === 'pc') {
        const aLbl = String(a.deviceLabel || '').trim().toLowerCase();
        const bLbl = String(b.deviceLabel || '').trim().toLowerCase();
        const sameDev =
          (a.bindingId && b.bindingId && a.bindingId === b.bindingId) ||
          (a.deviceId && b.deviceId && a.deviceId === b.deviceId) ||
          (aLbl && bLbl && aLbl === bLbl) ||
          (!a.bindingId && !b.bindingId && !a.deviceId && !b.deviceId && (!aLbl || !bLbl));
        if (!sameDev) return false;
        const pA = normLocalPath(a.localPath);
        const pB = normLocalPath(b.localPath);
        if (pA && pB) return pA === pB;
        return pA === pB && String(a.name || '').trim() === String(b.name || '').trim();
      }
      return false;
    };

    const init = m.initialDefaults;
    const isChanged = !(
      sameWs(init.workspace, ws) &&
      (init.engine || 'openclaw') === curEngine &&
      (init.model || '') === effectiveModel &&
      (init.thinkingLevel || '') === (m.thinkingLevel || '') &&
      Boolean(init.mirrorTelegram !== undefined ? init.mirrorTelegram : true) === curMirrorTg
    );

    const modelLbl = `[модель:${fitText(curModelShort, 22, true)}]`;
    const modelMenuW = textWidth(modelLbl) + 2;
    const modelOptions = [
      {
        text: (!curModelId ? '● ' : '  ') + 'по умолчанию',
        onActivate: () => {
          m.model = '';
          draw();
        },
      },
      ...allModels.map((mm) => ({
        text: (mm.id === curModelId ? '● ' : '  ') + (mm.shortId || mm.id),
        onActivate: () => {
          m.model = mm.id;
          if (m.thinkingLevel && Array.isArray(mm.thinkingOptions) && mm.thinkingOptions.length && !mm.thinkingOptions.includes(m.thinkingLevel)) {
            m.thinkingLevel = '';
          }
          draw();
        },
      })),
    ];

    const thinkChoices =
      curModelObj?.thinkingOptions?.length
        ? curModelObj.thinkingOptions
        : ['low', 'medium', 'high', 'xhigh', 'max'];
    const curThink = m.thinkingLevel || '';
    const thinkLbl = `[усердие:${curThink || 'по умолчанию'}]`;
    const thinkMenuW = textWidth(thinkLbl) + 2;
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
        engine: curEngine,
        model: effectiveModel,
        thinkingLevel: m.thinkingLevel || '',
        mirrorTelegram: curMirrorTg,
      };
      if (isUngrouped) {
        await saveUngroupedDefaults(payload);
      } else {
        await saveProjectDefaults(proj.id, payload);
      }
      state.modal = null;
      draw();
    };

    const wsBtnTxt = `[выбрать среду]`;
    const wsClearTxt = `[сбросить]`;
    const ocBtnTxt = curEngine === 'openclaw' ? '[● openclaw]' : '[openclaw]';
    const agyBtnTxt = curEngine === 'agy' ? '[● AGY]' : '[AGY]';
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
          color: PALETTE.muted,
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
          color: PALETTE.positive,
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
                color: PALETTE.muted,
                onActivate: () => {
                  m.workspace = { mode: 'none' };
                  draw();
                },
              },
            ]
          : []),
        ...(canAgy
          ? [
              { id: 'pd-eng-lbl', type: 'text', x: 3, y: 7, width: 8, text: 'движок:', color: PALETTE.muted },
              {
                id: 'pd-eng-oc',
                type: 'button',
                x: 11,
                y: 7,
                text: ocBtnTxt,
                color: curEngine === 'openclaw' ? PALETTE.positive : PALETTE.muted,
                onActivate: () => {
                  m.engine = 'openclaw';
                  if (String(m.model || '').startsWith('agy/')) m.model = '';
                  draw();
                },
              },
              {
                id: 'pd-eng-agy',
                type: 'button',
                x: 11 + textWidth(ocBtnTxt) + 2,
                y: 7,
                text: agyBtnTxt,
                color: curEngine === 'agy' ? PALETTE.positive : PALETTE.muted,
                onActivate: () => {
                  m.engine = 'agy';
                  if (m.model && !String(m.model).startsWith('agy/')) m.model = '';
                  draw();
                },
              },
            ]
          : []),
        {
          id: 'pd-model',
          type: 'menu',
          x: 3,
          y: 7 + engRowH,
          text: modelLbl,
          width: modelMenuW,
          label: 'модель по умолчанию',
          options: modelOptions,
        },
        {
          id: 'pd-think',
          type: 'menu',
          x: 3,
          y: 9 + engRowH,
          text: thinkLbl,
          width: thinkMenuW,
          label: 'усердие по умолчанию',
          options: thinkOptions,
        },
        {
          id: 'pd-tg',
          type: 'button',
          x: 3,
          y: 11 + engRowH,
          text: curMirrorTg ? '[☑ дублировать в тг]' : '[☐ дублировать в тг]',
          color: curMirrorTg ? PALETTE.positive : PALETTE.muted,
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
                color: borderCol,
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
          color: PALETTE.positive,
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
          color: PALETTE.muted,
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
      color: !curPid ? PALETTE.positive : PALETTE.muted,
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
        color: active ? PALETTE.positive : PALETTE.foreground,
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
        text: 'проектов пока нет — создай проект слева',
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
          color: PALETTE.positive,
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
        sItems.push({ id: 'cv-empty', type: 'text', x: 1, y: sy++, width: bodyW, text: 'в этом разговоре нет текстовых сообщений.', color: PALETTE.dim });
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
          color: PALETTE.muted,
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
