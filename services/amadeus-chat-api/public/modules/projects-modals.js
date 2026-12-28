import { fitText, textWidth, wrapWords } from '/app/framemono/index.js';
import { modelPicker } from './model-selection.js';
import { actionButton } from './ui-actions.js';
import { formatWorkspaceBadge, sameWorkspace } from './workspace.js';
import { PALETTE } from './constants.js';
import { formatTokensShort } from './formatters.js';
import { parseMessageBlocks, renderMarkdownBlocksToItems } from './markdown.js?v=3.0.12';
import { cloneMcpList, formatMcpBadge, sameMcpSelection } from './mcp-modal.js?v=3.0.5';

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
    if (Number(s.activeWaitsCount || 0) > 0) return false;
    const root = (s.parentKey && byKey.get(s.parentKey)) || s;
    return root.projectId === projectId;
  });
}

const INTRO_CHAT_MODES = [
  { id: 'on', label: 'есть' },
  { id: 'off', label: 'нет' },
];

const INTRO_SUBCHAT_MODES = [
  { id: 'on', label: 'есть' },
  { id: 'off', label: 'нет' },
  { id: 'copy', label: 'копировать', menuLabel: 'копировать как у чатов' },
];

function normIntroChatMode(raw) {
  return raw === 'off' ? 'off' : 'on';
}

function normIntroSubchatMode(raw) {
  return raw === 'on' || raw === 'off' || raw === 'copy' ? raw : 'copy';
}

function introSummaryText(src) {
  const chatMode = normIntroChatMode(src?.introChatMode);
  const subchatMode = normIntroSubchatMode(src?.introSubchatMode);
  const chatLabel = chatMode === 'on' ? (String(src?.introWords || '').trim() ? 'есть' : 'пусто') : 'нет';
  const subLabel =
    subchatMode === 'off'
      ? 'нет'
      : subchatMode === 'copy'
        ? 'копировать'
        : String(src?.subchatIntroWords || '').trim()
          ? 'есть'
          : 'пусто';
  return `чаты: ${chatLabel} · подчаты: ${subLabel}`;
}

function openProjectIntroModal(state, draw, frame, { proj = null, forProjectCreate = null } = {}) {
  const src = forProjectCreate || proj || {};
  const introChatMode = normIntroChatMode(src.introChatMode);
  const introSubchatMode = normIntroSubchatMode(src.introSubchatMode);
  const introWords = String(src.introWords || '');
  const subchatIntroWords = String(src.subchatIntroWords || '');
  state.modal = {
    kind: 'project-intro',
    projectId: proj?.id || '',
    projectName: proj?.name || '',
    forProjectCreate: forProjectCreate || null,
    introChatMode,
    introSubchatMode,
    introWords,
    subchatIntroWords,
    initial: {
      introChatMode,
      introSubchatMode,
      introWords,
      subchatIntroWords,
    },
    busy: false,
  };
  draw();
  setTimeout(() => {
    if (introChatMode === 'on') frame.focus('pi-chat-input');
    else if (introSubchatMode === 'on') frame.focus('pi-subchat-input');
  }, 0);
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

const previews = new WeakMap();

export function routeHint({ state, api, draw }, m, nodeId, engine, width) {
  if (!api) return 'прогноз недоступен';
  let entry = previews.get(m);
  if (!entry || entry.nodeId !== nodeId || entry.engine !== engine || entry.nodes !== state.nodes) {
    const routeRoll = entry?.routeRoll ?? Math.random();
    entry = { nodeId, engine, nodes: state.nodes, routeRoll, hint: 'выбор маршрута…' };
    previews.set(m, entry);
    api('/app/api/sessions/preview-route', {
      method: 'POST',
      body: JSON.stringify({ nodeId, engine, routeRoll, projectId: m.projectId || '' }),
    }).then((route) => {
      const node = state.nodes?.find((n) => n.id === route.nodeId);
      if (!node?.online || !route.engine) return 'нет подходящих нод в сети';
      const prefix = 'будет выбран ' + route.engine + ' · ';
      const name = String(node.name || node.id).toLowerCase();
      return prefix + (textWidth(prefix + name) <= width ? name : node.id);
    }, () => 'прогноз недоступен').then((hint) => {
      if (previews.get(m) !== entry) return;
      entry.hint = hint;
      draw();
    });
  }
  return entry.hint;
}

export function previewRoll(m) {
  return previews.get(m)?.routeRoll;
}

function buildDialogDefaultsSection({
  api,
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
  const isAutoNode = m.nodeId === 'auto';
  const node = isAutoNode
    ? null
    : (
        nodes.find((n) => n.id === m.nodeId) ||
        nodes.find((n) => n.online && n.mine) ||
        nodes.find((n) => n.online) ||
        nodes.find((n) => n.mine) ||
        nodes[0]
      );
  const nodeId = isAutoNode ? 'auto' : (node?.id || m.nodeId || 'nd1');
  const canCodex = node?.engines ? node.engines.includes('codex') : state.me?.codexEnabled !== false;
  const canAgy = node?.engines ? node.engines.includes('agy') : Boolean(state.me?.agyEnabled);
  const canClaude = node?.engines ? node.engines.includes('claude') : Boolean(state.me?.claudeEnabled);
  const availableEngines = isAutoNode
    ? (() => {
        const onlineNodes = nodes.filter((n) => n.online && n.engines?.length);
        const pool = onlineNodes.length ? onlineNodes : nodes;
        const set = new Set();
        for (const n of pool) {
          for (const e of (n.engines || [])) {
            if (e === 'codex' || e === 'agy' || e === 'claude') set.add(e);
          }
        }
        const arr = ['codex', 'agy', 'claude'].filter((e) => set.has(e));
        return arr.length ? arr : [...(canCodex ? ['codex'] : []), ...(canAgy ? ['agy'] : []), ...(canClaude ? ['claude'] : [])];
      })()
    : node?.engines?.length
      ? node.engines.filter((e) => e === 'codex' || e === 'agy' || e === 'claude')
      : [...(canCodex ? ['codex'] : []), ...(canAgy ? ['agy'] : []), ...(canClaude ? ['claude'] : [])];
  const isAutoEngine = m.engine === 'auto';
  const engine = isAutoEngine ? 'auto' : (availableEngines.includes(m.engine) ? m.engine : (availableEngines[0] || 'codex'));
  const modelsNode = isAutoNode
    ? (nodes.find((n) => n.online && (isAutoEngine || n.engines?.includes(engine))) || nodes.find((n) => n.online) || nodes[0])
    : node;
  const modelsNodeId = modelsNode?.id || 'nd1';
  const models = isAutoEngine
    ? []
    : (state.nodeModels?.[modelsNodeId] || (modelsNodeId === 'nd1' ? state.models : null) || state.models || []);

  const picker = typeof nodeMenu === 'function'
    ? nodeMenu(nodes, nodeId, (id) => {
        m.nodeId = id;
        m.model = '';
        m.thinkingLevel = '';
        draw();
      }, false, { allowAuto: true })
    : null;
  const engineLabel = engine === 'auto' ? '[движок:авто]' : engine === 'agy' ? '[движок:agy]' : engine === 'claude' ? '[движок:cld]' : '[движок:cdx]';

  const autoThinkLevels = ['', 'low', 'medium', 'high', 'xhigh'];
  const pickedModel = isAutoEngine
    ? {
        effectiveModel: '',
        modelName: 'авто',
        curThink: m.thinkingLevel || '',
        modelOptions: [],
        thinkOptions: autoThinkLevels.map((lv) => ({
          text: ((m.thinkingLevel || '') === lv ? '● ' : '  ') + (lv || 'авто'),
          onActivate: () => {
            m.thinkingLevel = lv;
            draw();
          },
        })),
      }
    : modelPicker(models, engine, m, draw);
  const { effectiveModel, modelName, curThink, modelOptions, thinkOptions } = pickedModel;
  const modelLbl = fitButton(`[модель:${modelName}]`, leftWidth);
  const modelMenuW = textWidth(modelLbl);
  const thinkLbl = fitButton(`[усердие:${curThink || 'авто'}]`, rightWidth);
  const thinkMenuW = textWidth(thinkLbl);

  const ws = m.workspace || { mode: 'none' };
  const wsShort = fitButton(formatWorkspaceBadge(ws, state.me?.devices, fitText, 'пк', state.workspaces), leftWidth);
  const mcps = cloneMcpList(m.mcps);
  const mcpShort = fitButton(formatMcpBadge(mcps, state.me?.devices, fitText, rightWidth), rightWidth);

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
  const introText = `[читать вступительный промпт проекта: ${introState}]`;
  const introLabel = textWidth(introText) <= fieldWidth
    ? introText
    : fitButton(`[вступление: ${introState}]`);

  const hasModelsForNode = Boolean(
    isAutoEngine || state.nodeModels?.[modelsNodeId] || (modelsNodeId === 'nd1' && state.models?.length)
  );
  const hint = isAutoNode
    ? (nodes.length && !nodes.some((n) => n.online) ? 'нет нод в сети' : routeHint({ state, api, draw }, m, nodeId, engine, fieldWidth))
    : node && !node.online
      ? 'нода недоступна'
      : node && !hasModelsForNode
        ? 'загрузка моделей…'
        : isAutoEngine
          ? routeHint({ state, api, draw }, m, nodeId, engine, fieldWidth)
          : engine === 'agy'
            ? 'agy не поддерживает откат сообщений'
            : engine === 'claude'
              ? 'claude не поддерживает откат сообщений'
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
      options: [
        {
          text: (engine === 'auto' ? '● ' : '  ') + 'авто',
          onActivate: () => {
            m.engine = 'auto';
            m.model = '';
            m.thinkingLevel = '';
            draw();
          },
        },
        ...availableEngines.map((e) => ({
          text: (engine === e ? '● ' : '  ') + (e === 'agy' ? 'agy' : e === 'claude' ? 'cld' : 'cdx'),
          onActivate: () => {
            m.engine = e;
            m.model = '';
            m.thinkingLevel = '';
            draw();
          },
        })),
      ],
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
      disabled: Boolean(isAutoEngine),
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
      label: `читать вступительный промпт проекта: ${introState}`,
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

function resolveDefaultModalNodeId(nodes, preferred = '') {
  const pref = typeof preferred === 'string' ? preferred.trim() : '';
  const list = Array.isArray(nodes) ? nodes.filter(Boolean) : [];
  if (!list.length) return pref || 'nd1';
  if (pref && list.some((n) => n.id === pref && n.online)) return pref;
  const ownOnline = list.find((n) => n.online && n.mine);
  if (ownOnline?.id) return ownOnline.id;
  const firstOnline = list.find((n) => n.online);
  if (firstOnline?.id) return firstOnline.id;
  const ownAny = list.find((n) => n.mine);
  if (ownAny?.id) return ownAny.id;
  if (pref && list.some((n) => n.id === pref)) return pref;
  return list[0]?.id || pref || 'nd1';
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
    defaultNodeId,
    deleteCustomProject,
    markProjectRead,
    isSessionWorking,
    moveSessionToProject,
    openProjectWorkspacePicker,
    openProjectMcpPicker,
    openConversationLink,
    copyCode,
  } = ctx;
  const pickDefaultNodeId = (preferred = '') =>
    typeof defaultNodeId === 'function'
      ? defaultNodeId(preferred)
      : resolveDefaultModalNodeId(state.nodes, preferred);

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
              nodeId: defs.nodeId === 'auto' ? 'auto' : pickDefaultNodeId(defs.nodeId),
              workspace: defs.workspace ? { ...defs.workspace } : { mode: 'none' },
              mcps: cloneMcpList(defs.mcps),
              engine: defs.engine === 'auto' ? 'auto' : defs.engine === 'agy' || (!defs.engine && defs.model?.startsWith('agy/')) ? 'agy' : defs.engine === 'claude' || (!defs.engine && /^(?:claude|anthropic)\//.test(defs.model || '')) ? 'claude' : 'codex',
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
    const allInProjCount = (state.sessions || []).filter((s) => s.projectId === proj.id).length;
    const unreadSessions = getUnreadProjectSessions(state.sessions, proj.id, isSessionWorking);
    const w = Math.min(state.cols - 4, 68);

    const renTxt = '[переименовать]';
    const defTxt = '[настроить стандартный чат]';
    const introTxt = '[вступительный промпт]';
    const readTxt = '[прочесть]';
    const disTxt = '[расформировать]';
    const delTxt = '[удалить вместе с чатами]';

    const layoutRowButtons = (texts) => {
      const pos = [];
      let bx = 3;
      let brow = 0;
      for (const txt of texts) {
        const bw = textWidth(txt);
        if (bx > 3 && bx + bw > w - 3) {
          brow += 1;
          bx = 3;
        }
        pos.push({ x: bx, row: brow });
        bx += bw + 2;
      }
      return { pos, rows: brow + 1 };
    };

    const topLayout = layoutRowButtons([renTxt, defTxt, introTxt]);
    const botLayout = layoutRowButtons([readTxt, disTxt, delTxt]);

    const div1 = 1 + topLayout.rows;
    const botY = div1 + 1;
    const h = div1 + botLayout.rows + 2;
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
          color: PALETTE.muted,
          dividers: [div1],
        },
        modalCloseBtn('pm-close', w),
        {
          id: 'pm-ren',
          type: 'button',
          x: topLayout.pos[0].x,
          y: 1 + topLayout.pos[0].row,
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
          x: topLayout.pos[1].x,
          y: 1 + topLayout.pos[1].row,
          text: defTxt,
          onActivate: () => {
            refreshNodes?.().catch(() => {});
            state.modal = {
              kind: 'project-defaults',
              projectId: proj.id,
              nodeId: proj.defaults?.nodeId === 'auto' ? 'auto' : pickDefaultNodeId(proj.defaults?.nodeId),
              workspace: proj.defaults?.workspace ? { ...proj.defaults.workspace } : { mode: 'none' },
              mcps: cloneMcpList(proj.defaults?.mcps),
              engine: proj.defaults?.engine === 'auto' ? 'auto' : proj.defaults?.engine === 'agy' || (!proj.defaults?.engine && proj.defaults?.model?.startsWith('agy/')) ? 'agy' : proj.defaults?.engine === 'claude' || (!proj.defaults?.engine && /^(?:claude|anthropic)\//.test(proj.defaults?.model || '')) ? 'claude' : 'codex',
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
        {
          id: 'pm-intro',
          type: 'button',
          x: topLayout.pos[2].x,
          y: 1 + topLayout.pos[2].row,
          text: introTxt,
          label: 'настроить вступительный промпт проекта',
          onActivate: () => openProjectIntroModal(state, draw, frame, { proj }),
        },
        {
          id: 'pm-read',
          type: 'button',
          x: botLayout.pos[0].x,
          y: botY + botLayout.pos[0].row,
          text: readTxt,
          disabled: m.busy || !unreadSessions.length,
          onActivate: async () => {
            if (m.busy || !unreadSessions.length || typeof markProjectRead !== 'function') return;
            state.modal = null;
            draw();
            await markProjectRead(proj.id);
          },
        },
        {
          id: 'pm-dis',
          type: 'button',
          x: botLayout.pos[1].x,
          y: botY + botLayout.pos[1].row,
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
          x: botLayout.pos[2].x,
          y: botY + botLayout.pos[2].row,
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

  // 0b. Project intro words modal (separate prompt settings for chats & subchats)
  if (m.kind === 'project-intro') {
    const isForCreate = Boolean(m.forProjectCreate);
    const proj = isForCreate ? null : (state.projects || []).find((p) => p.id === m.projectId);
    if (!isForCreate && !proj) return null;

    const chatMode = normIntroChatMode(m.introChatMode);
    const subchatMode = normIntroSubchatMode(m.introSubchatMode);
    const hasChatField = chatMode === 'on';
    const hasSubchatField = subchatMode === 'on';
    const twoFields = hasChatField && hasSubchatField;
    const noFields = !hasChatField && !hasSubchatField;

    const w = twoFields
      ? Math.max(36, Math.min(state.cols - 4, 108))
      : Math.max(36, Math.min(state.cols - 4, 76));
    const innerW = Math.max(16, w - 4);
    const splitHoriz = twoFields && w >= 58;
    const splitVert = twoFields && !splitHoriz;

    const chatOpt = INTRO_CHAT_MODES.find((o) => o.id === chatMode) || INTRO_CHAT_MODES[0];
    const subOpt = INTRO_SUBCHAT_MODES.find((o) => o.id === subchatMode) || INTRO_SUBCHAT_MODES[2];
    const chatBtnTxt = `[чаты: ${chatOpt.label}]`;
    const subBtnTxt = `[подчаты: ${subOpt.label}]`;
    const topInline = textWidth(chatBtnTxt) + 2 + textWidth(subBtnTxt) <= innerW;
    const chatBtnX = 2;
    const chatBtnY = 1;
    const subBtnX = topInline ? 2 + textWidth(chatBtnTxt) + 2 : 2;
    const subBtnY = topInline ? 1 : 2;
    const topDivY = topInline ? 2 : 3;
    const bodyY = topDivY + 1;

    const emptyNotice =
      subchatMode === 'copy'
        ? 'у чатов вступительный промпт отключён — подчаты копируют настройку чатов, поэтому промпт не отправляется.'
        : 'вступительный промпт отключён для чатов и подчатов.';
    const emptyLines = noFields ? wrapWords(emptyNotice, Math.max(12, w - 6)) : [];

    const h = noFields
      ? Math.max(8, topDivY + emptyLines.length + 4)
      : splitVert
        ? Math.max(18, Math.min(state.rows - 4, 30))
        : splitHoriz
          ? Math.max(16, Math.min(state.rows - 4, 26))
          : Math.max(14, Math.min(state.rows - 4, 24));
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));

    const init = m.initial || {
      introChatMode: 'on',
      introSubchatMode: 'copy',
      introWords: '',
      subchatIntroWords: '',
    };
    const isChanged =
      chatMode !== normIntroChatMode(init.introChatMode) ||
      subchatMode !== normIntroSubchatMode(init.introSubchatMode) ||
      String(m.introWords || '') !== String(init.introWords || '') ||
      String(m.subchatIntroWords || '') !== String(init.subchatIntroWords || '');

    const dismiss = () => {
      if (m.busy) return;
      state.modal = isForCreate ? m.forProjectCreate : null;
      draw();
    };

    const save = async () => {
      if (m.busy) return;
      if (isForCreate) {
        m.forProjectCreate.introChatMode = chatMode;
        m.forProjectCreate.introSubchatMode = subchatMode;
        m.forProjectCreate.introWords = String(m.introWords || '');
        m.forProjectCreate.subchatIntroWords = String(m.subchatIntroWords || '');
        state.modal = m.forProjectCreate;
        draw();
        return;
      }
      if (!isChanged) return;
      m.busy = true;
      draw();
      const saved = await saveProjectSettings(proj.id, {
        introChatMode: chatMode,
        introSubchatMode: subchatMode,
        introWords: String(m.introWords || ''),
        subchatIntroWords: String(m.subchatIntroWords || ''),
      });
      if (state.modal === m) {
        m.busy = false;
        if (saved) state.modal = null;
        draw();
      }
    };

    const footerPair = modalFooterPair(
      w,
      h,
      { id: 'pi-cancel', text: '[отмена]', disabled: Boolean(m.busy), label: 'отмена', onActivate: dismiss },
      {
        id: 'pi-save',
        text: isForCreate ? '[применить]' : m.busy ? '[сохранение…]' : '[сохранить]',
        intent: 'success',
        disabled: Boolean(m.busy) || (!isForCreate && !isChanged),
        label: isForCreate ? 'применить вступительный промпт' : 'сохранить вступительный промпт',
        onActivate: save,
      },
      'pi-act-dot'
    );
    const cancelX = footerPair[0]?.x ?? w;

    const dividers = [topDivY];
    let midDivY = 0;
    let topInputH = 0;
    let botLabelY = 0;
    let botInputY = 0;
    let botInputH = 0;
    if (splitVert) {
      const avail = Math.max(6, h - 1 - bodyY);
      const rem = Math.max(2, avail - 3);
      topInputH = Math.max(1, Math.floor(rem / 2));
      midDivY = bodyY + 1 + topInputH;
      botLabelY = midDivY + 1;
      botInputY = botLabelY + 1;
      botInputH = Math.max(1, h - 1 - botInputY);
      dividers.push(midDivY);
    }

    const titleText = isForCreate
      ? 'вступительный промпт · новый проект'
      : `вступительный промпт · ${proj.name}`;

    const items = [
      {
        id: 'pi-box',
        type: 'box',
        x: 0,
        y: 0,
        width: w,
        height: h,
        title: fitText(titleText, Math.max(10, w - 10), true),
        color: PALETTE.muted,
        dividers,
      },
      { ...modalCloseBtn('pi-close', w, dismiss), disabled: Boolean(m.busy) },
      {
        id: 'pi-chat-mode',
        type: 'menu',
        compact: true,
        x: chatBtnX,
        y: chatBtnY,
        width: textWidth(chatBtnTxt),
        text: chatBtnTxt,
        label: 'вступительный промпт для чатов',
        disabled: Boolean(m.busy),
        options: INTRO_CHAT_MODES.map((opt) => ({
          text: (opt.id === chatMode ? '● ' : '  ') + opt.label,
          onActivate: () => {
            m.introChatMode = opt.id;
            draw();
          },
        })),
      },
      {
        id: 'pi-subchat-mode',
        type: 'menu',
        compact: true,
        x: subBtnX,
        y: subBtnY,
        width: textWidth(subBtnTxt),
        text: subBtnTxt,
        label: 'вступительный промпт для подчатов',
        disabled: Boolean(m.busy),
        options: INTRO_SUBCHAT_MODES.map((opt) => ({
          text: (opt.id === subchatMode ? '● ' : '  ') + (opt.menuLabel || opt.label),
          onActivate: () => {
            m.introSubchatMode = opt.id;
            draw();
          },
        })),
      },
    ];

    if (splitHoriz) {
      const sepX = Math.floor(w / 2);
      const leftX = 2;
      const leftW = Math.max(12, sepX - 3);
      const rightX = sepX + 2;
      const rightW = Math.max(12, w - 2 - rightX);
      const inputY = bodyY + 1;
      const inputH = Math.max(2, h - 1 - inputY);

      items.push({
        id: 'pi-vsep-top',
        type: 'text',
        x: sepX,
        y: topDivY,
        width: 1,
        text: '┬',
        color: PALETTE.muted,
        bg: PALETTE.background,
      });
      for (let sy = bodyY; sy < h - 1; sy++) {
        items.push({
          id: `pi-vsep-${sy}`,
          type: 'text',
          x: sepX,
          y: sy,
          width: 1,
          text: '│',
          color: PALETTE.muted,
        });
      }
      if (sepX < cancelX - 1) {
        items.push({
          id: 'pi-vsep-bot',
          type: 'text',
          x: sepX,
          y: h - 1,
          width: 1,
          text: '┴',
          color: PALETTE.muted,
          bg: PALETTE.background,
        });
      }

      items.push(
        {
          id: 'pi-chat-lbl',
          type: 'text',
          x: leftX,
          y: bodyY,
          width: leftW,
          text: fitText('для чатов', leftW, true),
          color: PALETTE.muted,
        },
        {
          id: 'pi-chat-input',
          type: 'textarea',
          x: leftX,
          y: inputY,
          width: leftW,
          height: inputH,
          noUnderline: true,
          enterNewline: true,
          placeholder: 'добавить вступительный промпт для чатов…',
          label: 'вступительный промпт для чатов',
          value: m.introWords || '',
          onInput: (value) => {
            m.introWords = value;
            draw();
          },
        },
        {
          id: 'pi-subchat-lbl',
          type: 'text',
          x: rightX,
          y: bodyY,
          width: rightW,
          text: fitText('для подчатов', rightW, true),
          color: PALETTE.muted,
        },
        {
          id: 'pi-subchat-input',
          type: 'textarea',
          x: rightX,
          y: inputY,
          width: rightW,
          height: inputH,
          noUnderline: true,
          enterNewline: true,
          placeholder: 'добавить вступительный промпт для подчатов…',
          label: 'вступительный промпт для подчатов',
          value: m.subchatIntroWords || '',
          onInput: (value) => {
            m.subchatIntroWords = value;
            draw();
          },
        }
      );
    } else if (splitVert) {
      items.push(
        {
          id: 'pi-chat-lbl',
          type: 'text',
          x: 2,
          y: bodyY,
          width: innerW,
          text: fitText('для чатов', innerW, true),
          color: PALETTE.muted,
        },
        {
          id: 'pi-chat-input',
          type: 'textarea',
          x: 2,
          y: bodyY + 1,
          width: innerW,
          height: topInputH,
          noUnderline: true,
          enterNewline: true,
          placeholder: 'добавить вступительный промпт для чатов…',
          label: 'вступительный промпт для чатов',
          value: m.introWords || '',
          onInput: (value) => {
            m.introWords = value;
            draw();
          },
        },
        {
          id: 'pi-subchat-lbl',
          type: 'text',
          x: 2,
          y: botLabelY,
          width: innerW,
          text: fitText('для подчатов', innerW, true),
          color: PALETTE.muted,
        },
        {
          id: 'pi-subchat-input',
          type: 'textarea',
          x: 2,
          y: botInputY,
          width: innerW,
          height: botInputH,
          noUnderline: true,
          enterNewline: true,
          placeholder: 'добавить вступительный промпт для подчатов…',
          label: 'вступительный промпт для подчатов',
          value: m.subchatIntroWords || '',
          onInput: (value) => {
            m.subchatIntroWords = value;
            draw();
          },
        }
      );
    } else if (hasChatField) {
      const inputY = bodyY + 1;
      const inputH = Math.max(2, h - 1 - inputY);
      const lbl = subchatMode === 'copy' ? 'для чатов и подчатов' : 'для чатов';
      items.push(
        {
          id: 'pi-chat-lbl',
          type: 'text',
          x: 2,
          y: bodyY,
          width: innerW,
          text: fitText(lbl, innerW, true),
          color: PALETTE.muted,
        },
        {
          id: 'pi-chat-input',
          type: 'textarea',
          x: 2,
          y: inputY,
          width: innerW,
          height: inputH,
          noUnderline: true,
          enterNewline: true,
          placeholder: 'добавить вступительный промпт для чатов…',
          label: 'вступительный промпт для чатов',
          value: m.introWords || '',
          onInput: (value) => {
            m.introWords = value;
            draw();
          },
        }
      );
    } else if (hasSubchatField) {
      const inputY = bodyY + 1;
      const inputH = Math.max(2, h - 1 - inputY);
      items.push(
        {
          id: 'pi-subchat-lbl',
          type: 'text',
          x: 2,
          y: bodyY,
          width: innerW,
          text: fitText('для подчатов', innerW, true),
          color: PALETTE.muted,
        },
        {
          id: 'pi-subchat-input',
          type: 'textarea',
          x: 2,
          y: inputY,
          width: innerW,
          height: inputH,
          noUnderline: true,
          enterNewline: true,
          placeholder: 'добавить вступительный промпт для подчатов…',
          label: 'вступительный промпт для подчатов',
          value: m.subchatIntroWords || '',
          onInput: (value) => {
            m.subchatIntroWords = value;
            draw();
          },
        }
      );
    } else {
      emptyLines.forEach((line, idx) => {
        items.push({
          id: `pi-empty-${idx}`,
          type: 'text',
          x: 3,
          y: bodyY + 1 + idx,
          width: Math.max(12, w - 6),
          text: line,
          color: PALETTE.dim,
        });
      });
    }

    items.push(...footerPair);

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'вступительный промпт проекта',
      onDismiss: dismiss,
      items,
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
      api: ctx.api,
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
      await createCustomProject(
        name,
        {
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
        },
        m.introWords || '',
        {
          subchatIntroWords: m.subchatIntroWords || '',
          introChatMode: normIntroChatMode(m.introChatMode),
          introSubchatMode: normIntroSubchatMode(m.introSubchatMode),
        }
      );
      state.modal = null;
      draw();
    };

    const introDividerY = defaultsSec.endY + 1;
    const introY = introDividerY + 1;
    const introBtnTxt = '[вступительный промпт]';
    const introInfo = introSummaryText(m);
    const fieldW = w - 6;
    const introInfoInline = textWidth(introBtnTxt) + 2 + textWidth(introInfo) <= fieldW;
    const totalH = introY + (introInfoInline ? 2 : 3);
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
        { id: 'pc-lbl', type: 'text', x: 3, y: lblY, width: fieldW, text: 'название проекта:', color: PALETTE.muted },
        {
          id: 'pc-input',
          type: 'input',
          x: 3,
          y: inputY,
          width: fieldW,
          value: m.name || '',
          label: 'название проекта',
          maxLength: 60,
          onInput: (v) => {
            m.name = v;
          },
          onSubmit: submit,
        },
        ...defaultsSec.items,
        {
          id: 'pc-intro-btn',
          type: 'button',
          x: 3,
          y: introY,
          text: introBtnTxt,
          label: 'настроить вступительный промпт проекта',
          disabled: Boolean(m.busy),
          onActivate: () => openProjectIntroModal(state, draw, frame, { forProjectCreate: m }),
        },
        {
          id: 'pc-intro-summary',
          type: 'text',
          x: introInfoInline ? 3 + textWidth(introBtnTxt) + 2 : 3,
          y: introInfoInline ? introY : introY + 1,
          width: introInfoInline ? Math.max(8, fieldW - textWidth(introBtnTxt) - 2) : fieldW,
          text: fitText(introInfo, introInfoInline ? Math.max(8, fieldW - textWidth(introBtnTxt) - 2) : fieldW, true),
          color: PALETTE.dim,
        },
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
      api: ctx.api,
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
      (init.nodeId || nodeId) === nodeId &&
      sameWorkspace(init.workspace, ws) &&
      sameMcpSelection(init.mcps, mcps, state.me?.devices) &&
      (init.engine === 'auto' ? 'auto' : init.engine === 'agy' ? 'agy' : init.engine === 'claude' ? 'claude' : 'codex') === engine &&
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
              nodeId: pickDefaultNodeId(state.ungroupedDefaults?.nodeId),
              workspace: { mode: 'none' },
              mcps: [],
              engine: 'codex',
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
