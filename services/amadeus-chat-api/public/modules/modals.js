import { fitButtonText, fitText, textWidth, wrapWords } from '/app/framemono/index.js';
import { buildChatSnapshotsModalOverlay, formatDeleteSnapshotsWarning } from './snapshots-pane.js';
import { actionButton } from './ui-actions.js';
import { modelPicker, selectedEffort, modelsForEngine } from './model-selection.js';
import {
  findWorkspaceDevice,
  findWorkspaceItem,
  formatWorkspaceBadge,
  formatWorkspaceDetails,
  pcDisplayName,
  sameWorkspace,
  stripLegacyWorkspaceModes,
  toggleWorkspaceItem,
  upsertWorkspaceItem,
  workspaceItems,
  wsDisplayName,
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
} from './formatters.js?v=3.0.7';
import { buildLimitsModal } from './limits.js?v=1.0.11';
import { parseMessageBlocks, renderMarkdownBlocksToItems } from './markdown.js?v=3.0.12';
import { buildDiffsModal, buildExecsModal } from './diffs-modal.js?v=3.0.7';
import { buildSubagentsModal } from './subagents-modal.js?v=1.0.2';
import { buildEventConfigModal } from './events-modal.js?v=1.0.0';
import { buildNoticesModal } from './notices-modal.js?v=1.4.3';
import {
  buildProjectsOrConvModal,
  routeHint,
  previewRoll,
  getUnreadProjectSessions,
  PERMISSION_MODES,
  permissionModeOf,
} from './projects-modals.js?v=3.0.25';
export { getUnreadProjectSessions };
import { buildMcpModal, formatMcpBadge } from './mcp-modal.js?v=3.0.5';
import { buildPromptTemplatesModal } from './prompt-modal.js?v=1.0.10';
import { splitHelpItems } from './help.js';
import { isVideoMedia } from './media-clipboard.js?v=1.0.0';
import { buildClientsModal } from './clients-modal.js?v=1.0.9';
import { buildSettingsModal } from './settings-modal.js?v=1.0.6';
import { buildViewerModalOverlay, createViewerZoomState } from './media-viewer.js';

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
    toggleMuteSession,
    toggleUnreadSession,
    toggleAutoApprove,
    toggleReadOnly,
    setSessionPermissions,
    syncActiveSessionToTelegram,
    compactActiveSession,
    copySessionRefLink,
    openChatSnapshotsModal,
    openAskNeighborModal,
    openTransferDialogModal,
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

  const sessEngine = s.source === 'agy' || s.engine === 'agy' ? 'agy' : s.source === 'claude' || s.engine === 'claude' ? 'claude' : 'codex';
  const eligibleModels = modelsForEngine(s.nodeId && s.nodeId !== 'nd1' ? state.nodeModels?.[s.nodeId] : state.models, sessEngine);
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
      key: s.parentKey ? 'mute' : 'pin',
      text: s.parentKey ? (s.muted ? '[размьютить]' : '[замьютить]') : (s.pinned ? '[открепить]' : '[закрепить]'),
      onActivate: () => {
        if (isModal) state.modal = null;
        if (s.parentKey) toggleMuteSession(s);
        else togglePinSession(s);
      },
    },
    ...(isModal && !isLegacy
      ? [
          {
            key: 'unread',
            text:
              '[' +
              fitText(s.unread ? 'отметить прочитанным' : 'отметить непрочитанным', Math.max(8, col1MaxW - 2), true) +
              ']',
            onActivate: () => {
              state.modal = null;
              toggleUnreadSession?.(s);
            },
          },
        ]
      : []),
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
      text: isRefCopied ? '[скопировано]' : '[' + fitText('агентская ссылка', col2InnerMaxW, true) + ']',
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
    {
      key: 'transfer-dialog',
      text: '[' + fitText('перенести диалог', col2InnerMaxW, true) + ']',
      intent: 'success',
      onActivate: () => openTransferDialogModal?.(s),
    },
  ];

  const workspaceBadge = formatWorkspaceBadge(s.workspace, state.me?.devices, fitText, getDeviceDisplayName(state), state.workspaces);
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
  const route = nodeLabel ? nodeLabel + ' · ' + (sessEngine === 'agy' ? 'agy' : sessEngine === 'claude' ? 'cld' : 'cdx') + ' · ' : '';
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

function nodeMenu(nodes, nodeId, onSelect, short = false, opts = {}) {
  if (nodes.length < 2) return null;
  const allowAuto = Boolean(opts?.allowAuto);
  const isAuto = allowAuto && nodeId === 'auto';
  const label = isAuto ? 'авто' : (nodes.find(n => n.id === nodeId)?.name || nodeId);
  const text = short ? '[' + label + ']' : '[нода:' + label + ']';
  const options = [
    ...(allowAuto
      ? [{
          text: (isAuto ? '● ' : '  ') + 'авто',
          onActivate: () => { if (nodeId !== 'auto') return onSelect('auto'); },
        }]
      : []),
    ...nodes.map(n => ({
      text: (n.id === nodeId ? '● ' : '  ') + (n.name || n.id) + (n.online ? '' : ' · недоступна'),
      onActivate: () => { if (n.id !== nodeId) return onSelect(n.id); },
    })),
  ];
  return {
    type: 'menu', compact: true, text, width: textWidth(text), color: PALETTE.muted,
    options,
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
    toggleMuteSession,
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
    performTransferDialog,
    selectSession,
    sendMessage,
    loadAuthenticatedData,
    loadLimits,
    loadWsDirs,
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

  const eventConfigOverlay = buildEventConfigModal(ctx, m, modalCloseBtn, modalFooterPair);
  if (eventConfigOverlay) return eventConfigOverlay;

  const noticesOverlay = buildNoticesModal(ctx, m, modalCloseBtn);
  if (noticesOverlay) return noticesOverlay;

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
        zoomable: true,
        viewerState: m.viewer || (m.viewer = createViewerZoomState()),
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
        ...modalFooterPair(w, h, { id: 'cds-no', text: '[отмена]', onActivate: () => { state.modal = null; draw(); } }, { id: 'cds-ok', text: '[удалить]', intent: 'danger', onActivate: () => deleteStorageItem(m.relPath, m.label, m.wsId || '') }, 'cds-act-dot'),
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
        const wsId = m.wsId || (String(state.storage.currentRoot || '').startsWith('ws:') ? String(state.storage.currentRoot).slice(3) : '');
        await api(wsId ? '/app/api/ws/mkdir' : '/app/api/storage/mkdir', {
          method: 'POST',
          body: JSON.stringify(wsId ? { wsId, parentRel: state.storage.currentRel || '.', name } : { parentRel: state.storage.currentRel || '.', name }),
        });
        showNotice(`папка «${name}» создана`);
        await loadStorageDir(state.storage.currentRel || '.', '', state.storage.currentRoot || 'cloud');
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
    return buildViewerModalOverlay(ctx, m, { modalCloseBtn, modalFooterPair });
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

  const projOrConv = buildProjectsOrConvModal(ctx, m, modalCloseBtn, nodeMenu);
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
    return buildSettingsModal(ctx, m);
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
        text: fitButtonText(autoText, innerW, true),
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
        text: fitButtonText(btn.text, innerW, true),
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
    const isAutoNode = m.nodeId === 'auto';
    const node = isAutoNode
      ? null
      : (nodes.find(n => n.id === m.nodeId) || nodes.find(n => n.online && n.mine) || nodes.find(n => n.online) || nodes.find(n => n.mine) || nodes[0]);
    const nodeId = isAutoNode ? 'auto' : (node?.id || 'nd1');
    const canCodex = node?.engines.includes('codex') ?? (state.me?.codexEnabled !== false);
    const canAgy = node?.engines.includes('agy') ?? Boolean(state.me?.agyEnabled);
    const canClaude = node?.engines.includes('claude') ?? Boolean(state.me?.claudeEnabled);
    const allowedEngines = isAutoNode
      ? (() => {
          const onlineNodes = nodes.filter(n => n.online && n.engines?.length);
          const pool = onlineNodes.length ? onlineNodes : nodes;
          const set = new Set();
          for (const n of pool) {
            for (const e of (n.engines || [])) {
              if (e === 'codex' || e === 'agy' || e === 'claude') set.add(e);
            }
          }
          const arr = ['codex', 'agy', 'claude'].filter(e => set.has(e));
          return arr.length ? arr : [...(canCodex ? ['codex'] : []), ...(canAgy ? ['agy'] : []), ...(canClaude ? ['claude'] : [])];
        })()
      : node?.engines?.length
        ? node.engines.filter((e) => e === 'codex' || e === 'agy' || e === 'claude')
        : [...(canCodex ? ['codex'] : []), ...(canAgy ? ['agy'] : []), ...(canClaude ? ['claude'] : [])];
    const isAutoEngine = m.engine === 'auto';
    const engine = isAutoEngine ? 'auto' : (allowedEngines.includes(m.engine) ? m.engine : (allowedEngines[0] || 'codex'));
    const modelsNode = isAutoNode
      ? (nodes.find(n => n.online && (isAutoEngine || n.engines?.includes(engine))) || nodes.find(n => n.online) || nodes[0])
      : node;
    const modelsNodeId = modelsNode?.id || 'nd1';
    const models = isAutoEngine
      ? []
      : (modelsNodeId === 'nd1' ? state.models : state.nodeModels?.[modelsNodeId] || state.models || []);
    const unavailable = isAutoNode
      ? (nodes.length > 0 && !nodes.some(n => n.online && (isAutoEngine || n.engines?.includes(engine))))
      : (!node?.online || (!isAutoEngine && nodeId !== 'nd1' && !state.nodeModels?.[nodeId]));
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
    const wsShort = fitButton(formatWorkspaceBadge(ws, state.me?.devices, fitText, 'пк', state.workspaces), leftWidth);
    const mcps = Array.isArray(m.mcps) ? m.mcps : [];
    const mcpShort = fitButton(formatMcpBadge(mcps, state.me?.devices, fitText, rightWidth), rightWidth);

    const autoThinkLevels = ['', 'low', 'medium', 'high', 'xhigh'];
    const pickedModel = isAutoEngine
      ? {
          effectiveModel: '',
          modelName: 'авто',
          curThink: m.thinkingLevel || '',
          modelOptions: [],
          thinkOptions: autoThinkLevels.map(lv => ({
            text: ((m.thinkingLevel || '') === lv ? '● ' : '  ') + (lv || 'авто'),
            onActivate: () => { m.thinkingLevel = lv; draw(); },
          })),
        }
      : modelPicker(models, engine, m, draw);
    const { effectiveModel, modelName, curThink, modelOptions, thinkOptions } = pickedModel;
    const modelLbl = fitButton(`[модель:${modelName}]`, leftWidth);
    const modelMenuW = textWidth(modelLbl);
    const thinkLbl = fitButton(`[усердие:${curThink || 'авто'}]`, rightWidth);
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
    }, false, { allowAuto: true });
    const engineLabel = engine === 'auto' ? '[движок:авто]' : engine === 'agy' ? '[движок:agy]' : engine === 'claude' ? '[движок:cld]' : '[движок:cdx]';
    const hint = unavailable ? (!state.nodes ? 'загрузка нод…' : isAutoNode ? 'нет подходящих нод в сети' : !node?.online ? 'нода недоступна' : 'загрузка моделей…')
      : isAutoNode || isAutoEngine ? routeHint(ctx, m, nodeId, engine, fieldWidth)
      : engine === 'agy' ? 'agy не поддерживает откат сообщений'
      : engine === 'claude' ? 'claude не поддерживает откат сообщений' : '';
    const readIntroWords = m.readIntroWords !== false;
    const introState = readIntroWords ? 'вкл' : 'выкл';
    const introText = `[читать вступительный промпт проекта: ${introState}]`;
    const introLabel = textWidth(introText) <= fieldWidth ? introText
      : fitButton(`[вступление: ${introState}]`);

    const splitNode = picker && !paired;
    const engineX = picker ? secondX : 3;
    const lblY = 1;
    const inputY = 2;
    const step = 1;
    const nameDividerY = inputY + 1;
    const nodeY = nameDividerY + step;
    const engineY = nodeY + (splitNode ? step : 0);
    const modelY = engineY + step;
    const thinkY = modelY + (paired ? 0 : step);
    const modelDividerY = thinkY + step;
    const projY = modelDividerY + step;
    const wsY = projY + step;
    const mcpY = wsY + (paired ? 0 : step);
    const tgY = mcpY + step;
    const permY = tgY + (paired ? 0 : step);
    const introY = permY + step;
    const hintY = introY + (hint && introY + 4 < state.rows ? 2 : 1);
    const h = hint ? hintY + 2 : introY + 2;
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
        routeRoll: isAutoNode || isAutoEngine ? previewRoll(m) : undefined,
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
        dividers: [nameDividerY, modelDividerY],
      },
      { ...modalCloseBtn('np-close', w, dismissNewProj), disabled: Boolean(m.busy) },
      { id: 'np-lbl', type: 'text', x: 3, y: lblY, width: w - 6, text: 'название диалога:', color: PALETTE.muted },
      {
        id: 'np-input',
        type: 'input',
        x: 3,
        y: inputY,
        width: w - 6,
        value: m.title || '',
        placeholder: 'авто',
        label: 'название диалога',
        maxLength: 72,
        onInput: (v) => { m.title = v; },
        onSubmit: submit,
      },
    ];

    if (picker) modalItems.push({ ...picker, id: 'np-node', x: 3, y: nodeY, label: 'нода диалога' });
    modalItems.push({
      id: 'np-engine', type: 'menu', compact: true, x: engineX, y: engineY,
      width: textWidth(engineLabel), text: engineLabel, label: 'движок диалога',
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
        ...allowedEngines.map(e => ({
          text: (engine === e ? '● ' : '  ') + (e === 'agy' ? 'agy' : e === 'claude' ? 'cld' : 'cdx'),
          onActivate: () => {
            m.engine = e;
            m.model = '';
            m.thinkingLevel = '';
            draw();
          },
        })),
      ],
    });
    modalItems.push(
      {
        id: 'np-model',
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
        label: `читать вступительный промпт проекта: ${introState}`,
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
      ...(hint ? [{ id: 'np-hint', type: 'text', x: 3, y: hintY, width: w - 6, text: fitText(hint, w - 6, true), color: PALETTE.muted }] : []),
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

  if (m.kind === 'transfer-dialog') {
    const nodes = Array.isArray(state.nodes) ? state.nodes.filter(Boolean) : [];
    const isAutoNode = m.nodeId === 'auto';
    const node = isAutoNode
      ? null
      : (
          nodes.find((n) => n.id === m.nodeId) ||
          nodes.find((n) => n.online && n.mine) ||
          nodes.find((n) => n.online) ||
          nodes.find((n) => n.mine) ||
          nodes[0] ||
          null
        );
    const nodeId = isAutoNode ? 'auto' : (node?.id || m.nodeId || 'nd1');
    const canCodex = node?.engines?.includes('codex') ?? (state.me?.codexEnabled !== false);
    const canAgy = node?.engines?.includes('agy') ?? Boolean(state.me?.agyEnabled);
    const canClaude = node?.engines?.includes('claude') ?? Boolean(state.me?.claudeEnabled);
    const allowedEngines = isAutoNode
      ? (() => {
          const onlineNodes = nodes.filter(n => n.online && n.engines?.length);
          const pool = onlineNodes.length ? onlineNodes : nodes;
          const set = new Set();
          for (const n of pool) {
            for (const e of (n.engines || [])) {
              if (e === 'codex' || e === 'agy' || e === 'claude') set.add(e);
            }
          }
          const arr = ['codex', 'agy', 'claude'].filter(e => set.has(e));
          return arr.length ? arr : [...(canCodex ? ['codex'] : []), ...(canAgy ? ['agy'] : []), ...(canClaude ? ['claude'] : [])];
        })()
      : node?.engines?.length
        ? node.engines.filter((e) => e === 'codex' || e === 'agy' || e === 'claude')
        : [...(canCodex ? ['codex'] : []), ...(canAgy ? ['agy'] : []), ...(canClaude ? ['claude'] : [])];
    const isAutoEngine = m.engine === 'auto';
    const engine = isAutoEngine ? 'auto' : (allowedEngines.includes(m.engine) ? m.engine : (allowedEngines[0] || 'codex'));
    const modelsNode = isAutoNode
      ? (nodes.find(n => n.online && (isAutoEngine || n.engines?.includes(engine))) || nodes.find(n => n.online) || nodes[0])
      : node;
    const modelsNodeId = modelsNode?.id || 'nd1';
    const models = isAutoEngine
      ? []
      : (state.nodeModels?.[modelsNodeId] || (modelsNodeId === 'nd1' ? state.models : null) || state.models || []);
    const hasNodeCatalog = Boolean(
      isAutoEngine ||
      Array.isArray(state.nodeModels?.[modelsNodeId]) ||
      (modelsNodeId === 'nd1' && Array.isArray(state.models) && state.models.length)
    );
    const unavailable = isAutoNode
      ? (nodes.length > 0 && !nodes.some(n => n.online && (isAutoEngine || n.engines?.includes(engine))))
      : ((nodes.length > 0 && !node?.online) || (Boolean(node?.online) && !hasNodeCatalog));

    const w = Math.max(24, Math.min(state.cols - 4, 52));
    const padX = 2;
    const fieldWidth = Math.max(16, w - padX * 2);
    const paired = fieldWidth >= 40;
    const leftWidth = paired ? Math.floor((fieldWidth - 1) * 0.56) : fieldWidth;
    const secondX = paired ? padX + leftWidth + 1 : padX;
    const rightWidth = paired ? Math.max(10, w - padX - secondX) : fieldWidth;
    const fitButton = (text, width = fieldWidth) => `[${fitText(text.slice(1, -1), Math.max(4, width - 2), true)}]`;

    const nodeName = isAutoNode ? 'авто' : (node?.name || nodeId);
    const nodeBtnText = fitButton(`[нода:${nodeName}]`, leftWidth);
    const nodeOptions = [
      {
        text: (isAutoNode ? '● ' : '  ') + 'авто',
        onActivate: () => {
          if (m.nodeId === 'auto') return;
          m.nodeId = 'auto';
          m.model = '';
          m.thinkingLevel = '';
          draw();
        },
      },
      ...(nodes.length ? nodes : [{ id: nodeId === 'auto' ? 'nd1' : nodeId, name: nodeName, online: true }]).map((n) => ({
        text: (!isAutoNode && n.id === nodeId ? '● ' : '  ') + (n.name || n.id) + (n.online ? '' : ' · недоступна'),
        onActivate: () => {
          if (!isAutoNode && n.id === nodeId) return;
          m.nodeId = n.id;
          m.model = '';
          m.thinkingLevel = '';
          draw();
        },
      })),
    ];

    const engineShort = engine === 'auto' ? 'авто' : engine === 'agy' ? 'agy' : engine === 'claude' ? 'cld' : 'cdx';
    const engineBtnText = fitButton(`[движок:${engineShort}]`, paired ? rightWidth : fieldWidth);

    const autoThinkLevels = ['', 'low', 'medium', 'high', 'xhigh'];
    const pickedModel = isAutoEngine
      ? {
          effectiveModel: '',
          modelName: 'авто',
          curThink: m.thinkingLevel || '',
          modelOptions: [],
          thinkOptions: autoThinkLevels.map(lv => ({
            text: ((m.thinkingLevel || '') === lv ? '● ' : '  ') + (lv || 'авто'),
            onActivate: () => { m.thinkingLevel = lv; draw(); },
          })),
        }
      : modelPicker(models, engine, m, draw);
    const { effectiveModel, modelName, curThink, modelOptions, thinkOptions } = pickedModel;
    const modelLbl = fitButton(`[модель:${modelName}]`, leftWidth);
    const thinkLbl = fitButton(`[усердие:${curThink || 'авто'}]`, paired ? rightWidth : fieldWidth);

    const hint = unavailable
      ? (!state.nodes ? 'загрузка нод…' : isAutoNode ? 'нет подходящих нод в сети' : !node?.online ? 'нода недоступна' : 'загрузка моделей…')
      : 'переезд сбрасывает только kv-кэш';
    const hintLines = wrapWords(hint, fieldWidth).slice(0, 3);

    const nodeY = 1;
    const engineY = paired ? nodeY : nodeY + 1;
    const modelY = engineY + 1;
    const thinkY = paired ? modelY : modelY + 1;
    const hintY = thinkY + 1;
    const h = hintY + hintLines.length + 1;
    const x = Math.max(0, Math.floor((state.cols - w) / 2));
    const y = Math.max(1, Math.floor((state.rows - h) / 2));

    const dismiss = () => {
      if (m.busy) return;
      state.modal = null;
      draw();
    };
    const submit = async () => {
      if (m.busy || unavailable) return;
      m.busy = true;
      draw();
      await performTransferDialog?.({
        sourceKey: m.sourceKey,
        nodeId,
        engine,
        model: effectiveModel,
        thinkingLevel: curThink,
      });
    };
    const okText = m.busy ? '[перенос…]' : '[перенести]';
    const hintColor = unavailable ? PALETTE.muted : PALETTE.dim;

    return {
      id: 'modal-overlay',
      type: 'overlay',
      x,
      y,
      width: w,
      height: h,
      label: 'параметры переезда',
      onDismiss: dismiss,
      items: [
        {
          id: 'tr-box',
          type: 'box',
          x: 0,
          y: 0,
          width: w,
          height: h,
          title: fitText('параметры переезда', Math.max(8, w - 10), true),
          color: PALETTE.muted,
        },
        { ...modalCloseBtn('tr-close', w, dismiss), disabled: Boolean(m.busy) },
        {
          id: 'tr-node',
          type: 'menu',
          compact: true,
          x: padX,
          y: nodeY,
          width: textWidth(nodeBtnText),
          text: nodeBtnText,
          label: 'нода диалога',
          options: nodeOptions,
        },
        {
          id: 'tr-engine',
          type: 'menu',
          compact: true,
          x: paired ? secondX : padX,
          y: engineY,
          width: textWidth(engineBtnText),
          text: engineBtnText,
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
            ...allowedEngines.map((e) => ({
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
          id: 'tr-model',
          type: 'menu',
          compact: true,
          x: padX,
          y: modelY,
          width: textWidth(modelLbl),
          text: modelLbl,
          label: 'модель диалога',
          disabled: Boolean(isAutoEngine),
          options: modelOptions,
        },
        {
          id: 'tr-think',
          type: 'menu',
          compact: true,
          x: paired ? secondX : padX,
          y: thinkY,
          width: textWidth(thinkLbl),
          text: thinkLbl,
          label: 'уровень усердия',
          options: thinkOptions,
        },
        ...hintLines.map((line, i) => ({
          id: i === 0 ? 'tr-hint' : `tr-hint-${i}`,
          type: 'text',
          x: padX,
          y: hintY + i,
          width: fieldWidth,
          text: fitText(line, fieldWidth, true),
          color: hintColor,
        })),
        ...modalFooterPair(
          w,
          h,
          { id: 'tr-cancel', text: '[отмена]', disabled: Boolean(m.busy), onActivate: dismiss },
          { id: 'tr-ok', text: okText, intent: 'success', disabled: Boolean(m.busy || unavailable), onActivate: submit },
          'tr-act-dot'
        ),
      ],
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
    const file = m.file || {
      viewerKind: 'text',
      kind: 'text',
      title: m.title || m.name || 'document.md',
      name: m.name || m.title || 'document.md',
      source: m.source || 'cloud',
      localPath: m.localPath || '',
      ownerDevice: m.ownerDevice || '',
      url: m.url || '',
      downloadUrl: m.downloadUrl || '',
      size: m.size || 0,
      loading: Boolean(m.loading),
      error: m.error || '',
      content: m.content || '',
      sources: m.sources || null,
    };
    m.file = file;
    return buildViewerModalOverlay(ctx, m, { modalCloseBtn, modalFooterPair });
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
    return buildLimitsModal({ state, draw, loadLimits, nodeMenu, modalCloseBtn, getCellMetrics: ctx.getCellMetrics }, m);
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
    if (!m.draftWs) m.draftWs = stripLegacyWorkspaceModes(liveWs, state.me?.devices || []);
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

    // Build left-column environment list: PC(s) and connected workspace satellites.
    // Unchecking all checkboxes displays "без среды" in the footer.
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
    const wsList = Array.isArray(state.workspaces)
      ? state.workspaces
      : (Array.isArray(state.me?.workspaces) ? state.me.workspaces : []);
    const buildWsDraft = (tabId, wsObj) => {
      if (m.draftsByTab[tabId]) return { ...m.draftsByTab[tabId] };
      const existingInitial = findWorkspaceItem(m.initialWs, { mode: 'ws', wsId: wsObj.id }, devicesList);
      if (existingInitial) return { ...existingInitial };
      return {
        mode: 'ws',
        wsId: wsObj.id,
        relPath: '.',
        name: wsObj.name || wsObj.id,
        label: wsObj.name || wsObj.id,
      };
    };
    wsList.forEach((wsObj) => {
      if (!wsObj?.id) return;
      const tabId = 'ws:' + wsObj.id;
      const wsRef = { mode: 'ws', wsId: wsObj.id };
      const checked = Boolean(findWorkspaceItem(m.draftWs, wsRef, devicesList));
      const num = Number.isInteger(wsObj.number) && wsObj.number > 0
        ? wsObj.number
        : (/^ws(\d+)$/i.exec(wsObj.id)?.[1] || '');
      const titlePart = wsObj.name || wsObj.id;
      const tabLabel = num ? `ср${num} · ${titlePart}` : titlePart;
      tabDefs.push({
        id: tabId,
        label: tabLabel,
        ws: wsObj,
        checked,
        onToggle: () => {
          const draft = buildWsDraft(tabId, wsObj);
          m.draftsByTab[tabId] = { ...draft };
          m.draftWs = toggleWorkspaceItem(m.draftWs, checked ? wsRef : draft, devicesList);
          if (!checked && wsObj.online) loadWsDirs?.(wsObj.id, '.');
          draw();
        },
        onSelect: () => {
          m.tab = tabId;
          if (!m.draftsByTab[tabId]) m.draftsByTab[tabId] = buildWsDraft(tabId, wsObj);
          if (wsObj.online) loadWsDirs?.(wsObj.id, '.');
          draw();
        },
      });
    });

    if (!m.tab || !tabDefs.some((t) => t.id === m.tab)) {
      m.tab = (tabDefs.find((t) => t.checked) || tabDefs[0])?.id || '';
    }
    const tab = m.tab;
    const activeTabDef = tabDefs.find((t) => t.id === tab) || tabDefs[0] || null;

    const footRows = formatWorkspaceDetails(m.draftWs, devicesList, 'пк', wsList);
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

    const isPcTab = tab.startsWith('pc:');
    const isWsTab = tab.startsWith('ws:');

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
      onActivate: () => {
        refreshMe(true);
        if (isWsTab) loadWsDirs?.(tab.slice(3), state.wsBrowse?.[tab.slice(3)]?.relPath || '.');
      },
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

    if (isPcTab) {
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
    } else if (isWsTab) {
      const wsObj = activeTabDef?.ws || wsList.find((w) => w && 'ws:' + w.id === tab) || null;
      const wsId = wsObj?.id || tab.slice(3);
      const online = Boolean(wsObj?.online);
      const wsTitle = wsDisplayName(wsObj || { wsId }, wsList);
      const statusDot = online ? '● онлайн' : '○ не в сети';
      const statusCol = online ? PALETTE.green : PALETTE.dim;

      if (!online) {
        items.push(
          {
            id: 'wsw-st',
            type: 'rich',
            x: rightX,
            y: bodyTop,
            width: rightW,
            runs: [
              { text: statusDot, color: statusCol },
              { text: ` · ${wsTitle}`, color: PALETTE.muted },
            ],
          },
          {
            id: 'wsw-off',
            type: 'text',
            x: rightX,
            y: bodyTop + 2,
            width: rightW,
            height: 2,
            wrap: true,
            text: 'среда не в сети — подключи спутник, чтобы выбирать папки проектов.',
            color: PALETTE.dim,
          }
        );
      } else {
        if (!state.wsBrowse || typeof state.wsBrowse !== 'object') state.wsBrowse = {};
        const wb = state.wsBrowse[wsId] || (state.wsBrowse[wsId] = {
          relPath: '.',
          dirs: [],
          loading: false,
          loaded: false,
          error: '',
          newDirName: '',
        });
        if (!wb.loaded && !wb.loading && !wb.error && !wb._queued && typeof loadWsDirs === 'function') {
          wb._queued = true;
          Promise.resolve().then(() => {
            wb._queued = false;
            if (!wb.loaded && !wb.loading) loadWsDirs(wsId, wb.relPath || '.');
          });
        }
        const upBtnTxt = '[↑ вверх]';
        const hasUp = Boolean(wb.relPath && wb.relPath !== '.');
        const upW = hasUp ? textWidth(upBtnTxt) : 0;
        items.push({
          id: 'wsw-st',
          type: 'rich',
          x: rightX,
          y: bodyTop,
          width: Math.max(10, rightW - (hasUp ? upW + 2 : 0)),
          runs: [
            { text: statusDot, color: statusCol },
            { text: ` · ${wsTitle}`, color: PALETTE.muted },
          ],
        });
        if (hasUp) {
          items.push({
            id: 'wsw-up',
            type: 'button',
            x: rightX + rightW - upW,
            y: bodyTop,
            text: upBtnTxt,
            onActivate: () => {
              const parts = String(wb.relPath || '').split('/').filter(Boolean);
              parts.pop();
              loadWsDirs?.(wsId, parts.length ? parts.join('/') : '.');
            },
          });
        }
        items.push({
          id: 'wsw-lbl',
          type: 'text',
          x: rightX,
          y: bodyTop + 1,
          width: rightW,
          text: wb.relPath && wb.relPath !== '.' ? `обзор: /${wb.relPath}` : 'папки проектов:',
          marquee: true,
          color: PALETTE.dim,
        });

        const mkY = footDivY - 1;
        const listY = bodyTop + 2;
        const listH = Math.max(2, mkY - listY - 1);
        const dirItems = [];
        if (wb.loading && !wb.dirs.length) {
          dirItems.push({ id: 'wsw-load', type: 'text', x: 0, y: 0, width: rightW, text: 'загрузка…', color: PALETTE.muted });
        } else if (wb.error) {
          dirItems.push({ id: 'wsw-err', type: 'text', x: 0, y: 0, width: rightW, text: wb.error, color: PALETTE.negative });
        } else if (!wb.dirs.length) {
          dirItems.push({ id: 'wsw-empty', type: 'text', x: 0, y: 0, width: rightW, text: 'папок пока нет', color: PALETTE.dim });
        } else {
          const wsRef = { mode: 'ws', wsId };
          wb.dirs.forEach((d, di) => {
            const rel = d.relPath || (wb.relPath && wb.relPath !== '.' ? `${wb.relPath}/${d.name}` : d.name);
            const candidate = {
              mode: 'ws',
              wsId,
              relPath: rel,
              name: d.name || rel,
              label: wsObj?.name || wsId,
            };
            const selected = Boolean(findWorkspaceItem(m.draftWs, candidate, devicesList));
            const rowW = Math.max(10, rightW - 1);
            const lbl = fitText(d.name || rel, Math.max(4, rowW - 4), true);
            dirItems.push({
              id: `wsw-dir-${di}`,
              type: 'button',
              x: 0,
              y: di,
              width: rowW,
              fullHitWidth: true,
              text: selected ? `[✓ ${lbl}]` : `[${lbl}]`,
              color: selected ? PALETTE.positive : PALETTE.muted,
              onActivate: () => {
                if (rel !== '.' && findWorkspaceItem(m.draftWs, { mode: 'ws', wsId, relPath: '.' }, devicesList)) {
                  m.draftWs = toggleWorkspaceItem(m.draftWs, { mode: 'ws', wsId, relPath: '.' }, devicesList);
                }
                m.draftWs = toggleWorkspaceItem(m.draftWs, candidate, devicesList);
                m.draftsByTab[tab] =
                  findWorkspaceItem(m.draftWs, candidate, devicesList) ||
                  findWorkspaceItem(m.draftWs, wsRef, devicesList) ||
                  candidate;
                draw();
              },
            });
          });
        }
        items.push({
          id: 'wsw-dirs-scroll',
          type: 'scroll',
          x: rightX,
          y: listY,
          width: w - rightX,
          height: listH,
          label: 'папки проектов среды',
          contentRows: Math.max(listH, dirItems.length),
          items: dirItems,
        });

        const doWsMkdir = async () => {
          const name = String(wb.newDirName || '').trim();
          if (!name) return;
          try {
            await api('/app/api/ws/mkdir', {
              method: 'POST',
              body: JSON.stringify({ wsId, parentRel: wb.relPath || '.', name }),
            });
            wb.newDirName = '';
            await loadWsDirs?.(wsId, wb.relPath || '.');
            showNotice(`папка «${name}» создана`);
          } catch (err) {
            showNotice(err.message);
          }
        };
        const mkBtnTxt = '[+ папка]';
        const mkBtnW = textWidth(mkBtnTxt);
        const mkInW = Math.max(8, rightW - mkBtnW - 2);
        items.push(
          {
            id: 'wsw-mkdir-in',
            type: 'input',
            x: rightX,
            y: mkY,
            width: mkInW,
            value: wb.newDirName || '',
            placeholder: 'новая папка…',
            label: 'имя новой папки проекта',
            onInput: (v) => { wb.newDirName = v; },
            onSubmit: doWsMkdir,
          },
          {
            id: 'wsw-mkdir-btn',
            type: 'button',
            x: rightX + rightW - mkBtnW,
            y: mkY,
            text: mkBtnTxt,
            color: String(wb.newDirName || '').trim() ? PALETTE.positive : PALETTE.muted,
            onActivate: doWsMkdir,
          }
        );
      }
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
