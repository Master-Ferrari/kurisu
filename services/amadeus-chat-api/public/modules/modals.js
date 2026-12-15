import { fitText, textWidth, wrapWords } from '/app/framemono/index.js';
import { buildChatSnapshotsModalOverlay, formatDeleteSnapshotsWarning } from './snapshots-pane.js';
import { actionButton } from './ui-actions.js';
import { modelPicker, selectedEffort, modelsForEngine } from './model-selection.js';
import {
  findWorkspaceDevice,
  findWorkspaceItem,
  formatWorkspaceBadge,
  formatWorkspaceDetails,
  normRel,
  pcDisplayName,
  sameWorkspace,
  toggleWorkspaceItem,
  upsertWorkspaceItem,
  workspaceItems,
} from './workspace.js';
import { DEFAULT_FONT_SIZE, MONO_FONTS, PALETTE, THEMES } from './constants.js';
import {
  burnRateColor,
  calcQuotaBurnRate,
  detectDesktopPlatform,
  formatAgyGroup,
  formatBurnRate,
  formatBytes,
  formatDateTimeFull,
  formatResetCompact,
  formatSelfUpdateStatus,
  formatShortTime,
  formatTokensShort,
  getDeviceDisplayName,
  isDesktopOutdated,
  latestDesktopVersion,
  parseQuotaWindow,
  quotaBar,
  quotaColor,
  sessionModelId,
} from './formatters.js?v=3.0.2';
import { parseMessageBlocks, renderMarkdownBlocksToItems } from './markdown.js?v=3.0.9';
import { buildDiffsModal, buildExecsModal } from './diffs-modal.js?v=3.0.7';
import { buildSubagentsModal } from './subagents-modal.js?v=1.0.2';
import { buildProjectsOrConvModal, PERMISSION_MODES, permissionModeOf } from './projects-modals.js?v=3.0.17';
import { buildMcpModal, formatMcpBadge } from './mcp-modal.js?v=3.0.2';
import { buildPromptTemplatesModal } from './prompt-modal.js?v=1.0.2';
import { splitHelpItems } from './help.js';
import { isVideoMedia } from './media-clipboard.js?v=1.0.0';
import { buildClientsModal } from './clients-modal.js?v=1.0.2';

/**
 * Shared chat-settings form used BOTH in the `chat-settings` modal overlay ("настройки диалога")
 * and embedded directly into the background of an empty dialog ("новый диалог").
 */
export function buildChatSettingsCardItems(
  ctx,
  {
    session = null,
    maxWidth = 68,
    offsetX = 0,
    offsetY = 0,
    title = 'настройки диалога',
    idPrefix = 'cs',
    showClose = false,
    isModal = false,
    borderColor = PALETTE.muted,
    titleColor = undefined,
    bg = undefined,
  } = {}
) {
  const {
    state,
    frame,
    draw,
    activeSession,
    activeThinkingOptions,
    patchActiveSession,
    togglePinSession,
    toggleAutoApprove,
    toggleReadOnly,
    setSessionPermissions,
    syncActiveSessionToTelegram,
    compactActiveSession,
    copySessionRefLink,
    openChatSnapshotsModal,
    openAskNeighborModal,
    openWorkspaceModal,
    openMcpPickerModal,
  } = ctx;

  const s = session || activeSession();
  if (!s) return null;

  const w = Math.max(28, Math.min(maxWidth, 72));
  const compact = w < 58;
  const col1X = offsetX + 3;
  const col2X = compact ? col1X : offsetX + Math.floor(w / 2) + 1;
  const col1MaxW = compact ? Math.max(12, w - 6) : Math.max(12, col2X - col1X - 1);

  const isAgySess = s.source === 'agy' || s.engine === 'agy';
  const eligibleModels = modelsForEngine(s.nodeId && s.nodeId !== 'nd1' ? state.nodeModels?.[s.nodeId] : state.models, isAgySess ? 'agy' : 'codex');
  const curModelId = sessionModelId(s, state);
  const curModelShort = curModelId.includes('/') ? curModelId.split('/').pop() : curModelId;
  const modelLbl = `[модель:${fitText(curModelShort, 15, true)}]`;
  const modelOptions = (eligibleModels.length ? eligibleModels : [{ id: curModelId, shortId: curModelShort }]).map(
    (mm) => {
      const cleanShort = String(mm.shortId || mm.id || '').replace(/^agy:/i, '');
      return {
        text: (mm.id === curModelId || mm.shortId === curModelShort || cleanShort === curModelShort ? '● ' : '  ') + cleanShort,
        onActivate: () => patchActiveSession({ model: mm.id }, s.key),
      };
    }
  );

  const thinkOpts = activeThinkingOptions(s);
  const rawThink = s.key === state.activeKey ? state.thinking : s.thinkingLevel || 'medium';
  const curThink = selectedEffort(thinkOpts, rawThink);
  const thinkLbl = thinkOpts.length ? `[усердие:${curThink}]` : '[усердие:—]';

  const tgLinked = Boolean(s.tgLinked !== undefined ? s.tgLinked : s.source === 'telegram');
  const tgOn = Boolean(tgLinked && (s.tgMirrorEnabled !== undefined ? s.tgMirrorEnabled : state.mirrorTelegram));
  const busyMap = state.chatSettingsBusy || (state.chatSettingsBusy = { syncingTg: false, compacting: false });
  const syncingTg = Boolean(busyMap.syncingTg);
  const tgTxt = tgOn ? '[дублировать в тг:вкл]' : syncingTg ? '[перенос в тг…]' : '[продублировать в тг]';
  const curPerm = permissionModeOf(s);
  const permLbl = `[дозволенность:${fitText(curPerm.label, Math.max(6, col1MaxW - 16), true)}]`;
  const permOptions = PERMISSION_MODES.map((pm) => ({
    text: (pm.id === curPerm.id ? '● ' : '  ') + pm.label,
    onActivate: () => setSessionPermissions?.(s, { readOnly: pm.readOnly, autoApprove: pm.autoApprove }),
  }));
  const curProj = (state.projects || []).find((p) => p.id === s.projectId);
  const moveTxt = curProj ? `[проект:${fitText(curProj.name, 14, true)}]` : '[переместить в проект]';

  const usage = isModal ? state.modal?.usage : s;
  const empty = !s.engineThreadId && !s.hasActiveRun && !state.streamingRunId;
  const ctxUsed = !isModal && empty ? 0 : usage?.contextUsed;
  const ctxLim = Number(usage?.contextLimit || 0);
  const ctxPct = ctxLim > 0 ? Math.min(100, Math.round((ctxUsed / ctxLim) * 100)) : 0;
  const ctxText = Number.isFinite(ctxUsed)
    ? `контекст: ${formatTokensShort(ctxUsed)}${ctxLim > 0 ? `/${formatTokensShort(ctxLim)} · ${ctxPct}%` : ' ток.'}`
    : `контекст: ${(isModal && !usage) || usage?.pending ? 'загрузка...' : usage?.statusText || 'нет данных'}`;
  const compacting = Boolean(busyMap.compacting);
  const compactTxt = compacting ? '[сжатие…]' : '[сжать контекст]';

  const isLegacy = Boolean(s.legacy || String(s.key || '').startsWith('legacy:'));

  const leftButtons = [
    {
      key: 'rename',
      text: '[переименовать]',
      onActivate: () => {
        state.modal = { kind: 'rename', sessionKey: s.key, title: s.title || '' };
        draw();
        setTimeout(() => frame.focus('np-input'), 0);
      },
    },
    {
      key: 'pin',
      text: s.pinned ? '[открепить]' : '[закрепить]',
      onActivate: () => {
        if (isModal) state.modal = null;
        togglePinSession(s);
      },
    },
    ...(!isLegacy
      ? [
          {
            key: 'perm',
            type: 'menu',
            text: permLbl,
            label: 'дозволенность',
            options: permOptions,
          },
        ]
      : []),
    {
      key: 'move',
      text: moveTxt,
      onActivate: () => {
        state.modal = { kind: 'move-to-project', sessionKey: s.key, currentProjectId: s.projectId || '' };
        draw();
      },
    },
    {
      key: 'del',
      text: '[удалить диалог]',
      intent: 'danger',
      onActivate: () => {
        state.modal = { kind: 'confirm-delete', sessionKey: s.key, title: s.title, snapshotCount: Number(s.snapshotCount || 0) };
        draw();
      },
    },
  ];
  if (isModal) {
    leftButtons.unshift({ key: 'search', text: '[поиск в диалоге]', onActivate: () => ctx.openChatSearch(s.key) });
  }

  const isRefCopied = state.copiedCodeKey === `sess-ref:${s.key}`;
  const col2InnerMaxW = Math.max(8, offsetX + w - col2X - 4);
  const snapCount = Number(s.snapshotCount || 0);
  const refButtons = [
    {
      key: 'copy-ref',
      text: isRefCopied ? '[скопировано]' : '[' + fitText('внутренняя ссылка', col2InnerMaxW, true) + ']',
      onActivate: () => copySessionRefLink?.(s),
    },
    ...(!isLegacy
      ? [
          {
            key: 'snapshots',
            text:
              '[' +
              fitText(snapCount > 0 ? `публичные ссылки: ${snapCount}` : 'публичная ссылка', col2InnerMaxW, true) +
              ']',
            onActivate: () => openChatSnapshotsModal?.(s),
          },
        ]
      : []),
    {
      key: 'ask-subchat',
      text: '[' + fitText('спросить в новом подчате', col2InnerMaxW, true) + ']',
      onActivate: () => openAskNeighborModal?.(s, { asSubchat: true }),
    },
    {
      key: 'ask-neighbor',
      text: '[' + fitText('спросить в новом чате', col2InnerMaxW, true) + ']',
      onActivate: () => openAskNeighborModal?.(s, { asSubchat: false }),
    },
  ];

  const workspaceBadge = formatWorkspaceBadge(s.workspace, state.me?.devices, fitText, getDeviceDisplayName(state));
  const rightButtons = isLegacy
    ? [...refButtons]
    : [
        {
          key: 'model',
          type: 'menu',
          text: modelLbl,
          label: 'выбор модели',
          options: modelOptions,
        },
        {
          key: 'think',
          type: 'menu',
          text: thinkLbl,
          disabled: thinkOpts.length === 0,
          label: 'уровень усердия',
          options: thinkOpts.map((lvl) => ({
            text: lvl === curThink ? `● ${lvl}` : `  ${lvl}`,
            onActivate: () => {
              if (s.key === state.activeKey) state.thinking = lvl;
              patchActiveSession({ thinkingLevel: lvl }, s.key);
            },
          })),
        },
        {
          key: 'tg',
          text: tgTxt,
          disabled: syncingTg,
          onActivate: async () => {
            if (tgOn) {
              await patchActiveSession({ telegramMirrorEnabled: false }, s.key);
              return;
            }
            busyMap.syncingTg = true;
            draw();
            try {
              await syncActiveSessionToTelegram(s.key);
            } finally {
              busyMap.syncingTg = false;
              draw();
            }
          },
        },
        ...refButtons,
        {
          key: 'workspace',
          text: '[' + fitText(workspaceBadge.slice(1, -1), offsetX + w - col2X - 4, true) + ']',
          onActivate: () => openWorkspaceModal(s),
        },
        {
          key: 'mcps',
          text: formatMcpBadge(s.mcps, state.me?.devices, fitText, Math.max(10, offsetX + w - col2X - 2)),
          onActivate: () => openMcpPickerModal?.(s),
        },
      ];

  const rowStep = 2;
  const leftRowsH = leftButtons.length * rowStep;
  const rightRowsH = rightButtons.length * rowStep;
  const divRow = compact
    ? 2 + leftRowsH + (rightRowsH ? 1 + rightRowsH : 0)
    : 2 + Math.max(leftRowsH, rightRowsH);
  const h = isLegacy ? divRow + 1 : compact ? divRow + 5 : divRow + 3;
  const id = (suffix) => `${idPrefix}-${suffix}`;

  const maxTitleW = Math.max(8, w - (showClose ? 10 : 6));
  const nodeLabel = state.nodes?.find(n => n.id === s.nodeId)?.name || s.nodeId;
  const route = nodeLabel ? nodeLabel + ' · ' + (isAgySess ? 'agy' : 'cdx') + ' · ' : '';
  const boxTitle = fitText(route + String(title || ''), maxTitleW, true);

  const items = [
    {
      id: id('box'),
      type: 'box',
      x: offsetX,
      y: offsetY,
      width: w,
      height: h,
      title: boxTitle,
      color: borderColor,
      ...(titleColor ? { titleColor } : {}),
      ...(bg ? { bg } : {}),
      ...(isLegacy ? {} : { dividers: [divRow] }),
    },
  ];

  if (showClose) {
    items.push({
      id: id('close'),
      type: 'button',
      x: offsetX + w - 5,
      y: offsetY,
      text: '[×]',
      bg: PALETTE.background,
      label: 'закрыть окно',
      onActivate: () => {
        state.modal = null;
        draw();
      },
    });
  }

  leftButtons.forEach((btn, i) => {
    items.push({
      id: id(btn.key),
      type: btn.type || 'button',
      x: col1X,
      y: offsetY + 2 + i * rowStep,
      text: btn.text,
      ...(btn.type === 'menu' ? { compact: true } : {}),
      ...(btn.label ? { label: btn.label } : {}),
      ...(btn.options ? { options: btn.options } : {}),
      ...(btn.color ? { color: btn.color } : {}),
      ...(btn.intent ? { intent: btn.intent } : {}),
      ...(btn.disabled !== undefined ? { disabled: btn.disabled } : {}),
      ...(btn.onActivate ? { onActivate: btn.onActivate } : {}),
    });
  });

  const rightStartY = compact ? offsetY + 2 + leftRowsH + 1 : offsetY + 2;
  rightButtons.forEach((btn, i) => {
    items.push({
      id: id(btn.key),
      type: btn.type || 'button',
      x: col2X,
      y: rightStartY + i * rowStep,
      text: btn.text,
      ...(btn.type === 'menu' ? { compact: true } : {}),
      ...(btn.label ? { label: btn.label } : {}),
      ...(btn.options ? { options: btn.options } : {}),
      ...(btn.color ? { color: btn.color } : {}),
      ...(btn.disabled !== undefined ? { disabled: btn.disabled } : {}),
      ...(btn.onActivate ? { onActivate: btn.onActivate } : {}),
    });
  });

  if (!isLegacy) {
    const yCtx = offsetY + divRow + 1;
    const yCompact = compact ? yCtx + 2 : yCtx;
    const xCompact = compact ? col1X : Math.max(col1X + 20, offsetX + w - textWidth(compactTxt) - 3);
    const ctxMaxW = compact ? Math.max(12, w - 6) : Math.max(12, w - textWidth(compactTxt) - 8);

    items.push(
      {
        id: id('ctx-lbl'),
        type: 'text',
        x: col1X,
        y: yCtx,
        width: ctxMaxW,
        text: fitText(ctxText, ctxMaxW, true),
        color: ctxPct >= 80 ? PALETTE.amber : PALETTE.muted,
      },
      {
        id: id('compact'),
        type: 'button',
        x: xCompact,
        y: yCompact,
        text: compactTxt,
        disabled: compacting || s.hasActiveRun || !s.engineThreadId,
        onActivate: async () => {
          busyMap.compacting = true;
          draw();
          try {
            await compactActiveSession(s.key);
          } finally {
            busyMap.compacting = false;
            draw();
          }
        },
      }
    );
  }

  return { width: w, height: h, items };
}

function nodeMenu(nodes, nodeId, onSelect, short = false) {
  if (nodes.length < 2) return null;
  const label = nodes.find(n => n.id === nodeId)?.name || nodeId;
  const text = short ? '[' + label + ']' : '[нода:' + label + ']';
  return {
    type: 'menu', compact: true, text, width: textWidth(text), color: PALETTE.muted,
    options: nodes.map(n => ({
      text: (n.id === nodeId ? '● ' : '  ') + (n.name || n.id) + (n.online ? '' : ' · недоступна'),
      onActivate: () => { if (n.id !== nodeId) return onSelect(n.id); },
    })),
  };
}

export function buildModalOverlay(ctx, m = ctx.state.modal) {
  const {
    state,
    frame,
    draw,
    showNotice,
    api,
    getNative,
    activeSession,
    activeThinkingOptions,
    activeFont,
    activeTheme,
    computeGridSize,
    syncMinWindowSize,
    fontSizes: FONT_SIZES,
    stepFontSize,
    applyFontFamily,
    stepFontFamily,
    applyTheme,
    stepTheme,
    stepBoxGap,
    toggleBoxStyle,
    toggleSfx,
    toggleMidi,
    toggleMusicSource,
    openRadioTrackModal,
    sendTrackToSelfChat,
    togglePinSession,
    toggleAutoApprove,
    reloadApp,
    patchActiveSession,
    syncActiveSessionToTelegram,
    compactActiveSession,
    createProject,
    openProjectWorkspacePicker,
    openProjectMcpPicker,
    deleteSession,
    performFork,
    selectSession,
    sendMessage,
    loadAuthenticatedData,
    loadLimits,
    loadVmDirs,
    bindWorkspace,
    respondToPcApproval,
    updatePcStatus,
    refreshMe,
    unpairDevice,
    openExplorerLink,
    openMarkdownArtifactModal,
    openCloudLocationInStorage,
    downloadMediaFile,
    copyMediaFile,
    deleteArtifactById,
    deleteStorageItem,
    loadStorageDir,
    editSelfChatMessage,
    copyCode,
  } = ctx;
  if (!m) return null;
  if (m.kind === 'chat-snapshots') return buildChatSnapshotsModalOverlay(ctx);

  const modalCloseBtn = (id, w, onClose = () => { state.modal = null; draw(); }) => ({
    id,
    type: 'button',
    x: Math.max(2, w - 5),
    y: 0,
    text: '[×]',
    bg: PALETTE.background,
    label: 'закрыть',
    onActivate: onClose,
  });

  const modalFooterPair = (w, h, cancel, ok, dotId = 'm-act-dot') => {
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
  };

  const diffsOverlay = buildDiffsModal(ctx, m, modalCloseBtn);
  if (diffsOverlay) return diffsOverlay;

  const execsOverlay = buildExecsModal(ctx, m, modalCloseBtn);
  if (execsOverlay) return execsOverlay;

  const subagentsOverlay = buildSubagentsModal(ctx, m, modalCloseBtn);
  if (subagentsOverlay) return subagentsOverlay;

  if (m.kind === 'login-code') {
    const step = m.step || 'target';
    const w = Math.min(state.cols - 4, 58);
    const innerW = Math.max(20, w - 6);
    const errLines = m.error ? wrapWords(m.error, innerW).slice(0, 3) : [];
    const infoLines = m.info ? wrapWords(m.info, innerW).slice(0, 4) : [];
    const showReqBtn = step === 'target' && Boolean(m.canRequestAccess) && !m.accessSent;

    let extraH = 0;
    if (errLines.length) extraH += 1 + errLines.length;
    if (showReqBtn) extraH += 2;
    if (infoLines.length) extraH += 1 + infoLines.length;
    const h = 9 + extraH;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);

    const requestCode = async () => {
      if (m.busy) return;
      const target = (m.target || '').trim();
      if (!target) {
        m.error = 'введи логин Telegram';
        m.canRequestAccess = false;
        m.info = '';
        draw();
        setTimeout(() => frame.focus('lc-target'), 0);
        return;
      }
      m.busy = true;
      m.error = '';
      m.info = '';
      m.canRequestAccess = false;
      m.accessSent = false;
      draw();
      try {
        const res = await api('/app/auth/request-code', {
          method: 'POST',
          body: JSON.stringify({ target }),
        });
        m.busy = false;
        m.step = 'code';
        m.display = res.display || target;
        m.info = res.message || '';
        m.error = '';
        draw();
        setTimeout(() => frame.focus('lc-input'), 0);
      } catch (err) {
        m.busy = false;
        m.error = err?.message || 'ошибка проверки логина';
        m.canRequestAccess = Boolean(err?.data?.canRequestAccess);
        draw();
        setTimeout(() => frame.focus('lc-target'), 0);
      }
    };

    const requestAccess = async () => {
      if (m.busy) return;
      const target = (m.target || '').trim();
      if (!target) return;
      m.busy = true;
      m.error = '';
      draw();
      try {
        const res = await api('/app/auth/request-access', {
          method: 'POST',
          body: JSON.stringify({ target }),
        });
        m.busy = false;
        if (res.alreadyAllowed) {
          m.canRequestAccess = false;
          m.info = res.message || 'доступ уже открыт — запроси код входа!';
        } else {
          m.accessSent = true;
          m.canRequestAccess = false;
          m.info = res.message || 'запрос отправлен админам в Telegram.';
        }
        draw();
      } catch (err) {
        m.busy = false;
        m.error = err?.message || 'не удалось отправить запрос админам';
        draw();
      }
    };

    const submitCode = async () => {
      if (m.busy) return;
      const code = (m.code || '').trim();
      if (!code) {
        m.error = 'вставь код из Telegram';
        draw();
        setTimeout(() => frame.focus('lc-input'), 0);
        return;
      }
      m.busy = true;
      m.error = '';
      m.info = '';
      draw();
      try {
        const native = getNative();
        if (native?.loginWithCode) {
          await native.loginWithCode(code);
        } else {
          await api('/app/login-code', {
            method: 'POST',
            body: JSON.stringify({ code }),
          });
        }
        state.authEpoch++;
        state.authChecking = false;
        state.pendingEnter = true;
        await loadAuthenticatedData({ epoch: state.authEpoch, openWorkspaceIfPending: true });
      } catch (err) {
        m.busy = false;
        m.error = typeof err === 'string' ? err : err?.message || 'код устарел';
        draw();
        setTimeout(() => frame.focus('lc-input'), 0);
      }
    };

    const items = [
      {
        id: 'lc-box',
        type: 'box',
        x: 0,
        y: 0,
        width: w,
        height: h,
        title: step === 'target' ? 'вход' : 'код из Telegram',
        color: PALETTE.muted,
      },
      modalCloseBtn('lc-close', w),
    ];

    if (step === 'target') {
      items.push(
        { id: 'lc-lbl', type: 'text', x: 3, y: 2, width: innerW, text: 'логин Telegram:', color: PALETTE.muted },
        {
          id: 'lc-target',
          type: 'input',
          x: 3,
          y: 4,
          width: innerW,
          value: m.target || '',
          placeholder: '@username',
          label: 'логин Telegram',
          maxLength: 80,
          onInput: (v) => {
            m.target = v;
            if (m.error || m.canRequestAccess || m.info || m.accessSent) {
              m.error = '';
              m.info = '';
              m.canRequestAccess = false;
              m.accessSent = false;
              draw();
            }
          },
          onSubmit: requestCode,
        },
        {
          id: 'lc-req',
          type: 'button',
          x: 3,
          y: 6,
          text: m.busy ? '[отправка…]' : '[получить код]',
          disabled: Boolean(m.busy),
          onActivate: requestCode,
        }
      );
    } else {
      const subTxt = m.display
        ? `код отправлен в ЛС (${fitText(m.display, Math.max(8, innerW - 22), true)}):`
        : 'код от бота @kurisumakise17bot:';
      items.push(
        { id: 'lc-sub', type: 'text', x: 3, y: 2, width: innerW, text: subTxt, color: PALETTE.muted },
        {
          id: 'lc-input',
          type: 'input',
          x: 3,
          y: 4,
          width: innerW,
          value: m.code || '',
          placeholder: 'XXXX-XXXX',
          label: 'код для входа',
          maxLength: 24,
          onInput: (v) => {
            m.code = v;
            if (m.error) {
              m.error = '';
              draw();
            }
          },
          onSubmit: submitCode,
        },
        {
          id: 'lc-ok',
          type: 'button',
          x: 3,
          y: 6,
          text: m.busy ? '[проверка…]' : '[войти]',
          disabled: Boolean(m.busy),
          onActivate: submitCode,
        }
      );
    }

    let curY = 8;
    errLines.forEach((line, i) => {
      items.push({
        id: `lc-err-${i}`,
        type: 'text',
        x: 3,
        y: curY++,
        width: innerW,
        text: line,
        color: PALETTE.negative,
      });
    });
    if (showReqBtn) {
      curY++;
      items.push({
        id: 'lc-ask-access',
        type: 'button',
        x: 3,
        y: curY,
        text: m.busy ? '[отправка…]' : '[попросить доступ у админов]',
        disabled: Boolean(m.busy),
        onActivate: requestAccess,
      });
      curY += 2;
    }
    infoLines.forEach((line, i) => {
      items.push({
        id: `lc-info-${i}`,
        type: 'text',
        x: 3,
        y: curY++,
        width: innerW,
        text: line,
        color: PALETTE.green,
      });
    });

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: step === 'target' ? 'вход в Amadeus' : 'код из Telegram',
      onDismiss: () => {
        if (m.busy) return;
        state.modal = null;
        draw();
      },
      items,
    };
  }

  if (m.kind === 'artifact-detail' && m.artifact) {
    const a = m.artifact;
    const isCloud = a.source === 'cloud';
    const previewUrl =
      a.url ||
      (!isCloud && a.localPath
        ? `/app/api/pc-file?path=${encodeURIComponent(a.localPath)}${a.deviceId ? '&deviceId=' + encodeURIComponent(a.deviceId) : ''}${a.shareId ? '&shareId=' + encodeURIComponent(a.shareId) : ''}${a.sessionKey ? '&sessionKey=' + encodeURIComponent(a.sessionKey) : ''}`
        : '');
    const dlUrl = a.downloadUrl || (a.ownerDevice && previewUrl.startsWith('blob:') ? previewUrl : '') || (previewUrl ? (previewUrl.includes('?') ? previewUrl + '&download=1' : previewUrl + '?download=1') : '');
    const isMedia = (a.kind === 'image' || a.kind === 'video') && Boolean(previewUrl);
    const isPreviewableText =
      !isMedia &&
      Boolean(previewUrl) &&
      (a.kind === 'text' ||
        /^text\/|^application\/(?:json|xml|javascript|x-yaml|toml)/i.test(String(a.mime || '')) ||
        /\.(?:txt|md|markdown|json|jsonl|log|csv|tsv|yml|yaml|toml|ini|cfg|conf|env|js|mjs|cjs|ts|tsx|jsx|cs|csproj|sln|gd|tscn|tres|py|go|rs|c|cc|cpp|h|hpp|java|kt|rb|php|sh|bash|zsh|ps1|bat|cmd|sql|html|htm|css|scss|xml|svg|gitignore|dockerfile|makefile)$/i.test(
          String(a.name || '')
        ));
    const isRichPreview = isMedia || isPreviewableText;
    const w = Math.max(44, Math.min(state.cols - 4, isRichPreview ? 86 : 68));
    const h = isRichPreview ? Math.max(18, Math.min(state.rows - 4, 34)) : 12;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const srcLabel = isCloud
      ? 'облако · обзор сред'
      : `локальный пк${a.deviceLabel ? ' · ' + pcDisplayName(a, state.me?.devices) : a.workspaceName ? ' · ' + a.workspaceName : ''}${a.folderName ? ' / ' + a.folderName : ''}`;
    const sz = a.size ? formatBytes(a.size) : '';
    const dlgTitle = a.sessionTitle || (state.sessions.find((s) => s.key === a.sessionKey)?.title) || '';
    const metaLine = [srcLabel, sz, dlgTitle ? `диалог: ${dlgTitle}` : ''].filter(Boolean).join(' · ');

    if (isPreviewableText && (!m.textPreview || m.textPreview.url !== previewUrl)) {
      const targetUrl = previewUrl;
      m.textPreview = { url: targetUrl, loading: true, loaded: false, error: '', text: '' };
      fetch(targetUrl, { credentials: 'include' })
        .then(async (resp) => {
          if (!resp.ok) {
            const j = await resp.json().catch(() => null);
            throw new Error(j?.error || `HTTP ${resp.status}`);
          }
          const raw = await resp.text();
          if (state.modal !== m || m.textPreview?.url !== targetUrl) return;
          m.textPreview = {
            url: targetUrl,
            loading: false,
            loaded: true,
            error: '',
            text: raw.length > 128 * 1024 ? raw.slice(0, 128 * 1024) + '\n\n… (файл обрезан для предпросмотра)' : raw,
          };
          draw();
        })
        .catch((err) => {
          if (state.modal !== m || m.textPreview?.url !== targetUrl) return;
          m.textPreview = {
            url: targetUrl,
            loading: false,
            loaded: true,
            error: err?.message || 'не удалось прочитать файл',
            text: '',
          };
          draw();
        });
    }

    const items = [
      { id: 'ad-box', type: 'box', x: 0, y: 0, width: w, height: h, title: fitText(a.name || 'файл', w - 10, true), color: PALETTE.muted },
      modalCloseBtn('ad-close', w),
      { id: 'ad-meta', type: 'text', x: 3, y: 2, width: w - 6, text: metaLine, color: PALETTE.muted, marquee: false },
    ];

    if (isMedia) {
      const isVideo = isVideoMedia({ ...a, url: previewUrl });
      items.push({
        id: 'ad-media',
        type: isVideo ? 'video' : 'image',
        x: 3,
        y: 4,
        width: w - 6,
        height: h - 7,
        src: previewUrl,
        fit: 'contain',
        controls: isVideo,
        muted: false,
        ...(isVideo ? { preload: 'auto' } : {}),
        label: a.name || 'файл',
        bg: PALETTE.background,
      });
    } else if (isPreviewableText) {
      const tp = m.textPreview;
      const scrollY = 4;
      const scrollH = Math.max(6, h - 7);
      const scrollW = w - 2;
      const lineW = Math.max(12, scrollW - 4);
      const sItems = [];
      let ry = 0;
      if (tp?.loading) {
        sItems.push({ id: 'ad-tp-ld', type: 'text', x: 2, y: ry++, width: lineW, text: 'загрузка файла…', color: PALETTE.muted });
      } else if (tp?.error) {
        sItems.push({ id: 'ad-tp-err', type: 'text', x: 2, y: ry++, width: lineW, text: `ошибка: ${tp.error}`, color: PALETTE.negative });
      } else {
        const cleanText = String(tp?.text || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        const rawLines = cleanText ? cleanText.split('\n') : [];
        if (!rawLines.length) {
          sItems.push({ id: 'ad-tp-empty', type: 'text', x: 2, y: ry++, width: lineW, text: '(пустой файл)', color: PALETTE.dim });
        } else {
          const capped = rawLines.slice(0, 500);
          capped.forEach((ln, li) => {
            const wrapped = wrapWords(ln || ' ', lineW);
            wrapped.forEach((wl, wi) => {
              sItems.push({
                id: `ad-tp-${li}-${wi}`,
                type: 'text',
                x: 2,
                y: ry++,
                width: lineW,
                ellipsis: false,
                marquee: false,
                text: wl,
                color: PALETTE.foreground,
              });
            });
          });
          if (rawLines.length > 500) {
            sItems.push({ id: 'ad-tp-more', type: 'text', x: 2, y: ry++, width: lineW, text: `… ещё строк: ${rawLines.length - 500} (скачай файл целиком)`, color: PALETTE.dim });
          }
        }
      }
      items.push({
        id: 'ad-text-scroll',
        type: 'scroll',
        x: 1,
        y: scrollY,
        width: scrollW,
        height: scrollH,
        label: 'предпросмотр файла',
        contentRows: Math.max(scrollH, ry + 1),
        items: sItems,
      });
    } else {
      const locStr = isCloud ? (a.relPath ? '/' + a.relPath : a.name) : (a.localPath || a.name);
      items.push(
        { id: 'ad-path-l', type: 'text', x: 3, y: 4, width: w - 6, text: `расположение: ${locStr}`, color: PALETTE.foreground, marquee: true },
        { id: 'ad-type-l', type: 'text', x: 3, y: 6, width: w - 6, text: `тип: ${a.mime || a.kind || 'файл'}${a.createdAt ? ' · ' + formatShortTime(a.createdAt) : ''}`, color: PALETTE.dim, marquee: false }
      );
    }

    const by = h - 2;
    let bx = 3;
    const addActionBtn = (id, text, onActivate, intent, extra = null) => {
      const bw = textWidth(text);
      if (bx + bw > w - 3) return;
      items.push({ id, type: 'button', x: bx, y: by, text, ...(intent ? { intent } : {}), ...(extra || {}), onActivate });
      bx += bw + 2;
    };

    if (/\.(?:md|markdown)$/i.test(a.name || '') && previewUrl) {
      addActionBtn('ad-mdview', '[markdown]', () => openMarkdownArtifactModal({ ...a, url: previewUrl, downloadUrl: dlUrl }));
    }
    if (isMedia && copyMediaFile) {
      const isVideo = isVideoMedia({ ...a, url: previewUrl });
      const copyKey = `media:${previewUrl}`;
      const isCopying = state.copyingMediaKey === copyKey;
      const isCopied = state.copiedCodeKey === copyKey;
      const copyText = isCopying
        ? '[копирование…]'
        : isCopied
          ? '[скопировано]'
          : isVideo
            ? '[копировать кадр]'
            : '[копировать]';
      addActionBtn(
        'ad-cp',
        copyText,
        () => copyMediaFile({ ...a, url: previewUrl, downloadUrl: dlUrl }, { nodeId: 'ad-media', copyKey }),
        null,
        {
          disabled: isCopying,
          label: isVideo ? 'скопировать текущий кадр в буфер' : 'скопировать изображение в буфер',
        }
      );
    }
    if (isPreviewableText && m.textPreview?.loaded && m.textPreview.text) {
      addActionBtn('ad-cp', '[копировать]', () => {
        navigator.clipboard?.writeText(m.textPreview.text).catch(() => {});
        showNotice('содержимое файла скопировано');
      });
    }
    if (a.sessionKey) {
      addActionBtn('ad-chat', '[к диалогу]', async () => {
        const sk = a.sessionKey;
        state.modal = null;
        await selectSession(sk);
      });
    }
    if (isCloud && a.inStorage !== false) {
      addActionBtn('ad-loc-cloud', '[открыть расположение]', () => openCloudLocationInStorage(a));
    } else if (!isCloud && a.localPath && (!a.ownerDevice || a.ownerDevice === 'local')) {
      addActionBtn('ad-loc-pc', '[открыть расположение]', () => {
        openExplorerLink({ path: a.localPath, label: a.name });
      });
    }
    if (dlUrl) {
      addActionBtn('ad-dl', '[↓ скачать]', () => downloadMediaFile({ ...a, url: previewUrl, downloadUrl: dlUrl }));
    }
    if (isCloud) {
      addActionBtn(
        'ad-del',
        '[удалить]',
        () => {
          state.modal = { kind: 'confirm-delete-artifact', artifact: a };
          draw();
        },
        'danger'
      );
    }

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: a.name || 'файл',
      onDismiss: () => { state.modal = null; draw(); },
      items,
    };
  }

  if (m.kind === 'confirm-delete-artifact' && m.artifact) {
    const a = m.artifact;
    const w = Math.min(state.cols - 4, 58);
    const h = 7;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'удалить файл',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'cda-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'удалить из хранилища', color: PALETTE.muted },
        modalCloseBtn('cda-close', w),
        { id: 'cda-txt', type: 'text', x: 3, y: 3, width: w - 6, text: `удалить «${fitText(a.name || '', w - 18, true)}»?`, color: PALETTE.foreground },
        ...modalFooterPair(w, h, { id: 'cda-no', text: '[отмена]', onActivate: () => { state.modal = null; draw(); } }, { id: 'cda-ok', text: '[удалить]', intent: 'danger', onActivate: () => deleteArtifactById(a) }, 'cda-act-dot'),
      ],
    };
  }

  if (m.kind === 'confirm-delete-storage') {
    const w = Math.min(state.cols - 4, 60);
    const h = 7;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'удалить из хранилища',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'cds-box', type: 'box', x: 0, y: 0, width: w, height: h, title: m.isDir ? 'удалить папку' : 'удалить файл', color: PALETTE.muted },
        modalCloseBtn('cds-close', w),
        { id: 'cds-txt', type: 'text', x: 3, y: 3, width: w - 6, text: `удалить «${fitText(m.label || '', w - 18, true)}» навсегда?`, color: PALETTE.foreground },
        ...modalFooterPair(w, h, { id: 'cds-no', text: '[отмена]', onActivate: () => { state.modal = null; draw(); } }, { id: 'cds-ok', text: '[удалить]', intent: 'danger', onActivate: () => deleteStorageItem(m.relPath, m.label) }, 'cds-act-dot'),
      ],
    };
  }

  if (m.kind === 'storage-mkdir') {
    const w = Math.min(state.cols - 4, 54);
    const h = 7;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const submit = async () => {
      const name = (m.name || '').trim();
      if (!name) return;
      state.modal = null;
      draw();
      try {
        await api('/app/api/storage/mkdir', {
          method: 'POST',
          body: JSON.stringify({ parentRel: state.storage.currentRel || '.', name }),
        });
        showNotice(`папка «${name}» создана`);
        await loadStorageDir(state.storage.currentRel || '.');
      } catch (err) {
        showNotice(err.message);
      }
    };
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'новая папка в хранилище',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'smk-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'новая папка', color: PALETTE.muted },
        modalCloseBtn('smk-close', w),
        { id: 'smk-l', type: 'text', x: 3, y: 2, width: w - 6, text: 'имя папки:', color: PALETTE.muted },
        { id: 'smk-in', type: 'input', x: 3, y: 4, width: w - 6, value: m.name || '', placeholder: 'название папки...', label: 'имя папки', maxLength: 72, onInput: (v) => { m.name = v; }, onSubmit: submit },
        ...modalFooterPair(w, h, { id: 'smk-no', text: '[отмена]', onActivate: () => { state.modal = null; draw(); } }, { id: 'smk-ok', text: '[создать]', intent: 'success', onActivate: submit }, 'smk-act-dot'),
      ],
    };
  }

  if (m.kind === 'media-preview' && m.file) {
    const f = m.file;
    const isVideo = isVideoMedia(f);
    const mediaNodeId = isVideo ? 'mp-video' : 'mp-img';
    const fallbackLabel = isVideo ? 'видео' : 'изображение';
    const w = Math.max(36, Math.min(state.cols - 4, 86));
    const h = Math.max(16, Math.min(state.rows - 4, 34));
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const sz = formatBytes(f.size);
    const items = [
      { id: 'mp-box', type: 'box', x: 0, y: 0, width: w, height: h, title: fitText(f.name || fallbackLabel, w - 10, true), color: PALETTE.muted },
      modalCloseBtn('mp-close', w),
      {
        id: mediaNodeId,
        type: isVideo ? 'video' : 'image',
        x: 2,
        y: 2,
        width: w - 4,
        height: h - 4,
        src: f.url,
        fit: 'contain',
        ...(isVideo ? { controls: true, muted: false, preload: 'auto' } : {}),
        label: f.name || fallbackLabel,
        bg: PALETTE.background,
      },
    ];
    const dlBtn = {
      id: 'mp-dl',
      text: '[↓ скачать]',
      label: `скачать ${f.name || 'файл'}`,
      onActivate: () => downloadMediaFile(f),
    };
    let footerItems;
    if (copyMediaFile && f.url) {
      const copyKey = `media:${f.url}`;
      const isCopying = state.copyingMediaKey === copyKey;
      const isCopied = state.copiedCodeKey === copyKey;
      const copyText = isCopying
        ? '[копирование…]'
        : isCopied
          ? '[скопировано]'
          : isVideo
            ? '[копировать кадр]'
            : '[копировать]';
      const copyBtn = {
        id: 'mp-cp',
        text: copyText,
        disabled: isCopying,
        label: isVideo ? 'скопировать текущий кадр в буфер' : 'скопировать изображение в буфер',
        onActivate: () => copyMediaFile(f, { nodeId: mediaNodeId, copyKey }),
      };
      footerItems = modalFooterPair(w, h, copyBtn, dlBtn, 'mp-act-dot');
    } else {
      const dlW = textWidth(dlBtn.text);
      footerItems = [{ ...dlBtn, type: 'button', x: Math.max(2, w - dlW - 2), y: h - 1, bg: PALETTE.background }];
    }
    const leftBtnX = footerItems.reduce((min, it) => Math.min(min, it.x), w - 2);
    if (sz) {
      const szText = ` ${sz} `;
      const szW = textWidth(szText);
      if (2 + szW + 1 <= leftBtnX) {
        items.push({
          id: 'mp-sz',
          type: 'text',
          x: 2,
          y: h - 1,
          width: szW,
          text: szText,
          color: PALETTE.muted,
          bg: PALETTE.background,
        });
      }
    }
    items.push(...footerItems);
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: f.name || fallbackLabel,
      onDismiss: () => { state.modal = null; draw(); },
      items,
    };
  }

  if (m.kind === 'chat-settings') {
    const s = (m.sessionKey ? state.sessions.find((x) => x.key === m.sessionKey) : null) || activeSession();
    if (!s) return null;
    const chatName = String(s.title || '').trim();
    const modalTitle = chatName ? `настройки диалога · ${chatName}` : 'настройки диалога';
    const built = buildChatSettingsCardItems(ctx, {
      session: s,
      maxWidth: state.cols - 4,
      offsetX: 0,
      offsetY: 0,
      title: modalTitle,
      idPrefix: 'cs',
      showClose: true,
      isModal: true,
      borderColor: PALETTE.muted,
    });
    if (!built) return null;
    const w = built.width;
    const h = built.height;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: modalTitle,
      onDismiss: () => { state.modal = null; draw(); },
      items: built.items,
    };
  }

  const projOrConv = buildProjectsOrConvModal(ctx, m, modalCloseBtn);
  if (projOrConv) return projOrConv;

  const mcpModal = buildMcpModal(ctx, m, modalCloseBtn);
  if (mcpModal) return mcpModal;

  if (m.kind === 'prompt-templates') {
    return buildPromptTemplatesModal(ctx, m);
  }

  if (m.kind === 'footer-audio') {
    const sfxTxt = state.sfxEnabled ? '[звуки:вкл]' : '[звуки:выкл]';
    const musicTxt = state.midiWanted ? '[музыка:вкл]' : '[музыка:выкл]';
    const isDatamosh = state.musicSource === 'datamosh';
    const sourceTxt = isDatamosh ? '[источник:датамош]' : '[источник:миди]';
    const showTrack = isDatamosh && state.midiWanted && Boolean(state.radioTrack);
    const w = Math.max(26, Math.min(state.cols - 4, 38));
    const innerTextW = Math.max(8, w - 6);
    const contentRows = showTrack ? 9 : 6;
    const h = Math.max(7, Math.min(state.rows - 2, contentRows + 3));
    const scrollH = Math.max(4, h - 3);
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));

    const contentItems = [
      { id: 'fa-sfx', type: 'button', x: 1, y: 0, text: sfxTxt, onActivate: () => toggleSfx() },
      { id: 'fa-music', type: 'button', x: 1, y: 2, text: musicTxt, onActivate: () => toggleMidi() },
      { id: 'fa-src', type: 'button', x: 1, y: 4, text: sourceTxt, onActivate: () => toggleMusicSource() },
    ];
    if (showTrack) {
      contentItems.push(
        { id: 'fa-track-lbl', type: 'text', x: 1, y: 6, width: innerTextW, text: 'сейчас играет', color: PALETTE.dim },
        { id: 'fa-track', type: 'button', x: 1, y: 7, width: innerTextW, text: `[${state.radioTrack}]`, marquee: true, label: 'открыть карточку трека', onActivate: () => openRadioTrackModal?.() }
      );
    }

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'звук и музыка',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'fa-box', type: 'box', x: 0, y: 0, width: w, height: h, title: fitText('звук и музыка', Math.max(8, w - 10), true), color: PALETTE.muted },
        modalCloseBtn('fa-close', w),
        {
          id: 'fa-scroll',
          type: 'scroll',
          x: 2,
          y: 2,
          width: w - 2,
          height: scrollH,
          label: 'звук и музыка',
          contentRows: Math.max(scrollH, contentRows),
          items: contentItems,
        },
      ],
    };
  }

  if (m.kind === 'radio-track') {
    const info = m.track && m.track.text ? m.track : state.radioMeta || {};
    const trackText = String(info.text || state.radioTrack || '').trim();
    if (!trackText) return null;
    const artist = String(info.artist || '').trim();
    const title = String(info.title || '').trim();
    const album = String(info.album || '').trim();
    const art = String(info.art || '').trim();
    const hasArt = Boolean(art);

    const lines = [];
    if (artist && title) {
      lines.push({ id: 'rt-title', text: title, color: PALETTE.foreground });
      lines.push({ id: 'rt-artist', text: artist, color: PALETTE.muted });
      if (album && album.toLowerCase() !== title.toLowerCase()) {
        lines.push({ id: 'rt-album', text: album, color: PALETTE.dim });
      }
    } else {
      lines.push({ id: 'rt-title', text: trackText, color: PALETTE.foreground });
      if (album && album.toLowerCase() !== trackText.toLowerCase()) {
        lines.push({ id: 'rt-album', text: album, color: PALETTE.dim });
      }
    }

    const w = Math.max(28, Math.min(state.cols - 4, 46));
    const innerW = Math.max(10, w - 6);
    const maxArtH = hasArt ? Math.min(14, Math.floor((w - 6) / 2), Math.max(4, state.rows - 4 - lines.length - 4)) : 0;
    const artH = hasArt && maxArtH >= 4 ? maxArtH : 0;
    const artW = artH ? Math.min(w - 4, artH * 2) : 0;
    const artX = Math.floor((w - artW) / 2);
    const artY = 2;
    const infoY = artH ? artY + artH + 1 : 2;
    const h = Math.max(7, Math.min(state.rows - 2, infoY + lines.length + 2));
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));
    const selfBtnTxt = '[в самочат]';

    const modalItems = [
      { id: 'rt-box', type: 'box', x: 0, y: 0, width: w, height: h, title: fitText('сейчас играет', Math.max(8, w - 10), true), color: PALETTE.muted },
      modalCloseBtn('rt-close', w),
    ];
    if (artH) {
      modalItems.push({
        id: 'rt-art',
        type: 'image',
        x: artX,
        y: artY,
        width: artW,
        height: artH,
        src: art,
        label: trackText,
        fit: 'contain',
        bg: PALETTE.background,
      });
    }
    lines.forEach((line, idx) => {
      const ly = infoY + idx;
      if (ly < h - 1) {
        modalItems.push({
          id: line.id,
          type: 'text',
          x: 3,
          y: ly,
          width: innerW,
          text: line.text,
          marquee: true,
          color: line.color,
        });
      }
    });
    modalItems.push({
      id: 'rt-selfchat',
      type: 'button',
      x: Math.max(2, w - textWidth(selfBtnTxt) - 2),
      y: h - 1,
      text: selfBtnTxt,
      bg: PALETTE.background,
      label: 'отправить трек в самочат',
      onActivate: () => {
        state.modal = null;
        draw();
        sendTrackToSelfChat?.(trackText);
      },
    });

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: trackText,
      onDismiss: () => { state.modal = null; draw(); },
      items: modalItems,
    };
  }

  if (m.kind === 'footer-settings') {
    const curFont = activeFont();
    const curTheme = activeTheme();
    const fsValStr = String(state.fontSize);
    const isMinFs = state.fontSize <= FONT_SIZES[0];
    const isMaxFs = state.fontSize >= FONT_SIZES[FONT_SIZES.length - 1];
    const curBoxGap = Math.max(0, Math.min(4, Math.round(Number(state.boxGap) || 0)));
    const bgValStr = String(curBoxGap);
    const isMinBg = curBoxGap <= 0;
    const isMaxBg = curBoxGap >= 4;
    const userTag = state.me ? state.me.username || state.me.owner : 'подключение…';
    const showDesktopUpdate = isDesktopOutdated(state, Boolean(getNative()));
    const showMcpBtn = Boolean(getNative()?.listMcpServers);
    const mcpFooterTxt = '[подключенные мсп]';

    const twoCol = state.cols - 4 >= 48;
    const w = Math.max(24, Math.min(state.cols - 4, twoCol ? 62 : 42));
    const col1X = 1;
    const col2X = twoCol ? Math.max(24, Math.floor(w / 2)) : 1;
    const col1MaxValW = twoCol ? Math.max(8, col2X - col1X - 5) : Math.max(8, w - 8);
    const fontLbl = fitText(curFont.label, col1MaxValW, true);
    const themeLbl = fitText(curTheme.label, col1MaxValW, true);

    const fsRow = 1;
    const ffRow = 4;
    const thRow = 7;
    const bsRow = 10;
    const relRow = twoCol ? 1 : 12;
    const splRow = twoCol ? 4 : 14;
    const helpRow = twoCol ? 7 : 16;
    const promptRow = twoCol ? 10 : 18;
    const mcpRow = twoCol ? 13 : 20;
    const updRow = mcpRow + (showMcpBtn ? (twoCol ? 3 : 2) : 0);
    const logsRow = updRow + (showDesktopUpdate ? (twoCol ? 3 : 2) : 0);
    const userRow = twoCol ? 13 : logsRow + 2;
    const contentRows = Math.max(logsRow, userRow) + 2;

    const h = Math.max(7, Math.min(state.rows - 2, contentRows + 3));
    const scrollH = Math.max(4, h - 3);
    const needsModalScroll = contentRows > scrollH;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));

    const fontMaxRows = needsModalScroll ? Math.max(2, scrollH - 1) : Math.max(3, h - 1 - (2 + ffRow + 1));
    const themeMaxRows = needsModalScroll ? Math.max(2, scrollH - 1) : Math.max(3, h - 1 - (2 + thRow + 1));
    const fontOptions = MONO_FONTS.map((f) => ({
      text: (f.id === curFont.id ? '● ' : '  ') + f.label,
      selected: f.id === curFont.id,
      onActivate: () => applyFontFamily?.(f.id),
    }));
    const themeOptions = THEMES.map((t) => ({
      text: (t.id === curTheme.id ? '● ' : '  ') + t.label,
      selected: t.id === curTheme.id,
      onActivate: () => applyTheme?.(t.id),
    }));

    const contentItems = [
      // Font size stepper
      { id: 'fm-fs-lbl', type: 'text', x: col1X, y: fsRow - 1, width: 14, text: 'кегль', color: PALETTE.dim },
      { id: 'fm-fs-minus', type: 'button', x: col1X, y: fsRow, text: '[-]', disabled: isMinFs, label: 'уменьшить кегль', onActivate: () => stepFontSize(-1) },
      { id: 'fm-fs-val', type: 'text', x: col1X + 4, y: fsRow, width: Math.max(2, textWidth(fsValStr)), text: fsValStr, color: state.fontSize !== DEFAULT_FONT_SIZE ? PALETTE.light : PALETTE.foreground },
      { id: 'fm-fs-plus', type: 'button', x: col1X + 5 + textWidth(fsValStr), y: fsRow, text: '[+]', disabled: isMaxFs, label: 'увеличить кегль', onActivate: () => stepFontSize(1) },
      // Font family dropdown
      { id: 'fm-ff-lbl', type: 'text', x: col1X, y: ffRow - 1, width: 14, text: 'шрифт', color: PALETTE.dim },
      {
        id: 'fm-ff-menu',
        type: 'menu',
        compact: true,
        openUp: false,
        noScrollPad: true,
        maxRows: fontMaxRows,
        x: col1X,
        y: ffRow,
        text: `[${fontLbl}]`,
        label: 'выбор шрифта',
        options: fontOptions,
      },
      // Theme dropdown
      { id: 'fm-th-lbl', type: 'text', x: col1X, y: thRow - 1, width: 14, text: 'тема', color: PALETTE.dim },
      {
        id: 'fm-th-menu',
        type: 'menu',
        compact: true,
        openUp: false,
        noScrollPad: true,
        maxRows: themeMaxRows,
        x: col1X,
        y: thRow,
        text: `[${themeLbl}]`,
        label: 'выбор цветовой схемы',
        options: themeOptions,
      },
      // Box gap stepper
      { id: 'fm-bg-lbl', type: 'text', x: col1X, y: bsRow - 1, width: 14, text: 'зазор', color: PALETTE.dim },
      { id: 'fm-bg-minus', type: 'button', x: col1X, y: bsRow, text: '[-]', disabled: isMinBg, label: 'уменьшить зазор рамок', onActivate: () => stepBoxGap(-1) },
      { id: 'fm-bg-val', type: 'text', x: col1X + 4, y: bsRow, width: Math.max(1, textWidth(bgValStr)), text: bgValStr, color: curBoxGap !== 2 ? PALETTE.light : PALETTE.foreground },
      { id: 'fm-bg-plus', type: 'button', x: col1X + 5 + textWidth(bgValStr), y: bsRow, text: '[+]', disabled: isMaxBg, label: 'увеличить зазор рамок', onActivate: () => stepBoxGap(1) },
      // Navigation actions
      { id: 'fm-reload', type: 'button', x: col2X, y: relRow, text: '[перезапуск UI]', label: 'перезапуск UI', onActivate: () => { state.modal = null; reloadApp(); } },
      {
        id: 'fm-splash',
        type: 'button',
        x: col2X,
        y: splRow,
        text: '[приветствие]',
        onActivate: () => {
          state.modal = null;
          state.screen = 'splash';
          syncMinWindowSize();
          const next = computeGridSize();
          if (next.cols !== state.cols || next.rows !== state.rows) {
            state.cols = next.cols;
            state.rows = next.rows;
            frame.resizeGrid(state.cols, state.rows);
          }
          draw();
        },
      },
      {
        id: 'fm-copy-logs',
        type: 'button',
        x: col2X,
        y: logsRow,
        text: '[копировать логи]',
        color: PALETTE.muted,
        onActivate: ctx.copyClientLogs,
      },
      {
        id: 'fm-help',
        type: 'button',
        x: twoCol ? col2X : col1X,
        y: helpRow,
        text: '[справка]',
        label: 'открыть справку',
        onActivate: () => ctx.openHelpModal?.(),
      },
      {
        id: 'fm-prompt-templates',
        type: 'button',
        x: twoCol ? col2X : col1X,
        y: promptRow,
        text: '[системный промпт]',
        label: 'конструктор системного промпта Amadeus',
        onActivate: () => ctx.openPromptTemplatesModal?.(),
      },
    ];
    if (showMcpBtn) {
      contentItems.push({
        id: 'fm-mcp',
        type: 'button',
        x: twoCol ? col2X : col1X,
        y: mcpRow,
        text: mcpFooterTxt,
        label: 'подключенные мсп на этом пк',
        onActivate: () => ctx.openMcpModal?.(),
      });
    }
    if (showDesktopUpdate) {
      contentItems.push({
        id: 'fm-update-app',
        type: 'button',
        x: twoCol ? col2X : col1X,
        y: updRow,
        text: '[↑ обновить сборку]',
        label: 'скачать новую сборку приложения Amadeus',
        onActivate: () => {
          state.modal = { kind: 'update-desktop' };
          draw();
        },
      });
    }
    const userW = twoCol ? Math.max(8, col2X - col1X - 2) : Math.max(8, w - 6);
    contentItems.push({
      id: 'fm-user',
      type: 'text',
      x: col1X,
      y: userRow,
      width: userW,
      text: userTag,
      marquee: false,
      color: PALETTE.muted,
    });

    const modalItems = [
      { id: 'fm-box', type: 'box', x: 0, y: 0, width: w, height: h, title: fitText('настройки интерфейса', Math.max(8, w - 10), true), color: PALETTE.muted },
      modalCloseBtn('fm-close', w),
      ...(needsModalScroll
        ? [
            {
              id: 'fm-scroll',
              type: 'scroll',
              x: 2,
              y: 2,
              width: w - 2,
              height: scrollH,
              label: 'настройки интерфейса',
              contentRows: Math.max(scrollH, contentRows),
              items: contentItems,
            },
          ]
        : contentItems.map((it) => ({ ...it, x: it.x + 2, y: it.y + 2 }))),
    ];
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'настройки интерфейса',
      onDismiss: () => { state.modal = null; draw(); },
      items: modalItems,
    };
  }

  if (m.kind === 'help') {
    const { showNewSection, newItems, regularItems } = splitHelpItems(m.seenId);
    const w = Math.max(28, Math.min(state.cols - 4, 68));
    const scrollW = w - 2;
    const contentW = Math.max(12, scrollW - 4);
    const textW = Math.max(8, contentW - 2);
    const scrollItems = [];
    let ry = 0;

    const pushBullet = (text, bulletColor, idPrefix) => {
      const lines = wrapWords(text, textW);
      lines.forEach((line, li) => {
        scrollItems.push({
          id: `${idPrefix}-${li}`,
          type: 'rich',
          x: 1,
          y: ry++,
          width: contentW,
          runs: [
            { text: li === 0 ? '• ' : '  ', color: bulletColor },
            { text: line, color: PALETTE.foreground },
          ],
        });
      });
      ry++;
    };

    const pushItems = (list, bulletColor, prefixId, headerColor = bulletColor) => {
      list.forEach((item, idx) => {
        if (item.section && Array.isArray(item.items)) {
          if (idx > 0) {
            scrollItems.push({
              id: `${prefixId}-div-${idx}`,
              type: 'text',
              x: 1,
              y: ry++,
              width: contentW,
              text: '─'.repeat(contentW),
              color: PALETTE.line,
            });
            ry++;
          }
          scrollItems.push({
            id: `${prefixId}-sec-${idx}`,
            type: 'text',
            x: 1,
            y: ry++,
            width: contentW,
            text: item.section,
            color: headerColor,
          });
          ry++;
          item.items.forEach((subText, si) => {
            pushBullet(subText, bulletColor, `${prefixId}-${idx}-${si}`);
          });
        } else {
          pushBullet(item.text, bulletColor, `${prefixId}-${idx}`);
        }
      });
    };

    if (showNewSection && regularItems.length) {
      scrollItems.push({
        id: 'help-hdr-new',
        type: 'text',
        x: 1,
        y: ry++,
        width: contentW,
        text: 'новенькое',
        color: PALETTE.light,
      });
      ry++;
      pushItems(newItems, PALETTE.light, 'help-new', PALETTE.light);
      if (regularItems.length) {
        scrollItems.push({
          id: 'help-div',
          type: 'text',
          x: 1,
          y: ry++,
          width: contentW,
          text: '─'.repeat(contentW),
          color: PALETTE.line,
        });
        ry++;
        pushItems(regularItems, PALETTE.muted, 'help-old', PALETTE.muted);
      }
    } else {
      pushItems(regularItems, PALETTE.foreground, 'help-it', PALETTE.light);
    }

    const contentRows = Math.max(1, ry - 1);
    const h = Math.max(7, Math.min(state.rows - 2, 26, contentRows + 4));
    const scrollH = Math.max(3, h - 3);
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));
    const closeHelp = () => ctx.closeHelpModal?.();
    const okTxt = '[понятно]';

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'справка',
      onDismiss: closeHelp,
      items: [
        {
          id: 'help-box',
          type: 'box',
          x: 0,
          y: 0,
          width: w,
          height: h,
          title: 'справка',
          color: PALETTE.muted,
        },
        modalCloseBtn('help-close', w, closeHelp),
        {
          id: 'help-scroll',
          type: 'scroll',
          x: 2,
          y: 2,
          width: scrollW,
          height: scrollH,
          label: 'справка',
          contentRows: Math.max(scrollH, contentRows),
          items: scrollItems,
        },
        {
          id: 'help-ok',
          type: 'button',
          x: Math.max(2, w - textWidth(okTxt) - 2),
          y: h - 1,
          text: okTxt,
          bg: PALETTE.background,
          label: 'закрыть справку',
          onActivate: closeHelp,
        },
      ],
    };
  }

  if (m.kind === 'clients') {
    return buildClientsModal(ctx, m);
  }

  if (m.kind === 'update-desktop') {
    if (ctx.clientsStore) {
      return buildClientsModal(ctx, { ...m, focusOfficial: true, showDownloads: true });
    }
    const latest = latestDesktopVersion(state);
    const current = state.desktopVersion ? `v${state.desktopVersion}` : 'до 2.1.0';
    const curPlat = detectDesktopPlatform(state);
    const native = getNative?.();
    const canSelfUpdate =
      Boolean(native?.selfUpdate) &&
      (state.platform === 'windows' || state.platform === 'darwin');
    const upd = state.selfUpdate || {};
    const w = Math.min(state.cols - 4, 66);
    const innerW = Math.max(16, w - 6);
    const dlPlatform = (plat, filename) => {
      if (state.selfUpdate?.busy) return;
      downloadMediaFile({
        name: filename,
        downloadUrl: `/app/api/desktop-installer?platform=${encodeURIComponent(plat)}`,
      });
      showNotice(`загрузка ${filename} начата…`);
    };
    const runSelfUpdate = async () => {
      if (!canSelfUpdate || state.selfUpdate?.busy) return;
      state.selfUpdate = {
        busy: true,
        stage: 'downloading',
        downloaded: 0,
        total: 0,
        percent: 0,
        message: 'подготовка загрузки…',
        error: '',
      };
      draw();
      try {
        await native.selfUpdate();
      } catch (err) {
        const errMsg = typeof err === 'string' ? err : err?.message || 'не удалось обновить Amadeus';
        state.selfUpdate = {
          busy: false,
          stage: 'error',
          downloaded: 0,
          total: 0,
          percent: 0,
          message: errMsg,
          error: errMsg,
        };
        draw();
      }
    };

    const items = [];
    const dividers = [];
    let ry = 2;

    items.push({
      id: 'upd-ver',
      type: 'rich',
      x: 3,
      y: ry,
      width: innerW,
      runs: [
        { text: 'текущая: ', color: PALETTE.muted },
        { text: current, color: PALETTE.amber },
        { text: '  →  новая: ', color: PALETTE.muted },
        { text: `v${latest}`, color: PALETTE.green, bold: true },
      ],
    });
    ry += 2;

    if (canSelfUpdate) {
      const autoText = upd.busy ? '[обновление…]' : '[↑ обновить и перезапустить]';
      items.push({
        id: 'upd-auto',
        type: 'button',
        x: 3,
        y: ry,
        text: fitText(autoText, innerW, true),
        intent: 'success',
        disabled: Boolean(upd.busy),
        label: 'скачать обновление, заменить приложение и перезапустить Amadeus',
        onActivate: runSelfUpdate,
      });
      ry += 2;

      if (upd.error) {
        const errLines = wrapWords(String(upd.error), innerW).slice(0, 3);
        errLines.forEach((line, idx) => {
          items.push({
            id: `upd-err-${idx}`,
            type: 'text',
            x: 3,
            y: ry++,
            width: innerW,
            text: line,
            color: PALETTE.negative,
          });
        });
        ry += 1;
      } else if (upd.busy || upd.stage === 'restarting') {
        const barW = Math.max(8, Math.min(18, innerW - 28));
        items.push({
          id: 'upd-progress',
          type: 'text',
          x: 3,
          y: ry,
          width: innerW,
          text: fitText(formatSelfUpdateStatus(upd, barW), innerW, true),
          color: PALETTE.amber,
        });
        ry += 2;
      }

      dividers.push(ry);
      ry += 1;
      items.push({
        id: 'upd-manual-lbl',
        type: 'text',
        x: 3,
        y: ry,
        width: innerW,
        text: 'ручная загрузка:',
        color: PALETTE.dim,
      });
      ry += 2;
    }

    const manualColor = (plat) => {
      if (canSelfUpdate) return PALETTE.muted;
      return curPlat === plat ? PALETTE.foreground : PALETTE.muted;
    };
    const manualButtons = [
      { id: 'upd-win', plat: 'windows', file: 'Amadeus-Windows.exe', text: '[↓ скачать для windows (.exe)]' },
      { id: 'upd-mac-arm', plat: 'darwin-arm64', file: 'Amadeus-macOS-arm64.dmg', text: '[↓ скачать для macos apple silicon (.dmg)]' },
      { id: 'upd-mac-x64', plat: 'darwin-x64', file: 'Amadeus-macOS-x86_64.dmg', text: '[↓ скачать для macos intel (.dmg)]' },
      { id: 'upd-android', plat: 'android', file: 'Amadeus-Android.apk', text: '[↓ скачать для android (.apk)]' },
    ];
    for (const btn of manualButtons) {
      items.push({
        id: btn.id,
        type: 'button',
        x: 3,
        y: ry,
        text: fitText(btn.text, innerW, true),
        color: manualColor(btn.plat),
        disabled: Boolean(upd.busy),
        onActivate: () => dlPlatform(btn.plat, btn.file),
      });
      ry += 2;
    }

    if (!canSelfUpdate && native && ['windows', 'darwin'].includes(state.platform)) {
      items.push({
        id: 'upd-hint',
        type: 'text',
        x: 3,
        y: ry,
        width: innerW,
        text: fitText(`после установки v${latest} обновляться можно будет из приложения`, innerW, true),
        color: PALETTE.dim,
      });
      ry += 2;
    }

    const h = ry + 1;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'обновление сборки Amadeus',
      onDismiss: () => {
        if (state.selfUpdate?.busy) return;
        state.modal = null;
        draw();
      },
      items: [
        {
          id: 'upd-box',
          type: 'box',
          x: 0,
          y: 0,
          width: w,
          height: h,
          title: fitText('обновление приложения Amadeus', Math.max(10, w - 8), true),
          color: PALETTE.muted,
          ...(dividers.length ? { dividers } : {}),
        },
        ...(!upd.busy ? [modalCloseBtn('upd-close', w)] : []),
        ...items,
      ],
    };
  }

  if (m.kind === 'edit-selfchat') {
    const w = Math.max(42, Math.min(state.cols - 4, 74));
    const taH = Math.max(5, Math.min(12, state.rows - 10));
    const h = taH + 4;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const submit = async () => {
      if (m.busy) return;
      const nextText = String(m.text || '').trim();
      if (!nextText && !m.hasFiles) {
        showNotice('сообщение не может быть пустым');
        return;
      }
      m.busy = true;
      draw();
      await editSelfChatMessage(m.entryId, nextText);
    };
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'редактировать сообщение',
      onDismiss: () => {
        if (m.busy) return;
        state.modal = null;
        draw();
      },
      items: [
        { id: 'esc-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'редактировать сообщение', color: PALETTE.muted },
        modalCloseBtn('esc-close', w),
        {
          id: 'esc-input',
          type: 'textarea',
          x: 3,
          y: 2,
          width: w - 6,
          height: taH,
          value: m.text || '',
          noUnderline: true,
          placeholder: 'текст сообщения…',
          label: 'редактирование текста сообщения',
          onInput: (v) => {
            m.text = v;
          },
          onSubmit: submit,
        },
        ...modalFooterPair(w, h, { id: 'esc-cancel', text: '[отмена]', disabled: Boolean(m.busy), onActivate: () => { state.modal = null; draw(); } }, { id: 'esc-ok', text: m.busy ? '[сохранение…]' : '[сохранить]', intent: 'success', disabled: Boolean(m.busy), onActivate: submit }, 'esc-act-dot'),
      ],
    };
  }

  if (m.kind === 'confirm-delete') {
    const sessMatch = (state.sessions || []).find((s) => s.key === m.sessionKey);
    const snapCount = Number(
      m.snapshotCount !== undefined ? m.snapshotCount : sessMatch?.snapshotCount || 0
    );
    const w = Math.min(state.cols - 4, 58);
    const h = snapCount > 0 ? 9 : 7;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'удалить диалог',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'cd-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'удалить диалог', color: PALETTE.muted },
        modalCloseBtn('cd-close', w),
        { id: 'cd-txt', type: 'text', x: 3, y: 3, width: w - 6, text: `удалить «${fitText(m.title || '', w - 18, true)}»?`, color: PALETTE.foreground },
        ...(snapCount > 0
          ? [{
              id: 'cd-snaps',
              type: 'text',
              x: 3,
              y: 5,
              width: w - 6,
              text: fitText(formatDeleteSnapshotsWarning(snapCount), w - 6, true),
              color: PALETTE.amber,
            }]
          : []),
        ...modalFooterPair(w, h, { id: 'cd-cancel', text: '[отмена]', onActivate: () => { state.modal = null; draw(); } }, { id: 'cd-ok', text: '[удалить]', intent: 'danger', onActivate: async () => { const key = m.sessionKey; state.modal = null; draw(); await deleteSession(key); } }, 'cd-act-dot'),
      ],
    };
  }

  if (m.kind === 'rename') {
    const w = Math.min(state.cols - 4, 58);
    const h = 7;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const submit = async () => {
      const title = (m.title || '').trim();
      state.modal = null;
      draw();
      if (title) await patchActiveSession({ title }, m.sessionKey || state.activeKey);
    };
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'переименовать диалог',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'np-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'переименовать диалог', color: PALETTE.muted },
        modalCloseBtn('np-close', w),
        { id: 'np-lbl', type: 'text', x: 3, y: 2, width: w - 6, text: 'название диалога:', color: PALETTE.muted },
        {
          id: 'np-input',
          type: 'input',
          x: 3,
          y: 4,
          width: w - 6,
          value: m.title || '',
          placeholder: 'название диалога...',
          label: 'название диалога',
          maxLength: 72,
          onInput: (v) => { m.title = v; },
          onSubmit: submit,
        },
        ...modalFooterPair(w, h, { id: 'np-cancel', text: '[отмена]', onActivate: () => { state.modal = null; draw(); } }, { id: 'np-ok', text: '[сохранить]', intent: 'success', onActivate: submit }, 'np-act-dot'),
      ],
    };
  }

  if (m.kind === 'new-project') {
    const nodes = state.nodes || [];
    const node = nodes.find(n => n.id === m.nodeId) || nodes[0];
    const nodeId = node?.id || 'nd1';
    const models = nodeId === 'nd1' ? state.models : state.nodeModels?.[nodeId] || [];
    const canCodex = node?.engines.includes('codex') ?? (state.me?.codexEnabled !== false);
    const canAgy = node?.engines.includes('agy') ?? Boolean(state.me?.agyEnabled);
    const canSwitchEngine = canCodex && canAgy;
    const unavailable = !node?.online || (nodeId !== 'nd1' && !state.nodeModels?.[nodeId]);
    const engine = canSwitchEngine
      ? m.engine === 'agy'
        ? 'agy'
        : 'openclaw'
      : canAgy
        ? 'agy'
        : 'openclaw';
    const w = Math.min(state.cols - 4, 66);

    // Keep the same grid when the selected workspace, model or node changes.
    const fieldWidth = w - 6;
    const paired = fieldWidth >= 50;
    const leftWidth = paired ? Math.floor(fieldWidth / 2) + 1 : fieldWidth;
    const secondX = paired ? 3 + leftWidth + 2 : 3;
    const rightWidth = w - 3 - secondX;
    const fitButton = (text, width = fieldWidth) => `[${fitText(text.slice(1, -1), width - 2, true)}]`;
    const curProjId = m.projectId || '';
    const projects = state.projects || [];
    const curProj = projects.find((p) => p.id === curProjId) || null;
    const projLbl = fitButton(curProj
      ? `[проект:${fitText(curProj.name, 14, true)}]`
      : '[проект:без проекта]');
    const projMenuW = textWidth(projLbl);
    const projOptions = [
      {
        text: (!curProj ? '● ' : '  ') + 'без проекта',
        onActivate: () => {
          m.projectId = '';
          draw();
        },
      },
      ...projects.map((p) => ({
        text: (curProj?.id === p.id ? '● ' : '  ') + p.name,
        onActivate: () => {
          m.projectId = p.id;
          draw();
        },
      })),
    ];

    const ws = m.workspace || { mode: 'none' };
    const wsShort = fitButton(formatWorkspaceBadge(ws, state.me?.devices, fitText), leftWidth);
    const mcps = Array.isArray(m.mcps) ? m.mcps : [];
    const mcpShort = fitButton(formatMcpBadge(mcps, state.me?.devices, fitText), rightWidth);

    const { effectiveModel, modelName, curThink, modelOptions, thinkOptions } =
      modelPicker(models, engine, m, draw);
    const modelLbl = fitButton(`[модель:${modelName}]`, leftWidth);
    const modelMenuW = textWidth(modelLbl);
    const thinkLbl = fitButton(`[усердие:${curThink}]`, rightWidth);
    const thinkMenuW = textWidth(thinkLbl);

    const curMirrorTg = m.mirrorTelegram !== undefined ? Boolean(m.mirrorTelegram) : true;
    const curPerm = permissionModeOf(m);
    const tgBtnTxt = `[${leftWidth < 24 ? 'тг' : 'дублировать в тг'}: ${curMirrorTg ? 'вкл' : 'выкл'}]`;
    const permission = `[дозволенность:${curPerm.label}]`;
    const permBtnTxt = textWidth(permission) <= rightWidth ? permission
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

    const picker = nodeMenu(nodes, nodeId, id => {
      m.nodeId = id;
      m.model = '';
      m.thinkingLevel = '';
      draw();
    });
    const engineLabel = engine === 'agy' ? '[движок:agy]' : '[движок:cdx]';
    const hint = unavailable ? (!state.nodes ? 'загрузка нод…' : !node?.online ? 'нода недоступна' : 'загрузка моделей…')
      : engine === 'agy' ? 'agy не поддерживает откат сообщений' : '';
    const readIntroWords = m.readIntroWords !== false;
    const introState = readIntroWords ? 'вкл' : 'выкл';
    const introText = `[читать вступительное слово: ${introState}]`;
    const introLabel = textWidth(introText) <= fieldWidth ? introText
      : fitButton(`[вступление: ${introState}]`);

    const splitNode = picker && !paired;
    const engineX = picker ? secondX : 3;
    const lines = (splitNode ? 1 : 0) + 2 + (paired ? 3 : 6) + 1;
    const step = 6 + (lines - 1) * 2 + 3 < state.rows ? 2 : 1;
    const engineY = 6 + (splitNode ? step : 0);
    const projY = engineY + step;
    const wsY = projY + step;
    const mcpY = wsY + (paired ? 0 : step);
    const modelY = mcpY + step;
    const thinkY = modelY + (paired ? 0 : step);
    const tgY = thinkY + step;
    const permY = tgY + (paired ? 0 : step);
    const introY = permY + step;
    const h = introY + 3;
    const createText = m.busy ? '[создание…]' : '[создать]';
    const dismissNewProj = () => { if (m.busy) return; state.modal = null; draw(); };

    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));

    const submit = async () => {
      if (m.busy) return;
      m.busy = true;
      const title = (m.title || '').trim();
      if (unavailable) { m.busy = false; return; }
      const chosenEngine = engine;
      const projId = m.projectId || '';
      const extraOpts = {
        nodeId, model: effectiveModel,
        thinkingLevel: curThink,
        workspace: m.workspace ? { ...m.workspace } : { mode: 'none' },
        mcps: Array.isArray(m.mcps) ? m.mcps.map((x) => ({ ...x })) : [],
        mirrorTelegram: curMirrorTg,
        readIntroWords,
        readOnly: curPerm.readOnly,
        autoApprove: curPerm.autoApprove,
        parentKey: m.parentKey,
        initialDraft: m.initialDraft || '',
      };
      state.modal = null;
      draw();
      await createProject(title, chosenEngine, projId, extraOpts);
    };

    const newDialogTitle = m.parentKey ? 'новый подчат' : 'новый диалог';
    const modalItems = [
      {
        id: 'np-box',
        type: 'box',
        x: 0,
        y: 0,
        width: w,
        height: h,
        title: fitText(newDialogTitle, Math.max(8, w - 10), true),
        color: PALETTE.muted,
      },
      { ...modalCloseBtn('np-close', w, dismissNewProj), disabled: Boolean(m.busy) },
      { id: 'np-lbl', type: 'text', x: 3, y: 2, width: w - 6, text: 'название диалога:', color: PALETTE.muted },
      {
        id: 'np-input',
        type: 'input',
        x: 3,
        y: 4,
        width: w - 6,
        value: m.title || '',
        placeholder: 'авто',
        label: 'название диалога',
        maxLength: 72,
        onInput: (v) => { m.title = v; },
        onSubmit: submit,
      },
    ];

    if (picker) modalItems.push({ ...picker, id: 'np-node', x: 3, y: 6, label: 'нода диалога' });
    modalItems.push({
      id: 'np-engine', type: 'menu', compact: true, x: engineX, y: engineY,
      width: textWidth(engineLabel), text: engineLabel, label: 'движок диалога',
      options: (node?.engines || []).map(e => ({
        text: (engine === (e === 'agy' ? 'agy' : 'openclaw') ? '● ' : '  ') + (e === 'agy' ? 'agy' : 'cdx'),
        onActivate: () => {
          m.engine = e === 'agy' ? 'agy' : 'openclaw';
          m.model = '';
          m.thinkingLevel = '';
          draw();
        },
      })),
    });
    if (hint) modalItems.push({
      id: 'np-hint', type: 'text', x: 3, y: introY + 1, width: w - 6,
      text: fitText(hint, w - 6, true), color: PALETTE.muted,
    });

    modalItems.push(
      {
        id: 'np-proj',
        type: 'menu',
        compact: true,
        x: 3,
        y: projY,
        width: projMenuW,
        text: projLbl,
        label: 'группа диалога',
        options: projOptions,
      },
      {
        id: 'np-ws',
        type: 'button',
        x: 3,
        y: wsY,
        text: wsShort,
        label: 'выбрать среду диалога',
        onActivate: () => openProjectWorkspacePicker?.(m),
      },
      {
        id: 'np-mcp',
        type: 'button',
        x: secondX,
        y: mcpY,
        text: mcpShort,
        label: 'выбрать мсп для диалога',
        onActivate: () => openProjectMcpPicker?.(m),
      },
      {
        id: 'np-model',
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
        id: 'np-think',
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
        id: 'np-tg',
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
        id: 'np-intro',
        type: 'button',
        x: 3,
        y: introY,
        text: introLabel,
        label: `читать вступительное слово: ${readIntroWords ? 'вкл' : 'выкл'}`,
        onActivate: () => {
          m.readIntroWords = !readIntroWords;
          draw();
        },
      },
      {
        id: 'np-perm',
        type: 'menu',
        compact: true,
        x: secondX,
        y: permY,
        width: permMenuW,
        text: permBtnTxt,
        label: 'дозволенность',
        options: permOptions,
      },
      ...modalFooterPair(w, h, { id: 'np-cancel', text: '[отмена]', disabled: Boolean(m.busy), onActivate: dismissNewProj }, { id: 'np-ok', text: createText, intent: 'success', disabled: Boolean(m.busy || unavailable), onActivate: submit }, 'np-act-dot'),
    );

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: newDialogTitle,
      onDismiss: () => {
        if (m.busy) return;
        state.modal = null;
        draw();
      },
      items: modalItems,
    };
  }

  if (m.kind === 'fork') {
    const w = Math.min(state.cols - 4, 64);
    const h = 9;
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const submit = async () => {
      const title = (m.title || '').trim();
      const entryId = m.entryId;
      state.modal = null;
      draw();
      await performFork(entryId, title);
    };
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'дивергенция',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'fk-box', type: 'box', x: 0, y: 0, width: w, height: h, title: '⑂ дивергенция — новая ветка диалога', color: PALETTE.muted },
        modalCloseBtn('fk-close', w),
        { id: 'fk-prev', type: 'text', x: 3, y: 2, width: w - 6, text: `точка: «${fitText(m.excerpt || '', w - 16, true)}»`, color: PALETTE.muted },
        { id: 'fk-lbl', type: 'text', x: 3, y: 4, width: w - 6, text: 'название новой мировой линии:', color: PALETTE.foreground },
        { id: 'fk-input', type: 'input', x: 3, y: 6, width: w - 6, value: m.title || '', label: 'название ветки', maxLength: 72, onInput: (v) => { m.title = v; }, onSubmit: submit },
        ...modalFooterPair(w, h, { id: 'fk-cancel', text: '[отмена]', onActivate: () => { state.modal = null; draw(); } }, { id: 'fk-ok', text: '[создать ветку]', intent: 'success', onActivate: submit }, 'fk-act-dot'),
      ],
    };
  }

  if (m.kind === 'artifact-md') {
    const w = Math.max(46, Math.min(state.cols - 4, 92));
    const h = Math.max(16, Math.min(state.rows - 4, 38));
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);
    const scrollW = Math.max(24, w - 4);
    const scrollH = Math.max(6, h - 6);
    const bodyW = Math.max(18, scrollW - 3);
    const scrollItems = [];
    let contentRows = scrollH;

    const isMdDoc = /\.(?:md|markdown)$/i.test(String(m.name || m.title || ''));
    if (m.loading) {
      scrollItems.push({ id: 'amd-load', type: 'text', x: 1, y: 1, width: bodyW, text: 'загрузка файла…', color: PALETTE.muted });
    } else if (m.error) {
      scrollItems.push({ id: 'amd-err', type: 'text', x: 1, y: 1, width: bodyW, text: `ошибка: ${m.error}`, color: PALETTE.negative, wrap: true, height: 3 });
    } else if (isMdDoc) {
      const blocks = parseMessageBlocks(m.content || '');
      const rendered = renderMarkdownBlocksToItems(blocks, {
        idPrefix: 'amd',
        startY: 0,
        bodyX: 1,
        bodyW,
        railColor: null,
        baseTextColor: PALETTE.foreground,
        copiedCodeKey: state.copiedCodeKey,
        onCopyCode: copyCode,
      });
      scrollItems.push(...rendered.items);
      contentRows = Math.max(scrollH, rendered.endY + 1);
    } else {
      const cleanText = String(m.content || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
      const rawLines = cleanText ? cleanText.split('\n') : [];
      let ry = 0;
      if (!rawLines.length) {
        scrollItems.push({ id: 'amd-empty', type: 'text', x: 1, y: ry++, width: bodyW, text: '(пустой файл)', color: PALETTE.dim });
      } else {
        rawLines.slice(0, 800).forEach((ln, li) => {
          const wrapped = wrapWords(ln || ' ', bodyW);
          wrapped.forEach((wl, wi) => {
            scrollItems.push({
              id: `amd-ln-${li}-${wi}`,
              type: 'text',
              x: 1,
              y: ry++,
              width: bodyW,
              ellipsis: false,
              marquee: false,
              text: wl,
              color: PALETTE.foreground,
            });
          });
        });
        if (rawLines.length > 800) {
          scrollItems.push({ id: 'amd-more', type: 'text', x: 1, y: ry++, width: bodyW, text: `… ещё строк: ${rawLines.length - 800}`, color: PALETTE.dim });
        }
      }
      contentRows = Math.max(scrollH, ry + 1);
    }

    if (!m.loading && m.sources?.length && (m.error || m.sources.length > 1)) {
      const rows = m.sources.length + 1;
      for (const item of scrollItems) item.y += rows;
      contentRows += rows;
      m.sources.forEach((source, index) => scrollItems.push({
        id: 'amd-source-' + index, type: 'button', x: 1, y: index, width: bodyW,
        text: '[открыть · ' + fitText(source.label, bodyW - 12, true) + ']',
        color: PALETTE.muted, onActivate: source.open,
      }));
    }
    const modalItems = [
      { id: 'amd-box', type: 'box', x: 0, y: 0, width: w, height: h, title: fitText(`${isMdDoc ? 'документ' : 'файл'} · ${m.title || m.name || 'document'}`, w - 10, true), color: PALETTE.muted, dividers: [h - 4] },
      modalCloseBtn('amd-close', w),
      {
        id: 'amd-scroll',
        type: 'scroll',
        x: 2,
        y: 2,
        width: scrollW,
        height: scrollH,
        label: 'просмотр файла',
        contentRows,
        items: scrollItems,
      },
    ];
    let bx = 3;
    const by = h - 2;
    if (!m.loading && !m.error && m.content) {
      const cpTxt = isMdDoc ? '[копировать md]' : '[копировать]';
      modalItems.push({
        id: 'amd-copy',
        type: 'button',
        x: bx,
        y: by,
        text: cpTxt,
        onActivate: () => {
          navigator.clipboard?.writeText(m.content).catch(() => {});
          showNotice('текст скопирован');
        },
      });
      bx += textWidth(cpTxt) + 2;
    }
    if (m.localPath && (!m.ownerDevice || m.ownerDevice === 'local') && getNative()?.openInExplorer) {
      const expTxt = '[▸ в проводнике]';
      modalItems.push({
        id: 'amd-exp',
        type: 'button',
        x: bx,
        y: by,
        text: expTxt,
        onActivate: () => openExplorerLink({ path: m.localPath, label: m.name || m.title || 'файл' }),
      });
      bx += textWidth(expTxt) + 2;
    }
    if (m.downloadUrl || m.ownerDevice) {
      const dlTxt = '[↓ скачать]';
      modalItems.push({
        id: 'amd-dl',
        type: 'button',
        x: bx,
        y: by,
        text: dlTxt,
        onActivate: () => downloadMediaFile(m),
      });
      bx += textWidth(dlTxt) + 2;
    }
    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: m.title || 'документ',
      onDismiss: () => {
        state.modal = null;
        draw();
      },
      items: modalItems,
    };
  }

  if (m.kind === 'pair-device') {
    const w = Math.min(state.cols - 4, 72);
    const errW = Math.max(8, w - 6); const errLines = m.error ? wrapWords(String(m.error), errW) : []; const errH = errLines.length ? Math.min(errLines.length, Math.max(1, state.rows - 10)) : 0; const h = 8 + errH;
    return {
      id: 'modal-overlay', type: 'overlay', label: 'подключение среды',
      x: Math.floor((state.cols - w) / 2), y: Math.floor((state.rows - h) / 2),
      width: w, height: h, onDismiss: ctx.hidePairing,
      items: [
        { id: 'pair-box', type: 'box', x: 0, y: 0, width: w, height: h, title: 'подключение среды', color: PALETTE.muted },
        modalCloseBtn('pair-hide', w, ctx.hidePairing),
        { id: 'pair-question', type: 'rich', x: 3, y: 2, width: w - 6,
          runs: [{ text: 'подключить этот пк?', color: PALETTE.foreground, bold: true }] },
        { id: 'pair-device', type: 'text', x: 3, y: 4, width: w - 6,
          text: m.label || state.pcMount?.deviceLabel || 'пк', color: PALETTE.muted, marquee: false },
        { id: 'pair-code', type: 'text', x: 3, y: 5, width: w - 6, text: 'код: ' + m.match, color: PALETTE.light },
        ...(errH ? [{ id: 'pair-error', type: 'text', x: 3, y: 6, width: errW, height: errH,
          text: m.error, color: PALETTE.negative, wrap: true }] : []),
        ...modalFooterPair(w, h, { id: 'pair-no', text: '[отклонить]', disabled: Boolean(m.busy), onActivate: () => ctx.approvePendingDevice(m, false) }, { id: 'pair-yes', text: '[подтвердить]', intent: 'success', disabled: Boolean(m.busy), onActivate: () => ctx.approvePendingDevice(m, true) }, 'pair-act-dot'),
      ],
    };
  }

  if (m.kind === 'limits') {
    const maxW = Math.min(state.cols - (state.cols < 46 ? 2 : 4), 72);
    const maxBodyW = Math.max(16, maxW - 6);
    const nodes = m.nodes || state.nodes || [];
    const node = nodes.find(n => n.id === m.nodeId) || nodes[0];
    const lim = state.limits;
    const d = lim.data;
    const sItems = [];
    let sy = 0;

    const pushRich = (id, runs) => {
      sItems.push({ id, type: 'rich', x: 1, y: sy++, width: maxBodyW, runs });
    };
    const pushText = (id, text, color = PALETTE.foreground) => {
      sItems.push({ id, type: 'text', x: 1, y: sy++, width: maxBodyW, text: fitText(text, maxBodyW, true), color });
    };
    const compact = maxBodyW < 48;
    const rowIndent = compact ? 1 : 2;
    const colGap = compact ? 1 : 2;
    const col1W = compact ? 7 : 8;
    const col3W = 11;
    const col4W = 4;
    const fixedW = rowIndent + col1W + colGap + 5 + colGap + col3W + colGap + col4W;
    const splitQuota = maxBodyW < fixedW + 2;
    const barW = Math.min(12, maxBodyW - (splitQuota ? rowIndent + col1W + colGap + 5 : fixedW));
    const col2W = barW + 5;
    const indentStr = ' '.repeat(rowIndent);
    const gapStr = ' '.repeat(colGap);

    const pushColsHeader = () => {
      if (splitQuota) {
        pushText('lm-cols-hdr', ' период  остаток', PALETTE.dim);
        pushText('lm-cols-reset', 'сброс       темп', PALETTE.dim);
        return;
      }
      pushRich('lm-cols-hdr', [
        {
          text:
            indentStr +
            fitText('период', col1W, true).padEnd(col1W, ' ') +
            gapStr +
            fitText('остаток', col2W, true).padEnd(col2W, ' ') +
            gapStr +
            fitText('сброс', col3W, true).padEnd(col3W, ' ') +
            gapStr +
            fitText('темп', col4W, true),
          color: PALETTE.dim,
        },
      ]);
    };

    const pushQuotaRow = (id, rawLabel, remPct, resetAt, { windowId = '', durationMs = 0 } = {}) => {
      const pct = Math.max(0, Math.min(100, Math.round(Number(remPct || 0))));
      const parsed = parseQuotaWindow(rawLabel, windowId);
      const durMs = durationMs > 0 ? durationMs : parsed.durationMs;
      const col = quotaColor(pct);
      const lbl = fitText(parsed.label, col1W, true).padEnd(col1W, ' ');
      const bar = quotaBar(pct, barW);
      const pctStr = `${String(pct).padStart(3, ' ')}%`;
      const rst = fitText(formatResetCompact(resetAt), col3W, true).padEnd(col3W, ' ');
      const rate = calcQuotaBurnRate(pct, resetAt, durMs);
      const rateStr = formatBurnRate(rate);
      const rateCol = burnRateColor(rate);
      const remaining = [
        { text: indentStr + lbl + gapStr, color: PALETTE.muted },
        { text: bar, color: col },
        { text: ` ${pctStr}`, color: col },
      ];
      const reset = [
        { text: (splitQuota ? '' : gapStr) + rst + gapStr, color: PALETTE.dim },
        { text: rateStr, color: rateCol },
      ];
      pushRich(id, splitQuota ? remaining : [...remaining, ...reset]);
      if (splitQuota) pushRich(id + '-reset', reset);
    };

    const srcState = lim.sources || {};
    const restricted = Boolean(state.me?.limitsRestricted || d?.restricted || d?.personal?.personalLimits?.enabled);
    const codexEnabled = node?.online !== false && state.me?.codexEnabled !== false && d?.codex?.enabled !== false;
    const agyEnabled = node?.online !== false && Boolean(state.me?.agyEnabled) && d?.agy?.enabled !== false;

    if (lim.error) pushText('lm-error', lim.error, PALETTE.muted);
    pushColsHeader();
    sy++;

    if (restricted) {
      pushRich('lm-h-pl', [{ text: 'личный лимит', color: PALETTE.foreground }]);
      if (srcState.personal === 'loading') {
        pushText('lm-pl-load', '  загрузка личных лимитов…', PALETTE.muted);
      } else if (d?.personal?.personalLimits?.windows?.length) {
        const pl = d.personal.personalLimits;
        pl.windows.forEach((win, wi) => {
          pushQuotaRow(`lm-pl-${wi}`, win.label, win.remainingPercent, win.resetAt, { windowId: win.id });
        });
        if (!pl.allowExpensive) {
          pushText('lm-pl-exp', '  дорогие модели и сверхвысокий effort: выкл', PALETTE.dim);
        }
      } else {
        pushText('lm-pl-err', '  не удалось загрузить личный лимит', PALETTE.dim);
      }
      sy++;
    } else {
    // 1. Codex / OpenAI
    if (codexEnabled) {
    const codexProv = d?.codex?.providers?.[0];
    const planSuffix = codexProv?.plan ? ` · ${String(codexProv.plan).toLowerCase()}` : '';
    pushRich('lm-h-codex', [{ text: `codex${planSuffix}`, color: PALETTE.foreground }]);
    if (srcState.codex === 'loading') {
      pushText('lm-cx-load', '  подключение к codex…', PALETTE.muted);
    } else if (d?.codex?.ok && codexProv?.windows?.length) {
      codexProv.windows.forEach((win, wi) => {
        pushQuotaRow(`lm-cx-${wi}`, win.label, win.remainingPercent, win.resetAt);
      });
    } else {
      pushText('lm-cx-err', '  ' + (d?.codex?.error || 'нет данных о лимитах codex'), PALETTE.dim);
    }
    sy++;
    }

    // 2. Antigravity
    if (agyEnabled) {
      if (srcState.agy === 'loading') {
        pushRich('lm-h-agy', [{ text: 'antigravity', color: PALETTE.foreground }]);
        pushText('lm-ag-load', '  подключение к antigravity…', PALETTE.muted);
      } else if (d?.agy?.ok && d.agy.items?.length) {
        const byGroup = new Map();
        for (const it of d.agy.items) {
          if (!byGroup.has(it.group)) byGroup.set(it.group, []);
          byGroup.get(it.group).push(it);
        }
        let gi = 0;
        for (const [grp, list] of byGroup) {
          if (gi > 0) sy++;
          const gLabel = formatAgyGroup(grp);
          const gTitle = gLabel ? `antigravity · ${gLabel}` : 'antigravity';
          pushRich(`lm-ag-g-${gi}`, [{ text: gTitle, color: PALETTE.foreground }]);
          list.forEach((it, ii) => {
            pushQuotaRow(`lm-ag-${gi}-${ii}`, it.label, it.remainingPercent, it.resetAt);
          });
          gi++;
        }
      } else {
        pushRich('lm-h-agy', [{ text: 'antigravity', color: PALETTE.foreground }]);
        pushText('lm-ag-err', '  ' + (d?.agy?.error || 'не удалось получить лимиты antigravity'), PALETTE.dim);
      }
      sy++;
    }

    // 3. Groq Whisper STT
    const wh = d?.whisper;
    const whModelTag = wh?.model ? ` · ${String(wh.model).toLowerCase()}` : ' · whisper-large-v3';
    pushRich('lm-h-whisper', [{ text: `groq whisper${whModelTag}`, color: PALETTE.foreground }]);
    if (srcState.whisper === 'loading') {
      pushText('lm-wh-load', '  подключение к groq whisper…', PALETTE.muted);
    } else if (wh?.ok && wh.windows?.length) {
      wh.windows.forEach((win, wi) => {
        pushQuotaRow(`lm-wh-${wi}`, win.label, win.remainingPercent, win.resetAt);
      });
    } else if (wh?.provider === 'local') {
      pushText('lm-wh-loc', `  локальный режим: ${wh.model || 'faster-whisper small'}`, PALETTE.muted);
    } else {
      pushText('lm-wh-err', '  ' + (wh?.error || 'нет данных о лимитах whisper'), PALETTE.dim);
    }
    if (state.me?.allowExpensiveModels === false) {
      sy++;
      pushText('lm-mod-rest', '  дорогие модели и сверхвысокий effort: выкл', PALETTE.dim);
    }
    sy++;
    }

    // 4. Personal usage statistics
    const meTag = state.me?.username || state.me?.owner || '';
    pushRich('lm-h-me', [{ text: `личная статистика${meTag ? ` · ${meTag}` : ''}`, color: PALETTE.foreground }]);
    if (srcState.personal === 'loading') {
      pushText('lm-me-load', '  подключение к статистике…', PALETTE.muted);
    } else if (d?.personal) {
      const p = d.personal;
      const meLblW = compact ? 7 : 10;
      const meValW = compact ? 8 : 10;
      const pushPersonalRow = (
        id,
        label,
        value,
        detail = '',
        { labelColor = PALETTE.muted, valueColor = PALETTE.foreground, detailColor = PALETTE.dim } = {}
      ) => {
        const lblStr = fitText(label, meLblW, true).padEnd(meLblW, ' ');
        const valRaw = String(value ?? '');
        const runs = [{ text: indentStr + lblStr + gapStr, color: labelColor }];
        if (detail) {
          const valPad = valRaw + ' '.repeat(Math.max(0, meValW - textWidth(valRaw)));
          const usedW = rowIndent + meLblW + colGap + textWidth(valPad) + colGap;
          const detRoom = Math.max(6, maxBodyW - usedW);
          runs.push({ text: valPad, color: valueColor });
          runs.push({ text: gapStr + fitText(detail, detRoom, true), color: detailColor });
        } else {
          const valRoom = Math.max(8, maxBodyW - (rowIndent + meLblW + colGap));
          runs.push({ text: fitText(valRaw, valRoom, true), color: valueColor });
        }
        pushRich(id, runs);
      };

      pushPersonalRow(
        'lm-me-tok',
        'токены',
        formatTokensShort(p.totalTokens),
        `вх ${formatTokensShort(p.inputTokens)} · исх ${formatTokensShort(p.outputTokens)}`,
        { valueColor: PALETTE.green }
      );

      const totalSessions = Number(p.sessionsCount || 0);
      const totalMessages = Number(p.messagesCount || 0);
      const agySessions = Number(p.agySessionsCount || 0);
      const agyMessages = Number(p.agyMessagesCount || 0);
      const codexSessions = Math.max(0, totalSessions - agySessions);
      const codexMessages = Math.max(0, totalMessages - agyMessages);

      pushPersonalRow('lm-me-cnt', 'диалоги', `${totalSessions} чат.`, `${totalMessages} сообщ.`);
      if ((agyEnabled || agySessions > 0) && (codexEnabled || codexSessions > 0)) {
        const subIndent = compact ? ' ' : '  ';
        pushPersonalRow('lm-me-cx', `${subIndent}codex`, `${codexSessions} чат.`, `${codexMessages} сообщ.`, {
          labelColor: PALETTE.dim,
          valueColor: PALETTE.muted,
        });
        pushPersonalRow('lm-me-ag', `${subIndent}agy`, `${agySessions} чат.`, `${agyMessages} сообщ.`, {
          labelColor: PALETTE.dim,
          valueColor: PALETTE.muted,
        });
      }

      const usedBytes = Number(p.storageUsedBytes || 0);
      const quotaBytes = Number(p.storageQuotaBytes || 0);
      const diskPct = quotaBytes > 0 ? Math.min(100, Math.round((usedBytes / quotaBytes) * 100)) : 0;
      const diskColor = diskPct >= 90 ? PALETTE.negative : diskPct >= 70 ? PALETTE.amber : PALETTE.foreground;
      pushPersonalRow(
        'lm-me-disk',
        compact ? 'диск' : 'хранилище',
        formatBytes(usedBytes),
        quotaBytes > 0 ? `из ${formatBytes(quotaBytes)} · ${diskPct}%` : '',
        { valueColor: diskColor }
      );

      pushPersonalRow(
        'lm-me-act',
        compact ? 'активн.' : 'активность',
        formatDateTimeFull(p.lastActiveAt).replace(',', ''),
        '',
        { valueColor: PALETTE.dim }
      );
    } else {
      pushText('lm-me-err', '  не удалось загрузить статистику', PALETTE.dim);
    }
    if (d?.updatedAt && !lim.loading) {
      sy++;
      pushText('lm-upd', `обновлено: ${formatDateTimeFull(d.updatedAt).replace(',', '')}`, PALETTE.dim);
    }

    if (lim.discovering) {
      sItems.length = 0;
      sy = 0;
      pushText('lm-load', 'загрузка лимитов…', PALETTE.muted);
    }
    let maxContentW = 0;
    for (const it of sItems) {
      const tw = it.runs
        ? it.runs.reduce((acc, r) => acc + textWidth(r.text), 0)
        : textWidth(it.text || '');
      const needed = (it.x - 1) + tw;
      if (needed > maxContentW) maxContentW = needed;
    }
    const w = Math.min(maxW, Math.max(46, maxContentW + 6));
    const scrollW = w - 4;
    const bodyW = scrollW - 2;
    for (const it of sItems) {
      if (it.type === 'rich' || it.type === 'text') it.width = bodyW;
    }
    const h = Math.max(10, Math.min(state.rows - 4, sy + 4));
    const scrollH = Math.max(6, h - 4);
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.floor((state.rows - h) / 2);

    const picker = nodeMenu(nodes, node?.id, id => {
      m.nodeId = id;
      return loadLimits();
    }, w < 40);
    const pickerRoom = picker ? picker.width + 1 : 0;
    const lmRefRight = Math.max(5, w - 8);
    const lmRefBtn = actionButton('refresh', {
      id: 'lm-ref',
      x: 0,
      y: 0,
      room: Math.max(3, lmRefRight - pickerRoom - 21),
      onActivate: () => { if (!lim.loading) loadLimits(true); },
    });
    lmRefBtn.x = Math.max(2, lmRefRight - textWidth(lmRefBtn.text));
    lmRefBtn.bg = PALETTE.background;
    lmRefBtn.label = 'обновить лимиты';
    const pickerX = lmRefBtn.x - pickerRoom;
    const title = fitText(pickerX >= 20 ? 'лимиты и расход' : 'лимиты', pickerX - 5, true);

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'лимиты и расход',
      onDismiss: () => { state.modal = null; draw(); },
      items: [
        { id: 'lm-box', type: 'box', x: 0, y: 0, width: w, height: h, title, color: PALETTE.muted },
        ...(picker ? [{ ...picker, id: 'lm-node', label: 'нода лимитов', x: pickerX, y: 0, bg: PALETTE.background }] : []),
        lmRefBtn,
        { id: 'lm-hdr-dot', type: 'text', x: Math.max(5, w - 8), y: 0, width: 3, text: ' · ', color: PALETTE.muted, bg: PALETTE.background },
        modalCloseBtn('lm-close', w),
        {
          id: 'lm-scroll',
          type: 'scroll',
          x: 2,
          y: 2,
          width: scrollW,
          height: scrollH,
          label: 'лимиты и личный расход',
          contentRows: Math.max(scrollH, sy),
          items: sItems,
        },
      ],
    };
  }

  if (m.kind === 'workspace') {
    const s = state.sessions.find(session => session.key === m.sessionKey);
    const isProjPick = Boolean(m.forProjectModal);
    const cloneWs = (wsObj) =>
      wsObj?.mode === 'multi' && Array.isArray(wsObj.items)
        ? { mode: 'multi', items: wsObj.items.map((x) => ({ ...x })) }
        : { ...(wsObj || { mode: 'none' }) };
    const liveWs = isProjPick ? (m.forProjectModal.workspace || { mode: 'none' }) : (s?.workspace || { mode: 'none' });
    if (!m.initialWs) m.initialWs = cloneWs(liveWs);
    if (!m.draftWs) m.draftWs = cloneWs(liveWs);
    if (!m.draftsByTab) m.draftsByTab = {};

    const nativeApp = getNative();
    const localDevLabel = String(state.pcMount?.deviceLabel || '').trim();
    const unifiedDevices = Array.isArray(state.me?.devices) ? state.me.devices : [];
    const baseDevicesList = unifiedDevices.length
      ? unifiedDevices.map((d) => ({ ...d }))
      : (state.me?.pairedDevices || []).map((p) => {
          const on = (state.me?.activeDevices || []).find((a) => a.bindingId === p.id || a.label === p.label);
          return {
            bindingId: p.id,
            deviceId: on?.id || '',
            label: on?.label || p.label || 'ПК',
            online: Boolean(on),
            folderName: on?.folderName || '',
          };
        });
    const localDevice = nativeApp && findWorkspaceDevice({
      mode: 'pc', bindingId: state.pcMount?.bindingId, deviceId: state.pcMount?.deviceId, deviceLabel: localDevLabel,
    }, baseDevicesList);
    const devicesList =
      nativeApp && !localDevice
        ? [
            {
              bindingId: '',
              deviceId: state.pcMount?.deviceId || '',
              label: localDevLabel || (state.platform === 'darwin' ? 'этот mac' : 'этот пк'),
              online: Boolean(state.pcMount?.connected),
              folderName: state.pcMount?.name || '',
              isLocalOnly: true,
            },
            ...baseDevicesList,
          ]
        : baseDevicesList;

    const tabForDevice = (dev) => 'pc:' + (dev?.bindingId || dev?.deviceId || dev?.label || 'local');
    const isLocalDevice = (dev) => Boolean(nativeApp && (dev?.isLocalOnly || (dev && dev === localDevice)));
    const pcRefForDevice = (dev) => ({
      mode: 'pc',
      bindingId: dev?.bindingId || '',
      deviceId: dev?.deviceId || '',
      deviceLabel: dev?.label || localDevLabel || 'пк',
    });

    const isChanged = !sameWorkspace(m.initialWs, m.draftWs);

    const buildDeviceDraft = (tabId, dev) => {
      if (m.draftsByTab[tabId]) return { ...m.draftsByTab[tabId] };
      const existingInitial = findWorkspaceItem(m.initialWs, pcRefForDevice(dev), devicesList);
      if (existingInitial) return { ...existingInitial };
      const isThisMachine = isLocalDevice(dev);
      const shares = (isThisMachine && state.pcMount?.folders?.length ? state.pcMount.folders : dev?.shares) || [];
      const sh = shares.find(s => s.localPath === state.pcMount?.localPath) || shares[0];
      const preserveLocal = sh ? { shareId: sh.id, name: sh.name, localPath: sh.localPath } :
        isThisMachine && state.pcMount?.localPath ? { localPath: state.pcMount.localPath, name: state.pcMount.name } : {};
      return {
        mode: 'pc',
        bindingId: dev?.bindingId || '',
        deviceId: dev?.deviceId || '',
        deviceLabel: dev?.label || localDevLabel || 'пк',
        name: dev?.folderName || dev?.label || localDevLabel || 'пк',
        ...preserveLocal,
      };
    };

    const buildVmDraft = () => {
      const savedVm = m.draftsByTab.vm || findWorkspaceItem(m.draftWs, 'vm', devicesList) || findWorkspaceItem(m.initialWs, 'vm', devicesList);
      const rp = savedVm ? normRel(savedVm.relPath) : normRel(state.vmBrowse.relPath);
      const rid = savedVm ? (savedVm.rootId || state.vmBrowse.rootId || 'personal') : (state.vmBrowse.rootId || 'personal');
      return savedVm
        ? { ...savedVm }
        : {
            mode: 'vm',
            rootId: rid,
            relPath: rp,
            absPath: state.vmBrowse.absPath || '',
            name: rp === '.' ? 'сервер Amadeus' : rp.split('/').pop(),
          };
    };

    // Build left-column environment list: PC(s), [сервер Amadeus for exec], [vm Amadeus for admins].
    // No "без среды" row — unchecking all checkboxes displays "без среды" in the footer.
    const tabDefs = [];
    if (devicesList.length) {
      devicesList.forEach((dev) => {
        const tabId = tabForDevice(dev);
        const ref = pcRefForDevice(dev);
        const checked = Boolean(findWorkspaceItem(m.draftWs, ref, devicesList));
        tabDefs.push({
          id: tabId,
          label: pcDisplayName(dev),
          dev,
          checked,
          onToggle: () => {
            const draft = buildDeviceDraft(tabId, dev);
            m.draftsByTab[tabId] = { ...draft };
            m.draftWs = toggleWorkspaceItem(m.draftWs, checked ? ref : draft, devicesList);
            draw();
          },
          onSelect: () => {
            m.tab = tabId;
            if (!m.draftsByTab[tabId]) m.draftsByTab[tabId] = buildDeviceDraft(tabId, dev);
            draw();
          },
        });
      });
    } else {
      const fallbackDevName = localDevLabel || getDeviceDisplayName(state) || 'пк';
      const ref = { mode: 'pc', deviceLabel: fallbackDevName };
      const checked = Boolean(findWorkspaceItem(m.draftWs, ref, devicesList));
      tabDefs.push({
        id: 'pc:local',
        label: fallbackDevName,
        dev: null,
        checked,
        onToggle: () => {
          const draft = buildDeviceDraft('pc:local', null);
          m.draftsByTab['pc:local'] = { ...draft };
          m.draftWs = toggleWorkspaceItem(m.draftWs, draft, devicesList);
          draw();
        },
        onSelect: () => {
          m.tab = 'pc:local';
          if (!m.draftsByTab['pc:local']) m.draftsByTab['pc:local'] = buildDeviceDraft('pc:local', null);
          draw();
        },
      });
    }
    const vmEnabled = Boolean(state.me?.vmEnabled ?? state.me?.consoleEnabled);
    if (vmEnabled) {
      const vmChecked = Boolean(findWorkspaceItem(m.draftWs, 'vm', devicesList));
      tabDefs.push({
        id: 'vm',
        label: 'сервер Amadeus',
        checked: vmChecked,
        onToggle: () => {
          const vmDraft = buildVmDraft();
          m.draftsByTab.vm = { ...vmDraft };
          m.draftWs = toggleWorkspaceItem(m.draftWs, vmDraft, devicesList);
          const nowChecked = Boolean(findWorkspaceItem(m.draftWs, 'vm', devicesList));
          if (nowChecked && !vmDraft.absPath && !state.vmBrowse.loading) {
            loadVmDirs(vmDraft.rootId || 'personal', vmDraft.relPath || '.');
          }
          draw();
        },
        onSelect: () => {
          m.tab = 'vm';
          const vmDraft = buildVmDraft();
          m.draftsByTab.vm = { ...vmDraft };
          loadVmDirs(vmDraft.rootId || 'personal', vmDraft.relPath || '.');
          draw();
        },
      });
    }

    const isAdmin = Boolean(state.me?.isAdmin || state.me?.role === 'admin');
    if (isAdmin) {
      const hostChecked = Boolean(findWorkspaceItem(m.draftWs, 'host', devicesList));
      tabDefs.push({
        id: 'host',
        label: 'vm Amadeus',
        checked: hostChecked,
        onToggle: () => {
          const hostDraft = { mode: 'host', name: 'vm Amadeus' };
          m.draftsByTab.host = hostDraft;
          m.draftWs = toggleWorkspaceItem(m.draftWs, hostDraft, devicesList);
          draw();
        },
        onSelect: () => {
          m.tab = 'host';
          draw();
        },
      });
    }

    if (!m.tab || !tabDefs.some((t) => t.id === m.tab)) {
      m.tab = (tabDefs.find((t) => t.checked) || tabDefs[0])?.id || '';
    }
    const tab = m.tab;
    const activeTabDef = tabDefs.find((t) => t.id === tab) || tabDefs[0] || null;

    const footRows = formatWorkspaceDetails(m.draftWs, devicesList);
    const footTitle = isChanged ? 'новая среда' : 'текущая среда';
    const w = Math.min(state.cols - 4, 84);
    const splitX = Math.max(24, Math.min(34, Math.floor(w * 0.4)));
    const leftInnerW = Math.max(18, splitX - 3);
    const rightX = splitX + 2;
    const rightW = Math.max(18, w - rightX - 2);
    const h = Math.max(13, Math.min(state.rows - 2, 24));
    const maxFootH = Math.max(2, Math.min(6, h - 10));
    const footH = Math.max(2, Math.min(footRows.length, maxFootH));
    const footDivY = h - footH - 2;
    const bodyTop = 2;
    const bodyH = Math.max(4, footDivY - bodyTop);
    const x = Math.floor((state.cols - w) / 2);
    const y = Math.max(1, Math.floor((state.rows - h) / 2));

    const isVmTab = tab === 'vm';
    const isPcTab = tab.startsWith('pc:');

    const dismissWs = () => {
      state.modal = isProjPick ? m.forProjectModal : null;
      draw();
    };
    const commitApply = async () => {
      if (!isChanged) return;
      const payload = m.draftWs || { mode: 'none' };
      if (isProjPick) {
        m.forProjectModal.workspace = cloneWs(payload);
        state.modal = m.forProjectModal;
        draw();
      } else {
        await bindWorkspace(payload, m.sessionKey);
      }
    };

    const applyTxt = '[применить]';
    const borderCol = PALETTE.muted;

    const leftNeedsScroll = tabDefs.length > bodyH;
    const leftBtnW = leftNeedsScroll ? Math.max(14, leftInnerW - 1) : leftInnerW;
    const leftTabItems = [];
    tabDefs.forEach((td, ti) => {
      const active = tab === td.id;
      const lblX = 4;
      const lblBtnW = Math.max(8, leftBtnW - lblX);
      const maxLblW = Math.max(6, lblBtnW - (active ? 4 : 2));
      const lbl = fitText(td.label, maxLblW, true);
      leftTabItems.push(
        {
          id: `ws-chk-${td.id}`,
          type: 'button',
          x: 0,
          y: ti,
          width: 3,
          label: `${td.checked ? 'отключить' : 'включить'} ${td.label}`,
          text: td.checked ? '[✓]' : '[ ]',
          onActivate: td.onToggle,
        },
        {
          id: `ws-tab-${td.id}`,
          type: 'button',
          x: lblX,
          y: ti,
          width: lblBtnW,
          fullHitWidth: true,
          label: td.label,
          text: active ? `[▸ ${lbl}]` : `[${lbl}]`,
          onActivate: td.onSelect,
        }
      );
    });

    const wsRefRight = Math.max(5, w - 8);
    const wsRefBtn = actionButton('refresh', {
      id: 'ws-ref',
      x: 0,
      y: 0,
      room: Math.max(3, wsRefRight - 31),
      onActivate: () => refreshMe(true),
    });
    wsRefBtn.x = Math.max(2, wsRefRight - textWidth(wsRefBtn.text));
    wsRefBtn.bg = PALETTE.background;
    wsRefBtn.label = 'обновить список устройств';

    const items = [
      {
        id: 'ws-box',
        type: 'box',
        x: 0,
        y: 0,
        width: w,
        height: h,
        title: fitText('среда работы и исполнения', Math.max(10, wsRefBtn.x - 5), true),
        color: borderCol,
        dividers: [footDivY],
      },
      {
        id: 'ws-col-div',
        type: 'vline',
        x: splitX,
        y: 1,
        height: Math.max(1, footDivY - 1),
        color: borderCol,
      },
      {
        id: 'ws-col-join',
        type: 'text',
        x: splitX,
        y: footDivY,
        width: 1,
        text: '┴',
        color: borderCol,
      },
      {
        id: 'ws-foot-title',
        type: 'text',
        x: 2,
        y: footDivY,
        width: textWidth(` ${fitText(footTitle, Math.max(4, splitX - 4), true)} `),
        text: ` ${fitText(footTitle, Math.max(4, splitX - 4), true)} `,
        color: borderCol,
        bg: PALETTE.background,
      },
      wsRefBtn,
      { id: 'ws-hdr-dot', type: 'text', x: Math.max(5, w - 8), y: 0, width: 3, text: ' · ', color: PALETTE.muted, bg: PALETTE.background },
      modalCloseBtn('ws-close', w, dismissWs),
      {
        id: 'ws-tabs-scroll',
        type: 'scroll',
        x: 2,
        y: bodyTop,
        width: splitX - 2,
        height: bodyH,
        label: 'список сред',
        contentRows: Math.max(bodyH, tabDefs.length),
        items: leftTabItems,
      },
    ];

    if (tab === 'host') {
      const warnText = 'свободен от bwrap и любых ограничений';
      const warnLines = Math.max(1, Math.ceil(textWidth(warnText) / Math.max(10, rightW)));
      items.push(
        {
          id: 'wsh-warn',
          type: 'text',
          x: rightX,
          y: bodyTop,
          width: rightW,
          height: warnLines + 1,
          wrap: true,
          text: warnText,
          color: PALETTE.amber,
        },
        {
          id: 'wsh-desc',
          type: 'text',
          x: rightX,
          y: bodyTop + warnLines + 1,
          width: rightW,
          height: Math.max(2, bodyH - warnLines - 2),
          wrap: true,
          text: 'выполнение напрямую на хост-машине Amadeus, стартовая директория стандартная.',
          color: PALETTE.muted,
        }
      );
    } else if (isPcTab) {
      const native = getNative();
      const dev = activeTabDef?.dev || null;
      const isThisMachine = isLocalDevice(dev);
      const linked = dev && !dev.isLocalOnly;
      const online = linked ? state.clientConnected && dev.online : native && state.pcMount?.connected;
      const statusDot = online ? '● онлайн' : linked
        ? (state.clientConnected ? '○ офлайн' : '? статус неизвестен')
        : '○ не подключено';
      const statusCol = online ? PALETTE.green : PALETTE.dim;
      const pcDraft = m.draftsByTab[tab] || findWorkspaceItem(m.draftWs, pcRefForDevice(dev), devicesList);
      const folderStr = (pcDraft?.localPath || pcDraft?.name) || dev?.folderName || 'не выбрана';

      items.push(
        {
          id: 'wsp-dev-st',
          type: 'rich',
          x: rightX,
          y: bodyTop,
          width: rightW,
          runs: [
            { text: statusDot, color: statusCol },
            ...(isThisMachine ? [{ text: ' · этот пк', color: PALETTE.muted }] : []),
          ],
        },
        {
          id: 'wsp-dev-folder',
          type: 'text',
          x: rightX,
          y: bodyTop + 2,
          width: rightW,
          text: `папка: ${folderStr}`,
          color: PALETTE.muted,
          marquee: true,
        }
      );

      const normPcP = (p) => {
        const s = String(p || '').trim().replace(/[\\/]+$/, '').replace(/\\/g, '/');
        return /^[a-zA-Z]:/.test(s) ? s.toLowerCase() : s;
      };
      const mountedShares = (() => {
        if (isThisMachine && Array.isArray(state.pcMount?.folders) && state.pcMount.folders.length) {
          return state.pcMount.folders;
        }
        return Array.isArray(dev?.shares) ? dev.shares : [];
      })();
      const applyShareChoice = (sh) => {
        if (!sh) return;
        const devLbl = String(dev?.label || localDevLabel || 'пк').trim();
        const pickedPc = {
          mode: 'pc',
          ...(sh.localPath ? { localPath: sh.localPath } : {}),
          ...(sh.id ? { shareId: sh.id } : {}),
          name: sh.name || devLbl || 'пк',
          deviceLabel: devLbl || 'пк',
          ...(dev?.bindingId ? { bindingId: dev.bindingId } : {}),
          ...(dev?.deviceId ? { deviceId: dev.deviceId } : {}),
        };
        m.draftWs = toggleWorkspaceItem(m.draftWs, pickedPc, devicesList);
        m.draftsByTab[tab] = findWorkspaceItem(m.draftWs, pickedPc, devicesList)
          || findWorkspaceItem(m.draftWs, pcRefForDevice(dev), devicesList) || pickedPc;
        draw();
      };

      const isPaired = Boolean(
        linked &&
          dev?.bindingId &&
          (state.me?.pairedDevices || []).some((p) => p.id === dev.bindingId)
      );
      const hasUnpair = Boolean(isPaired && typeof unpairDevice === 'function');
      const unpairY = Math.min(footDivY - 1, Math.max(bodyTop + 6, footDivY - 1));

      if (isThisMachine && native) {
        const selectFolder = async (path) => {
          if (m.pickingFolder) return;
          m.pickingFolder = true;
          try {
            const st = await (path ? native.connectFolder(path) : native.pickFolder());
            if (!st?.localPath) return;
            updatePcStatus(st);
            const devLbl = String(st.deviceLabel || localDevLabel || dev?.label || '').trim();
            const matched = findWorkspaceDevice({ mode: 'pc', bindingId: st.bindingId, deviceId: st.deviceId, deviceLabel: devLbl }, devicesList) || dev;
            const stFolders = Array.isArray(st.folders) ? st.folders : [];
            const matchedShare = stFolders.find((f) => normPcP(f.localPath) === normPcP(st.localPath)) || null;
            const pickedPc = {
              mode: 'pc',
              localPath: st.localPath,
              ...(matchedShare?.id ? { shareId: matchedShare.id } : {}),
              name: st.name,
              deviceLabel: devLbl || 'пк',
              ...(st.bindingId ? { bindingId: st.bindingId } : matched?.bindingId ? { bindingId: matched.bindingId } : dev?.bindingId ? { bindingId: dev.bindingId } : {}),
              ...(st.deviceId ? { deviceId: st.deviceId } : matched?.deviceId ? { deviceId: matched.deviceId } : dev?.deviceId ? { deviceId: dev.deviceId } : {}),
            };
            m.draftsByTab[tab] = { ...pickedPc };
            m.draftWs = findWorkspaceItem(m.draftWs, pickedPc, devicesList)
              ? upsertWorkspaceItem(m.draftWs, pickedPc, devicesList)
              : toggleWorkspaceItem(m.draftWs, pickedPc, devicesList);
            delete m.folderPathInput;
          } catch (err) {
            const detail = typeof err === 'string' ? err.trim() : err?.message;
            m.folderPathInput = path || '';
            showNotice(detail ? 'ошибка выбора папки: ' + detail : 'не удалось выбрать папку');
          } finally {
            m.pickingFolder = false;
            draw();
          }
        };
        items.push({
          id: 'wsp-pick',
          type: 'button',
          x: rightX,
          y: bodyTop + 4,
          text: '[выбрать папку]',
          onActivate: () => selectFolder(),
        });
        if (m.folderPathInput !== undefined) {
          const connect = () => {
            const path = m.folderPathInput.trim();
            if (path) return selectFolder(path);
          };
          items.push(
            { id: 'wsp-path-input', type: 'input', x: rightX, y: bodyTop + 1, width: rightW,
              value: m.folderPathInput, placeholder: 'полный путь к папке', label: 'полный путь к папке',
              onInput: value => { m.folderPathInput = value; }, onSubmit: connect },
            { id: 'wsp-connect-path', type: 'button', x: rightX, y: bodyTop + 5,
              text: '[подключить путь]', onActivate: connect }
          );
        }
      } else if (mountedShares.length === 0) {
        items.push({
          id: 'wsp-webhint',
          type: 'text',
          x: rightX,
          y: bodyTop + 4,
          width: rightW,
          height: 3,
          wrap: true,
          text: 'сменить локальную папку можно в десктоп-версии Amadeus на этом устройстве.',
          color: PALETTE.dim,
        });
      }

      if (mountedShares.length > 0 && m.folderPathInput === undefined) {
        const listTop = isThisMachine && native ? bodyTop + 6 : bodyTop + 4;
        const listBottom = hasUnpair ? unpairY - 1 : footDivY;
        const listH = Math.max(0, listBottom - listTop - 1);
        if (listH >= 1) {
          items.push({
            id: 'wsp-shares-lbl',
            type: 'text',
            x: rightX,
            y: listTop,
            width: rightW,
            text: 'открытые папки на пк:',
            color: PALETTE.dim,
          });
          const shareItems = mountedShares.map((sh, idx) => {
            const selected = Boolean(findWorkspaceItem(m.draftWs, {
              ...pcRefForDevice(dev), shareId: sh.id, localPath: sh.localPath,
            }, devicesList));
            const removable = isThisMachine && native?.removeFolder && sh.id;
            const removing = m.removingShare === sh.id;
            const removeText = removing ? '[точно?]' : '[×]';
            const width = rightW - (removable ? textWidth(removeText) + 2 : 1);
            const duplicate = mountedShares.some(other => other !== sh && other.name === sh.name);
            const lbl = fitText((duplicate && sh.localPath) || sh.name || sh.localPath || sh.id, Math.max(4, width - 4), true);
            const row = {
              id: `wsp-sh-${idx}`, type: 'button', x: 0, y: idx, width, fullHitWidth: true,
              text: selected ? `[✓ ${lbl}]` : `[${lbl}]`,
              color: selected ? PALETTE.positive : PALETTE.muted,
              onActivate: () => { m.removingShare = ''; applyShareChoice(sh); },
            };
            if (!removable) return [row];
            return [row, {
              id: 'wsp-remove-' + idx, type: 'button', x: width + 1, y: idx, text: removeText,
              label: 'отключить папку ' + sh.name, color: PALETTE.muted,
              onActivate: async () => {
                if (!removing) { m.removingShare = sh.id; draw(); return; }
                m.removingShare = '';
                try {
                  const status = await native.removeFolder(sh.id);
                  updatePcStatus(status);
                  if (selected) applyShareChoice(sh);
                  delete m.draftsByTab[tab];
                  await refreshMe(true);
                } catch (err) { showNotice(String(err.message || err)); }
                draw();
              },
            }];
          });
          items.push({
            id: 'wsp-shares-scroll',
            type: 'scroll',
            x: rightX,
            y: listTop + 1,
            width: rightW,
            height: listH,
            label: 'открытые папки на пк',
            contentRows: Math.max(listH, shareItems.length),
            items: shareItems.flat(),
          });
        }
      }

      if (hasUnpair) {
        const confirming = m.confirmUnpairId === dev.bindingId;
        const busy = m.unpairingId === dev.bindingId;
        if (busy) {
          items.push({
            id: 'wsp-unpair-busy',
            type: 'button',
            x: rightX,
            y: unpairY,
            text: '[отвязываю…]',
            disabled: true,
          });
        } else if (confirming) {
          const confirmTxt = '[точно отвязать]';
          const cancelUnpairTxt = '[отмена]';
          const inlineCancel = rightW >= textWidth(confirmTxt) + 1 + textWidth(cancelUnpairTxt);
          items.push(
            {
              id: 'wsp-unpair-yes',
              type: 'button',
              x: rightX,
              y: unpairY,
              text: confirmTxt,
              intent: 'danger',
              disabled: Boolean(m.unpairingId),
              onActivate: async () => {
                if (m.unpairingId) return;
                const bid = dev.bindingId;
                m.unpairingId = bid;
                draw();
                try {
                  await unpairDevice(bid);
                  if (findWorkspaceItem(m.draftWs, pcRefForDevice(dev), devicesList)) {
                    m.draftWs = toggleWorkspaceItem(m.draftWs, pcRefForDevice(dev), devicesList);
                  }
                  delete m.draftsByTab[tab];
                  m.confirmUnpairId = '';
                  showNotice('пк отвязан');
                } catch (err) {
                  showNotice('ошибка отвязки пк: ' + (err?.message || 'не удалось отвязать'));
                } finally {
                  m.unpairingId = '';
                  draw();
                }
              },
            },
            {
              id: 'wsp-unpair-no',
              type: 'button',
              x: inlineCancel ? rightX + textWidth(confirmTxt) + 1 : rightX,
              y: inlineCancel ? unpairY : Math.min(footDivY - 1, unpairY + 1),
              text: cancelUnpairTxt,
              onActivate: () => {
                m.confirmUnpairId = '';
                draw();
              },
            }
          );
        } else {
          items.push({
            id: 'wsp-unpair',
            type: 'button',
            x: rightX,
            y: unpairY,
            text: '[отвязать пк]',
            intent: 'danger',
            disabled: Boolean(m.unpairingId),
            onActivate: () => {
              m.confirmUnpairId = dev.bindingId;
              draw();
            },
          });
        }
      }
    } else if (isVmTab) {
      const vb = state.vmBrowse;
      const upBtnTxt = '[↑ вверх]';
      const hasUp = Boolean(vb.relPath && vb.relPath !== '.');
      const upW = hasUp ? textWidth(upBtnTxt) : 0;
      items.push({
        id: 'vm-path',
        type: 'text',
        x: rightX,
        y: bodyTop,
        width: Math.max(10, rightW - (hasUp ? upW + 2 : 0)),
        text: `обзор: ${vb.relPath === '.' ? '/' : '/' + vb.relPath}`,
        marquee: true,
        color: PALETTE.dim,
      });
      if (hasUp) {
        items.push({
          id: 'vm-up',
          type: 'button',
          x: rightX + rightW - upW,
          y: bodyTop,
          text: upBtnTxt,
          onActivate: () => {
            const parts = vb.relPath.split('/').filter(Boolean);
            parts.pop();
            loadVmDirs(vb.rootId, parts.length ? parts.join('/') : '.');
          },
        });
      }

      const mkY = footDivY - 1;
      const listY = bodyTop + 1;
      const listH = Math.max(3, mkY - listY - 1);
      const dirItems = [];
      if (vb.loading) {
        dirItems.push({ id: 'vmload', type: 'text', x: 0, y: 0, width: rightW, text: 'загрузка…', color: PALETTE.muted });
      } else if (vb.error) {
        dirItems.push({ id: 'vmerr', type: 'text', x: 0, y: 0, width: rightW, text: vb.error, color: PALETTE.negative });
      } else if (!vb.dirs.length) {
        dirItems.push({ id: 'vmempty', type: 'text', x: 0, y: 0, width: rightW, text: 'пусто', color: PALETTE.dim });
      } else {
        vb.dirs.forEach((d, di) => {
          const nextRel = vb.relPath === '.' ? d.name : `${vb.relPath}/${d.name}`;
          dirItems.push({
            id: `vmd-${di}`,
            type: 'button',
            x: 0,
            y: di,
            width: Math.max(10, rightW),
            fullHitWidth: true,
            text: `[▸ ${d.name}/]`,
            onActivate: () => loadVmDirs(vb.rootId, nextRel),
          });
        });
      }
      items.push({
        id: 'vm-dir-scroll',
        type: 'scroll',
        x: rightX,
        y: listY,
        width: w - rightX,
        height: listH,
        label: 'папки на сервере',
        contentRows: Math.max(listH, dirItems.length),
        items: dirItems,
      });

      const doMkdir = async () => {
        const name = (vb.newDirName || '').trim();
        if (!name) return;
        try {
          await api('/app/api/vm/mkdir', { method: 'POST', body: JSON.stringify({ rootId: vb.rootId, parentRel: vb.relPath, name }) });
          vb.newDirName = '';
          await loadVmDirs(vb.rootId, vb.relPath);
          showNotice(`папка «${name}» создана`);
        } catch (err) {
          showNotice(err.message);
        }
      };
      const mkBtnTxt = '[+ создать]';
      const mkBtnW = textWidth(mkBtnTxt);
      const mkInW = Math.max(10, rightW - mkBtnW - 2);
      items.push(
        {
          id: 'vm-mkdir-in',
          type: 'input',
          x: rightX,
          y: mkY,
          width: mkInW,
          value: vb.newDirName || '',
          placeholder: 'новая папка…',
          label: 'имя новой папки на сервере',
          onInput: (v) => { vb.newDirName = v; },
          onSubmit: doMkdir,
        },
        { id: 'vm-mkdir-btn', type: 'button', x: rightX + rightW - mkBtnW, y: mkY, text: mkBtnTxt, onActivate: doMkdir }
      );
    }

    const footToneColor = (tone) => (
      tone === 'foreground' ? PALETTE.foreground
        : tone === 'amber' ? PALETTE.amber
        : tone === 'dim' ? PALETTE.dim
        : PALETTE.muted
    );
    const footNeedsScroll = footRows.length > footH;
    const footTextW = Math.max(10, w - 6);
    const footItems = [];
    footRows.forEach((row, ri) => {
      const rowY = footNeedsScroll ? ri : footDivY + 1 + ri;
      const rowX = footNeedsScroll ? 0 : 3;
      if (row.kind === 'detail') {
        const pfx = row.prefix || '  ';
        const pfxW = textWidth(pfx);
        footItems.push(
          {
            id: `ws-foot-pfx-${ri}`,
            type: 'text',
            x: rowX,
            y: rowY,
            width: pfxW,
            text: pfx,
            color: PALETTE.dim,
          },
          {
            id: `ws-foot-val-${ri}`,
            type: 'text',
            x: rowX + pfxW,
            y: rowY,
            width: Math.max(6, footTextW - pfxW),
            text: row.text,
            color: footToneColor(row.tone),
            marquee: true,
          }
        );
      } else {
        footItems.push({
          id: `ws-foot-hd-${ri}`,
          type: 'text',
          x: rowX,
          y: rowY,
          width: footTextW,
          text: row.text,
          color: footToneColor(row.tone),
          marquee: true,
        });
      }
    });
    if (footNeedsScroll) {
      items.push({
        id: 'ws-footer-scroll',
        type: 'scroll',
        x: 3,
        y: footDivY + 1,
        width: w - 4,
        height: footH,
        label: footTitle,
        contentRows: footRows.length,
        items: footItems,
      });
    } else {
      items.push(...footItems);
    }
    items.push(...modalFooterPair(w, h, { id: 'ws-cancel', text: '[отмена]', label: 'отмена', onActivate: dismissWs }, { id: 'ws-apply', text: applyTxt, intent: 'success', disabled: !isChanged, label: 'применить выбранную среду', onActivate: commitApply }, 'ws-act-dot'));

    return { id: 'modal-overlay', type: 'overlay', x, y, width: w, height: h, label: 'настройка среды', onDismiss: dismissWs, items };
  }

  return null;
}
