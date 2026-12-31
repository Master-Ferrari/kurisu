import { createWebPane } from './modules/web-artifacts.js';
import { createOwnerFiles, ownerRoots } from './modules/owner-files.js';
import { createDownloadNoticeHandler, downloadFileSmart } from './modules/native-download.js?v=1.1.0';
import { createSnapshotsPane } from './modules/snapshots-pane.js';
import { actionButton } from './modules/ui-actions.js';
import { applyPluginComposer, composerHeaderBox, composerMenus, paneComposer, viewTitle } from './modules/composer-header.js';
import { insertTextAtSelection, moveComposerLines, resolveComposerSubmitAction } from './modules/composer-lines.js';
import { composerDisplayText, createRichComposerController } from './modules/composer-tokens.js';
import { openExternalAppLink, openWebLink, parseExternalAppUrl } from './modules/web-links.js';
import {
  QUOTE_HIGHLIGHT_MS,
  buildMessageQuoteRef,
  parseQuoteLabel,
  resolveQuoteActionColor,
} from './modules/message-quotes.js';
import {
  COMPOSER_ATTACH_ROWS,
  attachmentIdentityKey,
  buildAttachmentQuoteRef,
  draftStateSignature,
  mergePendingAttachmentsWithDraft,
  normalizeDraftAttachment,
  normalizeDraftAttachments,
  serializeDraftAttachments,
  buildComposerAttachmentItems,
  extractTextSnippet,
  generateVideoThumbnail,
  inferAttachmentKind,
  isTextPreviewable,
  revokeAttachmentPreview,
} from './modules/composer-attachments.js';
import { selectedEffort } from './modules/model-selection.js';
import { layoutSidebarNavigation } from './modules/sidebar-navigation.js';
import { MIN_WINDOW_WIDTH, PaneLayout, resolveSidebarDrag } from './modules/pane-layout.js';
import { deliverPcApproval } from './modules/pc-approval.js';
import { buildPaneSheet } from './modules/pane-sheet.js';
import { PaneHistory } from './modules/pane-history.js';
import {
  captureChatScrollAnchor,
  createChatScrollStore,
  createResizeAnchorTracker,
  resolveChatScrollAnchor,
} from './modules/chat-scroll.js';
import {
  LEGACY_COLLAPSED_PROJECTS_KEY,
  collapsedMapToIds,
  collapsedProjectsPrefKey,
  loadCollapsedProjectsFromStorage,
  normalizeCollapsedMap,
  reconcileServerCollapsedProjects,
  saveCollapsedProjectsToStorage,
} from './modules/collapsed-projects.js';
import {
  formatBranchFooterRow,
  getBranchLimit,
  groupBranches,
  installBranchDrag,
  paginateBranchChildren,
  paginateProjectBranches,
} from './modules/session-branches.js';
import { installPaneDrag } from './modules/pane-drag.js';
import { FrameMono, textWidth, fitText, wrapWords, withButtonSurface } from '/app/framemono/index.js';
import {
  AMADEUS_LOGO_UNCUT,
  BOX_STYLE_PREF_KEY,
  BRAILLE_SPINNER,
  CALL_FROM_KURISU_END,
  CELL_H,
  CELL_W,
  DEFAULT_FONT_SIZE,
  FONT_FAMILY_PREF_KEY,
  FONT_SIZE,
  FONT_SIZE_PREF_KEY,
  FONT_SIZES as ALL_FONT_SIZES,
  LOGO_CORE_WIDTH,
  MIDI_PREF_KEY,
  MONO_FONTS,
  MUSIC_SOURCE_PREF_KEY,
  PALETTE,
  SFX_PREF_KEY,
  SIDEBAR_COLLAPSED_KEY,
  SIDEBAR_PREF_KEY,
  SPLASH_MIN_COLS,
  SPLASH_MIN_ROWS,
  THEME_PREF_KEY,
  THEMES,
  TYPING_DOTS,
} from './modules/constants.js';
import {
  compareSemver,
  createHeaderContextTracker,
  formatClientVersion,
  formatBytes,
  formatElapsed,
  formatElapsedCompact,
  formatHeaderContext,
  formatNotificationTitle,
  formatShortTime,
  getDeviceDisplayName,
  isDesktopOutdated,
  latestDesktopVersion,
  parseDesktopReleaseVersion,
  parseWebReleaseInfo,
  isWebUiOutdated,
  resolveSidebarMetaColumns,
  sessionIndicator,
  sortSidebarSessions,
  sessionModelId,
} from './modules/formatters.js';
import { buildArtifactsPaneItems as buildArtifactsPaneItemsMod } from './modules/artifacts-pane.js?v=3.0.9';
import {
  buildViewerPaneItems,
  createViewerState,
  createViewerZoomState,
  exitViewerFullscreen,
  isTextViewerFile,
  resolveArtifactMediaFile,
  resolveArtifactTextFile,
  selectViewerPaneId,
} from './modules/media-viewer.js';
import {
  buildConsoleDevices,
  buildConsolePaneItems,
  createConsolePaneState,
} from './modules/console-pane.js';
import {
  addConsoleFavorite,
  buildConsoleFavoritesItems,
  moveConsoleFavorite,
  normalizeConsoleFavorites,
  removeConsoleFavorite,
} from './modules/console-favorites.js';
import { SHORT_BUBBLE_BTN_TAIL, SHORT_BUBBLE_FRAME_W, parseChatRefUri, setMarkdownUiHandlers, setMermaidFontMetrics } from './modules/markdown.js?v=3.0.12';
import { buildMessageItems as buildMessageItemsMod } from './modules/messages.js?v=3.0.35';
import { createEventConfigModalState } from './modules/events-modal.js?v=1.0.0';
import { buildChatScrollButtonItem, createScrollJumpController } from './modules/scroll-jump.js';
import { canResumeDeferredQueue, removeDeferredItem, takeNextDeferredWave, toggleDeferredItemMode } from './modules/deferred-queue.js?v=1.0.3';
import { copyMediaToClipboard, isVideoMedia } from './modules/media-clipboard.js?v=1.0.0';
import { createSpeechPlayer } from './modules/speech.js';
import { createAudioHistogram, createDatamoshRadio } from './modules/radio.js?v=1.0.4';
import { syncDescriptions } from './modules/mcp-description-sync.js';
import { createMcpAdminBridge } from './modules/mcp-admin-bridge.js?v=1.0.0';
import { cloneMcpList, formatMcpSummary } from './modules/mcp-modal.js?v=3.0.5';
import {
  findWorkspaceDevice,
  formatWorkspaceSummary,
  numberDevices,
  pcDisplayName,
  stripLegacyWorkspaceModes,
  workspaceItems,
  workspaceSidebarTag,
} from './modules/workspace.js';
import { buildModalOverlay as buildModalOverlayMod, getUnreadProjectSessions } from './modules/modals.js?v=3.0.114';
import { extractInviteFromInput } from './modules/auth-ui.js';
import {
  OFFICIAL_CLIENT_VERSION,
  WEB_VERSION,
  createApiClient,
  getApprovalClient,
  makeClientMessageId,
} from './sdk/amadeus-client.js';
import { createClientsStore } from './modules/clients-store.js?v=1.0.2';
import { loadNodeLimits } from './modules/limits.js?v=1.0.11';
import { formatSubagentsBarRuns } from './modules/subagents-modal.js?v=1.0.2';
import {
  buildFooterStatusItems,
  countUnreadNotices,
  loadNoticeHistory,
  markAllNoticesRead,
  dispatchNoticeLink,
  formatChatFinishedNotice,
  parseShowNoticeArgs,
  recordNotice,
  removeNoticeById,
  saveNoticeHistory,
} from './modules/notices-modal.js?v=1.4.3';
import { createClientLogs } from './modules/client-logs.js';
import { createPluginRuntime } from './modules/plugin-runtime.js?v=notices1';
import {
  pluginInstallOverlay,
  requestPluginInstall,
} from './modules/plugin-access.js?v=media1';
import { coverPluginViews } from './modules/plugin-webview.js';
import { buildPluginsPaneItems, openLegacyPluginSettings, openPluginSettings } from './modules/plugins-pane.js?v=media1';
import { latestHelpId, splitHelpItems } from './modules/help.js';
import {
  applyIndicatorTick,
  createDrawScheduler,
  createHeaderTimerManager,
  createPerfTracer,
} from './modules/draw-scheduler.js?v=1.0.0';

const perfTracer = createPerfTracer();
let activeDrawStats = null;
if (typeof window !== 'undefined') {
  window.__amadeusPerf = {
    summary: () => perfTracer.summary(),
    frameMono: () => FrameMono.getPerfCounters(),
    reset: () => {
      perfTracer.reset();
      FrameMono.resetPerfCounters();
    },
    get counters() {
      return perfTracer.counters;
    },
    get marks() {
      return perfTracer.marks;
    },
    set marks(v) {
      perfTracer.marks = v;
    },
  };
}

const clientLogs = createClientLogs(window);

const api = createApiClient({
  onFailure: (url, status) => clientLogs.apiFailure(url, status),
});

const clientsStore = createClientsStore({
  api,
  draw: () => draw(),
  showNotice: (msg, msOrOpts, opts) => showNotice(msg, msOrOpts, opts),
});

function loadPref(key, fallback) {
  try {
    const v = localStorage.getItem(key);
    return v === null ? fallback : v;
  } catch {
    return fallback;
  }
}

function savePref(key, value) {
  try {
    localStorage.setItem(key, String(value));
  } catch {}
}

function isAndroidClient() {
  return Boolean(window.AmadeusAndroid) || /Android/i.test(navigator.userAgent || '');
}

function isIosClient() {
  return (
    Boolean(window.webkit?.messageHandlers?.amadeusIos) ||
    /iPhone|iPad|iPod/i.test(navigator.userAgent || '') ||
    (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1)
  );
}

function isMobileClient() {
  return isAndroidClient() || isIosClient() || /Mobile/i.test(navigator.userAgent || '');
}

const FONT_SIZES = isMobileClient() ? ALL_FONT_SIZES.filter(size => size <= 15) : ALL_FONT_SIZES;

if (typeof navigator !== 'undefined' && 'serviceWorker' in navigator && !window.go?.main?.App) {
  navigator.serviceWorker.register('/app/sw.js', { scope: '/app/' }).catch(() => {});
}

const sharedState = {
  cols: 140,
  rows: 52,
  sidebarCols: Number(loadPref(SIDEBAR_PREF_KEY, '34')) || 34,
  sidebarManuallyCollapsed: loadPref(SIDEBAR_COLLAPSED_KEY, isMobileClient() ? '1' : '0') === '1',
  sidebarCollapsed: false,
  sidebarDragging: false,
  narrowSidebarOpen: false,
  screen: 'splash', // 'splash' | 'main'
  artifacts: [],
  artifactsLoading: false,
  artifactsUsage: { usedBytes: 0, quotaBytes: 2 * 1024 * 1024 * 1024 },
  micDeviceId: loadPref('amadeus.micDeviceId', ''),
  micDeviceLabel: loadPref('amadeus.micDeviceLabel', ''),
  audioInputDevices: [],
  dragOver: false,
  platform: 'web',
  desktopVersion: '',
  desktopLatestVersion: '',
  selfUpdate: { busy: false },
  maximized: false,
  authed: false,
  authChecking: true,
  clientConnected: false,
  pendingEnter: false,
  authEpoch: 0,
  nativeSseWired: false,
  me: null,
  models: [],
  sessions: [],
  projects: [],
  sidebarProjectOrder: [],
  consoleFavorites: [],
  sidebarSessionLimits: new Map(),
  ungroupedDefaults: { nodeId: 'nd1', workspace: { mode: 'none' }, mcps: [], model: '', thinkingLevel: '', readIntroWords: true, readOnly: false, autoApprove: false },
  loadingSessions: false,
  chatSettingsBusy: { syncingTg: false, compacting: false },
  clientId: (() => {
    const key = 'amadeus.tabClientId.v1';
    try {
      const existing = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem(key) : '';
      if (existing && /^[\w-]{8,64}$/.test(existing)) return existing;
    } catch {}
    const fresh =
      typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function'
        ? crypto.randomUUID()
        : 'cli_' + Math.random().toString(36).slice(2, 12);
    try {
      if (typeof sessionStorage !== 'undefined') sessionStorage.setItem(key, fresh);
    } catch {}
    return fresh;
  })(),
  draftsBySession: {},
  draftDirtyBySession: {},
  draftSaveTimers: {},
  lastSavedDraftBySession: {},
  draftAttachmentsBySession: {},
  uploadingAttachmentsBySession: {},
  lastSavedDraftSigBySession: {},
  mirrorTelegram: true,
  queuedBySession: {},
  subagentsBySession: {},
  restoredAttachments: {},
  globalSearch: { open: false, query: '', loading: false, timer: null, reqId: 0, titleMatches: [], contentMatches: [] },
  collapsedProjects: loadCollapsedProjectsFromStorage(''),
  branchLimits: (() => {
    try {
      const parsed = JSON.parse(loadPref('amadeus.branchLimits', '{}'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  })(),
  blinkOn: true,
  animFrame: 0,
  blinkTimer: null,
  copiedCodeKey: null,
  midiWanted: loadPref(MIDI_PREF_KEY, '1') !== '0',
  midiPlaying: false,
  musicSource: loadPref(MUSIC_SOURCE_PREF_KEY, 'midi') === 'datamosh' ? 'datamosh' : 'midi',
  radioTrack: '',
  radioMeta: { artist: '', title: '', album: '', art: '', text: '' },
  audioEq: '',
  sfxEnabled: loadPref(SFX_PREF_KEY, '1') !== '0',
  fontSize: (() => {
    const mobileSmall = isAndroidClient() || (isIosClient() && Math.min(window.innerWidth || 999, window.innerHeight || 999) < 700);
    const defFs = mobileSmall ? 12 : DEFAULT_FONT_SIZE;
    const ver = loadPref('amadeus.fontSizeDefaultVer', '');
    const raw = loadPref(FONT_SIZE_PREF_KEY, '');
    if (mobileSmall) {
      if (ver !== 'mobile-12' && ver !== 'android-12') {
        savePref('amadeus.fontSizeDefaultVer', 'mobile-12');
        if (!raw || Number(raw) === 14) {
          savePref(FONT_SIZE_PREF_KEY, '12');
          return 12;
        }
      }
    } else if (ver !== '14') {
      savePref('amadeus.fontSizeDefaultVer', '14');
      if (!raw || Number(raw) === 12) {
        savePref(FONT_SIZE_PREF_KEY, String(DEFAULT_FONT_SIZE));
        return DEFAULT_FONT_SIZE;
      }
    }
    const n = Math.min(Number(raw || defFs), FONT_SIZES[FONT_SIZES.length - 1]);
    return FONT_SIZES.includes(n) ? n : defFs;
  })(),
  fontId: (() => {
    const ver = loadPref('amadeus.fontDefaultVer', '');
    const saved = loadPref(FONT_FAMILY_PREF_KEY, '');
    if (ver !== 'ibm') {
      savePref('amadeus.fontDefaultVer', 'ibm');
      if (!saved || saved === 'roboto-mono' || saved === 'pt-mono') {
        savePref(FONT_FAMILY_PREF_KEY, MONO_FONTS[0].id);
        return MONO_FONTS[0].id;
      }
    }
    return MONO_FONTS.some((f) => f.id === saved) ? saved : MONO_FONTS[0].id;
  })(),
  themeId: (() => {
    const saved = loadPref(THEME_PREF_KEY, THEMES[0].id);
    return THEMES.some((t) => t.id === saved) ? saved : THEMES[0].id;
  })(),
  boxGap: (() => {
    const ver = loadPref('amadeus.boxGapDefaultVer', '');
    const raw = loadPref(BOX_STYLE_PREF_KEY, '');
    if (ver !== '2') {
      savePref('amadeus.boxGapDefaultVer', '2');
      if (!raw || raw === '0' || raw === 'solid') {
        savePref(BOX_STYLE_PREF_KEY, '2');
        return 2;
      }
    }
    if (raw === 'gapped') return 4;
    if (raw === 'solid') return 0;
    const n = Number(raw);
    return raw !== '' && Number.isInteger(n) && n >= 0 && n <= 4 ? n : 2;
  })(),
  notice: '',
  noticeTimer: null,
  notices: loadNoticeHistory(),
  pcMount: { connected: false, name: '', localPath: '', status: '', match: '', deviceLabel: '' },
  localMcps: [],
  pendingPairing: null,
  pairingPollInFlight: false,
  modal: null,
  limits: {
    loading: false,
    error: '',
    data: null,
    sources: { codex: 'idle', agy: 'idle', claude: 'idle', whisper: 'idle', personal: 'idle' },
    reqId: 0,
  },
  lastSseSeq: 0,
  liveStatusBySession: {},
  workspaces: [],
  wsBrowse: {},
  es: null,
  splashLayout: { logoX: 1, logoY: 20 },
};
let layout = new PaneLayout();
let editingLayout = false;
let paneGeometry = null;
const panes = new Map();
let lastViewerPaneId = null;

// Existing application actions address the selected pane. Pane-bound requests and
// renderers retain their own state, while account data and dialogs stay shared.
function createPane(id) {
  const local = {
    navigation: new PaneHistory(),
    pluginAction: null, pluginDescriptionId: '', pluginTitle: '',
    paneId: id, historyEpoch: 0, historyPolling: false, selection: null, hiddenScroll: null, messageBodyExpansion: new Map(),
    scrollJump: null,
    rightView: 'chat', // 'chat' | 'artifacts' | 'storage' | 'console' | 'viewer'
    viewer: createViewerState(),
    artifactsTab: 'media', // 'media' | 'files'
    console: createConsolePaneState(),
    storage: {
      currentRoot: 'cloud',
      pcRoots: [],
      currentRel: '.',
      parentRel: null,
      dirs: [],
      files: [],
      loading: false,
      error: '',
      highlightRel: '',
      treeChildren: {},
      treeFiles: {},
      expandedDirs: { '.': true },
      treeLoading: {},
      treeErrors: {},
    },
    pendingAttachments: [],
    voiceRec: {
      status: 'idle', // 'idle' | 'recording' | 'transcribing'
      startedAt: 0,
      elapsedSec: 0,
      recorder: null,
      stream: null,
      chunks: [],
      timer: null,
      cancelled: false,
    },
    activeKey: null,
    messages: [],
    messageRowMap: [],
    highlightMsg: null,
    highlightTimer: null,
    loadingHistory: false,
    composerText: '',
    composerClearFlag: false,
    thinking: 'medium',
    streamingText: '',
    streamingTargetText: '',
    streamingShownLen: 0,
    streamRevealRaf: null,
    streamRevealLastTs: 0,
    streamingRunId: null,
    streamingStartedAt: 0,
    streamingStatus: '',
    streamingSteps: [],
    pendingQuestion: null,
    pendingMcpRequest: null,
    chatSearch: { open: false, query: '', activeIndex: 0, matchRows: [] },
    lastStreamEventAt: 0,
    streamWatchdog: null,
    activeTools: [],
    queuedTurns: [],
    pendingWaits: [],
    pendingEvents: [],
    sendingInFlight: 0,
  };
  const pane = new Proxy(local, {
    get: (target, key) => Object.hasOwn(target, key) ? target[key] : sharedState[key],
    set(target, key, value) {
      if (key === 'modal') {
        const prevModal = sharedState.modal;
        if (value?.kind === 'media-preview' && value.file && (isTextViewerFile(value.file) || value.file.url) && !value._viewerHandled) {
          openMediaViewer(value.file, { artifact: value.artifact || null, ownedBlobUrl: value.ownedBlobUrl || '' });
          return true;
        }
        if (value?.kind === 'artifact-md' && !value._viewerHandled) {
          const doc = value.file || {
            viewerKind: 'text',
            kind: 'text',
            title: value.title || value.name || 'document.md',
            name: value.name || value.title || 'document.md',
            source: value.source || 'cloud',
            localPath: value.localPath || '',
            ownerDevice: value.ownerDevice || '',
            url: value.url || '',
            downloadUrl: value.downloadUrl || '',
            size: value.size || 0,
            loading: Boolean(value.loading),
            error: value.error || '',
            content: value.content || '',
            sources: value.sources || null,
          };
          openMediaViewer(doc, { artifact: value.artifact || null });
          return true;
        }
        sharedState.modal = value;
        if (prevModal && prevModal !== value && prevModal.ownedBlobUrl) {
          cleanupUnusedBlobUrl(prevModal.ownedBlobUrl);
        }
        return true;
      }
      (Object.hasOwn(target, key) ? target : sharedState)[key] = value;
      return true;
    },
  });
  local.scrollJump = createScrollJumpController({
    getSessionKey: () => pane.activeKey || '',
    isChatActive: () => pane.rightView === 'chat' && !editingLayout,
    getMetrics: () => paneView(pane)?.getScrollMetrics('scroll-messages') || null,
    setScrollTopPx: (px) => paneView(pane)?.setScrollTopPx('scroll-messages', px),
    onChange: () => draw(),
  });
  panes.set(id, pane);
  return pane;
}

const chatScrollStore = createChatScrollStore({ persistDelayMs: 180 });
const resizeAnchorTracker = createResizeAnchorTracker();
const pendingPreMetricsChatGeometry = new Map();

function readPaneChatScrollInfo(pane) {
  if (!pane || pane.screen !== 'main' || pane.rightView !== 'chat' || !pane.activeKey || pane.loadingHistory) {
    return null;
  }
  const view = paneView(pane);
  const node = view?.getNode('scroll-messages');
  const metrics = view?.getScrollMetrics('scroll-messages');
  if (!view || !node || !metrics) return null;
  return {
    view,
    node,
    metrics,
    width: Number(node.item?.width) || 0,
    height: Number(node.item?.height) || 0,
    contentRows: Number(node.item?.contentRows) || 0,
    cellHeight: Number(view.cellHeight || metrics.cellHeight) || 0,
  };
}

function rememberPaneChatScroll(pane, { persist = true, metrics = null } = {}) {
  if (!pane || pane.rightView !== 'chat' || !pane.activeKey || pane.loadingHistory) return false;
  if (!Array.isArray(pane.messageRowMap) || (!pane.messageRowMap.length && !pane.messages.length && !pane.streamingRunId)) {
    return false;
  }
  const view = paneView(pane);
  const node = view?.getNode('scroll-messages');
  const curMetrics = metrics || view?.getScrollMetrics('scroll-messages');
  if (!curMetrics) return false;
  const anchor = captureChatScrollAnchor(curMetrics, pane.messageRowMap, {
    width: Number(node?.item?.width) || 0,
    height: Number(node?.item?.height) || 0,
    cellHeight: Number(view?.cellHeight || curMetrics.cellHeight) || 0,
  });
  if (!anchor) return false;
  return chatScrollStore.remember(pane.paneId, pane.activeKey, anchor, { persist });
}

function rememberBeforeLeavingChat(pane = state) {
  if (!pane) return;
  if (pane.rightView === 'chat' && pane.activeKey && !pane.loadingHistory) {
    rememberPaneChatScroll(pane, { persist: true });
  }
  resizeAnchorTracker.clear(pane.paneId);
}

function rememberAllVisibleChatScrolls() {
  for (const pane of panes.values()) {
    if (pane.screen === 'main' && pane.rightView === 'chat' && pane.activeKey && !pane.loadingHistory) {
      rememberPaneChatScroll(pane, { persist: false });
    }
  }
}

function captureAllChatResizeAnchorsForMetricsChange() {
  pendingPreMetricsChatGeometry.clear();
  for (const pane of panes.values()) {
    if (!Array.isArray(pane.messageRowMap) || !pane.messageRowMap.length) continue;
    const info = readPaneChatScrollInfo(pane);
    if (!info) continue;
    const captured = resizeAnchorTracker.captureForDraw(pane.paneId, {
      sessionKey: pane.activeKey,
      metrics: info.metrics,
      rowMap: pane.messageRowMap,
      width: info.width,
      height: info.height,
      cellHeight: info.cellHeight,
      contentRows: info.contentRows,
    });
    if (captured) {
      pendingPreMetricsChatGeometry.set(pane.paneId, {
        sessionKey: pane.activeKey,
        prevGeometry: {
          width: info.width,
          height: info.height,
          cellHeight: info.cellHeight,
          contentRows: info.contentRows,
        },
      });
    }
  }
}

function applyResolvedChatScroll(pane, view, resolved) {
  if (!pane || !view || !resolved) return;
  const prevSuppress = Boolean(pane._suppressScrollRemember);
  pane._suppressScrollRemember = true;
  try {
    if (resolved.mode === 'bottom') {
      view.scrollToBottom('scroll-messages');
    } else {
      view.scrollTo('scroll-messages', resolved.row);
    }
  } finally {
    pane._suppressScrollRemember = prevSuppress;
  }
}

function restorePaneChatScroll(pane, { fallbackToBottom = true } = {}) {
  if (!pane || pane.screen !== 'main' || pane.rightView !== 'chat' || !pane.activeKey || pane.loadingHistory) {
    return false;
  }
  const view = paneView(pane);
  const node = view?.getNode('scroll-messages');
  const metrics = view?.getScrollMetrics('scroll-messages');
  if (!view || !node || !metrics) return false;
  resizeAnchorTracker.clear(pane.paneId);
  const saved = chatScrollStore.get(pane.paneId, pane.activeKey);
  if (!saved) {
    if (fallbackToBottom) applyResolvedChatScroll(pane, view, { mode: 'bottom', row: metrics.maxRow });
    return false;
  }
  const resolved = resolveChatScrollAnchor(saved, pane.messageRowMap, metrics, {
    width: Number(node.item?.width) || 0,
  });
  applyResolvedChatScroll(pane, view, resolved);
  return true;
}

function handlePaneChatScroll(pane, metrics) {
  pane.scrollJump?.onScroll(metrics);
  if (!pane || pane._suppressScrollRemember || pane.loadingHistory || pane.screen !== 'main' || pane.rightView !== 'chat' || !pane.activeKey) {
    return;
  }
  rememberPaneChatScroll(pane, { persist: true, metrics });
}

function handlePaneChatUserScrollInput(pane) {
  pane?.scrollJump?.onUserInput();
  if (pane) resizeAnchorTracker.markUserScrolled(pane.paneId);
}

let state = createPane(layout.active);

function getNative() {
  const goApp = window.go?.main?.App;
  if (!goApp) return null;
  return {
    hasAuth: () => (goApp.HasAuth ? goApp.HasAuth() : Promise.resolve(true)),
    ensureAuth: () => (goApp.EnsureAuth ? goApp.EnsureAuth() : Promise.resolve()),
    logout: () => (goApp.Logout ? goApp.Logout() : Promise.resolve()),
    loginWithCode: goApp.LoginWithCode ? (code) => goApp.LoginWithCode(code) : null,
    acceptAuth: typeof goApp.AcceptAuth === 'function' ? (inv) => goApp.AcceptAuth(inv) : null,
    getCoreOrigin: typeof goApp.GetCoreOrigin === 'function' ? () => goApp.GetCoreOrigin() : null,
    setCoreOrigin: typeof goApp.SetCoreOrigin === 'function' ? (raw) => goApp.SetCoreOrigin(raw) : null,
    consumePendingInvite: typeof goApp.ConsumePendingInvite === 'function' ? () => goApp.ConsumePendingInvite() : null,
    pickFolder: () => goApp.PickFolder(),
    removeFolder: goApp.RemoveFolder ? id => goApp.RemoveFolder(id) : null,
    ownerFile: goApp.OwnerFile ? data => goApp.OwnerFile(data) : null,
    stopConsole: () => goApp.StopConsole?.(),
    startLocalConsole: goApp.StartLocalConsole ? (id, target, cols, rows) => goApp.StartLocalConsole(id, target, cols, rows) : null,
    writeLocalConsole: goApp.WriteLocalConsole ? (id, data) => goApp.WriteLocalConsole(id, data) : null,
    resizeLocalConsole: goApp.ResizeLocalConsole ? (id, cols, rows) => goApp.ResizeLocalConsole(id, cols, rows) : null,
    closeLocalConsole: goApp.CloseLocalConsole ? (id) => goApp.CloseLocalConsole(id) : null,
    connectFolder: (p) => goApp.ConnectFolder(p),
    disconnectFolder: () => goApp.DisconnectFolder(),
    getFolderStatus: () => goApp.GetFolderStatus(),
    setAutoApprove: (enabled) => goApp.SetAutoApprove?.(Boolean(enabled)),
    respondApproval: (id, dec) => goApp.RespondApproval(id, dec),
    getPlatform: () => (goApp.GetPlatform ? goApp.GetPlatform() : Promise.resolve('windows')),
    getAppVersion: () => (goApp.GetAppVersion ? goApp.GetAppVersion() : Promise.resolve('')),
    selfUpdate: typeof goApp.SelfUpdate === 'function' ? () => goApp.SelfUpdate() : null,
    minimize: () => goApp.WindowMinimize?.(),
    toggleMaximize: () => (goApp.WindowToggleMaximize ? goApp.WindowToggleMaximize() : Promise.resolve(false)),
    isMaximized: () => (goApp.WindowIsMaximized ? goApp.WindowIsMaximized() : Promise.resolve(false)),
    beginResize: (edge) => goApp.WindowBeginResize?.(edge),
    updateResize: () => goApp.WindowUpdateResize?.(),
    endResize: () => goApp.WindowEndResize?.(),
    close: () => goApp.WindowClose?.(),
    setMinWindowWidth: (w) => goApp.SetMinWindowWidth?.(w),
    setMinWindowSize: (w, h) => (goApp.SetMinWindowSize ? goApp.SetMinWindowSize(w, h) : goApp.SetMinWindowWidth?.(w)),
    scaleWindow: (fromS, toS) => goApp.ScaleWindow?.(fromS, toS),
    isWindowFocused: () => (goApp.IsWindowFocused ? goApp.IsWindowFocused() : Promise.resolve(true)),
    notifyIfInactive: (title, body, force = false) => goApp.NotifyIfInactive?.(title, body, Boolean(force)),
    openInExplorer: (target) => goApp.OpenInExplorer?.(target),
    saveDownloadUrl: typeof goApp.SaveDownloadURL === 'function' ? (url, name) => goApp.SaveDownloadURL(url, name) : null,
    beginSaveBlob: typeof goApp.BeginSaveBlob === 'function' ? (name) => goApp.BeginSaveBlob(name) : null,
    writeSaveBlobChunk: typeof goApp.WriteSaveBlobChunk === 'function' ? (id, b64) => goApp.WriteSaveBlobChunk(id, b64) : null,
    finishSaveBlob: typeof goApp.FinishSaveBlob === 'function' ? (id) => goApp.FinishSaveBlob(id) : null,
    abortSaveBlob: typeof goApp.AbortSaveBlob === 'function' ? (id) => goApp.AbortSaveBlob(id) : null,
    listMcpServers: goApp.ListMcpServers ? () => goApp.ListMcpServers() : null,
    saveMcpServer: goApp.SaveMcpServer ? (cfg, prev = '') => goApp.SaveMcpServer(cfg, prev) : null,
    deleteMcpServer: goApp.DeleteMcpServer ? (name) => goApp.DeleteMcpServer(name) : null,
    toggleMcpServer: goApp.ToggleMcpServer ? (name, enabled) => goApp.ToggleMcpServer(name, Boolean(enabled)) : null,
    importMcpJson: goApp.ImportMcpJson ? (raw) => goApp.ImportMcpJson(raw) : null,
    exportMcpJson: goApp.ExportMcpJson ? () => goApp.ExportMcpJson() : null,
    testMcpServer: goApp.TestMcpServer ? (cfg) => goApp.TestMcpServer(cfg) : null,
    openMcpConfigFile: goApp.OpenMcpConfigFile ? () => goApp.OpenMcpConfigFile() : null,
  };
}

let localMcpEventsBound = false;
let localMcpPollTimer = null;
async function refreshPluginMcps(modal) {
  const owner = String(state.me?.owner || '');
  if (!owner || modal.loadingPluginMcps) return;
  modal.loadingPluginMcps = true;
  try {
    const { servers } = await api('/app/api/plugins/mcp', {
      method: 'POST', body: JSON.stringify({ action: 'list', owner, clientId: state.clientId }),
    });
    if (state.modal === modal && Array.isArray(servers) && String(state.me?.owner) === owner &&
        JSON.stringify(servers) !== JSON.stringify(modal.pluginMcps || [])) {
      modal.pluginMcps = servers;
      draw();
    }
  } catch { /* keep local MCP selection available during a network interruption */ }
  finally { modal.loadingPluginMcps = false; }
}

async function refreshLocalMcps() {
  if (state.modal?.kind === 'mcp-picker' || (state.modal?.kind === 'footer-settings' && state.modal.tab === 'mcp')) {
    if (state.modal.kind === 'mcp-picker') void refreshPluginMcps(state.modal);
  }
  const native = getNative();
  if (!native?.listMcpServers) return;
  if (!localMcpEventsBound) {
    localMcpEventsBound = true;
    window.runtime?.EventsOn?.('amadeus:mcps', (list) => {
      sharedState.localMcps = Array.isArray(list) ? list : [];
      if (state.modal?.kind === 'mcp-picker' || (state.modal?.kind === 'footer-settings' && state.modal.tab === 'mcp')) refreshMe(true);
      draw();
    });
    window.addEventListener('focus', () => {
      refreshLocalMcps();
      if (state.modal?.kind === 'mcp-picker' || (state.modal?.kind === 'footer-settings' && state.modal.tab === 'mcp')) refreshMe(true);
    });
  }
  try {
    const list = await native.listMcpServers();
    const next = Array.isArray(list) ? list : [];
    const changed = JSON.stringify(sharedState.localMcps || []) !== JSON.stringify(next);
    sharedState.localMcps = next;
    if (changed) draw();
  } catch {}
}

function ensureMcpModalPoller() {
  if (localMcpPollTimer) return;
  localMcpPollTimer = setInterval(() => {
    const kind = state.modal?.kind;
    if (kind !== 'mcp-manager' && kind !== 'mcp-picker' && kind !== 'mcp-add-menu' && !(kind === 'footer-settings' && state.modal?.tab === 'mcp')) {
      clearInterval(localMcpPollTimer);
      localMcpPollTimer = null;
      return;
    }
    refreshLocalMcps();
    if (kind === 'mcp-picker' || (kind === 'footer-settings' && state.modal?.tab === 'mcp')) refreshMe(true);
  }, 2000);
}

let helpAutoShownKey = '';

function openHelpModal({ seenId = Number(state.me?.helpSeenId || 0) } = {}) {
  state.modal = { kind: 'help', seenId };
  draw();
}

function openSettingsModal(tab = 'appearance', opts = {}) {
  const returnToModal = opts?.returnToModal || null;
  if (state.modal?.kind === 'footer-settings') {
    state.modal.tab = tab || 'appearance';
    if (returnToModal) state.modal.returnToModal = returnToModal;
    if (state.modal.tab === 'mcp') { refreshMe(true); refreshLocalMcps(); ensureMcpModalPoller(); }
  } else {
    state.modal = { kind: 'footer-settings', tab: tab || 'appearance', ...(returnToModal ? { returnToModal } : {}) };
    if (state.modal.tab === 'mcp') { refreshMe(true); refreshLocalMcps(); ensureMcpModalPoller(); }
  }
  draw();
}

function openPromptTemplatesModal() {
  const modal = {
    kind: 'prompt-templates',
    slot: 'start',
    mode: 'editor',
    loading: true,
    saving: false,
    simulateChanges: true,
    draft: null,
    initial: null,
    defaults: null,
    tags: null,
    error: '',
  };
  state.modal = modal;
  draw();
  api('/app/api/prompt-templates')
    .then((res) => {
      if (state.modal !== modal) return;
      modal.loading = false;
      modal.defaults = res.defaults || null;
      modal.defaultHashes = res.defaultHashes || null;
      modal.initialBaseHashes = res.baseHashes ? { ...res.baseHashes } : null;
      modal.baseHashes = res.baseHashes ? { ...res.baseHashes } : null;
      modal.tags = Array.isArray(res.tags) ? res.tags : null;
      modal.initial = { start: String(res.start ?? ''), step: String(res.step ?? '') };
      modal.draft = { start: String(res.start ?? ''), step: String(res.step ?? '') };
      draw();
    })
    .catch((err) => {
      if (state.modal !== modal) return;
      modal.loading = false;
      modal.error = err?.message || 'не удалось загрузить системный промпт';
      draw();
    });
}

function closeHelpModal() {
  const latestId = latestHelpId();
  const prevSeen = Number(state.me?.helpSeenId || 0);
  if (state.modal?.kind === 'help') {
    state.modal = null;
  }
  if (state.me?.owner && latestId > prevSeen) {
    state.me.helpSeenId = latestId;
    api('/app/api/help/seen', {
      method: 'POST',
      body: JSON.stringify({ seenId: latestId }),
    }).catch(() => {});
  }
  draw();
}

function maybeOpenHelpModal() {
  if (state.screen !== 'main' || !state.authed || !state.me?.owner) return;
  if (typeof state.me.helpSeenId !== 'number') return;
  if (state.modal || visiblePairing()) return;
  const info = splitHelpItems(state.me.helpSeenId);
  if (!info.hasUnseen) return;
  const showKey = `${state.me.owner}:${info.latestId}`;
  if (helpAutoShownKey === showKey) return;
  helpAutoShownKey = showKey;
  openHelpModal({ seenId: state.me.helpSeenId });
}

function openMcpModal(opts = {}) {
  const returnToModal = opts?.returnToModal || null;
  openSettingsModal('mcp', { returnToModal });
}

async function openMcpPickerModal(s) {
  if (!s || s.legacy || isLegacySessionKey(s.key)) return;
  const current = cloneMcpList(s.mcps);
  state.modal = {
    kind: 'mcp-picker',
    sessionKey: s.key,
    initialMcps: cloneMcpList(current),
    draftMcps: cloneMcpList(current),
  };
  draw();
  refreshMe(true);
  refreshLocalMcps();
  ensureMcpModalPoller();
}

async function openProjectMcpPicker(parentModal) {
  const current = cloneMcpList(parentModal?.mcps);
  state.modal = {
    kind: 'mcp-picker',
    forParentModal: parentModal,
    initialMcps: cloneMcpList(current),
    draftMcps: cloneMcpList(current),
  };
  draw();
  refreshMe(true);
  refreshLocalMcps();
  ensureMcpModalPoller();
}

async function bindSessionMcps(mcps, sessionKey) {
  if (!sessionKey) return;
  try {
    const res = await api('/app/api/sessions/mcps', {
      method: 'POST',
      body: JSON.stringify({ sessionKey, mcps: cloneMcpList(mcps) }),
    });
    const s = state.sessions.find((session) => session.key === sessionKey);
    const saved = cloneMcpList(res?.mcps);
    if (s) s.mcps = saved;
    state.modal = null;
    draw();
    showNotice(
      saved.length === 0
        ? 'мсп отключены для этого чата'
        : `мсп: ${formatMcpSummary(saved, state.me?.devices)}`
    );
  } catch (err) {
    showNotice('ошибка сохранения мсп: ' + err.message);
  }
}
setTimeout(() => { refreshLocalMcps(); }, 0);

async function playSfx(kind) {
  if (!state.sfxEnabled) return;
  try {
    const app = window.go?.main?.App;
    if (app?.ShouldPlayEventSound && ['question', 'reply', 'error', 'approval'].includes(kind)) {
      if (!await app.ShouldPlayEventSound()) return;
    }
    window.AmadeusMIDI?.playSfx?.(kind);
  } catch {}
}

function toggleSfx() {
  state.sfxEnabled = !state.sfxEnabled;
  savePref(SFX_PREF_KEY, state.sfxEnabled ? '1' : '0');
  if (state.sfxEnabled) {
    window.AmadeusMIDI?.playSfx?.('toggle');
  }
  draw();
}

function notifyUser(title, body, { force = false } = {}) {
  const inactive = document.hidden || !document.hasFocus();
  const cleanTitle = String(title || 'Amadeus');
  const cleanBody = String(body || '');
  if (window.AmadeusAndroid?.notify) {
    try {
      window.AmadeusAndroid.notify(cleanTitle, cleanBody, Boolean(force || inactive));
    } catch {}
    return;
  }
  if (window.webkit?.messageHandlers?.amadeusIos) {
    try {
      window.webkit.messageHandlers.amadeusIos.postMessage({
        type: 'notify',
        title: cleanTitle,
        body: cleanBody,
        force: Boolean(force || inactive),
      });
    } catch {}
    return;
  }
  const native = getNative();
  if (native?.notifyIfInactive) {
    native.notifyIfInactive(cleanTitle, cleanBody, Boolean(force || inactive))?.catch?.(() => {});
    return;
  }
  if (!inactive && !force) return;
  if (typeof Notification !== 'undefined' && Notification.permission === 'granted') {
    try {
      new Notification(cleanTitle, { body: cleanBody });
    } catch {}
  }
}

function sessionNotificationTitle(sessionKey, fallback = '') {
  return formatNotificationTitle({
    sessionKey,
    sessions: state.sessions,
    projects: state.projects,
    fallback,
  });
}

function notifyPcApproval(prompt) {
  if (prompt?.kind === 'mcp') {
    notifyUser(sessionNotificationTitle(prompt.sessionKey, 'доступ к мсп'), 'подключить ' + prompt.name + '?');
    return;
  }
  const title = sessionNotificationTitle(prompt?.sessionKey, 'подтверждение команды');
  const deviceName = pcDisplayName(prompt, state.me?.devices, '');
  const body = title === 'Amadeus · подтверждение команды'
    ? (deviceName || 'команда на пк')
    : (deviceName ? `подтверждение команды · ${deviceName}` : 'подтверждение команды');
  notifyUser(title, body);
}

const ownerFiles = createOwnerFiles(api, getNative);

const downloadNotices = createDownloadNoticeHandler(showNotice);

function handleNativeDownloadEvent(ev) {
  downloadNotices.handleEvent(ev);
}

window.__amadeusDownloadEvent = handleNativeDownloadEvent;

async function downloadMediaFile(file) {
  await downloadFileSmart(file, {
    native: getNative(),
    android: window.AmadeusAndroid || null,
    ownerFiles,
    showNotice,
    consumeDownloadNoticeKey: downloadNotices.consumeTerminalKey,
  });
}

function getCellMetrics(fs = state.fontSize) {
  if (fs === FONT_SIZE) {
    return { cellWidth: CELL_W, cellHeight: CELL_H, fontSize: FONT_SIZE };
  }
  const ratio = fs / FONT_SIZE;
  return {
    cellWidth: Math.max(6, Math.round(CELL_W * ratio)),
    cellHeight: Math.max(10, Math.round(CELL_H * ratio)),
    fontSize: fs,
  };
}

function syncMinWindowSize() {
  const native = getNative();
  if (!native) return;
  const m = getCellMetrics();
  const maxW = Math.max(420, (window.screen?.availWidth || 1920) - 40);
  const maxH = Math.max(460, (window.screen?.availHeight || 1080) - 60);
  if (state.screen === 'splash') {
    const wantW = Math.min(maxW, SPLASH_MIN_COLS * m.cellWidth);
    const wantH = Math.min(maxH, SPLASH_MIN_ROWS * m.cellHeight);
    return native.setMinWindowSize(wantW, wantH);
  } else {
    return native.setMinWindowSize(MIN_WINDOW_WIDTH, Math.min(maxH, 460));
  }
}

let fontSizeRaf = 0;
let pendingFontTarget = null;
let pendingFontOrigin = null;
let fontApplySeq = 0;
let fontScaleInFlight = false;
let fontScaleFallbackTimer = null;

function commitFontSize(prev, clamped) {
  const seq = ++fontApplySeq;
  if (fontScaleFallbackTimer) {
    clearTimeout(fontScaleFallbackTimer);
    fontScaleFallbackTimer = null;
  }
  state.fontSize = clamped;
  savePref(FONT_SIZE_PREF_KEY, String(clamped));

  const applyMetricsAndDraw = () => {
    const metrics = getCellMetrics(state.fontSize);
    setMermaidFontMetrics(metrics.fontSize, fontFamilyCss(activeFont()), metrics.cellWidth, metrics.cellHeight);
    syncConsoleIframes();
    const g = computeGridSize();
    state.cols = g.cols;
    state.rows = g.rows;
    if (state.narrowSidebarOpen && !isMobileClient() && !isNarrowWindow()) {
      state.narrowSidebarOpen = false;
    }
    captureAllChatResizeAnchorsForMetricsChange();
    frame.setMetricsAndGrid(metrics, state.cols, state.rows);
    draw();
  };

  const native = getNative();
  if (native && !state.maximized) {
    fontScaleInFlight = true;
    let rendered = false;
    const finish = () => {
      if (seq !== fontApplySeq) return;
      if (fontScaleFallbackTimer) {
        clearTimeout(fontScaleFallbackTimer);
        fontScaleFallbackTimer = null;
      }
      fontScaleInFlight = false;
      if (!rendered) {
        rendered = true;
        applyMetricsAndDraw();
      } else {
        reflowGridNow(false);
      }
      syncWindowMaximized();
      scheduleReflowBurst();
    };
    fontScaleFallbackTimer = setTimeout(() => {
      fontScaleFallbackTimer = null;
      if (seq !== fontApplySeq || rendered) return;
      fontScaleInFlight = false;
      rendered = true;
      applyMetricsAndDraw();
    }, 55);
    Promise.allSettled([
      Promise.resolve(syncMinWindowSize()),
      Promise.resolve(native.scaleWindow(prev, clamped)),
    ]).then(() => {
      requestAnimationFrame(finish);
    });
    return;
  }

  fontScaleInFlight = false;
  applyMetricsAndDraw();
  scheduleReflowBurst();
  if (native) {
    Promise.allSettled([
      Promise.resolve(syncMinWindowSize()),
      Promise.resolve(native.scaleWindow(prev, clamped)),
    ]).then(() => {
      if (seq !== fontApplySeq) return;
      reflowGridNow(false);
      syncWindowMaximized();
      scheduleReflowBurst();
    });
  }
}

function applyFontSize(nextSize) {
  const clamped = FONT_SIZES.includes(nextSize)
    ? nextSize
    : FONT_SIZES.reduce((best, s) => (Math.abs(s - nextSize) < Math.abs(best - nextSize) ? s : best), DEFAULT_FONT_SIZE);
  const currentEffective = pendingFontTarget !== null ? pendingFontTarget : state.fontSize;
  if (clamped === currentEffective) return;
  if (pendingFontOrigin === null) pendingFontOrigin = state.fontSize;
  pendingFontTarget = clamped;
  if (fontSizeRaf) return;
  fontSizeRaf = requestAnimationFrame(() => {
    fontSizeRaf = 0;
    const fromSize = pendingFontOrigin !== null ? pendingFontOrigin : state.fontSize;
    const toSize = pendingFontTarget;
    pendingFontOrigin = null;
    pendingFontTarget = null;
    if (toSize === null || toSize === fromSize) return;
    commitFontSize(fromSize, toSize);
  });
}

function stepFontSize(delta) {
  const curSize = pendingFontTarget !== null ? pendingFontTarget : state.fontSize;
  const idx = FONT_SIZES.indexOf(curSize);
  const curIdx = idx >= 0 ? idx : FONT_SIZES.indexOf(DEFAULT_FONT_SIZE);
  const nextIdx = Math.max(0, Math.min(FONT_SIZES.length - 1, curIdx + delta));
  applyFontSize(FONT_SIZES[nextIdx]);
}

function activeTheme() {
  return THEMES.find((t) => t.id === state.themeId) || THEMES[0];
}

function framePaletteFromCurrent() {
  return {
    background: PALETTE.background,
    foreground: PALETTE.foreground,
    muted: PALETTE.muted,
    dim: PALETTE.dim,
    line: PALETTE.line,
    light: PALETTE.light,
    negative: PALETTE.negative,
    green: PALETTE.green,
    amber: PALETTE.amber,
    surface: PALETTE.background,
    overlayBg: PALETTE.background,
    hoverBg: PALETTE.background,
    placeholder: PALETTE.placeholder,
    selectionBg: PALETTE.selectionBg,
    scrim: PALETTE.scrim,
    scheme: PALETTE.scheme,
  };
}

let frame = null;
const consoleFrames = new Map();
const localConsoleSessions = new Map();
const remoteConsoleSessions = new Map();

function closeLocalConsoleSession(sessionId) {
  if (!sessionId) return;
  localConsoleSessions.delete(sessionId);
  try {
    getNative()?.closeLocalConsole?.(sessionId);
  } catch {}
}

function closeRemoteConsoleSession(sessionId) {
  if (!sessionId) return;
  remoteConsoleSessions.delete(sessionId);
  try {
    fetch('/app/api/console/close', {
      method: 'POST',
      credentials: 'same-origin',
      keepalive: true,
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: sessionId }),
    }).catch(() => {});
  } catch {}
}

function closeAllLocalConsoles() {
  for (const sessionId of [...localConsoleSessions.keys()]) {
    closeLocalConsoleSession(sessionId);
  }
}

function closeAllRemoteConsoles() {
  for (const sessionId of [...remoteConsoleSessions.keys()]) {
    closeRemoteConsoleSession(sessionId);
  }
}

window.addEventListener('beforeunload', () => {
  closeAllLocalConsoles();
  closeAllRemoteConsoles();
});

function applyTheme(themeId, { persist = true, repaint = true } = {}) {
  const theme = THEMES.find((t) => t.id === themeId) || THEMES[0];
  state.themeId = theme.id;
  Object.assign(PALETTE, theme.palette);
  if (persist) savePref(THEME_PREF_KEY, theme.id);
  document.documentElement.style.setProperty('--app-bg', PALETTE.background);
  document.documentElement.style.setProperty('--app-fg', PALETTE.foreground);
  const barBg = PALETTE.background;
  const themeMeta = document.querySelector('meta[name="theme-color"]');
  if (themeMeta) themeMeta.setAttribute('content', barBg);
  try {
    window.AmadeusAndroid?.setThemeColors?.(barBg, PALETTE.scheme === 'light');
  } catch {}
  try {
    window.webkit?.messageHandlers?.amadeusIos?.postMessage({
      type: 'setThemeColors',
      bg: barBg,
      isLight: PALETTE.scheme === 'light',
    });
  } catch {}
  window.AmadeusKAS1?.setTheme?.(theme.kas1);
  if (frame) {
    frame.setPalette(framePaletteFromCurrent());
  }
  syncConsoleIframes();
  if (repaint) draw();
}

function stepTheme(delta) {
  const idx = THEMES.findIndex((t) => t.id === state.themeId);
  const cur = idx >= 0 ? idx : 0;
  const next = (cur + delta + THEMES.length) % THEMES.length;
  applyTheme(THEMES[next].id);
}

function activeFont() {
  return MONO_FONTS.find((f) => f.id === state.fontId) || MONO_FONTS[0];
}

function fontFamilyCss(font = activeFont()) {
  if (!font || font.id === 'pt-mono') return '"PT Mono", monospace';
  return `"${font.family}", "PT Mono", monospace`;
}

function applyFontFamily(fontId, { persist = true, repaint = true } = {}) {
  const font = MONO_FONTS.find((f) => f.id === fontId) || MONO_FONTS[0];
  state.fontId = font.id;
  if (persist) savePref(FONT_FAMILY_PREF_KEY, font.id);
  const css = fontFamilyCss(font);
  const fontMetrics = getCellMetrics(state.fontSize);
  setMermaidFontMetrics(fontMetrics.fontSize, css, fontMetrics.cellWidth, fontMetrics.cellHeight);
  if (frame) {
    frame.setFontFamily(css);
  }
  syncConsoleIframes();
  if (repaint) draw();
  if (document.fonts?.load) {
    document.fonts
      .load(`${state.fontSize}px "${font.family}"`)
      .then(() => {
        if (state.fontId === font.id && frame) frame.repaint();
      })
      .catch(() => {});
  }
}

function stepFontFamily(delta) {
  const idx = MONO_FONTS.findIndex((f) => f.id === state.fontId);
  const cur = idx >= 0 ? idx : 0;
  const next = (cur + delta + MONO_FONTS.length) % MONO_FONTS.length;
  applyFontFamily(MONO_FONTS[next].id);
}

function stepBoxGap(delta) {
  const cur = Math.max(0, Math.min(4, Math.round(Number(state.boxGap) || 0)));
  const next = Math.max(0, Math.min(4, cur + delta));
  if (next === cur) return;
  state.boxGap = next;
  savePref(BOX_STYLE_PREF_KEY, String(state.boxGap));
  if (frame) frame.setBoxGap(state.boxGap);
  draw();
}

function toggleBoxStyle() {
  state.boxGap = ((Number(state.boxGap) || 0) + 1) % 5;
  savePref(BOX_STYLE_PREF_KEY, String(state.boxGap));
  if (frame) frame.setBoxGap(state.boxGap);
  draw();
}

let reloadingApp = false;
async function reloadApp() {
  if (reloadingApp) return;
  reloadingApp = true;
  state.modal = null;
  showNotice('обновление Amadeus…', 6000);
  try {
    closeAllLocalConsoles();
  } catch {}
  try {
    stopAllMusic();
  } catch {}
  try {
    if (state.es) {
      state.es.close();
      state.es = null;
    }
  } catch {}
  // Safety valve: never lock the app if navigation is cancelled on mobile WebView
  setTimeout(() => {
    reloadingApp = false;
  }, 4000);
  // Desktop Wails uses an AssetServer proxy that benefits from a quick bounded pre-fetch;
  // Web & Android WebView already receive Cache-Control: no-store + versioned query params.
  if (getNative()) {
    const assets = ['/app/', '/app/app.js', '/app/styles.css', '/app/framemono/index.js'];
    await Promise.race([
      Promise.all(assets.map((u) => fetch(u, { cache: 'reload', credentials: 'include' }).catch(() => {}))),
      new Promise((r) => setTimeout(r, 1500)),
    ]);
  }
  const targetUrl = `${window.location.origin}/app/?r=${Date.now()}`;
  try {
    window.location.replace(targetUrl);
  } catch {
    try {
      window.location.href = targetUrl;
    } catch {
      window.location.reload();
    }
  }
}

function isNarrowWindow() {
  return !dockedSidebarWidth() || state.cols < 82 || window.innerWidth < 680;
}

function showFullscreenChatList() {
  state.sidebarDragging = false;
  state.narrowSidebarOpen = true;
  draw();
}

function dockedSidebarWidth(preferred = state.sidebarCols, cols = state.cols) {
  const pixels = window.visualViewport?.width || window.innerWidth;
  return layout.sidebarWidth(cols, pixels, getCellMetrics().cellWidth, preferred);
}

function setSidebarCollapsed(collapsed) {
  const next = Boolean(collapsed);
  state.narrowSidebarOpen = false;
  if (state.sidebarManuallyCollapsed === next) {
    draw();
    return;
  }
  state.sidebarManuallyCollapsed = next;
  savePref(SIDEBAR_COLLAPSED_KEY, next ? '1' : '0');
  draw();
}

function updateResizeHandlesVisibility() {
  const canResize = Boolean(getNative()) && state.platform === 'windows' && !state.maximized;
  document.body.classList.toggle('win-resizable', canResize);
}

function showNotice(msg, msOrOpts = 3600, maybeOpts = null) {
  const { text, ms, link, key, silent } = parseShowNoticeArgs(msg, msOrOpts, maybeOpts);
  state.notice = text;
  clearTimeout(state.noticeTimer);
  if (text) {
    const modalOpen = state.modal?.kind === 'notices';
    const { list, entry } = recordNotice(state.notices, text, { markRead: modalOpen, link, key, silent });
    if (entry) {
      state.notices = list;
      saveNoticeHistory(state.notices);
      if (modalOpen) {
        if (!(state.modal.freshIds instanceof Set)) state.modal.freshIds = new Set();
        state.modal.freshIds.add(entry.id);
      }
    }
    state.noticeTimer = setTimeout(() => {
      state.notice = '';
      draw();
    }, ms);
  }
  draw();
}

function openNoticesModal() {
  const { list, changed, unreadIds } = markAllNoticesRead(state.notices);
  if (changed) {
    state.notices = list;
    saveNoticeHistory(state.notices);
  }
  state.modal = { kind: 'notices', freshIds: unreadIds, expandedIds: new Set(), feedback: '', feedbackTimer: null };
  draw();
}

function removeNotice(id) {
  const { list, removed } = removeNoticeById(state.notices, id);
  if (!removed) return;
  state.notices = list;
  saveNoticeHistory(state.notices);
  draw();
}

function openNoticeLink(link) {
  return dispatchNoticeLink(link, {
    openWebLink,
    closeNoticesModal: () => { if (state.modal?.kind === 'notices') { if (state.modal.feedbackTimer) clearTimeout(state.modal.feedbackTimer); state.modal = null; draw(); } },
    openChatRef,
    openPluginsView,
    openPluginSettings: (id) => openPluginSettings(getUiCtx(), id),
    openSettingsModal,
    openClientsModal,
    ensureMcpModalPoller,
    openMcpModal,
    openLimitsModal,
    openHelpModal,
    openPromptTemplatesModal,
    openStorageView,
    openArtifactsView,
    openConsoleView,
    openSnapshotsView,
    openWebArtifacts,
    openViewerView,
    openAudioModal: () => { state.modal = { kind: 'footer-audio' }; draw(); },
    openRadioTrackModal,
  });
}

function clearNotices() {
  state.notices = [];
  saveNoticeHistory(state.notices);
  clearTimeout(state.noticeTimer);
  state.notice = '';
  draw();
}

function openClientsModal(opts = {}) {
  state.modal = { kind: 'clients', ...opts };
  draw();
  if (state.authed) { void clientsStore.refresh(); void checkWebRelease(true); void checkDesktopRelease(true); }
}
const approvalClient = getApprovalClient();
const approvalApi = (action, body = {}, signal) => api('/app/api/pc-approvals/' + action, {
  method: 'POST', signal, body: JSON.stringify({ ...body, client: approvalClient }),
});

const localPcApprovals = [];
let remotePcApprovals = [];
const questionForms = new Map();

function questionFormKey(sessionKey, qPayload) {
  return `${sessionKey || ''}:${qPayload?.id || ''}`;
}

function questionSignature(qPayload) {
  return JSON.stringify(
    (qPayload?.questions || []).map((q) => [q.question || '', q.multiSelect ? 1 : 0, q.options || []])
  );
}

function getQuestionForm(pane) {
  if (!pane || pane.rightView !== 'chat' || !pane.activeKey) return null;
  const qPayload = pane.pendingQuestion;
  if (!qPayload || !Array.isArray(qPayload.questions) || !qPayload.questions.length) return null;
  const key = questionFormKey(pane.activeKey, qPayload);
  const signature = questionSignature(qPayload);
  let form = questionForms.get(key);
  if (!form || form.signature !== signature) {
    form = {
      key,
      signature,
      sessionKey: pane.activeKey,
      id: qPayload.id || '',
      isElicitation: Boolean(qPayload.isElicitation),
      questions: qPayload.questions,
      answers: qPayload.questions.map((q) => (q.multiSelect ? [] : '')),
      others: qPayload.questions.map(() => ''),
      otherChecked: qPayload.questions.map(() => false),
      busy: false,
      collapsed: false,
    };
    questionForms.set(key, form);
  }
  return form;
}

function clearQuestionFormsForSession(sessionKey) {
  if (!sessionKey) return;
  const prefix = `${sessionKey}:`;
  for (const k of questionForms.keys()) {
    if (k.startsWith(prefix)) questionForms.delete(k);
  }
}

async function submitQuestionForm(form, pane) {
  if (!form || form.busy) return;
  const targetKey = pane?.activeKey || form.sessionKey || state.activeKey;
  if (!targetKey) return;
  const structuredAnswers = [];
  const fallbackLines = [];
  let answeredCount = 0;

  form.questions.forEach((q, qi) => {
    const picked = form.answers[qi];
    const otherOn = Boolean(form.otherChecked[qi]);
    const custom = otherOn ? (form.others[qi] || '').trim() : '';
    const optLabelFor = (val) => {
      const idx = Array.isArray(q.optionValues) ? q.optionValues.indexOf(String(val)) : -1;
      return idx >= 0 && q.options?.[idx] ? q.options[idx] : String(val);
    };

    if (q.multiSelect) {
      const arr = Array.isArray(picked) ? [...picked] : [];
      structuredAnswers.push({ selected: arr, otherChecked: otherOn, otherText: custom });
      const displayArr = arr.map(optLabelFor);
      if (custom) displayArr.push(custom);
      if (displayArr.length) {
        answeredCount++;
        fallbackLines.push(form.questions.length > 1 ? `${qi + 1}. ${q.question}: ${displayArr.join(', ')}` : displayArr.join(', '));
      }
    } else {
      const selStr = !otherOn && typeof picked === 'string' ? picked : '';
      structuredAnswers.push({ selected: selStr, otherChecked: otherOn, otherText: custom });
      const ansDisplay = custom || (selStr ? optLabelFor(selStr) : '');
      if (ansDisplay) {
        answeredCount++;
        fallbackLines.push(form.questions.length > 1 ? `${qi + 1}. ${q.question}: ${ansDisplay}` : ansDisplay);
      }
    }
  });

  if (!answeredCount) {
    showNotice('выбери хотя бы один вариант или введи свой ответ');
    return;
  }

  form.busy = true;
  draw();
  try {
    const res = await api('/app/api/sessions/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionKey: targetKey,
        questionId: form.id || '',
        answers: structuredAnswers,
        action: 'accept',
      }),
    });
    clearQuestionFormsForSession(targetKey);
    const stickPanes = [];
    for (const p of panes.values()) {
      if (p.activeKey !== targetKey) continue;
      p.pendingQuestion = null;
      if (res?.preMessage?.entryId && !p.messages.some((m) => m.entryId === res.preMessage.entryId)) {
        if (p.screen === 'main' && paneView(p)?.isNearBottom('scroll-messages')) stickPanes.push(p);
        p.messages.push(res.preMessage);
        stopStreamRevealLoop(p);
        p.streamingText = '';
        p.streamingTargetText = '';
        p.streamingShownLen = 0;
      }
      if (res?.message?.entryId && !p.messages.some((m) => m.entryId === res.message.entryId)) {
        if (p.screen === 'main' && paneView(p)?.isNearBottom('scroll-messages')) stickPanes.push(p);
        p.messages.push(res.message);
      }
    }
    const targetSess = state.sessions.find((s) => s.key === targetKey);
    if (targetSess) targetSess.pendingQuestion = null;
    draw();
    for (const p of stickPanes) paneView(p)?.scrollToBottom('scroll-messages');
    if (res?.mode === 'fallback' && fallbackLines.length) {
      await sendMessage(fallbackLines.join('\n'), { pane: pane || state });
    }
  } catch (err) {
    form.busy = false;
    draw();
    showNotice('ошибка отправки ответа: ' + err.message);
  }
}

async function declineQuestionForm(form, pane) {
  if (!form || form.busy) return;
  const targetKey = pane?.activeKey || form.sessionKey || state.activeKey;
  if (!targetKey) return;
  form.busy = true;
  draw();
  try {
    await api('/app/api/sessions/answer', {
      method: 'POST',
      body: JSON.stringify({
        sessionKey: targetKey,
        questionId: form.id || '',
        answers: [],
        action: 'cancel',
      }),
    });
    clearQuestionFormsForSession(targetKey);
    for (const p of panes.values()) {
      if (p.activeKey === targetKey) p.pendingQuestion = null;
    }
    const targetSess = state.sessions.find((s) => s.key === targetKey);
    if (targetSess) targetSess.pendingQuestion = null;
    draw();
  } catch (err) {
    form.busy = false;
    draw();
    showNotice('ошибка отмены вопроса: ' + err.message);
  }
}

function showPcApproval(prompt, remote) {
  if (!prompt?.id) return;
  if (!remote) {
    const existing = localPcApprovals.find((p) => p.id === prompt.id);
    if (existing) {
      Object.assign(existing, prompt, { remote: false });
    } else {
      localPcApprovals.push({ ...prompt, remote: false, collapsed: false, busy: false });
    }
  }
  state.screen = 'main';
  playSfx('approval');
  notifyPcApproval(prompt);
  draw();
}

let approvalSync = 0;
async function syncPcApprovals() {
  if (!state.authed) return;
  const seq = ++approvalSync;
  const { prompts } = await approvalApi('pending');
  if (seq !== approvalSync || !state.authed) return;
  const list = Array.isArray(prompts) ? prompts : [];
  const prevById = new Map(remotePcApprovals.map((p) => [p.id, p]));
  let newlyArrived = null;
  const next = list.map((p) => {
    const prev = prevById.get(p.id);
    if (!prev && !newlyArrived) newlyArrived = p;
    return {
      ...p,
      remote: true,
      collapsed: prev ? Boolean(prev.collapsed) : false,
      busy: prev ? Boolean(prev.busy) : false,
    };
  });
  const changed =
    next.length !== remotePcApprovals.length ||
    next.some((p, i) => remotePcApprovals[i]?.id !== p.id);
  remotePcApprovals = next;
  if (newlyArrived) {
    state.screen = 'main';
    playSfx('approval');
    notifyPcApproval(newlyArrived);
  }
  if (changed || newlyArrived) draw();
}

function removePcApprovalById(id, remote) {
  if (remote) {
    remotePcApprovals = remotePcApprovals.filter((p) => p.id !== id);
  } else {
    const idx = localPcApprovals.findIndex((p) => p.id === id);
    if (idx >= 0) localPcApprovals.splice(idx, 1);
  }
}

function hasSessionPcApproval(sessionKey) {
  if (!sessionKey) return false;
  return (
    localPcApprovals.some((p) => p.sessionKey === sessionKey) ||
    remotePcApprovals.some((p) => p.sessionKey === sessionKey)
  );
}

function getPaneApproval(pane) {
  const all = [];
  const seen = new Set();
  for (const p of [...localPcApprovals, ...remotePcApprovals]) {
    if (!p?.id || seen.has(p.id)) continue;
    seen.add(p.id);
    all.push(p);
  }
  if (!all.length) return null;
  if (pane.rightView === 'chat' && pane.activeKey) {
    const exact = all.find((p) => p.sessionKey && p.sessionKey === pane.activeKey);
    if (exact) return exact;
  }
  if (pane.paneId === layout.active) {
    const openChatKeys = new Set(
      [...panes.values()]
        .filter((p) => p.rightView === 'chat' && p.activeKey)
        .map((p) => p.activeKey)
    );
    const orphan = all.find((p) => !p.sessionKey || !openChatKeys.has(p.sessionKey));
    if (orphan) return orphan;
  }
  return null;
}

function resolvePaneSheet(pane, width, height, minTopY) {
  if (editingLayout) return null;
  const approval = getPaneApproval(pane);
  if (approval) {
    const isDifferentPane = pane.rightView !== 'chat' || !approval.sessionKey || pane.activeKey !== approval.sessionKey;
    const session = isDifferentPane && approval.sessionKey
      ? state.sessions.find((s) => s.key === approval.sessionKey)
      : null;
    return buildPaneSheet({
      kind: 'approval',
      width,
      height,
      minTopY,
      collapsed: Boolean(approval.collapsed),
      PALETTE,
      textWidth,
      fitText,
      wrapWords,
      prompt: approval,
      sessionTitle: session?.title || '',
      sessionRef: getSessionRefUri(session),
      onOpenSession: openChatRef,
      deviceDisplay: approval.kind === 'mcp' ? '' : pcDisplayName(approval, state.me?.devices, ''),
      onToggleCollapse: () => {
        approval.collapsed = !approval.collapsed;
        draw();
      },
      onDecision: (decision) => respondToPcApproval(approval, decision),
    });
  }
  const qForm = getQuestionForm(pane);
  if (qForm) {
    return buildPaneSheet({
      kind: 'question',
      width,
      height,
      minTopY,
      collapsed: Boolean(qForm.collapsed),
      PALETTE,
      textWidth,
      fitText,
      wrapWords,
      form: qForm,
      draw,
      onToggleCollapse: () => {
        qForm.collapsed = !qForm.collapsed;
        draw();
      },
      onSubmit: () => submitQuestionForm(qForm, pane),
      onDecline: () => declineQuestionForm(qForm, pane),
      onFocusInput: (id) => setTimeout(() => {
        const view = paneView(pane);
        if (view?.focus) view.focus(id);
        else frame.focus(id);
      }, 0),
    });
  }
  return null;
}

async function handleNativeApproval(req) {
  const mount = state.pcMount;
  const device = findWorkspaceDevice({ mode: 'pc', ...mount }, state.me?.devices || []);
  const deviceId = req.deviceId || mount?.deviceId || device?.deviceId;
  if (deviceId) {
    const native = getNative();
    const result = await deliverPcApproval(async (action, params) => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), action === 'route' ? 80000 : 3500);
      try {
        const body = { deviceId, requestId: req.id, ...params };
        if (action !== 'status') Object.assign(body, { root: req.root, command: req.command });
        return await approvalApi(action, body, controller.signal);
      } finally {
        clearTimeout(timeout);
      }
    }, native?.ensureAuth);
    if (!result.local) {
      if (result.decision === 'unavailable') showNotice('не удалось доставить подтверждение команды');
      if (result.decision === 'expired') showNotice('время подтверждения команды истекло');
      await native?.respondApproval(req.id, result.decision);
      return;
    }
    if (result.sessionKey) req = { ...req, sessionKey: result.sessionKey };
    if (result.onceOnly) req = { ...req, onceOnly: true };
  }
  showPcApproval({ ...req, deviceId, deviceLabel: mount?.deviceLabel }, false);
}

async function respondToPcApproval(m, decision) {
  const allowSession = !m.onceOnly && Boolean(m.sessionKey || !m.remote);
  if (m.busy || (decision === 'session' && !allowSession)) return;
  m.busy = true;
  draw();
  try {
    const targetSessionKey = m.sessionKey || activeSession()?.key;
    if (m.remote) {
      if (decision === 'session' && targetSessionKey) {
        await patchSession(targetSessionKey, { autoApprove: true });
      }
      await approvalApi('answer', { id: m.id, decision: decision === 'session' ? 'once' : decision });
    } else {
      const nativeDecision = decision === 'session' && targetSessionKey ? 'once' : decision;
      const accepted = await getNative()?.respondApproval(m.id, nativeDecision);
      if (accepted !== false && decision === 'session' && targetSessionKey) {
        const targetSess = state.sessions.find((s) => s.key === targetSessionKey);
        if (!targetSess?.autoApprove) patchSession(targetSessionKey, { autoApprove: true });
      }
    }
    removePcApprovalById(m.id, m.remote);
  } catch (err) {
    if (err.status === 404) removePcApprovalById(m.id, m.remote);
    showNotice('ошибка подтверждения: ' + err.message);
  } finally {
    m.busy = false;
    draw();
    syncPcApprovals().catch(() => {});
  }
}

function activeSession(pane = state) {
  return pane.sessions.find((s) => s.key === pane.activeKey) || null;
}

function isLegacySessionKey(key) {
  return Boolean(key && String(key).startsWith('legacy:'));
}

function isLegacyActive() {
  if (isLegacySessionKey(state.activeKey)) return true;
  return Boolean(activeSession()?.legacy);
}

async function copyTextToClipboard(text) {
  const val = String(text ?? '');
  if (!val) return false;
  try {
    if (navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(val);
      return true;
    }
  } catch {}
  let ta;
  try {
    ta = document.createElement('textarea');
    ta.value = val;
    ta.setAttribute('readonly', '');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    ta.setSelectionRange(0, val.length);
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    ta?.remove();
  }
}

async function copyClientLogs() {
  const desktop = Boolean(getNative());
  const client = desktop ? 'desktop' : mobileAppVersion ? 'mobile' : 'web';
  const version = displayClientVersion(desktop);
  const copied = await copyTextToClipboard(clientLogs.report(client, version));
  showNotice(copied ? 'логи скопированы' : 'не удалось скопировать логи');
}

function getSessionRefUri(session) {
  if (!session) return '';
  if (session.chatRef) return String(session.chatRef);
  if (session.legacyRef) return String(session.legacyRef);
  const k = String(session.key || '');
  if (!k) return '';
  if (k.startsWith('self:')) return 'amadeus://self/notes';
  if (isLegacySessionKey(k)) {
    return `amadeus://legacy/${k.replace(/^legacy:/, '')}`;
  }
  const shortId = k.split(':').pop() || k;
  return `amadeus://chat/${shortId}`;
}

function findChatRefSession(uri) {
  const parsed = parseChatRefUri(uri);
  if (parsed?.kind === 'self') {
    const sk = selfChatKey();
    return sk ? { key: sk, title: 'самочат' } : undefined;
  }
  const ref = (parsed ? parsed.chatRef : String(uri || '').trim()).toLowerCase();
  if (!ref) return undefined;
  return state.sessions.find(s => getSessionRefUri(s).toLowerCase() === ref);
}

function scrollPaneToHighlightedMessage(pane, targetRow, holdMs) {
  const scheduleClear = () => {
    if (pane.highlightTimer) clearTimeout(pane.highlightTimer);
    pane.highlightTimer = setTimeout(() => {
      pane.highlightMsg = null;
      pane.highlightTimer = null;
      draw();
    }, holdMs);
  };
  if (pane.scrollJump?.scrollToRow) {
    pane.scrollJump.scrollToRow(targetRow, { onDone: scheduleClear });
  } else {
    paneView(pane)?.scrollTo('scroll-messages', targetRow);
    scheduleClear();
  }
}

async function openChatRef(uri, label = '') {
  try {
    const parsed = parseChatRefUri(uri);
    const targetChatRef = parsed ? parsed.chatRef : String(uri || '').trim();
    const targetNum = parsed?.msgNum || null;
    const quoteText = parseQuoteLabel(label) || '';
    const holdMs = quoteText ? QUOTE_HIGHLIGHT_MS : 2600;
    let session = findChatRefSession(targetChatRef);
    if (!session) {
      await refreshSessions();
      session = findChatRefSession(targetChatRef);
    }
    if (!session) {
      showNotice('диалог не найден');
      return;
    }
    const pane = state;
    if (pane.activeKey === session.key && pane.rightView === 'chat') {
      if (!targetNum) return;
      const hit = Array.isArray(pane.messageRowMap)
        ? pane.messageRowMap.find((r) => r.num && r.num === targetNum)
        : null;
      if (hit) {
        if (pane.highlightTimer) {
          clearTimeout(pane.highlightTimer);
          pane.highlightTimer = null;
        }
        pane.highlightMsg = { num: targetNum, ...(quoteText ? { quote: quoteText } : {}) };
        draw();
        const freshHit = Array.isArray(pane.messageRowMap)
          ? pane.messageRowMap.find((r) => r.num && r.num === targetNum)
          : hit;
        const target = freshHit || hit;
        const focusRow = Number.isInteger(target?.quoteRow) && target.quoteRow >= 0 ? target.quoteRow : target.y;
        scrollPaneToHighlightedMessage(pane, Math.max(0, focusRow - 3), holdMs);
        return;
      }
    }
    await selectSession(
      session.key,
      targetNum ? { jumpTo: { num: targetNum, ...(quoteText ? { quote: quoteText } : {}) } } : {}
    );
  } catch (err) {
    showNotice('не удалось открыть диалог: ' + err.message);
  }
}

function copyMessageRefLink(session, msgNum) {
  const s = session || activeSession();
  const base = getSessionRefUri(s);
  const num = Math.floor(Number(msgNum) || 0);
  if (!base || num < 1) return;
  const ref = `${base}/${num}`;
  copyTextToClipboard(ref);
  showNotice(`ссылка скопирована: ${ref}`, { url: ref });
}

function copySessionRefLink(session) {
  const s = session || activeSession();
  const ref = getSessionRefUri(s);
  if (!ref) return;
  copyTextToClipboard(ref);
  const copyKey = `sess-ref:${s.key}`;
  state.copiedCodeKey = copyKey;
  showNotice(`ссылка скопирована: ${ref}`, { url: ref });
  draw();
  setTimeout(() => {
    if (state.copiedCodeKey === copyKey) {
      state.copiedCodeKey = null;
      draw();
    }
  }, 1600);
}

function copyPluginPrompt(text) {
  const val = String(text || '');
  if (!val) return;
  copyTextToClipboard(val);
  const copyKey = 'plugin-prompt';
  state.copiedCodeKey = copyKey;
  showNotice('промпт для плагинов скопирован');
  draw();
  setTimeout(() => {
    if (state.copiedCodeKey === copyKey) {
      state.copiedCodeKey = null;
      draw();
    }
  }, 1600);
}

async function copyMediaFile(file, { nodeId = '', copyKey = '', pane = null } = {}) {
  const url = String(file?.url || '').trim();
  if (!url) return false;
  const key = copyKey || `media:${url}`;
  if (state.copyingMediaKey === key) return false;
  const node = nodeId ? (pane ? paneView(pane)?.getNode(nodeId) : null) || frame.getNode(nodeId) : null;
  const mediaEl = node?.mediaEl || node?.el || null;
  state.copyingMediaKey = key;
  // Invoke clipboard.write synchronously inside the user gesture before redraw/await.
  const copyPromise = copyMediaToClipboard(file, { mediaEl });
  draw();
  try {
    const res = await copyPromise;
    if (res.ok) {
      state.copiedCodeKey = key;
      const msg =
        res.kind === 'video-frame'
          ? 'кадр видео скопирован'
          : res.kind === 'gif'
            ? 'gif скопирован'
            : res.kind === 'gif-frame'
              ? 'кадр gif скопирован'
              : 'изображение скопировано';
      showNotice(msg);
      setTimeout(() => {
        if (state.copiedCodeKey === key) {
          state.copiedCodeKey = null;
          draw();
        }
      }, 1600);
      return true;
    }
    const failMsg =
      res.reason === 'unsupported'
        ? 'буфер обмена недоступен'
        : res.kind === 'video-frame'
          ? 'не удалось скопировать кадр'
          : 'не удалось скопировать изображение';
    showNotice(failMsg);
    return false;
  } finally {
    if (state.copyingMediaKey === key) {
      state.copyingMediaKey = null;
    }
    draw();
  }
}

function defaultNodeId(preferred = '') {
  const pref = typeof preferred === 'string' ? preferred.trim() : '';
  const list = Array.isArray(state.nodes) ? state.nodes.filter(Boolean) : [];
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

function isSessionNodeUnavailable(session) {
  if (!session || session.legacy || isLegacySessionKey(session.key) || session.key === selfChatKey()) {
    return false;
  }
  const id = session.nodeId || 'nd1';
  if (Array.isArray(state.nodes)) {
    const node = state.nodes.find((n) => n && n.id === id);
    return !node || !node.online;
  }
  return Boolean(session.nodeUnavailable);
}

function isActiveNodeUnavailable(pane = state) {
  if (isSelfChatActive(pane) || isLegacySessionKey(pane.activeKey)) return false;
  return isSessionNodeUnavailable(activeSession(pane));
}

function sessionModels(session) {
  const id = session?.nodeId || defaultNodeId();
  return state.nodeModels?.[id] || (id === 'nd1' ? state.models : null) || state.models || [];
}

async function refreshNodes({ reloadModels = true } = {}) {
  if (!state.authed) return;
  const epoch = state.authEpoch;
  const { nodes } = await api('/app/api/nodes');
  if (epoch !== state.authEpoch || !state.authed || !Array.isArray(nodes)) return;
  const prevNodes = Array.isArray(state.nodes) ? state.nodes : [];
  const prevOnlineIds = new Set(prevNodes.filter((n) => n?.online).map((n) => n.id));
  state.nodes = nodes;
  if (!state.nodeModels || typeof state.nodeModels !== 'object') {
    state.nodeModels = {};
  }
  const cache = reloadModels ? (state.nodeModels = { ...state.nodeModels }) : state.nodeModels;
  const defId = defaultNodeId();
  if (cache[defId]?.length) {
    state.models = cache[defId];
  }
  draw();
  const toFetch = nodes.filter(
    (n) => n.online && (reloadModels || !prevOnlineIds.has(n.id) || !Array.isArray(cache[n.id]) || !cache[n.id].length)
  );
  await Promise.all(toFetch.map(async (node) => {
    try {
      const data = await api('/app/api/models?nodeId=' + encodeURIComponent(node.id));
      if (epoch !== state.authEpoch || state.nodeModels !== cache) return;
      cache[node.id] = data.models || [];
      const curDefId = defaultNodeId();
      if (node.id === curDefId || !state.models?.length) {
        state.models = cache[curDefId] || cache[node.id];
      }
      draw();
    } catch {}
  }));
}

function openNewDialogModal(opts = {}) {
  refreshNodes().catch(() => {});
  const projectId = opts.projectId !== undefined ? String(opts.projectId || '') : '';
  const proj = projectId ? (state.projects || []).find((p) => p.id === projectId) : null;
  const baseDefs = proj?.defaults || state.ungroupedDefaults || {};

  const rawModel =
    opts.model !== undefined ? String(opts.model || '') : String(baseDefs.model || '');
  const rawEngine =
    opts.engine ||
    baseDefs.engine ||
    (rawModel.startsWith('agy/') ? 'agy' : /^(?:claude|anthropic)\//.test(rawModel) ? 'claude' : 'codex');
  const canCodex = state.me?.codexEnabled !== false;
  const canAgy = Boolean(state.me?.agyEnabled);
  const canClaude = Boolean(state.me?.claudeEnabled);
  const allowedEngs = [...(canCodex ? ['codex'] : []), ...(canAgy ? ['agy'] : []), ...(canClaude ? ['claude'] : [])];
  const engine = rawEngine === 'auto' ? 'auto' : (allowedEngs.includes(rawEngine) ? rawEngine : (allowedEngs[0] || 'codex'));
  const rawNodePref = opts.nodeId || baseDefs.nodeId;

  state.modal = {
    kind: 'new-project',
    nodeId: rawNodePref === 'auto' ? 'auto' : defaultNodeId(rawNodePref),
    title: typeof opts.title === 'string' ? opts.title : '',
    projectId: proj ? proj.id : '',
    engine,
    model: rawModel,
    thinkingLevel:
      opts.thinkingLevel !== undefined
        ? String(opts.thinkingLevel || '')
        : String(baseDefs.thinkingLevel || ''),
    workspace: opts.workspace
      ? { ...opts.workspace }
      : baseDefs.workspace
        ? { ...baseDefs.workspace }
        : { mode: 'none' },
    mcps: cloneMcpList(opts.mcps !== undefined ? opts.mcps : baseDefs.mcps),
    mirrorTelegram:
      opts.mirrorTelegram !== undefined
        ? Boolean(opts.mirrorTelegram)
        : baseDefs.mirrorTelegram !== undefined
          ? Boolean(baseDefs.mirrorTelegram)
          : true,
    readIntroWords:
      opts.readIntroWords !== undefined
        ? Boolean(opts.readIntroWords)
        : baseDefs.readIntroWords !== false,
    readOnly: Boolean(
      opts.readOnly !== undefined ? opts.readOnly : baseDefs.readOnly
    ),
    autoApprove: Boolean(
      opts.autoApprove !== undefined ? opts.autoApprove : baseDefs.autoApprove
    ),
    parentKey: opts.parentKey || '',
    initialDraft: typeof opts.initialDraft === 'string' ? opts.initialDraft : '',
    busy: false,
  };
  draw();
  setTimeout(() => {
    frame.focus('np-input');
    const inEl = frame.getNode('np-input')?.el;
    if (inEl && typeof inEl.setSelectionRange === 'function') {
      const len = inEl.value.length;
      inEl.setSelectionRange(len, len);
    }
  }, 0);
}

function openAskNeighborModal(session, { asSubchat = false } = {}) {
  const s = session || activeSession();
  if (!s) return;
  const ref = getSessionRefUri(s);
  const isLeg = Boolean(s.legacy || isLegacySessionKey(s.key));
  const branchRoot = s.parentKey
    ? (state.sessions || []).find((x) => x.key === s.parentKey)
    : null;
  const effectiveProjectId = branchRoot ? branchRoot.projectId || '' : s.projectId || '';
  const proj = effectiveProjectId
    ? (state.projects || []).find((p) => p.id === effectiveProjectId)
    : null;
  const fallbackMirrorTg =
    proj?.defaults?.mirrorTelegram !== undefined
      ? Boolean(proj.defaults.mirrorTelegram)
      : state.ungroupedDefaults?.mirrorTelegram !== false;

  openNewDialogModal({
    title: `${s.title || 'диалог'} - вопрос`.slice(0, 72),
    projectId: effectiveProjectId,
    nodeId: defaultNodeId(s.nodeId),
    engine: s.source === 'agy' || s.engine === 'agy' ? 'agy' : s.source === 'claude' || s.engine === 'claude' ? 'claude' : 'codex',
    model: s.model || '',
    thinkingLevel: s.thinkingLevel || '',
    workspace: s.workspace ? { ...s.workspace } : { mode: 'none' },
    mcps: isLeg
      ? cloneMcpList(proj?.defaults?.mcps ?? state.ungroupedDefaults?.mcps)
      : cloneMcpList(s.mcps),
    mirrorTelegram: isLeg ? fallbackMirrorTg : Boolean(s.tgMirrorEnabled),
    readOnly: Boolean(!isLeg && s.readOnly),
    autoApprove: Boolean(!isLeg && s.autoApprove),
    parentKey: asSubchat ? s.key : '',
    initialDraft: ref ? `Прочти этот диалог: ${ref}\n` : '',
  });
}

function openTransferDialogModal(session = null) {
  const s = session || activeSession();
  if (!s || String(s.key || '').startsWith('self:')) return;
  flushActiveDraft();
  refreshNodes().catch(() => {});
  const isLeg = Boolean(s.legacy || isLegacySessionKey(s.key));
  const rawModel = isLeg ? '' : String(s.model || '');
  const rawEngine =
    s.source === 'agy' || s.engine === 'agy'
      ? 'agy'
      : s.source === 'claude' || s.engine === 'claude'
        ? 'claude'
        : rawModel.startsWith('agy/')
          ? 'agy'
          : /^(?:claude|anthropic)\//.test(rawModel)
            ? 'claude'
            : 'codex';
  const targetNodeId = defaultNodeId(s.nodeId);
  const targetNode = Array.isArray(state.nodes) ? state.nodes.find((n) => n && n.id === targetNodeId) : null;
  const allowedEngs = targetNode?.engines?.length
    ? targetNode.engines.filter((e) => e === 'codex' || e === 'agy' || e === 'claude')
    : [
        ...(state.me?.codexEnabled !== false ? ['codex'] : []),
        ...(state.me?.agyEnabled ? ['agy'] : []),
        ...(state.me?.claudeEnabled ? ['claude'] : []),
      ];
  const engine = allowedEngs.includes(rawEngine) ? rawEngine : (allowedEngs[0] || 'codex');

  state.modal = {
    kind: 'transfer-dialog',
    sourceKey: s.key,
    sourceTitle: s.title || 'диалог',
    nodeId: targetNodeId,
    engine,
    model: engine === rawEngine ? rawModel : '',
    thinkingLevel: isLeg ? '' : String(s.thinkingLevel || ''),
    busy: false,
  };
  draw();
}

async function performTransferDialog({ sourceKey, nodeId, engine, model, thinkingLevel } = {}) {
  const srcKey = String(sourceKey || '').trim();
  if (!srcKey) {
    if (state.modal?.kind === 'transfer-dialog') state.modal.busy = false;
    draw();
    return;
  }
  const isLeg = isLegacySessionKey(srcKey);
  const openPane = !isLeg
    ? [...panes.values()].find((p) => p.rightView === 'chat' && p.activeKey === srcKey)
    : null;
  if (openPane && openPane.pendingAttachments.some((a) => a.status === 'uploading')) {
    if (state.modal?.kind === 'transfer-dialog') state.modal.busy = false;
    draw();
    showNotice('дождись окончания загрузки файлов…');
    return;
  }
  const liveDraftText = !isLeg
    ? (openPane ? String(openPane.composerText ?? '') : String(state.draftsBySession[srcKey] ?? ''))
    : undefined;
  const liveReadyAtts = !isLeg
    ? (openPane
        ? normalizeDraftAttachments(openPane.pendingAttachments.filter((a) => a.status === 'ready'))
        : getDraftAttachmentsForSession(srcKey))
    : undefined;

  try {
    const res = await api('/app/api/sessions/transfer', {
      method: 'POST',
      body: JSON.stringify({
        sourceKey: srcKey,
        nodeId: nodeId === 'auto' ? 'auto' : defaultNodeId(nodeId),
        engine,
        ...(model ? { model } : {}),
        ...(thinkingLevel ? { thinkingLevel } : {}),
        ...(liveDraftText !== undefined ? { draftText: liveDraftText } : {}),
        ...(liveReadyAtts !== undefined ? { draftAttachments: serializeDraftAttachments(liveReadyAtts) } : {}),
        clientId: state.clientId,
      }),
    });
    if (state.modal?.kind === 'transfer-dialog') state.modal = null;

    if (res?.inPlace && res?.session?.key) {
      const targetKey = res.session.key;
      const idx = state.sessions.findIndex((x) => x.key === targetKey);
      if (idx >= 0) {
        state.sessions[idx] = {
          ...state.sessions[idx],
          ...res.session,
          nodeUnavailable: Boolean(res.session.nodeUnavailable),
        };
      }
      for (const p of panes.values()) {
        if (p.rightView === 'chat' && p.activeKey === targetKey) {
          if (res.session.thinkingLevel) p.thinking = res.session.thinkingLevel;
          if (res.cancelled && res.removedEntryId) {
            p.messages = p.messages.filter((m) => m.entryId !== res.removedEntryId);
          } else if (res.transferMessage?.entryId) {
            const existingIdx = p.messages.findIndex((m) => m.entryId === res.transferMessage.entryId);
            if (existingIdx >= 0) {
              p.messages[existingIdx] = res.transferMessage;
            } else {
              p.messages.push(res.transferMessage);
              paneView(p)?.scrollToBottom('scroll-messages');
            }
          }
        }
      }
      draw();
      await refreshSessions();
      if (state.rightView !== 'chat' || state.activeKey !== targetKey) {
        await selectSession(targetKey);
      }
      draw();
      setTimeout(() => {
        frame.focus('composer');
        const compEl = frame.getNode('composer')?.el;
        if (compEl && typeof compEl.setSelectionRange === 'function') {
          const len = compEl.value.length;
          compEl.setSelectionRange(len, len);
        }
      }, 0);
      showNotice(res.cancelled ? 'переезд отменён' : (res.transferMessage?.text || 'переезд выполнен'));
      return;
    }

    const newKey = res?.session?.key;
    const nextText = typeof res?.draftText === 'string' ? res.draftText : (liveDraftText || '');
    const nextAtts = Array.isArray(res?.draftAttachments)
      ? normalizeDraftAttachments(res.draftAttachments)
      : (liveReadyAtts || []);
    if (newKey && (nextText || nextAtts.length)) {
      rememberSavedDraft(newKey, nextText, nextAtts);
    }

    await refreshSessions();
    if (newKey) {
      await selectSession(newKey);
      if (nextAtts.length) {
        setSessionDraftAttachments(newKey, nextAtts, { syncServer: false, syncPanes: true });
      }
      if (nextText) {
        applyComposerTextForActive(nextText, { syncServer: false });
      }
      draw();
      setTimeout(() => {
        frame.focus('composer');
        const compEl = frame.getNode('composer')?.el;
        if (compEl && typeof compEl.setSelectionRange === 'function') {
          const len = compEl.value.length;
          compEl.setSelectionRange(len, len);
        }
      }, 0);
    }
    showNotice(res.transferMessage?.text || 'переезд выполнен');
  } catch (err) {
    if (state.modal?.kind === 'transfer-dialog') state.modal.busy = false;
    draw();
    showNotice('не удалось перенести диалог: ' + err.message);
  }
}

async function cancelTransferDialog(sessionKey, entryId = '') {
  const key = String(sessionKey || '').trim();
  if (!key || state.cancellingTransferKey === key) return;
  state.cancellingTransferKey = key;
  draw();
  try {
    const res = await api('/app/api/sessions/transfer/cancel', {
      method: 'POST',
      body: JSON.stringify({ sessionKey: key }),
    });
    const removedId = res?.removedEntryId || entryId;
    if (res?.session?.key) {
      const idx = state.sessions.findIndex((x) => x.key === res.session.key);
      if (idx >= 0) {
        state.sessions[idx] = {
          ...state.sessions[idx],
          ...res.session,
          nodeUnavailable: Boolean(res.session.nodeUnavailable),
        };
      }
    }
    for (const p of panes.values()) {
      if (p.rightView === 'chat' && p.activeKey === key) {
        if (res?.session?.thinkingLevel) p.thinking = res.session.thinkingLevel;
        if (removedId) {
          p.messages = p.messages.filter((m) => m.entryId !== removedId);
        }
      }
    }
    state.cancellingTransferKey = '';
    draw();
    await refreshSessions();
    draw();
    showNotice('переезд отменён');
  } catch (err) {
    state.cancellingTransferKey = '';
    draw();
    showNotice('не удалось отменить переезд: ' + err.message);
  }
}

function ensureVideoThumbsForAttachments(list) {
  if (!Array.isArray(list)) return;
  for (const att of list) {
    if (!att || att.kind !== 'video' || att.thumbUrl || att._thumbRequested) continue;
    const src = att.previewUrl || att.url || '';
    if (!src) continue;
    att._thumbRequested = true;
    generateVideoThumbnail(src).then((thumb) => {
      if (!thumb) return;
      att.thumbUrl = thumb;
      draw();
    });
  }
}

function getDraftAttachmentsForSession(sessionKey) {
  if (!sessionKey) return [];
  const list = state.draftAttachmentsBySession[sessionKey];
  return Array.isArray(list) ? list : [];
}

function rememberSavedDraft(sessionKey, text, attachments) {
  if (!sessionKey) return;
  const cleanText = String(text ?? '');
  const cleanAtts = normalizeDraftAttachments(attachments);
  state.draftsBySession[sessionKey] = cleanText;
  state.draftAttachmentsBySession[sessionKey] = cleanAtts;
  state.lastSavedDraftBySession[sessionKey] = cleanText;
  state.lastSavedDraftSigBySession[sessionKey] = draftStateSignature(cleanText, cleanAtts);
}

function clearSessionDraftLocal(sessionKey) {
  if (!sessionKey) return;
  if (state.draftSaveTimers[sessionKey]) {
    clearTimeout(state.draftSaveTimers[sessionKey]);
    delete state.draftSaveTimers[sessionKey];
  }
  delete state.draftDirtyBySession[sessionKey];
  rememberSavedDraft(sessionKey, '', []);
}

function syncPanesForSessionDraft(sessionKey, { syncText = false, syncAttachments = true } = {}) {
  if (!sessionKey || isLegacySessionKey(sessionKey)) return false;
  let changed = false;
  const txt = String(state.draftsBySession[sessionKey] ?? '');
  const readyAtts = getDraftAttachmentsForSession(sessionKey);
  for (const pane of panes.values()) {
    if (pane.activeKey !== sessionKey) continue;
    if (syncText && pane.composerText !== txt) {
      pane.composerText = txt;
      pane.composerClearFlag = true;
      changed = true;
    }
    if (syncAttachments) {
      const prevSig = draftStateSignature('', pane.pendingAttachments);
      const nextPending = mergePendingAttachmentsWithDraft(pane.pendingAttachments, readyAtts);
      const nextSig = draftStateSignature('', nextPending);
      if (prevSig !== nextSig || nextPending.length !== pane.pendingAttachments.length) {
        changed = true;
      }
      pane.pendingAttachments = nextPending;
      ensureVideoThumbsForAttachments(pane.pendingAttachments);
    }
  }
  return changed;
}

function setSessionDraftAttachments(sessionKey, rawAttachments, { syncServer = false, immediate = true, syncPanes = true } = {}) {
  if (!sessionKey || isLegacySessionKey(sessionKey)) return;
  const nextAtts = normalizeDraftAttachments(rawAttachments);
  state.draftAttachmentsBySession[sessionKey] = nextAtts;
  if (syncPanes) syncPanesForSessionDraft(sessionKey, { syncText: false, syncAttachments: true });
  if (syncServer) {
    state.draftDirtyBySession[sessionKey] = Date.now();
    if (immediate) persistDraftToServer(sessionKey, state.draftsBySession[sessionKey] ?? '', { attachments: nextAtts });
    else scheduleDraftSave(sessionKey, state.draftsBySession[sessionKey] ?? '');
  }
}

function persistDraftToServer(sessionKey, rawText = undefined, { keepalive = false, attachments = undefined } = {}) {
  if (!sessionKey || isLegacySessionKey(sessionKey) || !state.authed) return;
  if (state.draftSaveTimers[sessionKey]) {
    clearTimeout(state.draftSaveTimers[sessionKey]);
    delete state.draftSaveTimers[sessionKey];
  }
  const text = String(rawText ?? '');
  state.draftsBySession[sessionKey] = text;
  const atts = attachments === undefined ? getDraftAttachmentsForSession(sessionKey) : normalizeDraftAttachments(attachments);
  state.draftAttachmentsBySession[sessionKey] = atts;
  const sig = draftStateSignature(text, atts);
  if (state.lastSavedDraftSigBySession[sessionKey] === sig) {
    delete state.draftDirtyBySession[sessionKey];
    return;
  }
  state.lastSavedDraftBySession[sessionKey] = text;
  state.lastSavedDraftSigBySession[sessionKey] = sig;
  fetch('/app/api/sessions/draft', {
    method: 'POST',
    credentials: 'include',
    keepalive: Boolean(keepalive),
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      sessionKey,
      draftText: text,
      draftAttachments: serializeDraftAttachments(atts),
      clientId: state.clientId,
    }),
  })
    .then((res) => {
      if (!res.ok) throw new Error('draft_save_failed');
      if (draftStateSignature(state.draftsBySession[sessionKey] ?? '', getDraftAttachmentsForSession(sessionKey)) === sig) {
        delete state.draftDirtyBySession[sessionKey];
      }
    })
    .catch(() => {
      delete state.lastSavedDraftBySession[sessionKey];
      delete state.lastSavedDraftSigBySession[sessionKey];
    });
}

function scheduleDraftSave(sessionKey, rawText, delayMs = 350) {
  if (!sessionKey || isLegacySessionKey(sessionKey)) return;
  const text = String(rawText ?? '');
  state.draftsBySession[sessionKey] = text;
  state.draftDirtyBySession[sessionKey] = Date.now();
  if (state.draftSaveTimers[sessionKey]) {
    clearTimeout(state.draftSaveTimers[sessionKey]);
    delete state.draftSaveTimers[sessionKey];
  }
  if (delayMs <= 0) {
    persistDraftToServer(sessionKey, text);
    return;
  }
  state.draftSaveTimers[sessionKey] = setTimeout(() => {
    delete state.draftSaveTimers[sessionKey];
    persistDraftToServer(sessionKey, state.draftsBySession[sessionKey] ?? text);
  }, delayMs);
}

function flushActiveDraft({ keepalive = false } = {}) {
  if (state.activeKey && !isLegacySessionKey(state.activeKey)) {
    state.draftsBySession[state.activeKey] = state.composerText;
    for (const pane of panes.values()) {
      if (!pane.activeKey || isLegacySessionKey(pane.activeKey)) continue;
      const readyAtts = normalizeDraftAttachments(pane.pendingAttachments.filter((a) => a.status === 'ready'));
      state.draftsBySession[pane.activeKey] = pane.composerText;
      state.draftAttachmentsBySession[pane.activeKey] = readyAtts;
      persistDraftToServer(pane.activeKey, pane.composerText, { keepalive, attachments: readyAtts });
    }
  }
  for (const k of Object.keys(state.draftSaveTimers)) {
    persistDraftToServer(k, state.draftsBySession[k] ?? '', { keepalive });
  }
}

function applyComposerTextForActive(nextText, { syncServer = false, immediate = false } = {}) {
  const val = isLegacyActive() ? '' : String(nextText ?? '');
  state.composerText = val;
  state.composerClearFlag = true;
  if (state.activeKey && !isLegacyActive()) {
    state.draftsBySession[state.activeKey] = val;
    if (syncServer) {
      if (immediate) persistDraftToServer(state.activeKey, val);
      else scheduleDraftSave(state.activeKey, val);
    }
  }
}

function activeThinkingOptions(session = activeSession()) {
  const mid = session ? sessionModelId(session, state) : '';
  const model = sessionModels(session).find(m => m.id === mid || m.shortId === mid || (mid.includes('/') && m.shortId === mid.split('/').pop()));
  if (model) return model.thinkingOptions || [];
  if (session?.thinkingOptions?.length) return session.thinkingOptions;
  return ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'];
}

function effectiveThinking(level, session = activeSession()) {
  return selectedEffort(activeThinkingOptions(session), level);
}

function computeGridSize() {
  const m = getCellMetrics();
  const surfaceEl = document.getElementById('surface');
  const rect = surfaceEl?.getBoundingClientRect?.();
  const vv = window.visualViewport;
  const rawW = vv && vv.width > 0 ? vv.width : rect && rect.width > 0 ? rect.width : window.innerWidth;
  const rawH = vv && vv.height > 0 ? vv.height : rect && rect.height > 0 ? rect.height : window.innerHeight;
  const vw = Math.max(200, Math.floor(rawW || window.innerWidth || 800));
  const vh = Math.max(200, Math.floor(rawH || window.innerHeight || 600));
  const fitCols = Math.max(24, Math.floor(vw / m.cellWidth));
  const fitRows = Math.max(10, Math.floor(vh / m.cellHeight));
  const isDesktopSplash =
    Boolean(getNative()) &&
    state.screen === 'splash' &&
    state.fontSize <= DEFAULT_FONT_SIZE &&
    vw >= SPLASH_MIN_COLS * m.cellWidth &&
    vh >= SPLASH_MIN_ROWS * m.cellHeight;
  const cols = isDesktopSplash ? Math.max(SPLASH_MIN_COLS, fitCols) : fitCols;
  const rows = isDesktopSplash ? Math.max(SPLASH_MIN_ROWS, fitRows) : fitRows;
  return { cols, rows };
}

function reflowGridNow(forceDraw = false) {
  if (fontScaleInFlight && !forceDraw) return false;
  const next = computeGridSize();
  const sidebarChanged = state.screen === 'main' && !state.sidebarManuallyCollapsed &&
    (!dockedSidebarWidth(state.sidebarCols, next.cols)) !== state.sidebarCollapsed;
  if (
    sidebarChanged || next.cols !== state.cols ||
    next.rows !== state.rows ||
    (frame && (frame.columns !== next.cols || frame.rows !== next.rows))
  ) {
    state.cols = next.cols;
    state.rows = next.rows;
    if (state.narrowSidebarOpen && !isMobileClient() && !isNarrowWindow()) {
      state.narrowSidebarOpen = false;
    }
    frame.resizeGrid(state.cols, state.rows, true);
    draw();
    return true;
  }
  if (forceDraw) draw();
  return false;
}

let reflowBurstTimers = [];
function scheduleReflowBurst() {
  for (const t of reflowBurstTimers) clearTimeout(t);
  reflowBurstTimers = [];
  for (const delay of [0, 50, 140, 300, 550]) {
    reflowBurstTimers.push(
      setTimeout(() => {
        reflowGridNow(false);
        syncWindowMaximized();
      }, delay)
    );
  }
}

const initialSize = computeGridSize();
state.cols = initialSize.cols;
state.rows = initialSize.rows;

applyTheme(state.themeId, { persist: false, repaint: false });

const initialMetrics = getCellMetrics();
setMermaidFontMetrics(initialMetrics.fontSize, fontFamilyCss(activeFont()), initialMetrics.cellWidth, initialMetrics.cellHeight);
frame = new FrameMono({
  columns: state.cols,
  rows: state.rows,
  cellWidth: initialMetrics.cellWidth,
  cellHeight: initialMetrics.cellHeight,
  fontSize: initialMetrics.fontSize,
  fontFamily: fontFamilyCss(activeFont()),
  boxGap: state.boxGap,
  palette: framePaletteFromCurrent(),
  label: 'Amadeus',
  perfId: 'root',
  isBeforeCellsActive: () => state.screen === 'splash' && Boolean(window.AmadeusKAS1),
  onBeforeCells: (ctx, fm) => {
    if (state.screen === 'splash' && window.AmadeusKAS1) {
      const { logoX, compact, animTop, animBottom } = state.splashLayout;
      window.AmadeusKAS1.drawSplash(ctx, fm, performance.now(), {
        topRow: 1,
        bottomRow: fm.rows - 1,
        ...(compact ? { videoTopRow: animTop ?? 4, videoBottomRow: animBottom ?? fm.rows - 6 } : {}),
        clipLeftCol: compact ? 0 : logoX + 63,
        minDrawCols: compact ? 10 : Math.round(LOGO_CORE_WIDTH * 0.8),
        minDrawRows: compact ? 8 : 12,
        mirror: true,
      });
    }
  },
}).mount(document.querySelector('#surface'));

const branchDrag = installBranchDrag(frame, {
  mobile: isMobileClient(),
  sessions: () => state.sessions,
  redraw: draw,
  commit: setSessionParent,
});

async function setSessionParent(sessionKey, parentKey) {
  try {
    await api('/app/api/sessions/branch', {
      method: 'POST', body: JSON.stringify({ sessionKey, parentKey }),
    });
    await refreshSessions();
  } catch (err) {
    showNotice('ошибка перемещения: ' + err.message);
  }
}

const paneDrag = installPaneDrag(frame, {
  workspace: () => state.screen === 'main' && !state.modal && !visiblePairing() ? paneGeometry : null,
  moves: id => layout.moves(id),
  commit: (id, destination) => {
    const moved = layout.movePane(id, destination);
    if (moved) savePaneLayout();
    return moved;
  },
  redraw: draw,
  onHeaderContextMenu: (id) => {
    if (editingLayout) return false;
    const pane = panes.get(id);
    if (!pane || pane.rightView !== 'chat' || isSelfChatActive(pane)) return false;
    const session = activeSession(pane);
    if (!session) return false;
    openChatSettings(session);
    return true;
  },
  canHeaderMiddleClick: (id) => layout.ids.length > 1 && panes.has(id),
  onHeaderMiddleClick: (id) => {
    if (layout.ids.length <= 1 || !panes.has(id)) return false;
    frame.closeMenus();
    closePane(id);
    return true;
  },
});

function displayClientVersion(desktop) {
  const clientVer = (desktop ? state.desktopVersion : mobileAppVersion) || latestDesktopVersion(state);
  return formatClientVersion(clientVer, WEB_VERSION);
}
const mobileAppVersion = /\bAmadeus(?:Android|IOS)\/([\w.+-]+)/i.exec(navigator.userAgent)?.[1];

// Custom 1:1 ASCII OS Window Titlebar on Row 0 (Windows vs macOS vs Web)
function buildTitlebarItems() {
  const cols = state.cols;
  const isSplash = state.screen === 'splash';
  const native = getNative();
  const isDesktop = Boolean(native);
  const isMac = isDesktop && state.platform === 'darwin';
  const desktopOutdated = isDesktopOutdated(state, isDesktop);
  const webOutdated = isWebUiOutdated(state, WEB_VERSION);
  const hasOfficialUpdate = desktopOutdated || webOutdated;
  const hasAnyClientUpd = hasOfficialUpdate || Boolean(clientsStore?.hasAnyClientUpdate?.());
  const showBrand = !isSplash || hasOfficialUpdate;
  const updateFullText = '[↑ обновить]';
  const updateShortText = '[↑]';
  const version = displayClientVersion(isDesktop);
  const defaultBadgeText = hasOfficialUpdate ? updateFullText : (version ? '[v' + version + ']' : '');
  const brandPrefix = 'Amadeus · ';
  const brand = defaultBadgeText ? brandPrefix + defaultBadgeText : 'Amadeus';
  const brandW = textWidth(brand);
  const panesLabel = editingLayout ? 'отмена' : 'добавить окно';
  const controlsWidth = isMac ? 20 : isDesktop ? 19 : 5;
  const labelSpace = cols - brandW - controlsWidth;
  const panesText = '[' + fitText(panesLabel, Math.max(1, labelSpace), true) + ']';
  const panesW = textWidth(panesText);
  let panesX = brandW + 2;
  if (isMac) panesX = 15;
  else if (isDesktop) panesX = cols - 15 - panesW;
  else if (isMobileClient()) panesX = cols - panesW - 1;
  const brandX = isMac ? (isSplash ? 13 : panesX + panesW + 2) : 1;
  const brandEnd = isMac ? cols : isSplash ? (isDesktop ? cols - 12 : cols) : panesX;
  const brandSpace = brandEnd - brandX - 1;
  const versionBtnText = hasOfficialUpdate
    ? (brandSpace >= textWidth(updateFullText) ? updateFullText : updateShortText)
    : defaultBadgeText;
  let brandText = '';
  let versionX = brandX;
  let showVersionBtn = false;
  if (showBrand && versionBtnText && brandSpace >= textWidth(versionBtnText)) {
    const prefixRoom = brandSpace - textWidth(versionBtnText);
    if (prefixRoom >= textWidth(brandPrefix)) {
      brandText = brandPrefix;
      versionX = brandX + textWidth(brandText);
    } else if (prefixRoom >= 4) {
      brandText = fitText('Amadeus', prefixRoom - 1, true) + ' ';
      versionX = brandX + textWidth(brandText);
    }
    showVersionBtn = true;
  } else if (showBrand && brandSpace > 0) {
    brandText = fitText('Amadeus', brandSpace, true);
  }
  const brandVisualEnd = showVersionBtn ? versionX + textWidth(versionBtnText) : brandX + textWidth(brandText);
  const titleEnd = brandVisualEnd + (brandVisualEnd > brandX ? 1 : 0);
  const items = [];

  items.push({
    id: 'tb-bg',
    type: 'text',
    x: 0,
    y: 0,
    width: cols,
    text: ' '.repeat(cols),
    bg: PALETTE.background,
  });

  const onToggleMax = async () => {
    if (!native) return;
    state.maximized = Boolean(await native.toggleMaximize());
    updateResizeHandlesVisibility();
    reflowGridNow(true);
    scheduleReflowBurst();
  };

  if (isMac) {
    items.push(
      { id: 'win-close', type: 'button', x: 1, y: 0, text: '[×]', intent: 'danger', bg: PALETTE.background, label: 'закрыть окно', onActivate: () => native.close() },
      { id: 'win-min', type: 'button', x: 5, y: 0, text: '[_]', bg: PALETTE.background, label: 'свернуть окно', onActivate: () => native.minimize() },
      { id: 'win-max', type: 'button', x: 9, y: 0, text: state.maximized ? '[−]' : '[+]', bg: PALETTE.background, label: 'развернуть окно', onActivate: onToggleMax }
    );
    const dragStart = showBrand ? titleEnd : 13;
    if (cols - dragStart > 2) {
      items.push({ id: 'win-drag', type: 'drag', x: dragStart, y: 0, width: cols - dragStart, height: 1, onDoubleClick: onToggleMax });
    }
  } else if (isDesktop) {
    const dragStart = showBrand ? titleEnd : 0;
    const controlsStart = isSplash ? cols - 12 : panesX;
    if (controlsStart > dragStart) {
      items.push({ id: 'win-drag', type: 'drag', x: dragStart, y: 0, width: controlsStart - dragStart, height: 1, onDoubleClick: onToggleMax });
    }
    items.push(
      { id: 'win-min', type: 'button', x: cols - 12, y: 0, text: '[−]', bg: PALETTE.background, label: 'свернуть окно', onActivate: () => native.minimize() },
      { id: 'win-max', type: 'button', x: cols - 8, y: 0, text: state.maximized ? '[❐]' : '[□]', bg: PALETTE.background, label: 'развернуть окно', onActivate: onToggleMax },
      { id: 'win-close', type: 'button', x: cols - 4, y: 0, text: '[×]', intent: 'danger', bg: PALETTE.background, label: 'закрыть окно', onActivate: () => native.close() }
    );
  }

  if (showBrand && brandText) items.push({ id: 'tb-brand', type: 'text', x: brandX, y: 0,
    width: textWidth(brandText), text: brandText, color: PALETTE.muted, bg: PALETTE.background });
  if (showVersionBtn) items.push({ id: 'tb-version', type: 'button', x: versionX, y: 0,
    text: versionBtnText, label: hasOfficialUpdate ? 'обновить Amadeus' : 'клиенты и обновления Amadeus', bg: PALETTE.background,
    ...(hasAnyClientUpd ? { intent: 'success' } : {}),
    onActivate: () => openClientsModal(desktopOutdated ? { focusOfficial: true, showDownloads: true } : {}) });
  if (isDesktop && !isSplash) items.push({ id: 'tb-panes-separator', type: 'text', x: isMac ? panesX - 2 : panesX + panesW + 1, y: 0,
    text: '·', color: PALETTE.muted, bg: PALETTE.background });
  if (!isSplash) items.push({ id: 'tb-panes', type: 'button', x: panesX, y: 0,
    text: panesText, label: panesLabel, disabled: !editingLayout && !layout.choices().length,
    bg: PALETTE.background, onActivate: togglePaneEditor });
  return withButtonSurface('header', items);
}

// --- Screen 1: Demoscene Splash Screen ---
function buildSplashItems() {
  const cols = state.cols;
  const rows = state.rows;
  const items = [...buildTitlebarItems()];

  const hasDesktopServer = Boolean(getNative()?.setCoreOrigin);
  const enterTxt = state.authChecking && state.pendingEnter ? '[вход…]' : '[войти]';
  const serverTxt = '[сервер]';
  const midiTxt = state.midiWanted
    ? state.midiPlaying
      ? '[♪ музыка:вкл]'
      : '[♪ музыка:вкл…]'
    : '[♪ музыка:выкл]';
  const logoutTxt = '[разлогиниться]';
  const builtNick = state.me?.username || state.me?.owner || '';

  // Compact mobile splash: title centered on top, unobstructed Kurisu animation in center, bare buttons below (no modal box!)
  if (cols < 72 || rows < 30) {
    const centerX = (txt) => Math.max(1, Math.floor((cols - textWidth(txt)) / 2));
    const titleStr = 'A M A D E U S';
    const showSub = Boolean(builtNick) && rows >= 22;
    const subStr = showSub ? fitText(`built for ${builtNick}`, Math.max(10, cols - 4), true) : '';
    const titleY = 2;
    const animTop = showSub ? 5 : 4;

    const enterBtn = {
      id: 'splash-enter',
      text: enterTxt,
      disabled: Boolean(state.authChecking && state.pendingEnter),
      onActivate: () => enterWorkspace(),
    };
    const serverBtn = hasDesktopServer
      ? {
          id: 'splash-server',
          text: serverTxt,
          label: 'выбрать сервер core',
          onActivate: () => openServerModal(),
        }
      : null;
    const midiBtn = {
      id: 'splash-midi',
      text: midiTxt,
      onActivate: () => toggleMidi(),
    };
    const logoutBtn = state.authed
      ? {
          id: 'splash-logout',
          text: logoutTxt,
          intent: 'danger',
          onActivate: () => logoutApp(),
        }
      : null;

    const maxBtnW = Math.max(10, cols - 4);
    const col1W = hasDesktopServer ? Math.max(textWidth(enterTxt), textWidth(serverTxt)) : textWidth(enterTxt);
    const useAlignedGrid =
      Boolean(serverBtn && logoutBtn) &&
      col1W + 2 + Math.max(textWidth(midiTxt), textWidth(logoutTxt)) <= maxBtnW;

    const visualRows = [];
    if (useAlignedGrid) {
      visualRows.push([serverBtn, midiBtn], [enterBtn, logoutBtn]);
    } else {
      const pushCompactRow = (rowBtns) => {
        const list = rowBtns.filter(Boolean);
        if (!list.length) return;
        const rowW = list.reduce((s, b) => s + textWidth(b.text), 0) + Math.max(0, list.length - 1) * 2;
        if (rowW <= maxBtnW) {
          visualRows.push(list);
        } else {
          for (const b of list) visualRows.push([b]);
        }
      };
      pushCompactRow([serverBtn, midiBtn]);
      pushCompactRow([enterBtn, logoutBtn]);
    }

    const btnBlockH = Math.max(1, visualRows.length * 2 - 1);
    const btnStartY = Math.max(animTop + 8, rows - btnBlockH - 2);
    const animBottom = Math.max(animTop + 6, btnStartY - 1);

    state.splashLayout = { logoX: 0, logoY: 0, compact: true, animTop, animBottom };

    items.push({
      id: 'sp-m-title',
      type: 'text',
      x: centerX(titleStr),
      y: titleY,
      width: textWidth(titleStr),
      text: titleStr,
      color: PALETTE.light,
      bg: PALETTE.background,
    });
    if (showSub) {
      items.push({
        id: 'sp-m-sub',
        type: 'text',
        x: centerX(subStr),
        y: titleY + 1,
        width: textWidth(subStr),
        text: subStr,
        color: PALETTE.muted,
        bg: PALETTE.background,
      });
    }

    if (useAlignedGrid) {
      const gridW = col1W + 2 + Math.max(textWidth(midiTxt), textWidth(logoutTxt));
      const leftX = Math.max(1, Math.floor((cols - gridW) / 2));
      const rightX = leftX + col1W + 2;
      const placed = [
        [serverBtn, leftX, btnStartY],
        [midiBtn, rightX, btnStartY],
        [enterBtn, leftX, btnStartY + 2],
        [logoutBtn, rightX, btnStartY + 2],
      ];
      for (const [b, bx, by] of placed) {
        items.push({
          id: b.id,
          type: 'button',
          x: bx,
          y: by,
          text: b.text,
          ...(b.label ? { label: b.label } : {}),
          ...(b.disabled ? { disabled: true } : {}),
          ...(b.intent ? { intent: b.intent } : {}),
          bg: PALETTE.background,
          onActivate: b.onActivate,
        });
      }
    } else {
      for (let rIdx = 0; rIdx < visualRows.length; rIdx++) {
        const rBtns = visualRows[rIdx];
        const rowY = btnStartY + rIdx * 2;
        const rowW = rBtns.reduce((s, b) => s + textWidth(b.text), 0) + Math.max(0, rBtns.length - 1) * 2;
        let curX = Math.max(1, Math.floor((cols - rowW) / 2));
        for (const b of rBtns) {
          items.push({
            id: b.id,
            type: 'button',
            x: curX,
            y: rowY,
            text: b.text,
            ...(b.label ? { label: b.label } : {}),
            ...(b.disabled ? { disabled: true } : {}),
            ...(b.intent ? { intent: b.intent } : {}),
            bg: PALETTE.background,
            onActivate: b.onActivate,
          });
          curX += textWidth(b.text) + 2;
        }
      }
    }

    if (state.notice) {
      items.push({
        id: 'splash-notice',
        type: 'text',
        x: 2,
        y: rows - 1,
        width: Math.max(8, cols - 4),
        text: `✦ ${state.notice}`,
        color: PALETTE.amber,
        bg: PALETTE.background,
      });
    }
    const modal = buildModalOverlay();
    if (modal) items.push(modal);
    return items;
  }

  // Anchor logo to the left side of the window
  const logoX = 1;
  const logoH = AMADEUS_LOGO_UNCUT.length; // 37 rows
  const logoY = Math.max(2, rows - logoH - 1);
  state.splashLayout = { logoX, logoY, compact: false };

  // Hide "call from kurisu" text cleanly if it would clip against the right edge of the window
  const hideCallBanner = logoX + CALL_FROM_KURISU_END > cols;
  const builtLabel = builtNick ? fitText(`built for ${builtNick}`, 34, true) : '';
  const theme = activeTheme();
  const logoLines = AMADEUS_LOGO_UNCUT.map((row, idx) => {
    let text = row.text;
    if (hideCallBanner && idx >= 31 && idx <= 34) {
      text = text.slice(0, 58).trimEnd();
    }
    if (idx === 35 && builtLabel) {
      // Align directly under "           SHADER by @Acerola_t" while keeping "|@@/" at col 46
      text = '           ' + builtLabel.padEnd(35, ' ') + '|@@/';
    }
    return { text, color: theme.logo[row.band] || PALETTE.light };
  });

  // Opaque ONLY on exact non-space character cells (no empty halo gap so video shows right up to every glyph!)
  items.push({
    id: 'splash-logo',
    type: 'art',
    x: logoX,
    y: logoY,
    width: cols - logoX,
    height: Math.min(logoH, Math.max(1, rows - logoY)),
    inkBg: PALETTE.background,
    lines: logoLines,
  });

  // Two rows perched directly above the horizontal bar (|@@|____________________) over 'u'
  // Bottom-left is always [войти]; top row holds environment controls ([сервер], [♪ музыка:…]).
  const col1W = hasDesktopServer ? Math.max(textWidth(enterTxt), textWidth(serverTxt)) : textWidth(enterTxt);
  const row1W = hasDesktopServer ? col1W + 2 + textWidth(midiTxt) : textWidth(midiTxt);
  const row2W = state.authed
    ? (hasDesktopServer ? col1W : textWidth(enterTxt)) + 2 + textWidth(logoutTxt)
    : textWidth(enterTxt);
  const maxBtnsW = Math.max(row1W, row2W);
  const btnBottomY = Math.max(3, Math.min(rows - 2, logoY + 15));
  const btnTopY = btnBottomY - 1;
  const btnX = Math.max(2, Math.min(cols - maxBtnsW - 1, logoX + 63));
  const col2X = btnX + (hasDesktopServer ? col1W : textWidth(enterTxt)) + 2;

  if (hasDesktopServer) {
    items.push(
      {
        id: 'splash-server',
        type: 'button',
        x: btnX,
        y: btnTopY,
        text: serverTxt,
        label: 'выбрать сервер core',
        bg: PALETTE.background,
        onActivate: () => openServerModal(),
      },
      {
        id: 'splash-midi',
        type: 'button',
        x: col2X,
        y: btnTopY,
        text: midiTxt,
        bg: PALETTE.background,
        onActivate: () => toggleMidi(),
      }
    );
  } else {
    items.push({
      id: 'splash-midi',
      type: 'button',
      x: btnX,
      y: btnTopY,
      text: midiTxt,
      bg: PALETTE.background,
      onActivate: () => toggleMidi(),
    });
  }

  items.push({
    id: 'splash-enter',
    type: 'button',
    x: btnX,
    y: btnBottomY,
    text: enterTxt,
    disabled: Boolean(state.authChecking && state.pendingEnter),
    bg: PALETTE.background,
    onActivate: () => enterWorkspace(),
  });

  if (state.authed) {
    items.push({
      id: 'splash-logout',
      type: 'button',
      x: col2X,
      y: btnBottomY,
      text: logoutTxt,
      intent: 'danger',
      bg: PALETTE.background,
      onActivate: () => logoutApp(),
    });
  }

  if (state.notice) {
    items.push({
      id: 'splash-notice',
      type: 'text',
      x: 2,
      y: rows - 1,
      width: cols - 4,
      text: `✦ ${state.notice}`,
      color: PALETTE.amber,
      bg: PALETTE.background,
    });
  }

  const modal = buildModalOverlay();
  if (modal) items.push(modal);

  return items;
}

// --- Screen 2: Main Workspace ---
function buildHighlightedRuns(text, needleLower, baseColor, bg) {
  const s = String(text || '');
  if (!needleLower) return [{ text: s, color: baseColor, ...(bg ? { bg } : {}) }];
  const low = s.toLowerCase();
  const nLen = needleLower.length;
  const runs = [];
  let pos = 0;
  let idx = low.indexOf(needleLower, pos);
  while (idx >= 0) {
    if (idx > pos) runs.push({ text: s.slice(pos, idx), color: baseColor, ...(bg ? { bg } : {}) });
    runs.push({ text: s.slice(idx, idx + nLen), color: PALETTE.background, bg: PALETTE.light, bold: true });
    pos = idx + nLen;
    idx = low.indexOf(needleLower, pos);
  }
  if (pos < s.length) runs.push({ text: s.slice(pos), color: baseColor, ...(bg ? { bg } : {}) });
  return runs.length ? runs : [{ text: s, color: baseColor, ...(bg ? { bg } : {}) }];
}

function sessionHasQuestion(s) {
  if (!s?.key) return false;
  return (
    hasSessionPcApproval(s.key) ||
    Boolean(s.pendingQuestion?.questions?.length) ||
    (s.key === state.activeKey && Boolean(state.pendingQuestion?.questions?.length)) ||
    [...panes.values()].some((p) => p.activeKey === s.key && Boolean(p.pendingQuestion?.questions?.length))
  );
}

function buildSessionItems(innerW) {
  const items = [];
  let y = 0;

  // Global search mode: replace session list with highlighted Title matches first, then Content matches
  const gs = state.globalSearch;
  const gsQ = gs?.open ? String(gs.query || '').trim() : '';
  if (gsQ) {
    const needleLower = gsQ.toLowerCase();
    // Instant local title matches (always up to date even while content search is loading)
    const localTitleMatches = (state.sessions || []).filter((s) =>
      String(s.title || '').toLowerCase().includes(needleLower)
    );
    const contentHits = Array.isArray(gs.contentMatches) ? gs.contentMatches : [];

    items.push({ id: 'gs-h-titles', type: 'text', x: 1, y: y++, width: Math.max(1, innerW - 2), text: 'по названиям', color: PALETTE.muted });
    if (!localTitleMatches.length) {
      items.push({ id: 'gs-no-t', type: 'text', x: 2, y: y++, width: Math.max(1, innerW - 3), text: 'нет совпадений', color: PALETTE.dim });
    } else {
      localTitleMatches.forEach((s, ti) => {
        const fitted = fitText(s.title || s.key, Math.max(6, innerW - 4), true);
        items.push(
          {
            id: `gs-tb-${ti}`,
            type: 'button',
            x: 1,
            y,
            width: Math.max(4, innerW - 2),
            fullHitWidth: true,
            text: ' ',
            color: PALETTE.muted,
            label: `открыть диалог ${s.title}`,
            onActivate: () => {
              closeGlobalSearch();
              selectSession(s.key);
            },
            onSecondaryActivate: () => {
              if (openInNewPane(() => selectSession(s.key))) closeGlobalSearch();
            },
            onContextMenu: () => openChatSettings(s),
          },
          {
            id: `gs-tr-${ti}`,
            type: 'rich',
            x: 2,
            y,
            width: Math.max(4, innerW - 3),
            runs: buildHighlightedRuns(fitted, needleLower, PALETTE.foreground),
          }
        );
        y++;
      });
    }
    y++;

    items.push({
      id: 'gs-h-content',
      type: 'text',
      x: 1,
      y: y++,
      width: Math.max(1, innerW - 2),
      text: gs.loading ? 'по содержимому…' : 'по содержимому',
      color: PALETTE.muted,
    });
    if (!contentHits.length) {
      items.push({
        id: 'gs-no-c',
        type: 'text',
        x: 2,
        y: y++,
        width: Math.max(1, innerW - 3),
        text: gs.loading ? 'поиск по сообщениям…' : 'нет совпадений',
        color: PALETTE.dim,
      });
    } else {
      contentHits.forEach((hit, ci) => {
        const titleLine = fitText(hit.title || hit.sessionKey, Math.max(6, innerW - 4), true);
        const snipLine = fitText(hit.snippet || '', Math.max(6, innerW - 4), true);
        const activateHit = () => {
          closeGlobalSearch();
          selectSession(hit.sessionKey, {
            jumpTo: {
              timestamp: hit.timestamp || 0,
              text: gsQ,
            },
          });
        };
        items.push(
          {
            id: `gs-cb-${ci}`,
            type: 'button',
            x: 1,
            y,
            width: Math.max(4, innerW - 2),
            height: 2,
            fullHitWidth: true,
            text: ' ',
            color: PALETTE.muted,
            label: `открыть совпадение в ${hit.title}`,
            onActivate: activateHit,
            onSecondaryActivate: () => {
              if (openInNewPane(() => selectSession(hit.sessionKey, {
                jumpTo: {
                  timestamp: hit.timestamp || 0,
                  text: gsQ,
                },
              }))) closeGlobalSearch();
            },
            onContextMenu: () => {
              const target = state.sessions.find((x) => x.key === hit.sessionKey);
              if (target) openChatSettings(target);
            },
          },
          {
            id: `gs-ct-${ci}`,
            type: 'text',
            x: 2,
            y,
            width: Math.max(4, innerW - 3),
            text: titleLine,
            color: PALETTE.foreground,
          },
          {
            id: `gs-cs-${ci}`,
            type: 'rich',
            x: 2,
            y: y + 1,
            width: Math.max(4, innerW - 3),
            runs: buildHighlightedRuns(snipLine, needleLower, PALETTE.muted),
          }
        );
        y += 3;
      });
    }
    return { items, contentRows: Math.max(1, y + 1) };
  }

  // Uniform sidebar responsiveness: tags (without []) live in their own vertically aligned column,
  // FIRST hide node tag, THEN hide workspace tag, THEN hide engine/tg tags, THEN hide date (for ALL rows).
  const wsTags = new Map(state.sessions.map(s => [s.key, workspaceSidebarTag(s.workspace, state.me?.devices, state.workspaces)]));
  let wsTagWidth = 0;
  for (const tag of wsTags.values()) wsTagWidth = Math.max(wsTagWidth, tag.text.length);
  const hasAnyTg = state.sessions.some((s) => s.source === 'telegram');
  const nodeNames = new Map((state.nodes || []).map(n => [n.id, n.name || n.id]));
  const nodeLabel = s => nodeNames.get(s.nodeId) || s.nodeId || '';
  const nodeWidth = state.sessions.reduce((w, s) => Math.max(w, nodeLabel(s).length), 0);
  const { dateColW, showDate, showEngTag, showWsTag, showNodeTag, rightColW } = resolveSidebarMetaColumns({
    nodeWidth,
    innerW,
    wsTagWidth,
    hasAnyTg,
  });

  const projectsList = orderedSidebarProjects();
  const sessionsByProject = new Map(projectsList.map(({ id }) => [id, []]));
  const ungrouped = sessionsByProject.get('__ungrouped__');
  const branches = groupBranches(sortSidebarSessions([...state.sessions], (s) => isSessionWorking(s) || isSessionWaiting(s)));
  for (const branch of branches.values()) {
    (sessionsByProject.get(branch.root.projectId) ?? ungrouped).push(branch);
  }

  const openPaneKeys = new Set(
    [...panes.values()].filter((p) => p.rightView === 'chat' && p.activeKey).map((p) => p.activeKey)
  );
  if (state.rightView === 'chat' && state.activeKey) openPaneKeys.add(state.activeKey);
  const isHotBranchChild = (child) =>
    openPaneKeys.has(child.key) ||
    (!child.parentKey && Boolean(child.pinned)) ||
    isSessionWorking(child) ||
    isSessionWaiting(child) ||
    sessionHasQuestion(child);

  const renderListFooterRow = ({ idPrefix, x, connector = '', part, itemNoun, onMore, onHide }) => {
    const footer = formatBranchFooterRow({
      hiddenCount: part.hiddenCount,
      canCollapse: part.canCollapse,
      hiddenUnread: part.hiddenUnread,
      hiddenHasCompleteUnread: part.hiddenHasCompleteUnread,
      maxWidth: Math.max(6, innerW - x - 1),
      itemNoun,
    });
    if (!footer) return;
    if (connector) {
      items.push({
        id: `${idPrefix}-conn`,
        type: 'text',
        x: 1,
        y,
        text: connector,
        color: PALETTE.dim,
      });
    }
    let cx = x;
    if (footer.moreText) {
      items.push({
        id: `${idPrefix}-more`,
        type: 'button',
        x: cx,
        y,
        text: footer.moreText,
        label: footer.moreLabel,
        onActivate: onMore,
      });
      cx += textWidth(footer.moreText);
    }
    if (footer.collapseText) {
      if (footer.moreText) cx += 1;
      items.push({
        id: `${idPrefix}-hide`,
        type: 'button',
        x: cx,
        y,
        text: footer.collapseText,
        label: footer.collapseLabel,
        onActivate: onHide,
      });
      cx += textWidth(footer.collapseText);
    }
    if (footer.showUnread) {
      const suffixText = ` · ● ${footer.hiddenUnread}`;
      items.push({
        id: `${idPrefix}-meta`,
        type: 'rich',
        x: cx,
        y,
        width: textWidth(suffixText),
        runs: [
          { text: ' · ', color: PALETTE.dim },
          { text: '●', color: footer.unreadColor === 'green' ? PALETTE.green : PALETTE.dim },
          { text: ` ${footer.hiddenUnread}`, color: PALETTE.dim },
        ],
      });
    }
    y++;
  };

  const renderSessionRow = (s, connector = '') => {
    const isActive = state.rightView === 'chat' && s.key === state.activeKey;
    const hasQuestion = sessionHasQuestion(s);
    const isWorking = isSessionWorking(s);
    const isWaiting = isSessionWaiting(s);
    const wsInfo = wsTags.get(s.key);
    const wsTag = wsInfo.text;
    const nodeTag = nodeLabel(s);
    const engTag = s.source === 'agy' ? 'agy' : 'cdx';
    const tgTag = s.source === 'telegram' ? 'tg' : '';
    const runStart = isWorking
      ? Number(sessionRunStartedAt(s) || s.updatedAt || 0)
      : 0;
    const timeTag = isWorking && runStart ? formatElapsedCompact(runStart, 0) : formatShortTime(s.updatedAt);

    // Fixed-width aligned tag column (no brackets) + aligned date column
    const tagRuns = [];
    if (showNodeTag) {
      tagRuns.push({ text: nodeTag.padEnd(nodeWidth) + ' ', color: PALETTE.dim });
    }
    if (showWsTag) {
      tagRuns.push({ text: wsTag.padEnd(wsTagWidth) + ' ', color: wsInfo.hasHost ? PALETTE.amber : PALETTE.dim });
    }
    if (showEngTag) {
      tagRuns.push({ text: engTag, color: PALETTE.dim });
      if (hasAnyTg) {
        tagRuns.push({ text: ' ' + (tgTag || '  '), color: PALETTE.dim });
      }
    }
    if (showDate) {
      const paddedTime = (timeTag || '').padStart(dateColW, ' ');
      tagRuns.push({ text: (showEngTag ? ' ' : '') + paddedTime, color: isWorking && runStart ? PALETTE.amber : PALETTE.dim });
    }

    const isBranchTarget = branchDrag.targetKey === s.key;
    const rawIndicator = isBranchTarget
      ? { text: '→', color: PALETTE.amber, bold: true }
      : sessionIndicator(s, { hasQuestion, isWorking, isWaiting, blinkOn: state.blinkOn });
    const indicator =
      isActive && !isBranchTarget && (rawIndicator.color === PALETTE.dim || rawIndicator.color === PALETTE.muted)
        ? { ...rawIndicator, color: PALETTE.foreground }
        : rawIndicator;

    if (connector) items.push({
      id: `branch-${s.key}`, type: 'text', x: 1, y, text: connector, color: PALETTE.dim,
    });
    const dotCol = connector ? 4 : 1;
    const btnX = dotCol + 2;
    const forkIcon = s.forkedFrom ? '⑂ ' : '';
    const titleBudget = Math.max(4, innerW - btnX - 1 - (rightColW ? rightColW + 1 : 0));
    const fullLabel = `${forkIcon}${s.title}`;
    items.push({
      id: `sdot-${s.key}`,
      type: 'rich',
      x: dotCol,
      y,
      width: 2,
      runs: [{ ...indicator, text: indicator.text + ' ' }],
    });
    items.push({
      id: `sess-${s.key}`,
      type: 'button',
      x: btnX,
      y,
      width: Math.max(4, innerW - btnX),
      fullHitWidth: true,
      marquee: true,
      marqueeWidth: titleBudget,
      hoverGroup: s.key,
      text: fullLabel,
      color: isActive ? PALETTE.foreground : PALETTE.muted,
      bold: isActive,
      onActivate: () => selectSession(s.key),
      onSecondaryActivate: () => openInNewPane(() => selectSession(s.key)),
      onContextMenu: () => openChatSettings(s),
    });
    if (rightColW && innerW - rightColW - 1 >= btnX + titleBudget) {
      items.push({
        id: `smeta-${s.key}`,
        ...(isWorking && runStart && showDate ? { _elapsedMeta: { runStart, dateColW, prefix: showEngTag ? ' ' : '' } } : {}),
        type: 'rich',
        x: innerW - rightColW - 1,
        y,
        width: rightColW,
        runs: tagRuns,
      });
    }
    // Hover actions would paint over the target arrow and title.
    if (isBranchTarget) {
      y++;
      return;
    }
    if (connector) items.push({
      id: `detach-${s.key}`, type: 'button', x: 0, y,
      text: '[←]', label: `отделить подчат ${s.title}`,
      bg: PALETTE.background,
      hoverGroup: s.key, hoverOnly: true,
      onActivate: () => setSessionParent(s.key, ''),
      onContextMenu: () => openChatSettings(s),
    });
    const rowMenuX = Math.max(btnX + 2, innerW - 6);
    items.push({
      id: connector ? `smute-${s.key}` : `spin-${s.key}`,
      type: 'button',
      x: dotCol - 1,
      y,
      text: connector ? (s.muted ? '[○]' : '[○̸]') : (s.pinned ? '[☆̸]' : '[☆]'),
      bg: PALETTE.background,
      hoverGroup: s.key,
      hoverOnly: true,
      label: connector ? `${s.muted ? 'размьютить' : 'замьютить'} подчат ${s.title}` : `${s.pinned ? 'открепить' : 'закрепить'} диалог ${s.title}`,
      onActivate: () => (connector ? toggleMuteSession(s) : togglePinSession(s)),
      onContextMenu: () => openChatSettings(s),
    });
    items.push({
      id: `smenu-${s.key}`,
      type: 'button',
      x: rowMenuX,
      y,
      text: '[···]',
      bg: PALETTE.background,
      hoverGroup: s.key,
      hoverOnly: true,
      label: `настройки диалога ${s.title}`,
      onActivate: () => openChatSettings(s),
      onContextMenu: () => openChatSettings(s),
    });
    y++;
  };


  const canReorder = projectsList.length > 1;
  const hoverOnly = window.matchMedia('(hover: hover)').matches;
  for (const [index, proj] of projectsList.entries()) {
    const isUngrouped = proj.id === '__ungrouped__';
    const pSessions = sessionsByProject.get(proj.id);
    const hoverGroup = `project-${proj.id}`;
    const isFolded = Boolean(state.collapsedProjects?.[proj.id]);
    const foldBtnTxt = isFolded ? '[▸]' : '[▾]';
    const menuW = 5; // '[···]'
    const addTxt = '[+]';
    const addW = textWidth(addTxt);
    const moves = [-1, 1].filter(step => projectsList[index + step]);
    const gap = innerW < 22 ? 0 : 1;
    const menuX = innerW - menuW - gap;
    const addX = menuX - addW - gap;
    const titleX = 5;
    const arrowsW = moves.length * 3;
    const inlineArrowsX = addX - gap - arrowsW;
    const wrapActions = hoverOnly ? addX < 10 : canReorder && inlineArrowsX < titleX + 5;
    const actionsY = wrapActions ? y + 1 : y;
    const titleEnd = wrapActions ? innerW - 1 : hoverOnly ? addX - gap : inlineArrowsX - gap;
    // Hover actions paint over the end of the title. Touch actions keep their own space.
    const arrowsX = hoverOnly ? titleEnd - arrowsW : Math.max(1, inlineArrowsX);
    const arrowsY = hoverOnly ? y : actionsY + Number(inlineArrowsX < 1);
    const headW = Math.max(1, titleEnd - titleX);
    const count = isFolded ? pSessions.reduce((n, b) => n + 1 + b.children.length, 0) : 0;
    const countSuffix = count ? ` · ${count}` : '';
    const headText = `${String(proj.name || 'проект')}${countSuffix}`;
    const openProjectMenu = () => {
      state.modal = isUngrouped ? { kind: 'ungrouped-menu' } : { kind: 'project-menu', projectId: proj.id };
      draw();
    };

    items.push(
      {
        id: `pfold-${proj.id}`,
        type: 'button',
        width: innerW - 1,
        height: wrapActions ? 2 : 1,
        fullHitWidth: true,
        hoverGroup,
        buttonGroup: hoverGroup,
        x: 1,
        y,
        text: foldBtnTxt,
        label: isFolded ? `развернуть проект ${proj.name}` : `свернуть проект ${proj.name}`,
        onActivate: () => toggleProjectCollapsed(proj.id),
        onContextMenu: openProjectMenu,
      },
      {
        id: `pgrp-${proj.id}`,
        type: 'text',
        buttonGroup: hoverGroup,
        x: titleX,
        y,
        width: headW,
        text: headText,
        color: PALETTE.muted,
        bold: true,
      },
      {
        id: `padd-${proj.id}`,
        type: 'button',
        hoverGroup,
        x: addX,
        y: actionsY,
        text: addTxt,
        label: `новый диалог в проекте ${proj.name}`,
        onActivate: () => openNewDialogModal({ projectId: isUngrouped ? '' : proj.id }),
        onContextMenu: openProjectMenu,
      },
      {
        id: `pmenu-${proj.id}`,
        type: 'button',
        hoverGroup,
        x: menuX,
        y: actionsY,
        text: '[···]',
        label: `меню проекта ${proj.name}`,
        onActivate: openProjectMenu,
        onContextMenu: openProjectMenu,
      }
    );
    for (const [slot, step] of moves.entries()) {
      const up = step < 0;
      items.push({
        id: `pmove-${proj.id}-${up ? 'up' : 'down'}`,
        type: 'button',
        x: arrowsX + slot * 3,
        y: arrowsY,
        text: up ? '[↑]' : '[↓]',
        hoverGroup,
        hoverOnly,
        label: `переместить проект ${proj.name} ${up ? 'вверх' : 'вниз'}`,
        onActivate: () => moveSidebarProject(proj.id, step),
        onContextMenu: openProjectMenu,
      });
    }
    y = Math.max(actionsY, arrowsY) + 1;

    if (!isFolded) {
      if (!pSessions.length) {
        items.push({ id: `pempty-${proj.id}`, type: 'text', x: 2, y: y++, width: Math.max(1, innerW - 3), text: 'нет диалогов', color: PALETTE.dim });
      } else {
        const projPart = paginateProjectBranches(pSessions, {
          limit: state.sidebarSessionLimits.get(proj.id),
          isHotSession: isHotBranchChild,
        });
        for (const { root, children } of projPart.visible) {
          renderSessionRow(root);
          if (!children.length) continue;
          const limit = getBranchLimit(root.key, state.branchLimits);
          const part = paginateBranchChildren(children, { limit, isHot: isHotBranchChild });
          const hasFooter = part.hiddenCount > 0 || part.canCollapse;
          part.visible.forEach((child, i) => {
            const isLast = !hasFooter && i === part.visible.length - 1;
            renderSessionRow(child, isLast ? '╰─' : '├─');
          });
          if (hasFooter) {
            renderListFooterRow({
              idPrefix: `b-${root.key}`,
              x: 4,
              connector: '╰─',
              part,
              itemNoun: 'подчаты',
              onMore: () => setBranchLimit(root.key, part.nextLimit),
              onHide: () => setBranchLimit(root.key, 0),
            });
          }
        }
        if (projPart.hiddenCount > 0 || projPart.canCollapse) {
          renderListFooterRow({
            idPrefix: `p-${proj.id}`,
            x: 3,
            part: projPart,
            itemNoun: 'диалоги',
            onMore: () => {
              state.sidebarSessionLimits.set(proj.id, projPart.nextLimit);
              draw();
            },
            onHide: () => {
              state.sidebarSessionLimits.delete(proj.id);
              draw();
            },
          });
        }
      }
    }
    y++;
  }

  return { items, contentRows: Math.max(1, y) };
}

async function openExplorerLink(link) {
  const targetPath = String(link?.path || '')
    .replace(/^file:\/\/\/(?=[A-Za-z]:)/i, '')
    .replace(/^file:\/\//i, '')
    .replace(/^\/+(?=[A-Za-z]:[\\/])/, '')
    .trim();
  const native = getNative();
  if (native?.openInExplorer) {
    try {
      await native.openInExplorer(targetPath);
      showNotice(`открыто в проводнике: ${link.label}`);
    } catch (err) {
      copyTextToClipboard(targetPath);
      showNotice(`не удалось открыть (${err.message || err}) — путь скопирован`);
    }
  } else {
    copyTextToClipboard(targetPath);
    showNotice(`путь скопирован: ${targetPath}`);
  }
}

function copyCode(copyKey, content) {
  copyTextToClipboard(content);
  state.copiedCodeKey = copyKey;
  draw();
  setTimeout(() => {
    if (state.copiedCodeKey === copyKey) {
      state.copiedCodeKey = null;
      draw();
    }
  }, 1400);
}

let announcedDesktopVersion = loadPref('amadeus.announcedDesktopVersion', '');

function announceDesktopUpdate() {
  if (!isDesktopOutdated(state, Boolean(getNative()))) return;
  const latest = latestDesktopVersion(state);
  if (latest === announcedDesktopVersion) return;
  announcedDesktopVersion = latest;
  savePref('amadeus.announcedDesktopVersion', latest);
  const message = `доступно обновление Amadeus · v${latest}`;
  notifyUser('Amadeus', message, { force: true });
  showNotice(message, 8000, { url: 'amadeus://clients' });
}

function applyMe(me) {
  const ownerChanged = me.owner !== state.me?.owner;
  const agyAccessChanged = Boolean(me.agyEnabled) !== Boolean(state.me?.agyEnabled);
  const codexAccessChanged = (me.codexEnabled !== false) !== (state.me?.codexEnabled !== false);
  const claudeAccessChanged = Boolean(me.claudeEnabled) !== Boolean(state.me?.claudeEnabled);
  const limitsChanged =
    Boolean(me.limitsRestricted) !== Boolean(state.me?.limitsRestricted) ||
    Boolean(me.allowExpensiveModels) !== Boolean(state.me?.allowExpensiveModels);
  if (ownerChanged) {
    chatScrollStore.setOwner(me.owner);
    resizeAnchorTracker.clear();
    resetProjectOrderSyncState();
    resetCollapsedProjectsSyncState();
    state.collapsedProjects = loadCollapsedProjectsFromStorage(me.owner);
    state.sidebarSessionLimits.clear();
    try {
      const order = JSON.parse(loadPref(`amadeus.projectOrder.${me.owner}`, '[]'));
      state.sidebarProjectOrder = Array.isArray(order) ? order : [];
    } catch {
      state.sidebarProjectOrder = [];
    }
    try {
      const favs = JSON.parse(loadPref(`amadeus.consoleFavorites.${me.owner}`, '[]'));
      state.consoleFavorites = normalizeConsoleFavorites(favs);
    } catch {
      state.consoleFavorites = [];
    }
  }
  state.me = { ...me, devices: numberDevices(me.devices || [], me.pairedDevices || []) };
  if (ownerChanged) {
    state.workspaces = Array.isArray(me.workspaces) ? me.workspaces : [];
    state.wsBrowse = {};
  } else if (Array.isArray(me.workspaces)) {
    state.workspaces = me.workspaces;
  } else if (!Array.isArray(state.workspaces)) {
    state.workspaces = [];
  }
  syncAllStorageWorkspaceRoots();
  if (me?.desktopLatestVersion) state.desktopLatestVersion = String(me.desktopLatestVersion).trim();
  if (getNative()) { void syncDescriptions(state, api); mcpAdminBridge.sync(); }
  if (ownerChanged) pluginRuntime.bootFromLocalDevice();
  state.clientConnected = true;
  if (!getNative()) state.pcMount = { ...me.folder };
  if (ownerChanged || agyAccessChanged || codexAccessChanged || claudeAccessChanged || limitsChanged) {
    state.limits.reqId++;
    state.limits.data = null;
    if (state.modal?.kind === 'limits') {
      state.modal.nodes = null;
      void loadLimits();
    }
  }
  announceDesktopUpdate();
  if (state.screen === 'main') maybeOpenHelpModal();
}

let meRequest = 0;
let lastMeCheck = 0;
async function refreshMe(force = false) {
  if (!state.authed) return;
  const epoch = state.authEpoch;
  const request = ++meRequest;
  const current = () => request === meRequest && epoch === state.authEpoch && state.authed;
  lastMeCheck = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const me = await api(force ? '/app/api/me?refresh=1' : '/app/api/me', { signal: controller.signal, cache: 'no-store' });
    if (current()) {
      if (!me.owner) throw new Error('missing account');
      applyMe(me);
      refreshNodes({ reloadModels: false }).catch(() => {});
    }
  } catch {
    if (current()) state.clientConnected = false;
  } finally {
    clearTimeout(timeout);
    if (current()) draw();
  }
}

async function unpairDevice(bindingId) {
  const res = await api('/app/api/devices/unpair', {
    method: 'POST',
    body: JSON.stringify({ id: bindingId }),
  });
  await refreshMe(true);
  return res;
}

let lastDesktopReleaseCheck = 0;
let desktopReleaseCheckInFlight = false;
async function checkDesktopRelease(force = false) {
  if (!getNative() || !state.authed) return;
  if (desktopReleaseCheckInFlight) return;
  const now = Date.now();
  const interval = document.hidden ? 5 * 60_000 : 30_000;
  if (!force && now - lastDesktopReleaseCheck < interval) return;
  desktopReleaseCheckInFlight = true;
  lastDesktopReleaseCheck = now;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch('/app/modules/desktop-release.js?t=' + now, {
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) return;
    const ver = parseDesktopReleaseVersion(await res.text());
    if (!ver) return;
    const prev = latestDesktopVersion(state);
    if (ver !== (state.desktopLatestVersion || '')) {
      state.desktopLatestVersion = ver;
      const next = latestDesktopVersion(state);
      if (compareSemver(next, prev) > 0) {
        announceDesktopUpdate();
        draw();
      } else if (next !== prev) {
        draw();
      }
    }
  } catch {
    // ignore transient network errors
  } finally {
    clearTimeout(timeout);
    desktopReleaseCheckInFlight = false;
  }
}

let lastWebReleaseCheck = 0;
let webReleaseCheckInFlight = false;
async function checkWebRelease(force = false) {
  const now = Date.now();
  if (webReleaseCheckInFlight) return;
  if (!force && now - lastWebReleaseCheck < 30_000) return;
  webReleaseCheckInFlight = true;
  lastWebReleaseCheck = now;
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 6000);
  try {
    const res = await fetch('/app/sdk/version.js?t=' + now, {
      credentials: 'same-origin',
      cache: 'no-store',
      signal: controller.signal,
    });
    if (!res.ok) return;
    const info = parseWebReleaseInfo(await res.text());
    const wasOutdated = isWebUiOutdated(state, WEB_VERSION);
    let changed = false;
    if (info.webVersion > Number(state.webLatestVersion || 0)) {
      state.webLatestVersion = info.webVersion;
      changed = true;
    }
    if (changed && isWebUiOutdated(state, WEB_VERSION)) {
      if (!wasOutdated) {
        const tag = '/' + state.webLatestVersion;
        showNotice(`доступно обновление UI ${tag} — нажми «↑ обновить» в шапке`, 6000, { url: 'amadeus://clients' });
      }
      draw();
    }
  } catch {
    // ignore transient network errors
  } finally {
    clearTimeout(timeout);
    webReleaseCheckInFlight = false;
  }
}

function checkConnection() {
  if (document.hidden && !getNative()) return;
  const interval = document.hidden ? 5 * 60_000 : 12_000;
  if (Date.now() - lastMeCheck >= interval) refreshMe();
  void checkDesktopRelease();
  void checkWebRelease();
}
setInterval(() => {
  checkConnection();
  if (!document.hidden && state.authed) syncPcApprovals().catch(() => {});
}, 15_000);
window.addEventListener('online', () => {
  refreshMe();
  void checkDesktopRelease(true);
});
window.addEventListener('offline', () => {
  meRequest++;
  lastMeCheck = 0;
  state.clientConnected = false;
  draw();
});

const speechPlayer = createSpeechPlayer(draw, showNotice);
window.addEventListener('pagehide', speechPlayer.stop);

function getUiCtx(pane = state) {
  return {
    state: pane,
    speechPlayer,
    requestDraw,
    perfCounters: perfTracer.counters,
    frame,
    draw,
    showNotice,
    api,
    getNative,
    activeSession: () => activeSession(pane),
    activeThinkingOptions,
    clientsStore,
    activeFont,
    activeTheme,
    isSelfChatActive: () => isSelfChatActive(pane),
    getCellMetrics,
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
    toggleUnreadSession,
    toggleAutoApprove,
    toggleReadOnly,
    setSessionPermissions,
    reloadApp,
    patchActiveSession,
    syncActiveSessionToTelegram,
    compactActiveSession,
    createProject,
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
    openWorkspaceModal,
    openProjectMcpPicker,
    openMcpPickerModal,
    bindSessionMcps,
    openChatSearch,
    openConversationLink,
    openChatRef,
    deleteSession,
    performFork,
    performTimeLeap,
    openForkModal,
    selectSession,
    sendMessage,
    getQueueForSession,
    sendQueuedItemNow,
    toggleQueuedItemMode,
    restoreQueuedItemToComposer,
    removeQueuedItem,
    cancelWait,
    openEventConfigModal,
    updateChatEvent,
    deleteChatEvent,
    openEditSelfChatModal,
    editSelfChatMessage,
    deleteSelfChatMessage,
    forwardMessageToSelfChat,
    jumpToSelfChatOrigin,
    loadAuthenticatedData,
    logout: logoutApp,
    loadLimits,
    loadWsDirs,
    bindWorkspace,
    respondToPcApproval,
    approvePendingDevice,
    hidePairing,
    updatePcStatus,
    refreshMe,
    unpairDevice,
    openArtifactsView,
    openStorageView,
    loadArtifacts,
    loadStorageDir,
    toggleStorageTreeNode,
    openFilePicker,
    openExplorerLink,
    openMarkdownArtifactByPath,
    openMarkdownArtifactModal,
    openCloudFileByPath,
    openCloudLocationInStorage,
    downloadMediaFile,
    copyMediaFile,
    deleteArtifactById,
    deleteStorageItem,
    copyCode,
    copyMessageRefLink,
    copySessionRefLink,
    openChatSnapshotsModal,
    openSnapshotsView,
    createChatSnapshot,
    updateChatSnapshot,
    revokeChatSnapshot,
    copyPluginPrompt,
    copyTextToClipboard,
    copyClientLogs,
    openAskNeighborModal,
    openTransferDialogModal,
    performTransferDialog,
    cancelTransferDialog,
    openAskQuestionModal,
    refreshLocalMcps,
    ensureMcpModalPoller,
    openMcpModal,
    openHelpModal,
    closeHelpModal,
    openPromptTemplatesModal,
    openSettingsModal,
    openNoticesModal,
    removeNotice,
    openNoticeLink,
    clearNotices,
    openLegacyPluginSettings: (id) => openLegacyPluginSettings(getUiCtx(), id),
    pluginRuntime,
    openPluginsView,
    openViewerView,
    openMediaViewer,
    openViewerFullscreen,
    embedModalInViewerPane,
    closeMediaModal,
    requestDraw,
    focusPluginsSearch: (targetPane = pane) => {
      const view = paneView(targetPane) || frame;
      setTimeout(() => view?.focus?.('plg-search-in'), 0);
    },
  };
}

function getSessionSubagents(key) {
  if (!key) return { active: 0, total: 0, items: [], loaded: false };
  const entry = state.subagentsBySession?.[key];
  if (entry) return entry;
  const sess = state.sessions.find((x) => x.key === key);
  if (sess?.subagents) {
    return {
      active: Number(sess.subagents.active || 0),
      total: Number(sess.subagents.total || 0),
      items: [],
      loaded: false,
    };
  }
  return { active: 0, total: 0, items: [], loaded: false };
}

function applySessionSubagents(key, data) {
  if (!key || !data || typeof data !== 'object') return;
  const prev = state.subagentsBySession[key] || { active: 0, total: 0, items: [], loaded: false };
  const hasItems = Array.isArray(data.items);
  const items = hasItems ? data.items : prev.items;
  const total = Number.isFinite(Number(data.total))
    ? Number(data.total)
    : hasItems
      ? items.length
      : prev.total;
  const active = Number.isFinite(Number(data.active))
    ? Number(data.active)
    : hasItems
      ? items.filter((x) => x.status === 'running').length
      : prev.active;
  state.subagentsBySession[key] = {
    active,
    total,
    items,
    loaded: hasItems ? true : prev.loaded,
  };
  const sess = state.sessions.find((x) => x.key === key);
  if (sess) {
    sess.subagents = { active, total };
  }
}

async function openSubagentsModal(sess) {
  if (!sess?.key) return;
  const cached = getSessionSubagents(sess.key);
  const modal = {
    kind: 'subagents',
    sessionKey: sess.key,
    sessionTitle: sess.title || '',
    engine: sess.source === 'agy' ? 'agy' : sess.source === 'claude' || sess.engine === 'claude' ? 'claude' : 'codex',
    loading: !cached.loaded,
    error: '',
  };
  state.modal = modal;
  draw();
  try {
    const res = await api(`/app/api/sessions/subagents?key=${encodeURIComponent(sess.key)}`);
    if (res && typeof res === 'object') {
      applySessionSubagents(sess.key, {
        active: res.active,
        total: res.total,
        items: Array.isArray(res.items) ? res.items : [],
      });
    }
    if (state.modal === modal) {
      modal.loading = false;
      modal.error = '';
      draw();
    }
  } catch (err) {
    if (state.modal === modal) {
      modal.loading = false;
      modal.error = cached.items?.length ? '' : (err?.message || 'не удалось загрузить список');
      draw();
    }
  }
}

function buildChatPane(pane, rightW, chatBoxH, headerReserve, headerInset) {
  const rightX = 0;
  const panelTop = 0;
  const s = activeSession(pane);
  const items = [];
  const innerRightX = rightX + 2;
  const innerRightMax = rightX + rightW - 2;
  const headerEnd = innerRightMax - headerReserve;
  const titleX = innerRightX + headerInset;

  const selfChat = isSelfChatActive(pane);
  const subSummary = !editingLayout && pane.activeKey && !selfChat ? getSessionSubagents(pane.activeKey) : null;
  const subBarOpen = Boolean(subSummary && subSummary.total > 0);
  const csOpen = !editingLayout && Boolean(pane.chatSearch?.open);
  const dividers = [2];
  let nextBarY = panelTop + 3;
  const subBarY = subBarOpen ? nextBarY : -1;
  if (subBarOpen) {
    dividers.push(nextBarY + 1);
    nextBarY += 2;
  }
  const csBarY = csOpen ? nextBarY : -1;
  if (csOpen) {
    dividers.push(nextBarY + 1);
    nextBarY += 2;
  }
  const msgTop = nextBarY;
  const sheet = resolvePaneSheet(pane, rightW, chatBoxH, msgTop + 1);
  if (sheet) dividers.push(sheet.dividerY);

  items.push({
    id: 'box-chat',
    type: 'box',
    x: rightX,
    y: panelTop,
    width: rightW,
    height: chatBoxH,
    color: PALETTE.line,
    dividers,
  });

  if (!editingLayout && pane.activeKey) {
    const self = isSelfChatActive(pane);
    const rawTitle = self ? 'самочат' : s ? `${s.forkedFrom ? '⑂ ' : ''}${s.title}` : 'загрузка диалога';
    const title = { id: 'chat-title', type: 'text', x: titleX, y: panelTop + 1,
      width: Math.max(1, headerEnd - titleX), text: rawTitle, color: self || s ? PALETTE.foreground : PALETTE.muted };
    if (s && !self) {
      const more = '[···]';
      const moreX = headerEnd - textWidth(more);
      const compact = rightW - headerReserve - headerInset < 33;
      title.width = Math.max(1, moreX - titleX - 1);
      if (!compact && (s.legacy || isLegacySessionKey(s.key))) {
        const archive = 'архив';
        const archX = moreX - textWidth(archive) - 2;
        title.width = archX - titleX - 2;
        items.push({ id: 'lbl-legacy-arch', type: 'text', x: archX, y: title.y, text: archive, color: PALETTE.dim });
      } else {
        if (!compact) {
          syncSessionHeaderContext(s);
          const ctxInfo = formatHeaderContext(headerContext.get(s.key), {
            availWidth: moreX - titleX,
            titleWidth: textWidth(rawTitle),
            readOnly: Boolean(s.readOnly),
            measure: textWidth,
          });
          if (ctxInfo) {
            const ctxX = moreX - ctxInfo.width - 2;
            title.width = Math.max(1, ctxX - titleX - 2);
            items.push({
              id: 'lbl-chat-context',
              _headerCtxMeta: { availWidth: moreX - titleX, titleWidth: textWidth(rawTitle), readOnly: Boolean(s.readOnly) },
              type: 'text',
              x: ctxX,
              y: title.y,
              width: ctxInfo.width,
              text: ctxInfo.text,
              color: ctxInfo.color,
            });
          }
        }
        if (!compact && s.readOnly) {
          const tag = title.width >= 22 ? ' · только чтение' : ' · ro';
          if (title.width > textWidth(tag) + 2) {
            title.type = 'rich';
            title.runs = [{ text: fitText(rawTitle, title.width - textWidth(tag), true), color: PALETTE.foreground },
              { text: tag, color: PALETTE.amber }];
          }
        }
      }
      items.push({ id: 'btn-chat-more', type: 'button', x: moreX, y: title.y, text: more,
        label: 'настройки диалога', buttonSurface: 'header', onActivate: () => openChatSettings(s) });
    }
    items.push(title);
  }

  // Integrate scrollbar into right border of box-chat (x=rightX+1, width=rightW-1 -> rail on col rightX+rightW-1)
  const msgScrollW = Math.max(2, rightW - 1);
  const msgBottomY = sheet ? sheet.dividerY : panelTop + chatBoxH - 1;
  const msgH = Math.max(1, msgBottomY - msgTop);
  if (!pane.activeKey) {
    pane.scrollJump?.syncSession('');
    const fullscreen = pane.sidebarCollapsed;
    if (fullscreen || pane.paneId === layout.active) {
      const text = fullscreen ? '[выбери чат]' : 'выбери чат';
      const width = Math.max(1, Math.min(textWidth(text), rightW - 2));
      items.push({ id: 'empty-pane', type: fullscreen ? 'button' : 'text', text, width,
        x: Math.max(1, Math.floor((rightW - width) / 2)),
        y: Math.max(msgTop, Math.min(msgBottomY - 1, Math.floor((msgTop + msgBottomY) / 2))), color: PALETTE.muted,
        onActivate: fullscreen ? showFullscreenChatList : undefined });
    }
    if (sheet) items.push(...sheet.items);
    return items;
  }
  pane.scrollJump?.syncSession(pane.activeKey);
  const msgSpan = perfTracer.begin('buildMessageItems');
  const msgBuilt = buildMessageItemsMod(getUiCtx(pane), msgScrollW - 1, msgH);
  perfTracer.end(msgSpan, { messages: pane.messages.length + (pane.streamingRunId ? 1 : 0), rows: msgBuilt.contentRows });
  if (activeDrawStats) {
    activeDrawStats.messages += pane.messages.length + (pane.streamingRunId ? 1 : 0);
    activeDrawStats.rows += msgBuilt.contentRows;
    activeDrawStats.panes += 1;
  }
  items.push({
    id: 'scroll-messages',
    type: 'scroll',
    x: rightX + 1,
    y: msgTop,
    width: msgScrollW,
    height: msgH,
    label: 'сообщения чата',
    contentRows: msgBuilt.contentRows,
    liveIndicatorIds: msgBuilt.liveIndicatorIds || null,
    onScroll: (m) => handlePaneChatScroll(pane, m),
    onUserScrollInput: () => handlePaneChatUserScrollInput(pane),
    items: msgBuilt.items,
  });
  if (sheet) items.push(...sheet.items);
  if (!editingLayout && !pane.loadingHistory) {
    const scrollBtn = buildChatScrollButtonItem({
      mode: pane.scrollJump?.mode,
      boxX: rightX,
      boxWidth: rightW,
      bottomY: msgBottomY,
      textWidth,
      onActivate: () => {
        handlePaneChatUserScrollInput(pane);
        pane.scrollJump?.activate();
      },
    });
    if (scrollBtn) items.push(scrollBtn);
  }

  if (subBarOpen && subBarY >= 0) {
    const activeCnt = Number(subSummary.active || 0);
    const totalCnt = Number(subSummary.total || 0);
    const listTxt = '[список]';
    const listW = textWidth(listTxt);
    const availW = Math.max(1, innerRightMax - innerRightX);
    const subEngine = s
      ? (s.source === 'agy' || s.engine === 'agy' ? 'agy' : s.source === 'claude' || s.engine === 'claude' ? 'claude' : 'codex')
      : (subSummary.items?.[0]?.engine === 'agy' || String(pane.activeKey || '').startsWith('v3:agy:') ? 'agy' : subSummary.items?.[0]?.engine === 'claude' || String(pane.activeKey || '').startsWith('v3:claude:') ? 'claude' : 'codex');
    const runs = formatSubagentsBarRuns({
      engine: subEngine,
      active: activeCnt,
      total: totalCnt,
      availWidth: availW,
      listWidth: listW,
    });
    const listX = Math.max(innerRightX, innerRightMax - listW);
    const lblW = listX - innerRightX - 1;
    if (lblW > 0) {
      items.push({
        id: 'lbl-subagents-bar',
        type: 'rich',
        x: innerRightX,
        y: subBarY,
        width: lblW,
        runs,
      });
    }
    items.push({
      id: 'btn-subagents-list',
      type: 'button',
      x: listX,
      y: subBarY,
      text: listTxt,
      buttonSurface: 'header',
      label: 'список субагентов диалога',
      onActivate: () => openSubagentsModal(s || { key: pane.activeKey, title: '', source: '' }),
    });
  }

  // Render inline Ctrl+F search bar AFTER buildMessageItems so matchRows count is fresh!
  if (csOpen) {
    const syBar = csBarY;
    const totalM = pane.chatSearch.matchRows?.length || 0;
    const curM = totalM > 0 ? Math.min(totalM, (pane.chatSearch.activeIndex || 0) + 1) : 0;
    const cntStr = `${curM}/${totalM}`;
    const prevTxt = '[↑]';
    const nextTxt = '[↓]';
    const closeTxt = '[×]';
    const closeX = innerRightMax - textWidth(closeTxt);
    const nextX = closeX - 1 - textWidth(nextTxt);
    const prevX = nextX - 1 - textWidth(prevTxt);
    const cntW = textWidth(cntStr);
    const cntX = prevX - 1 - cntW;
    const lblTxt = 'найти:';
    const inX = innerRightX + textWidth(lblTxt) + 1;
    const inW = Math.max(8, cntX - 2 - inX);
    items.push(
      { id: 'csbar-lbl', type: 'text', x: innerRightX, y: syBar, width: textWidth(lblTxt), text: lblTxt, color: PALETTE.muted },
      {
        id: 'chat-search-in',
        type: 'input',
        x: inX,
        y: syBar,
        width: inW,
        value: pane.chatSearch.query || '',
        placeholder: 'поиск в диалоге…',
        label: 'поиск по сообщениям диалога',
        maxLength: 100,
        onInput: (v) => {
          pane.chatSearch.query = v;
          pane.chatSearch.activeIndex = 0;
          draw();
          if (pane.chatSearch.matchRows?.length) {
            frame.scrollTo('scroll-messages', Math.max(0, pane.chatSearch.matchRows[0] - 3));
          }
        },
        onSubmit: () => jumpChatSearchMatch(1),
      },
      { id: 'csbar-cnt', type: 'text', x: cntX, y: syBar, width: cntW, text: cntStr, color: totalM > 0 ? PALETTE.foreground : PALETTE.dim },
      {
        id: 'csbar-prev',
        type: 'button',
        x: prevX,
        y: syBar,
        text: prevTxt,
        disabled: totalM === 0,
        buttonSurface: 'header',
        label: 'предыдущее совпадение',
        onActivate: () => jumpChatSearchMatch(-1),
      },
      {
        id: 'csbar-next',
        type: 'button',
        x: nextX,
        y: syBar,
        text: nextTxt,
        disabled: totalM === 0,
        buttonSurface: 'header',
        label: 'следующее совпадение',
        onActivate: () => jumpChatSearchMatch(1),
      },
      {
        id: 'csbar-close',
        type: 'button',
        x: closeX,
        y: syBar,
        text: closeTxt,
        buttonSurface: 'header',
        intent: 'danger',
        label: 'закрыть поиск',
        onActivate: () => closeChatSearch(),
      }
    );
  }
  return items;
}

function paneView(pane) {
  return frame?.nodes.get('pane-' + pane.paneId)?.view;
}

function rememberSelection() {
  const el = frame.getNode('composer')?.el;
  if (el && state.rightView === 'chat' && state.activeKey) {
    state.selection = [el.selectionStart, el.selectionEnd, el.selectionDirection, el.scrollTop];
  }
}

let paneLayoutRestoredOwner = null;
let restoringPaneLayout = false;
let pendingSavedPaneViews = null;
let hasSavedPaneLayout = false;
let paneLayoutSaveTimer = null;

let desktopWindowSlot = 0;
function paneLayoutPrefKey(owner = state.me?.owner) {
  const suffix = desktopWindowSlot ? `.window.${desktopWindowSlot}` : '';
  return owner ? `amadeus.paneLayout.${owner}${suffix}` : '';
}

function serializePaneViews() {
  const out = {};
  for (const id of layout.ids) {
    const pane = panes.get(id);
    if (!pane) continue;
    const spec = { rightView: pane.rightView || 'chat' };
    if (spec.rightView === 'chat') {
      if (pane.activeKey) spec.activeKey = pane.activeKey;
    } else if (spec.rightView === 'artifacts') {
      spec.artifactsTab = pane.artifactsTab === 'files' ? 'files' : 'media';
    } else if (spec.rightView === 'storage') {
      spec.storageRoot = pane.storage?.currentRoot || 'cloud';
      spec.storageRel = pane.storage?.currentRel || '.';
    } else if (spec.rightView === 'viewer') {
      if (pane.viewer?.file?.url && !String(pane.viewer.file.url).startsWith('blob:')) {
        spec.viewerFile = {
          name: pane.viewer.file.name || '',
          title: pane.viewer.file.title || pane.viewer.file.name || '',
          viewerKind: isTextViewerFile(pane.viewer.file) ? 'text' : 'media',
          kind: pane.viewer.file.kind || '',
          source: pane.viewer.file.source || '',
          localPath: pane.viewer.file.localPath || '',
          mime: pane.viewer.file.mime || '',
          size: pane.viewer.file.size || 0,
          url: pane.viewer.file.url,
          downloadUrl: pane.viewer.file.downloadUrl || '',
        };
      }
    }
    const nav = pane.navigation?.serialize?.();
    if (nav && (nav.current || nav.back?.length || nav.forward?.length)) {
      spec.navigation = nav;
    }
    out[String(id)] = spec;
  }
  return out;
}

function savePaneLayout({ debounce = false } = {}) {
  if (restoringPaneLayout || !state.me?.owner) return;
  const write = () => {
    paneLayoutSaveTimer = null;
    if (restoringPaneLayout || !state.me?.owner) return;
    const key = paneLayoutPrefKey(state.me.owner);
    if (!key) return;
    savePref(key, JSON.stringify({
      layout: layout.serialize(),
      panes: serializePaneViews(),
    }));
  };
  clearTimeout(paneLayoutSaveTimer);
  if (debounce) {
    paneLayoutSaveTimer = setTimeout(write, 120);
  } else {
    write();
  }
}

function restoreSavedPaneLayout(owner) {
  pendingSavedPaneViews = null;
  hasSavedPaneLayout = false;
  if (!owner) return false;
  let saved = null;
  try {
    saved = JSON.parse(loadPref(paneLayoutPrefKey(owner), 'null'));
  } catch {
    return false;
  }
  if (!saved || typeof saved !== 'object') return false;
  const nextLayout = new PaneLayout();
  if (!nextLayout.restore(saved.layout)) return false;
  for (const pane of panes.values()) releasePane(pane);
  panes.clear();
  layout = nextLayout;
  editingLayout = false;
  for (const id of layout.ids) createPane(id);
  state = panes.get(layout.active) || panes.get(layout.ids[0]);
  hasSavedPaneLayout = true;
  pendingSavedPaneViews = saved.panes && typeof saved.panes === 'object' ? saved.panes : {};
  return true;
}

async function restorePendingPaneViews(epoch) {
  if (!hasSavedPaneLayout) return false;
  const savedPanes = pendingSavedPaneViews;
  pendingSavedPaneViews = null;
  if (!savedPanes || typeof savedPanes !== 'object') return true;
  const targetActiveId = layout.active;
  const keepNarrow = isMobileClient() && state.narrowSidebarOpen;
  const validSessionKeys = new Set(state.sessions.map((s) => s.key));
  const selfKey = selfChatKey();
  if (selfKey) validSessionKeys.add(selfKey);
  const consoleAllowed = Boolean(state.me?.consoleEnabled || (state.workspaces && state.workspaces.length));
  const isChatValid = (k) => Boolean(k && (validSessionKeys.has(k) || isLegacySessionKey(k)));
  const isViewValid = (v) => v !== 'console' || consoleAllowed;
  const tasks = [];
  restoringPaneLayout = true;
  try {
    for (const id of layout.ids) {
      const spec = savedPanes[String(id)];
      if (!spec || typeof spec !== 'object') continue;
      const pane = panes.get(id);
      if (!pane) continue;
      layout.active = id;
      state = pane;
      if (spec.rightView === 'storage') {
        tasks.push(String(spec.storageRoot).startsWith('pc:owner:') ? openStorageView('.', '', 'cloud')
          : openStorageView(spec.storageRel || '.', '', spec.storageRoot || 'cloud'));
      } else if (spec.rightView === 'artifacts') {
        tasks.push(openArtifactsView(spec.artifactsTab || 'media'));
      } else if (spec.rightView === 'console') {
        if (consoleAllowed) openConsoleView();
      } else if (spec.rightView === 'plugins') {
        tasks.push(openPluginsView());
      } else if (spec.rightView === 'web-artifacts') {
        tasks.push(openWebArtifacts());
      } else if (spec.rightView === 'snapshots') {
        tasks.push(openSnapshotsView());
      } else if (spec.rightView === 'viewer') {
        const restored = spec.viewerFile?.url
          ? (isTextViewerFile(spec.viewerFile)
              ? { ...spec.viewerFile, viewerKind: 'text', kind: 'text', loading: true, error: '', content: '' }
              : spec.viewerFile)
          : undefined;
        openViewerView(restored);
      } else if (spec.rightView === 'chat' && spec.activeKey) {
        if (isChatValid(spec.activeKey)) {
          tasks.push(selectSession(spec.activeKey));
        }
      } else if (spec.rightView && spec.rightView !== 'chat') {
        pane.navigation.visit(spec.rightView);
        pane.rightView = spec.rightView;
      }
      if (spec.navigation) {
        pane.navigation.restore(spec.navigation);
        pane.navigation.prune({ isChatValid, isViewValid });
        pane.navigation.reconcileCurrent(pane.rightView, pane.rightView === 'chat' ? pane.activeKey : null);
      }
    }
  } finally {
    layout.active = panes.has(targetActiveId) ? targetActiveId : layout.ids[0];
    state = panes.get(layout.active);
    if (keepNarrow) state.narrowSidebarOpen = true;
    restoringPaneLayout = false;
  }
  draw();
  if (tasks.length) await Promise.allSettled(tasks);
  if (epoch !== state.authEpoch || !state.authed) return true;
  if (panes.size === 1 && !state.activeKey && state.rightView === 'chat' && state.sessions.length && !isMobileClient()) {
    await selectSession(state.sessions[0].key);
  } else if (state.activeKey && state.rightView === 'chat') {
    syncDesktopFolderForSession(activeSession());
  }
  savePaneLayout();
  return true;
}

function activatePane(id) {
  if (id === state.paneId || !panes.has(id)) return;
  if (state.activeKey) manualUnreadByKey.delete(state.activeKey);
  activeMessageQuote = null;
  rememberSelection();
  frame.closeMenus();
  layout.active = id;
  state = panes.get(id);
  if (state.activeKey && !isLegacyActive()) {
    state.composerText = state.draftsBySession[state.activeKey] ?? state.composerText;
    syncPanesForSessionDraft(state.activeKey, { syncText: false, syncAttachments: true });
  }
  state.composerClearFlag = true;
  const session = activeSession();
  if (session && state.rightView === 'chat') syncDesktopFolderForSession(session);
  if (state.rightView === 'viewer') lastViewerPaneId = id;
  savePaneLayout();
  draw();
  const el = frame.getNode('composer')?.el;
  if (el && state.selection) {
    const [start, end, direction, top] = state.selection;
    el.setSelectionRange(start, end, direction);
    el.scrollTop = top;
  }
  // Switching panes inside the same window does not fire window.focus.
  focusComposerOnActivation();
}

function togglePaneEditor() {
  if (!editingLayout && !layout.choices().length) return;
  frame.closeMenus();
  editingLayout = !editingLayout;
  state.narrowSidebarOpen = false;
  draw();
}

function openInNewPane(openFn) {
  const choice = layout.nextChoice();
  const id = choice ? layout.add(choice) : null;
  if (!id) {
    showNotice('негде открыть новое окно');
    return false;
  }
  createPane(id);
  editingLayout = false;
  activatePane(id);
  openFn();
  savePaneLayout();
  return true;
}

function closePane(id) {
  if (layout.ids.length === 1) return;
  const pane = panes.get(id);
  layout.remove(id);
  if (layout.active !== state.paneId) activatePane(layout.active);
  releasePane(pane);
  chatScrollStore.forgetPane(id);
  panes.delete(id);
  savePaneLayout();
  draw();
}

function releasePane(pane) {
  rememberBeforeLeavingChat(pane);
  pane.historyEpoch++;
  clearInterval(pane.streamWatchdog);
  cancelAnimationFrame(pane.streamRevealRaf);
  pane.scrollJump?.dispose();
  if (pane.viewer?.ownedBlobUrl) {
    const blobUrl = pane.viewer.ownedBlobUrl;
    pane.viewer.ownedBlobUrl = '';
    cleanupUnusedBlobUrl(blobUrl);
  }
  if (lastViewerPaneId === pane.paneId) lastViewerPaneId = null;
  clearTimeout(pane.highlightTimer);
  if (pane.voiceRec.status === 'recording') stopVoiceRecording(true, pane.voiceRec);
  const consoleSess = pane.console?.session;
  const remoteId = consoleSess?.remoteId || '';
  if (consoleSess?.localId) closeLocalConsoleSession(consoleSess.localId);
  if (remoteId) closeRemoteConsoleSession(remoteId);
  const consoleWin = consoleFrames.get(pane.paneId);
  if (consoleWin) {
    try {
      consoleWin.postMessage(
        { type: 'amadeus-console-disconnect', alreadyClosed: Boolean(remoteId) },
        window.location.origin,
      );
    } catch {}
  }
  consoleFrames.delete(pane.paneId);
}

function navigatePane(pane, direction) {
  if (pane !== state) return;
  rememberBeforeLeavingChat(pane);
  const entry = pane.navigation.move(direction);
  if (!entry) return;
  if (entry.view === 'chat') return selectSession(entry.key);
  if (entry.view === 'console') return openConsoleView();
  if (entry.view === 'storage') return openStorageView();
  if (entry.view === 'web-artifacts') return openWebArtifacts();
  if (entry.view === 'snapshots') return openSnapshotsView();
  if (entry.view === 'plugins') return openPluginsView();
  if (entry.view === 'viewer') return openViewerView();
  if (entry.view === 'artifacts') return openArtifactsView();
  state.narrowSidebarOpen = false;
  state.rightView = entry.view;
  savePaneLayout();
  draw();
}

function buildPaneNavigation(pane, items) {
  if (!pane.navigation.back.length && !pane.navigation.forward.length) return 0;
  let inset = 0;
  for (const [direction, text, label] of [['back', '[←]', 'назад'], ['forward', '[→]', 'вперёд']]) {
    const width = textWidth(text);
    items.push({ id: 'pane-' + direction, type: 'button', x: 2 + inset, y: 1, width, text, label, buttonSurface: 'header',
      disabled: !pane.navigation[direction].length, onActivate: () => navigatePane(pane, direction) });
    inset += width;
  }
  const divX = 2 + inset;
  items.push(
    { id: 'pane-nav-div-top', type: 'text', x: divX, y: 0, text: '┬', color: PALETTE.line },
    { id: 'pane-nav-divider', type: 'text', x: divX, y: 1, text: '│', color: PALETTE.line },
    { id: 'pane-nav-div-bot', type: 'text', x: divX, y: 2, text: '┴', color: PALETTE.line },
  );
  return inset + 2;
}

function describeComposer(pane) {
  const session = activeSession(pane);
  const self = isSelfChatActive(pane);
  const legacy = Boolean(isLegacySessionKey(pane.activeKey) || session?.legacy);
  const unavailable = !self && !legacy && isSessionNodeUnavailable(session);
  return paneComposer(pane, session, self, legacy,
    editingLayout, session && pane.rightView === 'chat' ? activeThinkingOptions(session) : [], unavailable);
}

function buildPaneWorkspace(rect, consoleRects = null) {
  paneGeometry = layout.geometry(rect, editingLayout);
  const positions = paneDrag.panePositions(paneGeometry);
  const { controls, dividers, grid } = paneGeometry;
  const canClose = layout.ids.length > 1;
  const headerReserve = canClose ? 3 : 0;
  const items = [];
  for (const { id, x, y, width, height } of positions) {
    const pane = panes.get(id);
    const active = layout.active === id;
    const chat = pane.rightView === 'chat';
    const builtinView = ['chat', 'console', 'storage', 'plugins', 'web-artifacts', 'snapshots', 'artifacts', 'viewer'].includes(pane.rightView);
    const title = chat ? (isSelfChatActive(pane) ? 'самочат' : activeSession(pane)?.title || '')
      : viewTitle(pane);
    const nav = [];
    const headerInset = editingLayout ? 0 : buildPaneNavigation(pane, nav);
    let content;
    if (chat) {
      const chatPaneSpan = perfTracer.begin('buildChatPane');
      content = buildChatPane(pane, width, height, headerReserve, headerInset);
      perfTracer.end(chatPaneSpan);
    } else if (pane.rightView === 'console') {
      const sheet = resolvePaneSheet(pane, width, height, 4);
      if (consoleRects && pane.console.session) {
        const bodyBottom = sheet ? sheet.dividerY : height - 1;
        const bodyH = Math.max(1, bodyBottom - 3);
        const screenRect = { x: x + 1, y: y + 3, width: Math.max(1, width - 2), height: bodyH };
        consoleRects.set(id, screenRect);
        pane.console.lastRect = screenRect;
      }
      content = buildConsolePaneItems(
        { loadConsoleDevices, connectConsole, disconnectConsole, enableLocalConsole },
        pane,
        width,
        height,
        headerReserve,
        headerInset,
        sheet,
      );
    } else if (pane.rightView === 'web-artifacts') {
      content = webPane.build(width, height, headerReserve, headerInset, resolvePaneSheet(pane, width, height, 4));
    } else if (pane.rightView === 'snapshots') {
      content = snapshotsPane.build(width, height, headerReserve, headerInset, resolvePaneSheet(pane, width, height, 4));
    } else if (pane.rightView === 'plugins') {
      const sheet = resolvePaneSheet(pane, width, height, pane.pluginsSearch?.open ? 6 : 4);
      content = buildPluginsPaneItems(getUiCtx(pane), pane, width, height, headerReserve, headerInset, sheet);
    } else if (pane.rightView === 'viewer') {
      content = buildViewerPaneItems(getUiCtx(pane), pane, width, height, headerReserve, headerInset);
    } else if (!builtinView) {
      const titleX = 2 + headerInset;
      const titleW = Math.max(1, width - 2 - headerReserve - titleX);
      content = [
        { id: 'box-plugin-pane', type: 'box', x: 0, y: 0, width, height, color: PALETTE.line, dividers: [2] },
        ...(title ? [{ id: 'plugin-pane-title', type: 'text', x: titleX, y: 1, width: titleW, text: fitText(title, titleW, true), color: PALETTE.foreground }] : []),
      ];
    } else {
      const sheet = resolvePaneSheet(pane, width, height, pane.rightView === 'storage' ? 6 : 4);
      if (pane.rightView === 'storage') syncStorageWorkspaceRoots(pane.storage);
      content = buildArtifactsPaneItemsMod(getUiCtx(pane), 0, 0, width, height, headerReserve, headerInset, sheet);
      if (pane.rightView === 'storage') enhanceStorageWsItems(content, pane.storage);
      if (sheet) content.push(...sheet.items);
    }
    content.push(...nav);
    if (editingLayout) {
      content = content.filter(item => item.y !== 1);
      const titleW = width - headerReserve - 4;
      if (title && titleW > 0) content.push({ id: 'pane-title', type: 'text', x: 2, y: 1, width: titleW, text: title, color: PALETTE.foreground });
    }
    if (canClose) {
      content.push({ id: 'pane-close', type: 'button', x: width - 4, y: Math.min(1, height - 1),
        width: 3, fullHitWidth: true, text: '[×]', label: 'закрыть окно', buttonSurface: 'header', onActivate: () => closePane(id) });
    }
    items.push({ id: 'pane-' + id, type: 'pane', x, y, width, height, active, label: title || 'пустое окно', items: content, composer: describeComposer(pane),
      actionId: 'pane-close', inactive: !editingLayout && !active, locked: editingLayout, onActivate: () => activatePane(id) });
  }
  for (const divider of dividers) {
    items.push({ id: 'pane-divider-' + divider.axis, type: 'splitter', ...divider, color: PALETTE.dim,
      onDoubleClick: () => {
        layout.swapAcrossDivider(divider.axis);
        savePaneLayout();
        draw();
      },
      onDrag: coordinate => {
        layout.moveDivider(divider.axis, coordinate, grid);
        savePaneLayout({ debounce: true });
        draw();
      } });
  }
  for (const c of controls) {
    const vertical = c.axis === 'x';
    items.push({ id: 'pane-add-' + [c.axis, c.side, c.target ?? 'all'].join('-'), type: 'button',
      x: c.x, y: c.y, width: c.width, height: c.height, fullHitWidth: true, framed: true, fill: '+',
      text: '+', bg: PALETTE.background, borderColor: PALETTE.line, color: PALETTE.muted,
      label: 'добавить окно ' + (vertical ? (c.side ? 'справа' : 'слева') : (c.side ? 'снизу' : 'сверху')) + (c.target === null ? ' для всей области' : ''),
      onActivate: () => {
        const id = layout.add(c);
        if (!id) return;
        createPane(id);
        editingLayout = false;
        savePaneLayout();
        draw();
      } });
  }
  return items;
}

function buildModalOverlay() {
  const modal = visiblePairing() || state.modal;
  const overlay = modal?.kind === 'plugin-install'
    ? pluginInstallOverlay(state, modal)
    : buildModalOverlayMod(getUiCtx(), modal);
  if (overlay && overlay.type === 'overlay') {
    const isDesktop = Boolean(getNative());
    overlay.scrimTopRows = Math.max(Number(overlay.scrimTopRows || 0), isDesktop ? 1 : 0);
    if (isDesktop) {
      overlay.y = Math.max(1, Number(overlay.y || 1));
      overlay.keepInteractiveIds = ['win-min', 'win-max', 'win-close', 'win-drag'];
    } else {
      overlay.y = Math.max(0, Number(overlay.y || 0));
      delete overlay.keepInteractiveIds;
    }
    if (Array.isArray(overlay.items) && overlay.width > 4) {
      for (const it of overlay.items) {
        if (it && it.type === 'scroll' && it.axis !== 'x' && !it.fixedWidth && typeof it.x === 'number' && typeof it.width === 'number') {
          if (it.x + it.width >= overlay.width - 5) {
            it.width = Math.max(2, overlay.width - it.x);
          }
        }
      }
    }
  }
  return overlay;
}

function buildMainItems() {
  const cols = state.cols;
  const rows = state.rows;
  const panelTop = 1;
  const statusY = rows - 1;
  const panelBottom = statusY - 1;
  const panelH = Math.max(10, panelBottom - panelTop + 1);

  const dockedWidth = state.sidebarManuallyCollapsed ? 0 : dockedSidebarWidth();
  const collapsed = dockedWidth === 0;
  state.sidebarCollapsed = collapsed;
  if (!collapsed) state.narrowSidebarOpen = false;
  const narrowSwap = collapsed && Boolean(state.narrowSidebarOpen);
  const sidebarW = narrowSwap ? Math.max(20, cols - 1) : dockedWidth;
  const splitterX = sidebarW;
  const rightX = collapsed ? 1 : splitterX + 1;
  const rightW = Math.max(18, cols - rightX);

  // The composer grows with wrapped text until it reaches its available height.
  // All composer action buttons are stacked strictly in a single left-aligned column!
  const chatSelected = state.rightView === 'chat' && Boolean(state.activeKey);
  const consoleSelected = state.rightView === 'console';
  const consoleReady = consoleSelected && state.console.session?.status === 'ready';
  const consoleFavsOpen = consoleSelected && !editingLayout && Boolean(state.console.favoritesOpen);
  const activeSessForLayout = chatSelected ? activeSession() : null;
  const legacyComposerActive = chatSelected && Boolean(isLegacySessionKey(state.activeKey) || activeSessForLayout?.legacy);
  const nodeUnavailableComposerActive = chatSelected && !legacyComposerActive && !isSelfChatActive() && isSessionNodeUnavailable(activeSessForLayout);
  const isStreamingNow = chatSelected && Boolean(state.streamingRunId);
  const hasDeferredQueue = isStreamingNow && getQueueForSession(state.activeKey).length > 0;
  const showComposerSelfBtn = !isSelfChatActive();
  const attachBtnText = '[прикрепить]';
  const sendBtnText = isStreamingNow ? '[стоп]' : '[отправить]';
  const selfBtnText = '[в самочат]';
  const consoleBtnText = '[в консоль]';
  const favAddBtnText = '[в избранное]';
  const favListBtnText = consoleFavsOpen ? '[● избранное]' : '[избранное]';
  const sendNowBtnText = '[отправить сейчас]';
  const sendLaterBtnText = '[отправить потом]';
  const sendTogetherBtnText = '[отправить вместе]';
  const sendMoreLaterBtnText = '[отправить ещё позже]';
  const attachBtnW = textWidth(attachBtnText);
  const sendBtnW = textWidth(sendBtnText);
  const selfBtnW = textWidth(selfBtnText);
  const consoleBtnW = textWidth(consoleBtnText);
  const favAddBtnW = textWidth(favAddBtnText);
  const favListBtnW = textWidth(favListBtnText);
  const sendNowBtnW = textWidth(sendNowBtnText);
  const sendLaterBtnW = textWidth(sendLaterBtnText);
  const sendTogetherBtnW = textWidth(sendTogetherBtnText);
  const sendMoreLaterBtnW = textWidth(sendMoreLaterBtnText);
  const rightBtnsW = consoleSelected
    ? Math.max(consoleBtnW, selfBtnW, favAddBtnW, favListBtnW)
    : isStreamingNow
      ? hasDeferredQueue
        ? Math.max(attachBtnW, sendBtnW, sendTogetherBtnW, sendMoreLaterBtnW, showComposerSelfBtn ? selfBtnW : 0)
        : Math.max(attachBtnW, sendBtnW, sendNowBtnW, sendLaterBtnW, showComposerSelfBtn ? selfBtnW : 0)
      : Math.max(attachBtnW, sendBtnW, showComposerSelfBtn ? selfBtnW : 0);
  const btnColX = rightX + rightW - rightBtnsW - 2;
  const inputW = Math.max(12, rightW - rightBtnsW - 6);
  const topBtnCount = 1 + (showComposerSelfBtn ? 1 : 0);
  const minComposerRows = isStreamingNow ? topBtnCount + 3 : 5;
  const hasAtts = chatSelected && !legacyComposerActive && state.pendingAttachments.length > 0;
  const attachRows = hasAtts ? COMPOSER_ATTACH_ROWS : 0;
  const showVoiceBtn = chatSelected && !legacyComposerActive && !nodeUnavailableComposerActive;
  const voiceRows = showVoiceBtn ? 1 : 0;
  const maxComposerRows = Math.max(minComposerRows, Math.min(16 + voiceRows, panelH - 8 - attachRows - 2));
  const rowsForText = (text, rich = false) => {
    const shown = rich && text ? composerDisplayText(text) : text;
    return Math.min(maxComposerRows, Math.max(minComposerRows, (shown ? wrapWords(shown, inputW).length : 1) + voiceRows));
  };
  const composerRows = consoleFavsOpen
    ? Math.min(maxComposerRows, Math.max(minComposerRows, Math.min(8, state.consoleFavorites.length || 1)))
    : rowsForText(consoleSelected ? state.console.inputText : chatSelected ? state.composerText : '', chatSelected && !consoleSelected);

  const legInnerW = Math.max(12, rightW - 4);
  const legSnippetText = legacyComposerActive
    ? activeSessForLayout?.legacyRef ||
      activeSessForLayout?.legacySnippet ||
      'amadeus://legacy/' + String(state.activeKey || '').replace(/^legacy:/, '')
    : '';
  const legIntroLines = legacyComposerActive
    ? [
        ...wrapWords('прошу прощения, это диалог из старой версии Amadeus', legInnerW),
        ...wrapWords('ты можешь на него сослаться в другом диалоге:', legInnerW),
      ]
    : [];
  const legSnippetLines = legacyComposerActive ? wrapWords(legSnippetText, Math.max(8, legInnerW - 2)) : [];
  const composerBoxH = legacyComposerActive
    ? 2 + legIntroLines.length + (2 + legSnippetLines.length)
    : composerRows + attachRows + 2;
  const composerBoxY = panelBottom - composerBoxH + 1;
  const chatBoxH = Math.max(2, composerBoxY - panelTop);
  // A new column can use the space currently occupied by the docked sidebar.
  layout.fitArea(cols - 1, chatBoxH, getCellMetrics().cellWidth);
  if (editingLayout && !layout.choices().length) editingLayout = false;

  const items = [...buildTitlebarItems()];

  const buildSidebarSplitter = ({ x, hitOnly = false }) => ({
    id: 'sidebar-splitter',
    type: 'splitter',
    x,
    y: panelTop + 1,
    height: Math.max(2, panelH - 2),
    color: PALETTE.dim,
    hitOnly,
    onDragStart: () => {
      state.sidebarDragging = true;
    },
    onDrag: (colX) => {
      const res = resolveSidebarDrag({
        colX,
        collapsed: state.sidebarManuallyCollapsed,
        currentCols: state.sidebarCols,
        computeDockedWidth: (preferred) => dockedSidebarWidth(preferred),
      });
      let changed = false;
      if (res.sidebarCols !== state.sidebarCols) {
        state.sidebarCols = res.sidebarCols;
        savePref(SIDEBAR_PREF_KEY, res.sidebarCols);
        changed = true;
      }
      if (res.collapsed !== state.sidebarManuallyCollapsed) {
        state.narrowSidebarOpen = false;
        state.sidebarManuallyCollapsed = res.collapsed;
        savePref(SIDEBAR_COLLAPSED_KEY, res.collapsed ? '1' : '0');
        changed = true;
      }
      if (changed) draw();
    },
    onDragEnd: () => {
      if (!state.sidebarDragging) return;
      state.sidebarDragging = false;
      if (state.sidebarCollapsed) draw();
    },
  });

  if (collapsed && !narrowSwap) {
    // 1-char vertical strip of '>' — on narrow windows swaps full-screen to dialog list without resizing window
    items.push({
      id: 'btn-expand-sidebar',
      type: 'button',
      x: 0,
      y: panelTop,
      width: 1,
      height: panelH,
      wrap: true,
      fullHitWidth: true,
      text: Array(panelH).fill('>').join('\n'),
      color: PALETTE.dim,
      label: 'развернуть панель диалогов',
      onActivate: () => isNarrowWindow() ? showFullscreenChatList() : setSidebarCollapsed(false),
    });
    if (state.sidebarDragging) {
      // Keep the splitter mounted during an active drag so pulling back right expands the sidebar without releasing.
      items.push(buildSidebarSplitter({ x: 0, hitOnly: true }));
    }
  } else {
    // 1. Left Rounded Panel (Sidebar — full-width when in narrow-window swap mode)
    const gsOpen = Boolean(state.globalSearch?.open);
    const showConsole = state.me?.consoleEnabled || state.pcMount?.consoleActive;
    const searchRow = panelH > 10 ? 3 : 2;
    const createRow = gsOpen ? searchRow + 2 : 3;
    const sessTopOffset = createRow + 2;
    const showWebArtifacts = Boolean(state.me?.webArtifactsEnabled ?? true);
    const navCount = 6 + (showConsole ? 1 : 0) + (showWebArtifacts ? 1 : 0);
    const navStart = panelH - 1 - navCount;
    const scrollNavigation = navStart - 1 <= sessTopOffset;
    const listBottom = scrollNavigation ? panelH - 1 : navStart - 1;
    const sbDividers = [createRow - 1, createRow + 1];
    if (gsOpen && searchRow > 2) sbDividers.unshift(2);
    if (!scrollNavigation) sbDividers.push(listBottom);
    items.push({
      id: 'box-sidebar',
      type: 'box',
      x: 0,
      y: panelTop,
      width: sidebarW,
      height: panelH,
      color: PALETTE.line,
      dividers: sbDividers,
    });

    const limitsOpen = state.modal?.kind === 'limits';
    const limitsText = limitsOpen && sidebarW >= 17 ? '[● лимиты]' : '[лимиты]';
    const branchText = ''; // Temporarily hidden on mobile.
    const afterLimits = 2 + textWidth(limitsText) + 1;
    const minSearchX = afterLimits + (branchText ? textWidth(branchText) + 1 : 0);
    const searchBtn = actionButton('search', {
      id: 'btn-global-search',
      x: 0,
      y: panelTop + 1,
      room: Math.max(3, sidebarW - 2 - minSearchX),
      onActivate: () => {
        if (state.globalSearch.open) closeGlobalSearch();
        else openGlobalSearch();
      },
    });
    const searchBtnX = Math.max(minSearchX, sidebarW - 2 - textWidth(searchBtn.text));
    searchBtn.x = searchBtnX;
    searchBtn.label = 'поиск по всем диалогам';
    const compactCreate = textWidth('[новый диалог] [новый проект]') > sidebarW - 2;
    const dialogText = compactCreate ? '[диалог]' : '[новый диалог]';
    const projectText = compactCreate ? '[проект]' : '[новый проект]';
    const createInset = textWidth(dialogText) + 1 + textWidth(projectText) <= sidebarW - 4 ? 2 : 1;
    const artActive = state.rightView === 'artifacts';
    const storageActive = state.rightView === 'storage';
    items.push(...withButtonSurface('sidebar', [
      {
        id: 'btn-limits',
        type: 'button',
        x: 2,
        y: panelTop + 1,
        text: limitsText,
        color: limitsOpen ? PALETTE.foreground : undefined,
        onActivate: () => openLimitsModal(),
      },
      ...(branchText ? [{
        id: 'btn-branch-mode', type: 'button', text: branchText,
        x: Math.floor((afterLimits + searchBtnX - textWidth(branchText)) / 2),
        y: panelTop + 1,
        label: branchDrag.enabled ? 'выключить перетягивание' : 'включить перетягивание',
        color: branchDrag.enabled ? PALETTE.amber : PALETTE.muted,
        onActivate: () => {
          branchDrag.toggle();
          draw();
        },
      }] : []),
      searchBtn,
      {
        id: 'btn-new-dialog', type: 'button', x: createInset, y: panelTop + createRow,
        text: dialogText, label: 'новый диалог', intent: 'success',
        onActivate: () => openNewDialogModal({ projectId: '' }),
      },
      {
        id: 'btn-new-custom-project', type: 'button', x: sidebarW - createInset - textWidth(projectText), y: panelTop + createRow,
        text: projectText, label: 'новый проект', intent: 'success',
        onActivate: () => {
          refreshNodes().catch(() => {});
          state.modal = {
            kind: 'project-create',
            name: '',
            nodeId: defaultNodeId(state.ungroupedDefaults?.nodeId),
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
    ]));

    if (gsOpen) {
      const gsCloseTxt = '[×]';
      const gsCloseW = textWidth(gsCloseTxt);
      items.push(
        {
          id: 'global-search-in',
          type: 'input',
          x: 2,
          y: panelTop + searchRow,
          width: Math.max(8, sidebarW - gsCloseW - 5),
          value: state.globalSearch.query || '',
          placeholder: 'поиск по диалогам…',
          label: 'поиск по всем диалогам',
          maxLength: 100,
          onInput: (v) => updateGlobalSearchQuery(v),
          onSubmit: () => updateGlobalSearchQuery(state.globalSearch.query || '', true),
        },
        {
          id: 'global-search-close',
          type: 'button',
          x: Math.max(10, sidebarW - gsCloseW - 2),
          y: panelTop + searchRow,
          text: gsCloseTxt,
          buttonSurface: 'sidebar',
          intent: 'danger',
          label: 'закрыть поиск',
          onActivate: () => closeGlobalSearch(),
        }
      );
    }

    // Integrate scrollbar into right border of box-sidebar (x=1, width=sidebarW-1 -> rail on col sidebarW-1)
    const sessScrollW = Math.max(10, sidebarW - 1);
    const sessH = Math.max(1, listBottom - sessTopOffset);
    const sessSpan = perfTracer.begin('buildSessionItems');
    const sessBuilt = buildSessionItems(sessScrollW - 1);
    perfTracer.end(sessSpan, { sessions: state.sessions.length, rows: sessBuilt.contentRows });
    const selfActive = isSelfChatActive();
    const consoleActive = state.rightView === 'console' && !state.pcMount?.consoleActive;
    const webArtActive = state.rightView === 'web-artifacts';
    const snapshotsActive = state.rightView === 'snapshots';
    const pluginsActive = state.rightView === 'plugins';
    const viewerActive = state.rightView === 'viewer';
    const navBtnStyle = (label, active) => active
      ? { text: ' ' + label, color: PALETTE.foreground, bold: true, hoverColor: PALETTE.foreground }
      : { text: `[${label}]` };
    const navItems = [];
    if (showConsole) navItems.push({
      id: 'btn-console', type: 'button', x: 2,
      width: Math.max(10, sidebarW - 4), fullHitWidth: true,
      ...(state.pcMount?.consoleActive
        ? { text: '[закрыть доступ к консоли]' }
        : navBtnStyle('консоль', consoleActive)),
      buttonSurface: 'sidebar',
      onActivate: state.pcMount?.consoleActive ? () => getNative()?.stopConsole() : openConsoleView,
      ...(!state.pcMount?.consoleActive && state.me?.consoleEnabled
        ? { onSecondaryActivate: () => openInNewPane(() => openConsoleView()) }
        : {}),
    });
    navItems.push(
      {
        id: 'btn-selfchat',
        type: 'button',
        x: 2,
        width: Math.max(10, sidebarW - 4),
        fullHitWidth: true,
        ...navBtnStyle('самочат', selfActive),
        buttonSurface: 'sidebar',
        onActivate: () => openSelfChat(),
        onSecondaryActivate: () => {
          if (selfChatKey()) openInNewPane(() => openSelfChat());
        },
      },
      {
        id: 'btn-artifacts',
        type: 'button',
        x: 2,
        width: Math.max(10, sidebarW - 4),
        fullHitWidth: true,
        ...navBtnStyle('галерея', artActive),
        buttonSurface: 'sidebar',
        onActivate: () => openArtifactsView(),
        onSecondaryActivate: () => openInNewPane(() => openArtifactsView()),
      },
      {
        id: 'btn-snapshots',
        type: 'button',
        x: 2,
        width: Math.max(10, sidebarW - 4),
        fullHitWidth: true,
        ...navBtnStyle('снапшоты', snapshotsActive),
        buttonSurface: 'sidebar',
        onActivate: () => openSnapshotsView(),
        onSecondaryActivate: () => openInNewPane(() => openSnapshotsView()),
      },
      ...(showWebArtifacts ? [{
        id: 'btn-web-artifacts', type: 'button', x: 2,
        width: Math.max(10, sidebarW - 4), fullHitWidth: true,
        ...navBtnStyle('пейджес', webArtActive),
        buttonSurface: 'sidebar',
        onActivate: () => openWebArtifacts(),
        onSecondaryActivate: () => openInNewPane(() => openWebArtifacts()),
      }] : []),
      {
        id: 'btn-storage',
        type: 'button',
        x: 2,
        width: Math.max(10, sidebarW - 4),
        fullHitWidth: true,
        ...navBtnStyle('обзор сред', storageActive),
        buttonSurface: 'sidebar',
        onActivate: () => openStorageView(),
        onSecondaryActivate: () => openInNewPane(() => openStorageView()),
      },
      {
        id: 'btn-plugins',
        type: 'button',
        x: 2,
        width: Math.max(10, sidebarW - 4),
        fullHitWidth: true,
        ...navBtnStyle('плагины', pluginsActive),
        buttonSurface: 'sidebar',
        onActivate: () => openPluginsView(),
        onSecondaryActivate: () => openInNewPane(() => openPluginsView()),
      },
      {
        id: 'btn-viewer',
        type: 'button',
        x: 2,
        width: Math.max(10, sidebarW - 4),
        fullHitWidth: true,
        ...navBtnStyle('вьювер', viewerActive),
        buttonSurface: 'sidebar',
        onActivate: () => openViewerView(),
        onSecondaryActivate: () => openInNewPane(() => openViewerView()),
      }
    );

    const sessionRows = sessBuilt.contentRows;
    for (const [i, button] of navItems.entries()) {
      if (scrollNavigation) {
        sessBuilt.items.push({ ...button, x: 1, y: sessBuilt.contentRows++ });
      } else {
        items.push({ ...button, y: panelTop + navStart + i });
      }
    }
    items.push({
      id: 'scroll-sessions', type: 'scroll', x: 1, y: panelTop + sessTopOffset,
      width: sessScrollW, height: sessH, label: 'список диалогов',
      buttonSurface: 'sidebar',
      sessionRows, contentRows: sessBuilt.contentRows, items: sessBuilt.items,
    });

    if (narrowSwap) {
      // Right-edge '<' strip to return back to active dialog without resizing window
      items.push({
        id: 'btn-close-narrow-sidebar',
        type: 'button',
        x: cols - 1,
        y: panelTop,
        width: 1,
        height: panelH,
        wrap: true,
        fullHitWidth: true,
        text: Array(panelH).fill('<').join('\n'),
        color: PALETTE.dim,
        label: 'вернуться к диалогу',
        onActivate: () => {
          state.narrowSidebarOpen = false;
          draw();
        },
      });
    } else {
      // 2. Draggable Vertical Splitter (squeezing below 15 cols collapses sidebar; pulling back right re-expands it)
      items.push(buildSidebarSplitter({ x: splitterX }));
    }
  }

  const visibleConsoleRects = new Map();
  if (!narrowSwap) {
    const wsSpan = perfTracer.begin('buildPaneWorkspace');
    items.push(...buildPaneWorkspace({ x: rightX, y: panelTop, width: rightW, height: chatBoxH }, visibleConsoleRects));
    perfTracer.end(wsSpan, { panes: panes.size });
  }
  for (const pane of panes.values()) {
    if (!pane.console?.session) continue;
    const visibleRect = !narrowSwap && pane.rightView === 'console' ? visibleConsoleRects.get(pane.paneId) : null;
    const r = visibleRect || pane.console.lastRect || {
      x: rightX + 1,
      y: panelTop + 3,
      width: Math.max(1, rightW - 2),
      height: Math.max(1, chatBoxH - 4),
    };
    items.push({
      id: 'console-screen-' + pane.paneId,
      type: 'console',
      x: r.x,
      y: r.y,
      width: r.width,
      height: r.height,
      src: '/app/api/console/view?pane=' + encodeURIComponent(pane.paneId),
      bg: PALETTE.background,
      hidden: !visibleRect,
      inactive: editingLayout || layout.active !== pane.paneId,
    });
  }
  if (!narrowSwap) {
    const composerStart = items.length;

  const header = items.find(item => item.type === 'pane' && item.active)?.composer ?? describeComposer(state);
  const headerTitle =
      header.kind === 'llm'
        ? ''
        : header.transferable
          ? fitText(header.title, Math.max(4, rightW - 6 - textWidth(rightW < 30 ? '[перенос?]' : '[переместить?]')), true)
          : fitText(header.title, rightW - 5, true);
  const box = {
    id: 'box-composer',
    type: 'box',
    x: rightX,
    y: composerBoxY,
    width: rightW,
    height: composerBoxH,
    title: hasAtts ? '' : headerTitle,
    titleColor: PALETTE.muted,
    color: PALETTE.line,
    ...(hasAtts ? { dividers: [attachRows] } : {}),
  };
  const controlsBox = composerHeaderBox(box, attachRows);
  items.push(box);
  if (hasAtts && headerTitle) {
    const titleStr = ' ' + fitText(headerTitle, Math.max(0, rightW - 4)) + ' ';
    items.push({
      id: 'composer-divider-title',
      type: 'text',
      x: rightX + 2,
      y: controlsBox.y,
      width: textWidth(titleStr),
      text: titleStr,
      color: PALETTE.muted,
    });
  }
  if (header.transferable && activeSessForLayout && !editingLayout) {
    const trBtnTxt = rightW < 30 ? '[перенос?]' : '[переместить?]';
    const trX = rightX + 4 + textWidth(headerTitle);
    if (trX + textWidth(trBtnTxt) <= rightX + rightW - 2) {
      items.push({
        id: 'btn-composer-transfer', buttonSurface: 'composer',
        type: 'button',
        x: trX,
        y: controlsBox.y,
        text: trBtnTxt,
        intent: 'success',
        label: 'перенести диалог',
        onActivate: () => openTransferDialogModal(activeSessForLayout),
      });
    }
  }
  if (header.kind === 'llm') {
    items.push(...composerMenus(header, activeSessForLayout, sessionModels(activeSessForLayout), controlsBox, patchActiveSession,
      state.me?.devices, openWorkspaceModal));
  }

  if (legacyComposerActive) {
    let ly = composerBoxY + 1;
    const lx = rightX + 2;
    legIntroLines.forEach((line, li) => {
      items.push({
        id: `leg-intro-${li}`,
        type: 'text',
        x: lx,
        y: ly++,
        width: legInnerW,
        text: line,
        color: PALETTE.muted,
      });
    });

    const copyKey = `legacy-ref:${state.activeKey || ''}`;
    const isCopied = state.copiedCodeKey === copyKey;
    const copyTxt = isCopied ? '[скопировано]' : '[копировать]';
    const copyW = textWidth(copyTxt);
    const snipBoxW = legInnerW;
    const snipTopW = Math.min(snipBoxW, Math.max(SHORT_BUBBLE_FRAME_W, 2 + copyW));
    const ruleW = Math.max(1, snipTopW - 1 - copyW);
    const headAreaW = Math.max(1, snipTopW - copyW);
    const snipTailW = Math.min(SHORT_BUBBLE_BTN_TAIL, Math.max(0, snipBoxW - (headAreaW + copyW)));
    const snipBotW = Math.max(2, Math.min(snipBoxW, SHORT_BUBBLE_FRAME_W));
    const doCopyLegacyRef = () => {
      copyTextToClipboard(legSnippetText);
      state.copiedCodeKey = copyKey;
      showNotice('ссылка скопирована');
      draw();
      setTimeout(() => {
        if (state.copiedCodeKey === copyKey) {
          state.copiedCodeKey = null;
          draw();
        }
      }, 1800);
    };

    items.push(
      {
        id: 'leg-snip-top',
        type: 'text',
        x: lx,
        y: ly,
        width: headAreaW,
        text: '╭' + '─'.repeat(ruleW),
        color: PALETTE.dim,
      },
      {
        id: 'btn-copy-legacy-ref',
        type: 'button',
        x: lx + headAreaW,
        y: ly,
        text: copyTxt,
        color: PALETTE.dim,
        label: 'скопировать ссылку на архивный диалог',
        onActivate: doCopyLegacyRef,
      }
    );
    if (snipTailW > 0) {
      items.push({
        id: 'leg-snip-tail',
        type: 'text',
        frameChrome: true,
        x: lx + headAreaW + copyW,
        y: ly,
        width: snipTailW,
        text: '─'.repeat(snipTailW),
        color: PALETTE.dim,
      });
    }
    ly++;

    legSnippetLines.forEach((cl, li) => {
      items.push({
        id: `leg-snip-ln-${li}`,
        type: 'rich',
        x: lx,
        y: ly++,
        width: snipBoxW,
        runs: [
          { text: '│ ', color: PALETTE.dim },
          { text: cl, color: PALETTE.foreground },
        ],
      });
    });

    items.push({
      id: 'leg-snip-bot',
      type: 'text',
      x: lx,
      y: ly,
      width: snipBotW,
      text: '╰' + '─'.repeat(Math.max(1, snipBotW - 1)),
      color: PALETTE.dim,
    });
  } else {
  if (hasAtts) {
    const attachStrip = buildComposerAttachmentItems({
      attachments: state.pendingAttachments,
      x: rightX + 1,
      y: composerBoxY,
      width: Math.max(1, rightW - 2),
      railPosition: 'top',
      palette: PALETTE,
      formatBytes,
      onRemove: (att) => {
        att._removed = true;
        att.abortController?.abort();
        revokeAttachmentPreview(att);
        state.pendingAttachments = state.pendingAttachments.filter((x) => x.id !== att.id);
        if (state.activeKey && !isLegacyActive()) {
          const upList = state.uploadingAttachmentsBySession[state.activeKey];
          if (Array.isArray(upList)) {
            const nextUp = upList.filter((x) => x.id !== att.id);
            if (nextUp.length) state.uploadingAttachmentsBySession[state.activeKey] = nextUp;
            else delete state.uploadingAttachmentsBySession[state.activeKey];
          }
          const ready = state.pendingAttachments.filter((x) => x.status === 'ready');
          setSessionDraftAttachments(state.activeKey, ready, { syncServer: true, immediate: true, syncPanes: true });
        }
        draw();
      },
      onPreview: (att, mediaSrc) => {
        openAttachmentInViewer(att, mediaSrc);
      },
      onQuote: (att) => {
        insertQuoteForAttachment(att);
      },
    });
    if (attachStrip) items.push(attachStrip);
  }

  const hasReadyFiles = state.pendingAttachments.some((a) => a.status === 'ready');
  const canSendComposer = Boolean(state.composerText.trim()) || hasReadyFiles;
  const hasConsoleText = Boolean(state.console.inputText.trim());
  const vr = state.voiceRec;
  const textareaH = showVoiceBtn ? Math.max(1, composerRows - 1) : composerRows;
  const quoteSel = chatSelected && !legacyComposerActive && isComposerActiveForQuote() ? activeMessageQuote : null;

  if (consoleFavsOpen) {
    const hoverOnly = window.matchMedia('(hover: hover)').matches;
    const favScrollW = Math.max(10, inputW + 1);
    const favBuilt = buildConsoleFavoritesItems({
      favorites: state.consoleFavorites,
      width: favScrollW - 1,
      activeCommand: state.console.inputText,
      hoverOnly,
      PALETTE,
      onSelect: (cmd) => {
        state.console.inputText = cmd;
        state.console.inputClearFlag = true;
        state.console.favoritesOpen = false;
        draw();
        setTimeout(() => frame.focus('composer'), 0);
      },
      onMove: (index, step) => moveSavedConsoleFavorite(index, step),
      onRemove: (index) => removeSavedConsoleFavorite(index),
    });
    items.push({
      id: 'scroll-console-favs',
      type: 'scroll',
      x: rightX + 2,
      y: composerBoxY + 1,
      width: favScrollW,
      height: composerRows,
      label: 'избранные команды',
      buttonSurface: 'composer',
      contentRows: favBuilt.contentRows,
      items: favBuilt.items,
    });
  } else {
  items.push({
    id: 'composer',
    type: 'textarea',
    nativeText: true,
    x: rightX + 2,
    richTokens: chatSelected && !consoleSelected,
    richComposerFactory: createRichComposerController,
    richTokenPalette: PALETTE,
    onTokenActivate: (tok) => {
      const url = String(tok?.href || '').trim();
      const label = String(tok?.label || tok?.display || '').trim();
      if (!url) return;
      if (/^amadeus:\/\/(?:chat|legacy|self)\//i.test(url)) {
        openChatRef(url, label);
      } else if (/^conversation:\/\//i.test(url)) {
        const convId = url.replace(/^conversation:\/\//i, '').replace(/[/?#].*$/, '').trim();
        openConversationLink?.(convId, label || 'разговор');
      } else if (/^https?:\/\//i.test(url)) {
        openWebLink(url);
      } else if (/^explorer:\/\//i.test(url)) {
        let target = url.replace(/^explorer:\/\//i, '');
        try { target = decodeURIComponent(target); } catch {}
        openExplorerLink?.({ path: target, label: label || target });
      } else if (/^file:\/\//i.test(url)) {
        let cleanPath = url.replace(/^file:\/\/\/(?=[A-Za-z]:)/i, '').replace(/^file:\/\//i, '').replace(/[#?].*$/, '');
        try { cleanPath = decodeURIComponent(cleanPath); } catch {}
        const base = cleanPath.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
        const pendingHit = state.pendingAttachments.find((a) => a && (a.name === base || (a.relPath && cleanPath.endsWith(a.relPath))));
        if (pendingHit) {
          openAttachmentInViewer(pendingHit, pendingHit.previewUrl || pendingHit.url || '');
        } else {
          openCloudFileByPath?.(cleanPath, label || base);
        }
      } else if (parseExternalAppUrl(url)) {
        openExternalAppLink(url);
      }
    },
    y: composerBoxY + 1 + attachRows,
    width: inputW,
    height: textareaH,
    value: consoleSelected ? state.console.inputText : chatSelected ? state.composerText : '',
    forceClear: consoleSelected ? state.console.inputClearFlag : state.composerClearFlag,
    noUnderline: true,
    placeholder: header.placeholder,
    label: consoleSelected ? 'поле ввода команды для консоли' : 'поле ввода сообщения',
    enterNewline: isMobileClient(),
    enterKeyHint: isMobileClient() ? 'enter' : 'send',
    disabled: consoleSelected ? false : (!state.activeKey || vr.status !== 'idle'),
    inlineAction: quoteSel
      ? {
          key: `${quoteSel.paneId}:${quoteSel.chatRef}:${quoteSel.msgNum}:${quoteSel.text}`,
          text: '[tab: цитата]',
          shortText: '[цитата]',
          color: resolveQuoteActionColor(PALETTE),
          keepSelection: true,
          label: 'цитировать выделенный текст (Tab)',
          onActivate: () => applyMessageQuoteToComposer(resolveCurrentMessageQuote() || quoteSel),
        }
      : null,
    onInput: (v) => {
      if (state.rightView === 'console') {
        const hadAnyText = state.console.inputText.length > 0;
        const hadText = Boolean(state.console.inputText.trim());
        const prevRows = rowsForText(state.console.inputText);
        state.console.inputText = v;
        state.console.inputClearFlag = false;
        const hasAnyText = v.length > 0;
        const hasText = Boolean(v.trim());
        const nextRows = rowsForText(v, state.rightView !== 'console');
        if (nextRows !== prevRows || hadText !== hasText || hadAnyText !== hasAnyText) draw();
        return;
      }
      const hadAnyText = state.composerText.length > 0;
      const hadText = Boolean(state.composerText.trim());
      const prevRows = rowsForText(state.composerText, true);
      state.composerText = v;
      state.composerClearFlag = false;
      if (state.activeKey && !isLegacyActive()) {
        scheduleDraftSave(state.activeKey, v, 350);
      }
      const hasAnyText = v.length > 0;
      const hasText = Boolean(v.trim());
      const nextRows = rowsForText(v, true);
      if (nextRows !== prevRows || hadText !== hasText || hadAnyText !== hasAnyText) draw();
    },
    onSubmit: (_, meta) => {
      const action = resolveComposerSubmitAction({
        rightView: state.rightView,
        consoleReady: state.console.session?.status === 'ready',
        hasConsoleText: Boolean(state.console.inputText.trim()),
        hasText: Boolean(state.composerText.trim()),
        hasReadyAttachment: state.pendingAttachments.some((a) => a.status === 'ready'),
        hasUploadingAttachment: state.pendingAttachments.some((a) => a.status === 'uploading'),
        streaming: Boolean(state.streamingRunId),
        hasQueued: Boolean(state.activeKey && getQueueForSession(state.activeKey).length > 0),
        sendNow: Boolean(meta?.sendNow),
      });
      if (action === 'console') sendComposerToConsole();
      else if (action === 'send-now') sendNowFromComposer();
      else if (action === 'enqueue') enqueueComposerMessage();
      else if (action === 'send') { if (!nodeUnavailableComposerActive) sendMessage(); }
    },
  });
  state.composerClearFlag = false;
  state.console.inputClearFlag = false;
  }

  if (showVoiceBtn) {
    const voiceY = composerBoxY + composerBoxH - 2;
    if (vr.status === 'recording') {
      const mm = Math.floor((vr.elapsedSec || 0) / 60);
      const ss = String((vr.elapsedSec || 0) % 60).padStart(2, '0');
      const stopTxt = `[● ${mm}:${ss} стоп]`;
      items.push({
        id: 'btn-voice',
        type: 'button',
        x: rightX + 2,
        y: voiceY,
        text: stopTxt,
        buttonSurface: 'composer',
        label: 'остановить запись и расшифровать',
        onActivate: () => stopVoiceRecording(false),
      });
      const cancelX = rightX + 2 + textWidth(stopTxt) + 2;
      if (cancelX + textWidth('[отмена]') < btnColX - 1) {
        items.push({
          id: 'btn-voice-cancel',
          type: 'button',
          x: cancelX,
          y: voiceY,
          text: '[отмена]',
          buttonSurface: 'composer',
          intent: 'danger',
          label: 'отменить запись голоса',
          onActivate: () => stopVoiceRecording(true),
        });
      }
    } else if (vr.status === 'transcribing') {
      items.push({
        id: 'btn-voice',
        type: 'button',
        x: rightX + 2,
        y: voiceY,
        text: '[расшифровка…]',
        buttonSurface: 'composer',
        disabled: true,
        label: 'расшифровка голосового сообщения',
      });
    } else {
      const voiceTxt = '[войс]';
      items.push({
        id: 'btn-voice',
        type: 'button',
        x: rightX + 2,
        y: voiceY,
        text: voiceTxt,
        buttonSurface: 'composer',
        label: 'записать голосовое сообщение',
        onActivate: () => startVoiceRecording(),
      });
      const micX = rightX + 2 + textWidth(voiceTxt) + 2;
      const availMicW = btnColX - 2 - micX;
      let micW = 0;
      let micTxt = '';
      let micOptions = null;
      if (availMicW >= 8) {
        const matchedDev = state.micDeviceId
          ? state.audioInputDevices.find((d) => d.deviceId === state.micDeviceId)
          : null;
        const rawMicName = state.micDeviceId
          ? (cleanMicLabel(matchedDev?.label || state.micDeviceLabel) || 'микрофон')
          : 'авто';
        const maxMicLbl = Math.min(8, availMicW - 2);
        const micLbl = fitText(rawMicName, maxMicLbl, true);
        micTxt = `[${micLbl}]`;
        micW = textWidth(micTxt);
        const namedDevs = state.audioInputDevices
          .map((d) => ({ deviceId: d.deviceId, label: cleanMicLabel(d.label) }))
          .filter((d) => d.deviceId && d.label);
        micOptions = [
          {
            text: (!state.micDeviceId ? '● ' : '  ') + 'по умолчанию',
            onActivate: () => selectMicDevice('', ''),
          },
          ...namedDevs.map((d) => ({
            text: (state.micDeviceId === d.deviceId ? '● ' : '  ') + d.label,
            onActivate: () => selectMicDevice(d.deviceId, d.label),
          })),
          ...(!namedDevs.length
            ? [
                {
                  text: '  разрешить список микрофонов',
                  onActivate: () => refreshAudioInputDevices(true),
                },
              ]
            : []),
          {
            text: '  ↻ обновить микрофоны',
            onActivate: () => refreshAudioInputDevices(false),
          },
        ];
      }
      if (micOptions) {
        items.push({
          id: 'btn-mic-select',
          type: 'menu',
          x: micX,
          y: voiceY,
          compact: true,
          text: micTxt,
          width: micW,
          buttonSurface: 'composer',
          label: 'выбрать микрофон',
          options: micOptions,
        });
      }
    }
  }

  // Keep attachment and self-chat at the top, and the send controls against the bottom.
  const topButtons = consoleSelected
    ? [
        {
          id: 'btn-send-self',
          type: 'button',
          text: selfBtnText,
          disabled: !hasConsoleText,
          label: 'отправить текст в самочат',
          onActivate: () => sendConsoleInputToSelfChat(),
        },
        {
          id: 'btn-console-fav-add',
          type: 'button',
          text: favAddBtnText,
          disabled: !hasConsoleText,
          label: 'сохранить команду в избранное',
          onActivate: () => addCurrentConsoleCommandToFavorites(),
        },
        {
          id: 'btn-console-fav-list',
          type: 'button',
          text: favListBtnText,
          label: consoleFavsOpen ? 'вернуться к полю ввода' : 'открыть избранные команды',
          onActivate: () => toggleConsoleFavorites(),
        },
      ]
    : [
        {
          id: 'btn-attach',
          type: 'button',
          text: attachBtnText,
          disabled: !state.activeKey,
          label: 'прикрепить файл (также работает CTRL+V и перетаскивание)',
          ...(nodeUnavailableComposerActive ? { disabled: true, color: PALETTE.dim } : {}),
          onActivate: () => openFilePicker('chat'),
        },
      ];
  if (!consoleSelected && showComposerSelfBtn) {
    topButtons.push({
      id: 'btn-send-self',
      type: 'button',
      text: selfBtnText,
      disabled: !state.activeKey || !canSendComposer,
      label: 'отправить текст и вложения в самочат',
      onActivate: () => sendComposerToSelfChat(),
    });
  }
  const bottomButtons = consoleSelected
    ? [
        {
          id: 'btn-send-console',
          type: 'button',
          text: consoleBtnText,
          disabled: !consoleReady || !hasConsoleText,
          label: 'отправить текст в консоль с enter на конце',
          onActivate: () => sendComposerToConsole(),
        },
      ]
    : isStreamingNow
    ? hasDeferredQueue
      ? [
          {
            id: 'btn-send-together',
            type: 'button',
            text: sendTogetherBtnText,
            disabled: !state.activeKey || !canSendComposer,
            label: 'отправить вместе с предыдущим сообщением в очереди',
            onActivate: () => enqueueComposerMessage({ separate: false }),
          },
          {
            id: 'btn-send-more-later',
            type: 'button',
            text: sendMoreLaterBtnText,
            disabled: !state.activeKey || !canSendComposer,
            label: 'отправить отдельным следующим сообщением после предыдущей очереди',
            onActivate: () => enqueueComposerMessage({ separate: true }),
          },
          {
            id: 'btn-send',
            type: 'button',
            text: sendBtnText,
            intent: 'danger',
            disabled: !state.activeKey,
            onActivate: () => abortRun(),
          },
        ]
      : [
          {
            id: 'btn-send-now',
            type: 'button',
            text: sendNowBtnText,
            disabled: !state.activeKey || !canSendComposer,
            label: 'остановить текущий ответ и отправить сразу',
            onActivate: () => sendNowFromComposer(),
          },
          {
            id: 'btn-send-later',
            type: 'button',
            text: sendLaterBtnText,
            disabled: !state.activeKey || !canSendComposer,
            label: 'поставить сообщение в очередь после текущего ответа',
            onActivate: () => enqueueComposerMessage({ separate: false }),
          },
          {
            id: 'btn-send',
            type: 'button',
            text: sendBtnText,
            intent: 'danger',
            disabled: !state.activeKey,
            onActivate: () => abortRun(),
          },
        ]
    : [
        {
          id: 'btn-send',
          type: 'button',
          text: sendBtnText,
          disabled: !state.activeKey || !canSendComposer,
          ...(nodeUnavailableComposerActive ? { disabled: true, color: PALETTE.dim } : {}), onActivate: () => sendMessage(),
        },
      ];
  const btnTopY = composerBoxY + 1 + attachRows;
  const btnBottomY = composerBoxY + composerBoxH - 2;
  const bottomStartY = btnBottomY - bottomButtons.length + 1;
  topButtons.forEach((btn, bi) => {
    items.push({ ...btn, buttonSurface: 'composer', x: btnColX, y: btnTopY + bi });
  });
  bottomButtons.forEach((btn, bi) => {
    items.push({ ...btn, buttonSurface: 'composer', x: btnColX, y: bottomStartY + bi });
  });
  }
  if ((!chatSelected && !consoleSelected) || editingLayout) {
    for (const item of items.slice(composerStart)) {
      if (['textarea', 'button', 'menu'].includes(item.type)) {
        item.disabled = true;
        item.color = PALETTE.dim;
      }
    }
  }
  }

  // 5. Bottom Footer Status Bar:
  //    Left: ONLY status (connection status / notice / pairing approval)
  //    Right: [музыка:…] spills out of [♪] when space permits ([звуки:…] stays inside [♪]),
  //           datamosh track info shows to the left of [музыка:…] when space permits,
  //           [♪] and [···] are always visible, plus username when space permits
  const userTag = state.me ? state.me.username || state.me.owner : 'подключение…';
  const musicTxt = state.midiWanted ? '[музыка:вкл]' : '[музыка:выкл]';
  const audioMoreTxt = '[♪]';
  const moreTxt = cols >= 40 ? '[настройки]' : '[···]';

  const minLeftReserve = 20;
  const fixedBtnsW = textWidth(audioMoreTxt) + 1 + textWidth(moreTxt);
  const maxMusicW = 1 + textWidth('[музыка:выкл]');
  const eqReserveW = state.midiWanted && state.midiPlaying ? 3 : 0;
  const userReserveW = textWidth(userTag) + 2;

  let sxRight = cols - 1;
  const showUserInline = cols >= 54 && sxRight - userReserveW - fixedBtnsW - maxMusicW - eqReserveW >= minLeftReserve;
  if (showUserInline) {
    sxRight -= textWidth(userTag);
    items.push({ id: 'st-user', type: 'text', x: sxRight, y: statusY, width: Math.max(1, textWidth(userTag)), text: userTag, color: PALETTE.muted });
    sxRight -= 2;
  }

  const footerItems = [];
  sxRight -= textWidth(moreTxt);
  footerItems.push({
    id: 'st-footer-more',
    type: 'button',
    x: sxRight,
    y: statusY,
    text: moreTxt,
    label: 'настройки',
    onActivate: () => openSettingsModal(),
  });

  sxRight -= 1 + textWidth(audioMoreTxt);
  footerItems.push({
    id: 'st-audio-more',
    type: 'button',
    x: sxRight,
    y: statusY,
    text: audioMoreTxt,
    label: 'звук и музыка',
    onActivate: () => {
      state.modal = { kind: 'footer-audio' };
      if (state.musicSource === 'datamosh' && state.midiWanted && !state.radioTrack) {
        datamoshRadio.refreshTrack?.();
      }
      draw();
    },
  });

  const audioAnchorRight = sxRight;
  const showMusicInline = audioAnchorRight - maxMusicW - eqReserveW >= minLeftReserve;
  if (showMusicInline) {
    sxRight -= 1 + textWidth(musicTxt);
    footerItems.push({
      id: 'st-midi',
      type: 'button',
      x: sxRight,
      y: statusY,
      text: musicTxt,
      onActivate: () => toggleMidi(),
    });
  }
  const showEqInline = Boolean(state.midiWanted && state.midiPlaying);
  if (showEqInline) {
    sxRight -= 3;
    footerItems.push({
      id: 'st-audio-eq',
      type: 'text',
      x: sxRight,
      y: statusY,
      width: 2,
      text: state.audioEq || sampleAudioEq(),
      color: PALETTE.amber,
    });
  }

  const maxStatusW = Math.max(0, sxRight - 2);
  const footerStatus = buildFooterStatusItems({
    statusY,
    maxStatusW,
    pendingPairingHidden: Boolean(state.pendingPairing?.hidden),
    notice: state.notice,
    unreadCount: countUnreadNotices(state.notices),
    onOpenPairing: () => { if (state.pendingPairing) state.pendingPairing.hidden = false; draw(); },
    onOpenNotices: () => openNoticesModal(),
  });
  const statusDisplayW = footerStatus.width;
  footerItems.push(...footerStatus.items);
  if (state.musicSource === 'datamosh' && state.midiWanted && state.radioTrack && showMusicInline) {
    const trackStartMin = 1 + (statusDisplayW ? statusDisplayW + 2 : 0);
    const trackEndMax = sxRight - (showEqInline ? 1 : 2);
    const availTrackW = trackEndMax - trackStartMin;
    if (availTrackW >= 12) {
      const trackBtnTxt = `[${state.radioTrack}]`;
      const trackW = Math.min(availTrackW, textWidth(trackBtnTxt));
      footerItems.push({
        id: 'st-radio-track',
        type: 'button',
        x: trackEndMax - trackW,
        y: statusY,
        width: trackW,
        text: trackBtnTxt,
        marquee: true,
        label: 'открыть карточку трека',
        onActivate: () => openRadioTrackModal(),
      });
    }
  }
  items.push(...withButtonSurface('footer', footerItems));

  const overlay = buildModalOverlay();
  if (overlay) {
    items.push(overlay);
  } else if (state.dragOver) {
    const isDesktop = Boolean(getNative());
    const dw = Math.min(cols - 6, 48);
    const dh = 5;
    const dx = Math.floor((cols - dw) / 2);
    const dy = Math.max(isDesktop ? 1 : 0, Math.floor((rows - dh) / 2));
    const dMsg = state.rightView === 'storage'
      ? 'отпусти файлы чтобы загрузить в обзор сред'
      : 'отпусти файлы чтобы прикрепить к диалогу';
    const dInnerW = Math.max(4, dw - 6);
    items.push({
      id: 'drop-overlay',
      type: 'overlay',
      x: dx,
      y: dy,
      width: dw,
      height: dh,
      scrimTopRows: isDesktop ? 1 : 0,
      ...(isDesktop ? { keepInteractiveIds: ['win-min', 'win-max', 'win-close', 'win-drag'] } : {}),
      label: dMsg,
      onDismiss: () => {
        dragDepth = 0;
        state.dragOver = false;
        draw();
      },
      items: [
        { id: 'drop-box', type: 'box', x: 0, y: 0, width: dw, height: dh, color: PALETTE.muted, bg: PALETTE.background },
        {
          id: 'drop-txt',
          type: 'text',
          x: Math.max(3, Math.floor((dw - textWidth(dMsg)) / 2)),
          y: 2,
          width: dInnerW,
          text: fitText(dMsg, dInnerW, true),
          color: PALETTE.foreground,
          bg: PALETTE.background,
        },
      ],
    });
  }
  return items;
}

let lastAnimTickAt = 0;
function hasAnyWorkingPane() {
  for (const p of panes.values()) {
    if (p.streamingRunId || p.loadingHistory || p.loadingSessions) return true;
  }
  return false;
}
function hasAnyWaitingPane() {
  for (const p of panes.values()) {
    if (p.rightView !== 'chat') continue;
    if ((Array.isArray(p.pendingWaits) && p.pendingWaits.length > 0) || p.pendingQuestion?.questions?.length || p.pendingMcpRequest) return true;
  }
  return false;
}
function isTargetWatchedInOpenPane(targetSessionKey) {
  if (!targetSessionKey) return false;
  for (const p of panes.values()) {
    if (p.rightView !== 'chat' || !Array.isArray(p.pendingWaits)) continue;
    for (const w of p.pendingWaits) {
      if (w?.kind === 'chats' && Array.isArray(w.targets) && w.targets.some((t) => t?.sessionKey === targetSessionKey)) {
        return true;
      }
    }
  }
  return false;
}
function syncBlinkTimer() {
  const anyWorking = speechPlayer.processing || hasAnyWorkingPane() || hasAnyWaitingPane() || state.sessions.some((s) => s.hasActiveRun || Number(s.activeWaitsCount || 0) > 0);
  const eqActive = state.screen === 'main' && state.midiWanted && state.midiPlaying;
  const needsAnim = anyWorking || eqActive;
  if (needsAnim && !state.blinkTimer) {
    lastAnimTickAt = performance.now();
    const tick = (now) => {
      if (!state.blinkTimer) return;
      state.blinkTimer = requestAnimationFrame(tick);
      if (state.screen !== 'main' || document.hidden) return;
      const tickMs = state.midiWanted && state.midiPlaying ? 85 : 110;
      if (now - lastAnimTickAt < tickMs) return;
      lastAnimTickAt = now;
      const workingNow = speechPlayer.processing || hasAnyWorkingPane() || hasAnyWaitingPane() || state.sessions.some((s) => s.hasActiveRun || Number(s.activeWaitsCount || 0) > 0);
      let needBlink = false;
      let needEq = false;
      if (workingNow) {
        state.animFrame = (state.animFrame + 1) % 120;
        state.blinkOn = Math.floor(state.animFrame / 3) % 2 === 0;
        needBlink = true;

      }
      if (state.midiWanted && state.midiPlaying) {
        const nextEq = sampleAudioEq(Date.now());
        if (nextEq !== state.audioEq) {
          state.audioEq = nextEq;
          needEq = true;
  
        }
      }
      if (needBlink) requestDraw('blink');
      if (needEq) requestDraw('eq');
    };
    state.blinkTimer = requestAnimationFrame(tick);
  } else if (!needsAnim && state.blinkTimer) {
    cancelAnimationFrame(state.blinkTimer);
    state.blinkTimer = null;
    state.blinkOn = true;
    state.animFrame = 0;
    state.audioEq = '';
  }
}

function normalizeButtonColorsAndBounds(items) {
  for (const item of items) {
    item.x = Math.round(item.x || 0);
    item.y = Math.round(item.y || 0);
    if (item.width !== undefined) {
      item.width = Math.max(item.type === 'scroll' ? 2 : 1, Math.round(item.width));
    }
    if (item.height !== undefined) {
      item.height = Math.max(1, Math.round(item.height));
    }
    if (Array.isArray(item.items)) {
      normalizeButtonColorsAndBounds(item.items);
    }
  }
  return items;
}

// A session refresh replaces its object. A newly loaded history can also advance the entry ID.
const readAttempts = new WeakMap();
const manualUnreadByKey = new Map();
function markDisplayedChatRead() {
  if (state.screen !== 'main' || state.rightView !== 'chat' || state.modal || state.loadingHistory ||
      (state.sidebarCollapsed && state.narrowSidebarOpen) || document.hidden || !document.hasFocus()) return;
  const session = activeSession();
  if (editingLayout || !session?.unread) return;
  const entryId = state.messages.at(-1)?.entryId || '';
  if (manualUnreadByKey.has(session.key)) {
    const suppressed = manualUnreadByKey.get(session.key);
    if (suppressed === null) {
      manualUnreadByKey.set(session.key, entryId);
      return;
    }
    if (suppressed === entryId) return;
    manualUnreadByKey.delete(session.key);
  }
  if (readAttempts.get(session) === entryId) return;
  readAttempts.set(session, entryId);
  api('/app/api/sessions/read', { method: 'POST', body: JSON.stringify({ sessionKey: session.key, entryId }) })
    .then(result => {
      if (result.cleared && activeSession() === session) {
        session.unread = false;
        draw();
      }
    }).catch(() => {});
}

const headerContext = createHeaderContextTracker();
const headerContextWarming = new Set();
const headerContextTimerMgr = createHeaderTimerManager();

function isSessionWorking(session) {
  if (!session?.key) return false;
  if (session.hasActiveRun) return true;
  for (const pane of panes.values()) {
    if (pane.activeKey === session.key && pane.streamingRunId) return true;
  }
  return false;
}

function isSessionWaiting(session) {
  if (!session?.key) return false;
  if (Number(session.activeWaitsCount || 0) > 0) return true;
  for (const pane of panes.values()) {
    if (pane.activeKey === session.key && Array.isArray(pane.pendingWaits) && pane.pendingWaits.length > 0) {
      return true;
    }
  }
  return false;
}

function sessionRunStartedAt(session) {
  if (!session?.key) return 0;
  for (const pane of panes.values()) {
    if (pane.activeKey === session.key && pane.streamingRunId && pane.streamingStartedAt) {
      return pane.streamingStartedAt;
    }
  }
  return Number(session.activeRunStartedAt || 0);
}

function isSessionOpenInAnyPane(sessionKey) {
  if (!sessionKey) return false;
  for (const pane of panes.values()) {
    if (pane.rightView === 'chat' && pane.activeKey === sessionKey) return true;
  }
  return false;
}

function syncSessionHeaderContext(session, { force = false, now = Date.now() } = {}) {
  if (!session || session.legacy || isLegacySessionKey(session.key) || session.key === selfChatKey()) return false;
  return headerContext.sync(session, {
    working: isSessionWorking(session),
    force,
    startedAt: sessionRunStartedAt(session),
    now,
  });
}

async function warmSessionContext(sessionKey, { force = false } = {}) {
  if (!sessionKey || isLegacySessionKey(sessionKey) || sessionKey === selfChatKey()) return;
  if (headerContextWarming.has(sessionKey)) return;
  headerContextWarming.add(sessionKey);
  try {
    const usage = await api(`/app/api/sessions/context?key=${encodeURIComponent(sessionKey)}`);
    const s = state.sessions.find((x) => x.key === sessionKey);
    if (!s || !usage) return;
    if (Number.isFinite(usage.contextUsed)) {
      s.contextUsed = usage.contextUsed;
      s.contextLimit = Number(usage.contextLimit || s.contextLimit || 0);
      if (!s.contextMeasuredAt) s.contextMeasuredAt = Date.now();
      if (syncSessionHeaderContext(s, { force }) && isSessionOpenInAnyPane(sessionKey)) requestDraw('header');
    }
  } catch {
  } finally {
    headerContextWarming.delete(sessionKey);
  }
}

function syncHeaderContextTimer() {
  if (state.screen !== 'main') { headerContextTimerMgr.clear(); return; }
  const now = Date.now();
  const workingKeys = new Set();
  for (const pane of panes.values()) {
    if (pane.rightView !== 'chat' || !pane.activeKey) continue;
    const s = activeSession(pane);
    if (!s || s.legacy || isLegacySessionKey(s.key) || s.key === selfChatKey()) continue;
    const working = isSessionWorking(s);
    headerContext.sync(s, { working, startedAt: sessionRunStartedAt(s), now });
    if (working) workingKeys.add(s.key);
  }
  const dueAt = workingKeys.size ? headerContext.nextDueAt(workingKeys, now) : 0;
  headerContextTimerMgr.sync({
    active: state.screen === 'main',
    workingKeys,
    dueAt,
    now,
    onFire: (keys) => {
      const tickNow = Date.now();
      let changed = false;
      for (const key of keys) {
        const s = state.sessions.find((x) => x.key === key);
        if (!s) continue;
        if (syncSessionHeaderContext(s, { now: tickNow })) changed = true;
        if (isSessionWorking(s) && !Number.isFinite(s.contextUsed)) {
          warmSessionContext(key, { force: true });
        }
      }
      if (changed) requestDraw('header');
      syncHeaderContextTimer();
    },
  });
}

function drawCore(reason = 'sync') {
  const totalSpan = perfTracer.begin('draw');
  const prevDrawStats = activeDrawStats;
  const stats = { messages: 0, rows: 0, panes: 0, reason: String(reason || 'sync') };
  activeDrawStats = stats;
  try {
  paneGeometry = null;
  const preDrawChatGeo = new Map();
  if (state.screen === 'main') {
    for (const pane of panes.values()) {
      const preMetrics = pendingPreMetricsChatGeometry.get(pane.paneId);
      if (preMetrics) {
        if (pane.rightView === 'chat' && pane.activeKey === preMetrics.sessionKey && !pane.loadingHistory) {
          preDrawChatGeo.set(pane.paneId, preMetrics);
        }
        continue;
      }
      if (!Array.isArray(pane.messageRowMap) || !pane.messageRowMap.length) continue;
      const info = readPaneChatScrollInfo(pane);
      if (!info) continue;
      const captured = resizeAnchorTracker.captureForDraw(pane.paneId, {
        sessionKey: pane.activeKey,
        metrics: info.metrics,
        rowMap: pane.messageRowMap,
        width: info.width,
        height: info.height,
        cellHeight: info.cellHeight,
        contentRows: info.contentRows,
      });
      if (captured) {
        preDrawChatGeo.set(pane.paneId, {
          sessionKey: pane.activeKey,
          prevGeometry: {
            width: info.width,
            height: info.height,
            cellHeight: info.cellHeight,
            contentRows: info.contentRows,
          },
        });
      }
    }
  }
  pendingPreMetricsChatGeometry.clear();
  syncBlinkTimer();
  syncHeaderContextTimer();
  const rawItems = state.screen === 'splash' ? buildSplashItems() : buildMainItems();
  coverPluginViews(Boolean(state.modal || visiblePairing() || state.screen !== 'main'));
  const hooksSpan = perfTracer.begin('runDrawHooks');
  pluginRuntime.runDrawHooks(rawItems, { screen: state.screen, cols: state.cols, rows: state.rows });
  perfTracer.end(hooksSpan);
  layoutSidebarNavigation(rawItems);
  applyPluginComposer(rawItems);
  const normSpan = perfTracer.begin('normalize');
  const items = normalizeButtonColorsAndBounds(rawItems);
  perfTracer.end(normSpan);
  const visible = new Set(items.filter(item => item.type === 'pane').map(item => item.id));
  for (const pane of panes.values()) {
    if (visible.has('pane-' + pane.paneId)) continue;
    const view = paneView(pane);
    if (view) {
      let chatAnchor = null;
      if (pane.rightView === 'chat' && pane.activeKey && !pane.loadingHistory) {
        const msgNode = view.getNode('scroll-messages');
        const msgMetrics = view.getScrollMetrics('scroll-messages');
        if (msgNode && msgMetrics) {
          chatAnchor = captureChatScrollAnchor(msgMetrics, pane.messageRowMap, {
            width: Number(msgNode.item?.width) || 0,
            height: Number(msgNode.item?.height) || 0,
            cellHeight: Number(view.cellHeight || msgMetrics.cellHeight) || 0,
          });
        }
      }
      pane.hiddenScroll = {
        key: pane.activeKey,
        tab: pane.rightView,
        chatAnchor,
        rows: [...view.nodes.values()].filter(n => n.item.type === 'scroll').map(n => [n.item.id, n.el.scrollTop / view.cellHeight]),
      };
    }
  }
  const renderSpan = perfTracer.begin('frameRender');
  frame.render(items);
  perfTracer.end(renderSpan, { items: items.length });
  if (
    state.modal?.kind === 'limits' &&
    state.modal._desiredChartScrollKey &&
    state.modal._desiredChartScrollKey !== state.modal._lastChartScrollKey
  ) {
    state.modal._lastChartScrollKey = state.modal._desiredChartScrollKey;
    frame.scrollToEndX?.('lm-chart-scroll');
  }
  paneDrag.afterRender();
  const revealedPaneIds = new Set();
  for (const pane of panes.values()) {
    const saved = pane.hiddenScroll;
    if (!saved || !visible.has('pane-' + pane.paneId)) continue;
    if (saved.key === pane.activeKey && saved.tab === pane.rightView) {
      revealedPaneIds.add(pane.paneId);
      const view = paneView(pane);
      for (const [id, row] of saved.rows) {
        if (id === 'scroll-messages' && saved.chatAnchor) {
          const afterNode = view?.getNode('scroll-messages');
          const afterMetrics = view?.getScrollMetrics('scroll-messages');
          if (afterNode && afterMetrics) {
            const resolved = resolveChatScrollAnchor(saved.chatAnchor, pane.messageRowMap, afterMetrics, {
              width: Number(afterNode.item?.width) || 0,
            });
            applyResolvedChatScroll(pane, view, resolved);
            continue;
          }
        }
        view?.scrollTo(id, row);
      }
    }
    pane.hiddenScroll = null;
  }
  for (const [paneId, captured] of preDrawChatGeo.entries()) {
    if (revealedPaneIds.has(paneId)) continue;
    const pane = panes.get(paneId);
    if (!pane || pane.screen !== 'main' || pane.rightView !== 'chat' || pane.activeKey !== captured.sessionKey || pane.loadingHistory) {
      continue;
    }
    if (!visible.has('pane-' + pane.paneId)) continue;
    const after = readPaneChatScrollInfo(pane);
    if (!after) continue;
    const res = resizeAnchorTracker.resolveAfterDraw(pane.paneId, {
      sessionKey: pane.activeKey,
      prevGeometry: captured.prevGeometry,
      nextGeometry: {
        width: after.width,
        height: after.height,
        cellHeight: after.cellHeight,
        contentRows: after.contentRows,
      },
      rowMap: pane.messageRowMap,
      nextMetrics: after.metrics,
    });
    if (res) {
      applyResolvedChatScroll(pane, after.view, res);
      if (res.anchor) {
        chatScrollStore.remember(pane.paneId, pane.activeKey, res.anchor, { persist: true });
      }
    }
  }
  markDisplayedChatRead();
  } finally {
    const totalMs = perfTracer.end(totalSpan, stats);
    perfTracer.counters.fullDraws += 1;
    perfTracer.counters.lastMessages = stats.messages;
    perfTracer.counters.lastRows = stats.rows;
    perfTracer.counters.lastPanes = stats.panes;
    perfTracer.counters.lastReason = stats.reason;
    perfTracer.recordSample({
      type: 'draw',
      reason: stats.reason,
      ms: Number(totalMs.toFixed(3)),
      messages: stats.messages,
      rows: stats.rows,
      panes: stats.panes,
    });
    activeDrawStats = prevDrawStats;
  }
}

function runIndicatorTick(scopes) {
  const span = perfTracer.begin('indicatorTick');
  let res;
  try {
    res = applyIndicatorTick({
      scopes,
      state,
      panes,
      frame,
      paneView,
      PALETTE,
      BRAILLE_SPINNER,
      TYPING_DOTS,
      speechPlayer,
      isSessionWorking,
      isSessionWaiting,
      sessionHasQuestion,
      sessionIndicator,
      branchDrag,
      sampleAudioEq,
      formatElapsed,
      formatElapsedCompact,
      formatHeaderContext,
      headerContext,
      activeSession,
      isSelfChatActive,
      editingLayout,
      textWidth,
      wrapWords,
    });
  } catch (err) {
    console.error('[amadeus indicator tick]', err);
    res = { changed: false, fallback: 'content' };
  }
  const ms = perfTracer.end(span, { changed: res.changed ? 1 : 0, fallback: res.fallback ? 1 : 0 });
  if (res.fallback) {
    perfTracer.counters.indicatorFallbacks += 1;
  } else if (res.changed) {
    perfTracer.counters.indicatorDraws += 1;
    perfTracer.recordSample({ type: 'indicator', ms: Number(ms.toFixed(3)) });
  } else {
    perfTracer.counters.skippedTicks += 1;
  }
  return res;
}

const drawScheduler = createDrawScheduler({
  runDraw: drawCore,
  runIndicators: runIndicatorTick,
});

function draw() {
  drawScheduler.drawSync('sync');
}

function requestDraw(scope = 'content') {
  drawScheduler.requestDraw(scope);
}

// --- Actions ---

async function logoutApp() {
  speechPlayer.stop();
  headerContext.clear();
  headerContextTimerMgr.clear();
  drawScheduler.dispose();
  clearTimeout(paneLayoutSaveTimer);
  paneLayoutSaveTimer = null;
  paneLayoutRestoredOwner = null;
  pendingSavedPaneViews = null;
  hasSavedPaneLayout = false;
  helpAutoShownKey = '';
  rememberAllVisibleChatScrolls();
  chatScrollStore.flush();
  chatScrollStore.clearOwner();
  resizeAnchorTracker.clear();
  pendingPreMetricsChatGeometry.clear();
  resetProjectOrderSyncState();
  resetCollapsedProjectsSyncState();
  state.sidebarProjectOrder = [];
  state.collapsedProjects = {};
  state.consoleFavorites = [];
  for (const pane of panes.values()) releasePane(pane);
  panes.clear();
  layout = new PaneLayout();
  editingLayout = false;
  state = createPane(layout.active);
  state.authEpoch++;
  state.authChecking = false;
  state.pendingEnter = false;
  try {
    await api('/app/logout', { method: 'POST', body: '{}' });
  } catch {}
  try {
    await getNative()?.logout?.();
  } catch {}
  try {
    if (state.es) {
      state.es.close();
      state.es = null;
    }
  } catch {}
  state.authed = false;
  pluginRuntime.stopAll();
  state.me = null;
  legacyTurnLookups.clear();
  state.clientConnected = false;
  state.sessions = [];
  state.activeKey = null;
  state.messages = [];
  state.artifacts = [];
  state.pendingAttachments = [];
  state.queuedBySession = {};
  state.subagentsBySession = {};
  state.restoredAttachments = {};
  state.draftsBySession = {};
  state.draftAttachmentsBySession = {};
  state.uploadingAttachmentsBySession = {};
  state.draftDirtyBySession = {};
  state.lastSavedDraftBySession = {};
  state.lastSavedDraftSigBySession = {};
  for (const pane of panes.values()) { pane.queuedTurns = []; pane.pendingWaits = []; pane.pendingEvents = []; }
  syncWaitCountdownTimer();
  state.pendingPairing = null;
  state.streamingRunId = null;
  state.streamingStartedAt = 0;
  state.streamingText = '';
  state.streamingStatus = '';
  state.rightView = 'chat';
  state.modal = null;
  state.sidebarDragging = false;
  state.screen = 'splash';
  showNotice('вы вышли из аккаунта');
}

function openServerModal() {
  if (!getNative()?.setCoreOrigin) return;
  state.modal = {
    kind: 'auth-server',
    serverInput: undefined,
    serverDirty: false,
    error: '',
    busy: false,
  };
  draw();
  setTimeout(() => frame.focus('au-server-in'), 0);
}

function enterWorkspace() {
  if (state.screen === 'main') return;
  if (state.authChecking) {
    state.pendingEnter = true;
    draw();
    return;
  }
  if (!state.authed) {
    if (state.modal?.kind === 'auth-invite') {
      draw();
      return;
    }
    state.modal = {
      kind: 'login-code',
      authTab: '',
      step: 'target',
      target: '',
      display: '',
      code: '',
      error: '',
      info: '',
      canRequestAccess: false,
      accessSent: false,
      busy: false,
    };
    draw();
    setTimeout(() => frame.focus('au-pick-totp'), 0);
    return;
  }
  state.screen = 'main';
  if (isMobileClient()) {
    state.sidebarManuallyCollapsed = true;
    state.narrowSidebarOpen = true;
  }
  if (!window.AmadeusAndroid && !getNative() && typeof Notification !== 'undefined' && Notification.permission === 'default') {
    try {
      Notification.requestPermission().catch?.(() => {});
    } catch {}
  }
  syncMinWindowSize();
  const next = computeGridSize();
  if (next.cols !== state.cols || next.rows !== state.rows) {
    state.cols = next.cols;
    state.rows = next.rows;
    frame.resizeGrid(state.cols, state.rows);
  }
  draw();
  maybeOpenHelpModal();
  for (const p of panes.values()) {
    if (p.rightView === 'chat' && p.activeKey && !p.loadingHistory) {
      restorePaneChatScroll(p, { fallbackToBottom: true });
    }
  }
  if (state.activeKey && !state.modal) {
    setTimeout(() => frame.focus('composer'), 0);
  }
}

const audioHistogram = createAudioHistogram();

const datamoshRadio = createDatamoshRadio({
  onStateChange: ({ playing }) => {
    if (state.musicSource !== 'datamosh') return;
    const next = Boolean(playing);
    if (state.midiPlaying !== next) {
      state.midiPlaying = next;
      draw();
    }
  },
  onTrackChange: (track, meta) => {
    const nextMeta = {
      artist: String(meta?.artist || ''),
      title: String(meta?.title || ''),
      album: String(meta?.album || ''),
      art: String(meta?.art || ''),
      text: String(track || ''),
    };
    const changed =
      state.radioTrack !== nextMeta.text ||
      state.radioMeta?.art !== nextMeta.art ||
      state.radioMeta?.artist !== nextMeta.artist ||
      state.radioMeta?.title !== nextMeta.title ||
      state.radioMeta?.album !== nextMeta.album;
    state.radioMeta = nextMeta;
    state.radioTrack = nextMeta.text;
    if (changed) draw();
  },
});

function sampleAudioEq(now = Date.now()) {
  if (!state.midiWanted || !state.midiPlaying) return '';
  const freq =
    state.musicSource === 'datamosh'
      ? datamoshRadio.getFrequencyData?.()
      : window.AmadeusMIDI?.getFrequencyData?.();
  return audioHistogram.sample(freq, now);
}

function stopAllMusic() {
  try {
    window.AmadeusMIDI?.stop?.();
  } catch {}
  try {
    datamoshRadio.stop();
  } catch {}
  audioHistogram.reset();
  state.midiPlaying = false;
  state.audioEq = '';
  state.radioTrack = '';
  state.radioMeta = { artist: '', title: '', album: '', art: '', text: '' };
}

function isActiveMusicPlaying() {
  return state.musicSource === 'datamosh'
    ? datamoshRadio.isPlaying()
    : Boolean(window.AmadeusMIDI?.isPlaying?.());
}

async function startMidiIfWanted({ userInitiated = false } = {}) {
  if (!state.midiWanted) return false;
  if (state.musicSource === 'datamosh') {
    if (datamoshRadio.isPlaying() || datamoshRadio.isLoading()) return true;
    try {
      const running = await datamoshRadio.start();
      state.midiPlaying = Boolean(running);
      draw();
      return Boolean(running);
    } catch (err) {
      state.midiPlaying = false;
      draw();
      if (userInitiated && err?.name !== 'NotAllowedError') {
        showNotice('радио: ' + (err?.message || 'не удалось подключиться'));
      }
      return false;
    }
  }
  if (!window.AmadeusMIDI) return false;
  try {
    const running = await window.AmadeusMIDI.start();
    state.midiPlaying = Boolean(running);
    draw();
    return Boolean(running);
  } catch (err) {
    if (userInitiated) {
      showNotice('музыка: ' + (err?.message || 'ошибка'));
    }
    return false;
  }
}

async function toggleMidi() {
  try {
    const shouldTurnOff =
      state.midiWanted &&
      (isActiveMusicPlaying() ||
        (state.musicSource === 'datamosh' && datamoshRadio.isLoading()) ||
        state.screen === 'main');
    if (shouldTurnOff) {
      stopAllMusic();
      state.midiWanted = false;
    } else {
      state.midiWanted = true;
      savePref(MIDI_PREF_KEY, '1');
      draw();
      await startMidiIfWanted({ userInitiated: true });
    }
    savePref(MIDI_PREF_KEY, state.midiWanted ? '1' : '0');
    draw();
  } catch (err) {
    showNotice('музыка: ' + err.message);
  }
}

async function toggleMusicSource() {
  const next = state.musicSource === 'datamosh' ? 'midi' : 'datamosh';
  if (next === state.musicSource) return;
  stopAllMusic();
  state.musicSource = next;
  savePref(MUSIC_SOURCE_PREF_KEY, next);
  draw();
  if (state.midiWanted) {
    await startMidiIfWanted({ userInitiated: true });
  }
}

function openRadioTrackModal() {
  const text = String(state.radioTrack || state.radioMeta?.text || '').trim();
  if (!text) return;
  state.modal = {
    kind: 'radio-track',
    track: {
      artist: String(state.radioMeta?.artist || ''),
      title: String(state.radioMeta?.title || ''),
      album: String(state.radioMeta?.album || ''),
      art: String(state.radioMeta?.art || ''),
      text,
    },
  };
  draw();
}

let sendingTrackToSelfChat = false;
async function sendTrackToSelfChat(track = state.radioTrack) {
  if (sendingTrackToSelfChat) return;
  const selfKey = selfChatKey();
  const text = String(track || '').trim();
  if (!selfKey || !text) return;
  sendingTrackToSelfChat = true;
  playSfx('send');
  try {
    await api('/app/api/sessions/send', {
      method: 'POST',
      body: JSON.stringify({
        sessionKey: selfKey,
        sessionTitle: 'самочат',
        message: text,
        attachments: [],
        clearDraft: false,
      }),
    });
    showNotice('отправлено в самочат');
  } catch (err) {
    showNotice('ошибка отправки в самочат: ' + err.message);
  } finally {
    sendingTrackToSelfChat = false;
  }
}

const unlockAudioOnce = async () => {
  if (!state.midiWanted) return;
  if (state.musicSource === 'datamosh') {
    if (!datamoshRadio.isActive() && !datamoshRadio.isPlaying() && !datamoshRadio.isLoading()) {
      await startMidiIfWanted();
    } else if (datamoshRadio.isPlaying()) {
      datamoshRadio.ensureVisualizer?.();
    }
    return;
  }
  if (!window.AmadeusMIDI) return;
  if (!window.AmadeusMIDI.isPlaying()) {
    await startMidiIfWanted();
  } else if (!window.AmadeusMIDI.isAudioRunning()) {
    const ok = await window.AmadeusMIDI.unlockIfWanted();
    if (ok) {
      state.midiPlaying = true;
      draw();
    }
  }
};
window.addEventListener('pointerdown', unlockAudioOnce, { passive: true });
window.addEventListener('keydown', unlockAudioOnce, { passive: true });

function visiblePairing() {
  const req = state.pendingPairing;
  return state.authed && state.screen === 'main' && req && !req.hidden ? req : null;
}

function hidePairing() {
  const req = visiblePairing();
  if (req && !req.busy) {
    req.hidden = true;
    draw();
  }
}

function updatePcStatus(st) {
  state.pcMount = st || { connected: false };
  if (getNative()) { void syncDescriptions(state, api); mcpAdminBridge.sync(); }
  if (state.pcMount.connected || state.pendingPairing?.match !== state.pcMount.match) {
    state.pendingPairing = null;
  }
  if (!state.pcMount.connected && state.pcMount.match && !state.pendingPairing) {
    pollPendingPairing();
  }
  draw();
}

async function pollPendingPairing() {
  if (state.pairingPollInFlight) return;
  state.pairingPollInFlight = true;
  const epoch = state.authEpoch;
  try {
    const data = await api('/app/api/devices/pending');
    const reqs = Array.isArray(data.requests) ? data.requests : [];
    if (epoch !== state.authEpoch || state.pcMount.connected || !state.pcMount.match) return;
    const matched = reqs.find((r) => r.match === state.pcMount.match);
    if (matched && matched.id !== state.pendingPairing?.id) {
      state.pendingPairing = { ...matched, kind: 'pair-device' };
      playSfx('question');
      notifyUser('Amadeus · подключение пк', matched.label || 'нужно подтверждение');
      draw();
    }
  } catch {
  } finally {
    state.pairingPollInFlight = false;
  }
}

async function approvePendingDevice(req, approve) {
  if (req !== state.pendingPairing || req.busy) return;
  req.busy = true;
  req.error = '';
  draw();
  try {
    await api(approve ? '/app/api/devices/approve' : '/app/api/devices/deny', {
      method: 'POST',
      body: JSON.stringify({ id: req.id, topic: req.topic ?? 0 }),
    });
    if (state.pendingPairing === req) state.pendingPairing = null;
    showNotice(approve ? `ПК «${req.label || 'PC'}» подтверждён!` : 'запрос подключения отклонён');
  } catch (err) {
    if (state.pendingPairing !== req) return;
    if (String(err?.message || '').toLowerCase().includes('unavailable')) {
      state.pendingPairing = null;
      draw();
      pollPendingPairing();
      showNotice('запрос устарел — проверяю актуальный…');
      return;
    }
    req.busy = false;
    req.error = 'ошибка подтверждения: ' + err.message;
    draw();
  }
}

function normPcPathClient(p) {
  const s = String(p || '').trim().replace(/[\\/]+$/, '').replace(/\\/g, '/');
  return /^[a-zA-Z]:/.test(s) ? s.toLowerCase() : s;
}

async function syncDesktopFolderForSession(session) {
  if (!session) return;
  const isMultiShare = Boolean(state.pcMount?.multiShare);
  if (!isMultiShare && state.streamingRunId) return;
  const native = getNative();
  // Current desktops restore saved folders themselves. Never remount a revoked path from chat history.
  if (!native?.connectFolder || native.removeFolder) return;
  const pcItems = workspaceItems(session.workspace).filter((i) => i.mode === 'pc' && i.localPath);
  if (!pcItems.length) return;
  const localDev = String(state.pcMount?.deviceLabel || '').trim().toLowerCase();
  const devices = state.me?.devices || [];
  let matchedPc = null;
  if (devices.length) {
    const local = findWorkspaceDevice({ mode: 'pc', ...state.pcMount }, devices);
    if (local) {
      matchedPc = pcItems.find((item) => findWorkspaceDevice(item, devices) === local) || null;
    }
    if (!matchedPc && localDev) {
      matchedPc =
        pcItems.find(
          (item) =>
            String(item.deviceLabel || '').trim().toLowerCase() === localDev &&
            !findWorkspaceDevice(item, devices)
        ) || null;
    }
  } else if (localDev) {
    matchedPc = pcItems.find((item) => String(item.deviceLabel || '').trim().toLowerCase() === localDev) || null;
  }
  if (!matchedPc) return;
  const targetNorm = normPcPathClient(matchedPc.localPath);
  if (isMultiShare && Array.isArray(state.pcMount?.folders)) {
    if (state.pcMount.folders.some((f) => normPcPathClient(f.localPath) === targetNorm)) return;
    try {
      const st = await native.connectFolder(matchedPc.localPath);
      if (st) updatePcStatus(st);
    } catch {}
    return;
  }
  if (!state.pcMount.connected || normPcPathClient(state.pcMount.localPath) !== targetNorm) {
    try {
      const st = await native.connectFolder(matchedPc.localPath);
      if (st) updatePcStatus(st);
    } catch {}
  }
}

// The hosted UI can update while the API is still serving active turns on the previous version.
const legacyTurnLookups = new Map();
async function fillMissingTurnStatuses(sessions, epoch) {
  for (const s of sessions) {
    if (epoch !== state.authEpoch || state.sessions !== sessions) return;
    if (s.hasActiveRun) legacyTurnLookups.delete(s.key);
    if (s.lastTurnStatus !== undefined || s.legacy || s.hasActiveRun) continue;
    let lookup = legacyTurnLookups.get(s.key);
    if (!lookup || lookup.updatedAt !== s.updatedAt) {
      lookup = {
        updatedAt: s.updatedAt,
        result: api('/app/api/sessions/history?limit=1&key=' + encodeURIComponent(s.key))
          .then(hist => {
            const last = hist.messages?.at(-1);
            return !hist.hasActiveRun && last?.role === 'assistant' ? last.status : null;
          }),
      };
      legacyTurnLookups.set(s.key, lookup);
    }
    try {
      const status = await lookup.result;
      if (epoch !== state.authEpoch || state.sessions !== sessions) return;
      s.lastTurnStatus = status;
      if (status === 'complete') draw();
    } catch {
      if (legacyTurnLookups.get(s.key) === lookup) legacyTurnLookups.delete(s.key);
    }
  }
}

let sessionsRequest = 0;
let appliedSessionsRequest = 0;
async function refreshSessions() {
  const epoch = state.authEpoch;
  const request = ++sessionsRequest;
  const orderVersionAtRequest = projectOrderSaveVersion;
  const collapsedVersionAtRequest = collapsedProjectsSaveVersion;
  const draftsAtRequest = { ...state.draftsBySession };
  const draftAttSigsAtRequest = Object.fromEntries(
    Object.keys(state.draftAttachmentsBySession).map((k) => [k, draftStateSignature('', state.draftAttachmentsBySession[k])])
  );
  const pendingDrafts = new Set(Object.keys(state.draftDirtyBySession));
  const queueHeads = new Map(Object.keys(state.queuedBySession).map(key => [key, deferredHead(key)]));
  const data = await api('/app/api/sessions');
  if (epoch !== state.authEpoch || request < appliedSessionsRequest) return;
  appliedSessionsRequest = request;
  const previousSessions = state.sessions;
  state.sessions = data.sessions || [];
  for (const pane of panes.values()) {
    const session = activeSession(pane);
    if (session) pane.thinking = session.thinkingLevel || 'medium';
  }
  const sessionKeys = new Set(state.sessions.map(s => s.key));
  headerContext.prune(sessionKeys);
  let needNodesSync = false;
  for (const s of state.sessions) {
    if (s.subagents) applySessionSubagents(s.key, s.subagents);
    syncSessionHeaderContext(s);
    if (queueHeads.has(s.key)) resumeDeferredQueue(s.key, queueHeads.get(s.key), s);
    if (
      Array.isArray(state.nodes) &&
      !s.legacy &&
      !isLegacySessionKey(s.key) &&
      s.key !== selfChatKey() &&
      Boolean(s.nodeUnavailable) !== isSessionNodeUnavailable(s)
    ) {
      needNodesSync = true;
    }
    if (isSessionOpenInAnyPane(s.key) && s.engineThreadId && !s.legacy && !s.hasActiveRun && !s.contextMeasuredAt && !isSessionNodeUnavailable(s)) {
      warmSessionContext(s.key);
    }
  }
  if (needNodesSync) {
    refreshNodes({ reloadModels: false }).catch(() => {});
  }
  let navPruned = false;
  for (const s of previousSessions) {
    if (!sessionKeys.has(s.key)) {
      delete state.subagentsBySession[s.key];
      chatScrollStore.forgetChat(s.key);
      for (const pane of panes.values()) {
        const before = pane.navigation.back.length + pane.navigation.forward.length + (pane.navigation.current ? 1 : 0);
        pane.navigation.forgetChat(s.key);
        const after = pane.navigation.back.length + pane.navigation.forward.length + (pane.navigation.current ? 1 : 0);
        if (after !== before) navPruned = true;
      }
    }
  }
  if (navPruned) savePaneLayout();
  if (state.sessions.some(s => !s.legacy && !s.hasActiveRun && s.lastTurnStatus === undefined)) {
    fillMissingTurnStatuses(state.sessions, epoch);
  } else {
    legacyTurnLookups.clear();
  }
  if (Array.isArray(data.projects)) state.projects = data.projects;
  if (
    Array.isArray(data.projectOrder) &&
    !hasPendingProjectOrderSave() &&
    projectOrderSaveVersion === orderVersionAtRequest
  ) {
    if (data.projectOrder.length > 0) {
      applyServerProjectOrder(data.projectOrder);
    } else {
      maybeMigrateLocalProjectOrder();
    }
  }
  if (
    data.collapsedProjects !== undefined &&
    !hasPendingCollapsedProjectsSave() &&
    collapsedProjectsSaveVersion === collapsedVersionAtRequest
  ) {
    const validIds = (state.projects || []).map((p) => p.id);
    const rec = reconcileServerCollapsedProjects({
      serverCollapsed: data.collapsedProjects,
      localMap: state.collapsedProjects,
      validProjectIds: validIds,
    });
    state.collapsedProjects = rec.map;
    persistLocalCollapsedProjects(rec.map);
    if (rec.shouldMigrateToServer && state.me?.owner && collapsedProjectsMigratedOwner !== state.me.owner) {
      collapsedProjectsMigratedOwner = state.me.owner;
      queueCollapsedProjectsSave(0);
    } else if (Array.isArray(data.collapsedProjects) && state.me?.owner) {
      collapsedProjectsMigratedOwner = state.me.owner;
    }
  }
  if (data.ungroupedDefaults && typeof data.ungroupedDefaults === 'object') {
    state.ungroupedDefaults = data.ungroupedDefaults;
  }
  if (data.drafts && typeof data.drafts === 'object') {
    const serverDrafts = data.drafts;
    const hasServerDraftAtts = Boolean(data.draftAttachments && typeof data.draftAttachments === 'object');
    const serverDraftAtts = hasServerDraftAtts ? data.draftAttachments : {};
    const knownKeys = new Set([
      ...Object.keys(state.draftsBySession),
      ...Object.keys(serverDrafts),
      ...Object.keys(state.draftAttachmentsBySession),
      ...Object.keys(serverDraftAtts),
      ...state.sessions.map((s) => s.key),
    ]);
    const sk = selfChatKey();
    if (sk) knownKeys.add(sk);
    for (const k of knownKeys) {
      if (!k || isLegacySessionKey(k)) continue;
      const curAttSig = draftStateSignature('', state.draftAttachmentsBySession[k]);
      const reqAttSig = draftAttSigsAtRequest[k] || draftStateSignature('', []);
      if (pendingDrafts.has(k) || state.draftDirtyBySession[k] || state.draftsBySession[k] !== draftsAtRequest[k] || curAttSig !== reqAttSig) continue;
      const txt = String(serverDrafts[k] || '');
      state.draftsBySession[k] = txt;
      const nextAtts = hasServerDraftAtts
        ? normalizeDraftAttachments(serverDraftAtts[k] || [])
        : getDraftAttachmentsForSession(k);
      rememberSavedDraft(k, txt, nextAtts);
      syncPanesForSessionDraft(k, { syncText: true, syncAttachments: hasServerDraftAtts });
      if (k === state.activeKey && !isLegacyActive() && state.composerText !== txt) {
        state.composerText = txt;
        state.composerClearFlag = true;
      }
    }
  }
  draw();
}

function saveConsoleFavorites() {
  if (!state.me?.owner) return;
  savePref(`amadeus.consoleFavorites.${state.me.owner}`, JSON.stringify(state.consoleFavorites));
}

function addCurrentConsoleCommandToFavorites() {
  const res = addConsoleFavorite(state.consoleFavorites, state.console.inputText);
  if (!res.added) {
    if (res.reason === 'duplicate') showNotice('команда уже в избранном');
    else if (res.reason === 'limit') showNotice('достигнут лимит избранных команд');
    return;
  }
  state.consoleFavorites = res.list;
  saveConsoleFavorites();
  showNotice('команда сохранена в избранное');
  draw();
}

function moveSavedConsoleFavorite(index, step) {
  const res = moveConsoleFavorite(state.consoleFavorites, index, step);
  if (!res.moved) return;
  state.consoleFavorites = res.list;
  saveConsoleFavorites();
  draw();
}

function removeSavedConsoleFavorite(index) {
  const res = removeConsoleFavorite(state.consoleFavorites, index);
  if (!res.removed) return;
  state.consoleFavorites = res.list;
  saveConsoleFavorites();
  draw();
}

function toggleConsoleFavorites() {
  const next = !state.console.favoritesOpen;
  state.console.favoritesOpen = next;
  draw();
  if (!next) setTimeout(() => frame.focus('composer'), 0);
}

let projectOrderSaveTimer = null;
let projectOrderSaveInFlight = false;
let projectOrderRunToken = 0;
let projectOrderSaveVersion = 0;
let projectOrderSyncedVersion = 0;
let projectOrderMigratedOwner = '';

function resetProjectOrderSyncState() {
  if (projectOrderSaveTimer) {
    clearTimeout(projectOrderSaveTimer);
    projectOrderSaveTimer = null;
  }
  projectOrderRunToken++;
  projectOrderSaveInFlight = false;
  projectOrderSaveVersion = 0;
  projectOrderSyncedVersion = 0;
  projectOrderMigratedOwner = '';
}

function hasPendingProjectOrderSave() {
  return Boolean(projectOrderSaveTimer) || projectOrderSaveInFlight || projectOrderSyncedVersion < projectOrderSaveVersion;
}

function persistLocalProjectOrder(ids) {
  if (!state.me?.owner) return;
  savePref(`amadeus.projectOrder.${state.me.owner}`, JSON.stringify(ids));
}

function applyServerProjectOrder(order) {
  if (!Array.isArray(order)) return;
  const next = order.filter((id) => typeof id === 'string' && id);
  state.sidebarProjectOrder = next;
  persistLocalProjectOrder(next);
}

function queueSidebarProjectOrderSave(delayMs = 150) {
  if (!state.authed || !state.me?.owner) return;
  projectOrderSaveVersion++;
  if (projectOrderSaveTimer) clearTimeout(projectOrderSaveTimer);
  projectOrderSaveTimer = setTimeout(() => {
    projectOrderSaveTimer = null;
    void flushSidebarProjectOrder();
  }, delayMs);
}

async function flushSidebarProjectOrder() {
  if (projectOrderSaveInFlight) return;
  const runToken = ++projectOrderRunToken;
  projectOrderSaveInFlight = true;
  try {
    while (projectOrderSyncedVersion < projectOrderSaveVersion) {
      const epoch = state.authEpoch;
      const owner = state.me?.owner;
      if (!state.authed || !owner || projectOrderRunToken !== runToken) break;
      const targetVersion = projectOrderSaveVersion;
      const order = [...state.sidebarProjectOrder];
      const res = await api('/app/api/projects/order', {
        method: 'POST',
        body: JSON.stringify({ order, clientId: state.clientId }),
      });
      if (epoch !== state.authEpoch || state.me?.owner !== owner || projectOrderRunToken !== runToken) break;
      projectOrderSyncedVersion = Math.max(projectOrderSyncedVersion, targetVersion);
      if (projectOrderSaveVersion === targetVersion && Array.isArray(res?.projectOrder)) {
        applyServerProjectOrder(res.projectOrder);
      }
    }
  } catch {
    if (projectOrderRunToken === runToken) {
      projectOrderSyncedVersion = projectOrderSaveVersion;
    }
  } finally {
    if (projectOrderRunToken === runToken) {
      projectOrderSaveInFlight = false;
    }
  }
}

function maybeMigrateLocalProjectOrder() {
  const owner = state.me?.owner;
  if (!owner || projectOrderMigratedOwner === owner) return;
  projectOrderMigratedOwner = owner;
  if (!state.projects.length || !state.sidebarProjectOrder.length) return;
  const validIds = new Set(['__ungrouped__', ...state.projects.map((p) => p.id)]);
  const seen = new Set();
  const validLocal = [];
  for (const id of state.sidebarProjectOrder) {
    if (typeof id === 'string' && validIds.has(id) && !seen.has(id)) {
      seen.add(id);
      validLocal.push(id);
    }
  }
  if (validLocal.length < 2) return;
  const ids = orderedSidebarProjects().map((p) => p.id);
  state.sidebarProjectOrder = ids;
  persistLocalProjectOrder(ids);
  queueSidebarProjectOrderSave(0);
}

function orderedSidebarProjects() {
  const ranks = new Map(state.sidebarProjectOrder.map((id, index) => [id, index]));
  const last = state.sidebarProjectOrder.length;
  const ungrouped = { id: '__ungrouped__', name: state.projects.length ? 'без проекта' : 'чаты' };
  return [...state.projects, ungrouped].sort((a, b) => (ranks.get(a.id) ?? last) - (ranks.get(b.id) ?? last));
}

function moveSidebarProject(projectId, step) {
  const ids = orderedSidebarProjects().map(p => p.id);
  const index = ids.indexOf(projectId);
  const neighbor = index + step;
  if (index < 0 || !ids[neighbor]) return;
  [ids[index], ids[neighbor]] = [ids[neighbor], ids[index]];
  state.sidebarProjectOrder = ids;
  if (state.me?.owner) projectOrderMigratedOwner = state.me.owner;
  persistLocalProjectOrder(ids);
  queueSidebarProjectOrderSave();
  draw();
}

let collapsedProjectsSaveTimer = null;
let collapsedProjectsSaveInFlight = false;
let collapsedProjectsRunToken = 0;
let collapsedProjectsSaveVersion = 0;
let collapsedProjectsSyncedVersion = 0;
let collapsedProjectsMigratedOwner = '';

function resetCollapsedProjectsSyncState() {
  if (collapsedProjectsSaveTimer) {
    clearTimeout(collapsedProjectsSaveTimer);
    collapsedProjectsSaveTimer = null;
  }
  collapsedProjectsRunToken++;
  collapsedProjectsSaveInFlight = false;
  collapsedProjectsSaveVersion = 0;
  collapsedProjectsSyncedVersion = 0;
  collapsedProjectsMigratedOwner = '';
}

function hasPendingCollapsedProjectsSave() {
  return Boolean(collapsedProjectsSaveTimer) || collapsedProjectsSaveInFlight || collapsedProjectsSyncedVersion < collapsedProjectsSaveVersion;
}

function persistLocalCollapsedProjects(map) {
  saveCollapsedProjectsToStorage(state.me?.owner || '', map);
}

function applyServerCollapsedProjects(collapsedList) {
  if (!Array.isArray(collapsedList)) return;
  const next = normalizeCollapsedMap(collapsedList);
  state.collapsedProjects = next;
  persistLocalCollapsedProjects(next);
}

function queueCollapsedProjectsSave(delayMs = 150) {
  if (!state.authed || !state.me?.owner) return;
  collapsedProjectsSaveVersion++;
  if (collapsedProjectsSaveTimer) clearTimeout(collapsedProjectsSaveTimer);
  collapsedProjectsSaveTimer = setTimeout(() => {
    collapsedProjectsSaveTimer = null;
    void flushCollapsedProjects();
  }, delayMs);
}

async function flushCollapsedProjects({ keepalive = false } = {}) {
  if (keepalive) {
    if (!state.authed || !state.me?.owner || !hasPendingCollapsedProjectsSave()) return;
    if (collapsedProjectsSaveTimer) {
      clearTimeout(collapsedProjectsSaveTimer);
      collapsedProjectsSaveTimer = null;
    }
    const collapsed = collapsedMapToIds(state.collapsedProjects);
    collapsedProjectsSyncedVersion = collapsedProjectsSaveVersion;
    try {
      fetch('/app/api/projects/collapsed', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ collapsed, clientId: state.clientId }),
        keepalive: true,
        credentials: 'same-origin',
      }).catch(() => {});
    } catch {}
    return;
  }
  if (collapsedProjectsSaveInFlight) return;
  const runToken = ++collapsedProjectsRunToken;
  collapsedProjectsSaveInFlight = true;
  try {
    while (collapsedProjectsSyncedVersion < collapsedProjectsSaveVersion) {
      const epoch = state.authEpoch;
      const owner = state.me?.owner;
      if (!state.authed || !owner || collapsedProjectsRunToken !== runToken) break;
      const targetVersion = collapsedProjectsSaveVersion;
      const collapsed = collapsedMapToIds(state.collapsedProjects);
      const res = await api('/app/api/projects/collapsed', {
        method: 'POST',
        body: JSON.stringify({ collapsed, clientId: state.clientId }),
      });
      if (epoch !== state.authEpoch || state.me?.owner !== owner || collapsedProjectsRunToken !== runToken) break;
      collapsedProjectsSyncedVersion = Math.max(collapsedProjectsSyncedVersion, targetVersion);
      if (collapsedProjectsSaveVersion === targetVersion && Array.isArray(res?.collapsedProjects)) {
        applyServerCollapsedProjects(res.collapsedProjects);
      }
    }
  } catch {
    if (collapsedProjectsRunToken === runToken) {
      collapsedProjectsSyncedVersion = collapsedProjectsSaveVersion;
    }
  } finally {
    if (collapsedProjectsRunToken === runToken) {
      collapsedProjectsSaveInFlight = false;
    }
  }
}

function toggleProjectCollapsed(projectId) {
  if (!projectId) return;
  const next = !state.collapsedProjects[projectId];
  if (next) {
    state.sidebarSessionLimits.delete(projectId);
    state.collapsedProjects[projectId] = true;
  } else delete state.collapsedProjects[projectId];
  if (state.me?.owner) collapsedProjectsMigratedOwner = state.me.owner;
  persistLocalCollapsedProjects(state.collapsedProjects);
  queueCollapsedProjectsSave();
  draw();
}

function setBranchLimit(rootKey, nextLimit) {
  if (!rootKey) return;
  if (Number.isFinite(nextLimit) && nextLimit > 2) {
    state.branchLimits[rootKey] = Math.floor(nextLimit);
  } else {
    delete state.branchLimits[rootKey];
  }
  savePref('amadeus.branchLimits', JSON.stringify(state.branchLimits));
  draw();
}

function openGlobalSearch() {
  state.globalSearch.open = true;
  draw();
  setTimeout(() => frame.focus('global-search-in'), 0);
}

function closeGlobalSearch() {
  if (state.globalSearch.timer) {
    clearTimeout(state.globalSearch.timer);
    state.globalSearch.timer = null;
  }
  state.globalSearch.open = false;
  state.globalSearch.query = '';
  state.globalSearch.loading = false;
  state.globalSearch.titleMatches = [];
  state.globalSearch.contentMatches = [];
  state.globalSearch.reqId++;
  draw();
}

function updateGlobalSearchQuery(val, immediate = false) {
  const q = String(val || '');
  state.globalSearch.query = q;
  if (!q.trim()) {
    closeGlobalSearch();
    return;
  }
  if (state.globalSearch.timer) {
    clearTimeout(state.globalSearch.timer);
    state.globalSearch.timer = null;
  }
  state.globalSearch.loading = true;
  draw();
  const reqId = ++state.globalSearch.reqId;
  const run = async () => {
    try {
      const res = await api(`/app/api/search/dialogs?q=${encodeURIComponent(q.trim())}`);
      if (reqId !== state.globalSearch.reqId || !state.globalSearch.open) return;
      state.globalSearch.titleMatches = Array.isArray(res.titleMatches) ? res.titleMatches : [];
      state.globalSearch.contentMatches = Array.isArray(res.contentMatches) ? res.contentMatches : [];
    } catch {
      if (reqId !== state.globalSearch.reqId) return;
      state.globalSearch.contentMatches = [];
    } finally {
      if (reqId === state.globalSearch.reqId) {
        state.globalSearch.loading = false;
        draw();
      }
    }
  };
  if (immediate) run();
  else state.globalSearch.timer = setTimeout(run, 180);
}

function openChatSearch(key = state.activeKey) {
  if (state.screen !== 'main' || !key) return;
  state.modal = null;
  state.narrowSidebarOpen = false;
  if (key !== state.activeKey || state.rightView !== 'chat') selectSession(key);
  state.chatSearch.open = true;
  draw();
  frame.focus('chat-search-in');
}

function closeChatSearch() {
  state.chatSearch.open = false;
  state.chatSearch.query = '';
  state.chatSearch.activeIndex = 0;
  state.chatSearch.matchRows = [];
  draw();
}

function jumpChatSearchMatch(delta) {
  const rows = state.chatSearch.matchRows || [];
  if (!rows.length) return;
  const n = rows.length;
  state.chatSearch.activeIndex = ((state.chatSearch.activeIndex || 0) + delta + n) % n;
  draw();
  const targetRow = rows[state.chatSearch.activeIndex];
  if (typeof targetRow === 'number') {
    frame.scrollTo('scroll-messages', Math.max(0, targetRow - 3));
  }
}

window.addEventListener('keydown', (e) => {
  if (visiblePairing()) return;
  if (editingLayout && !state.modal) {
    if (e.key === 'Escape') { e.preventDefault(); togglePaneEditor(); }
    return;
  }
  if (
    e.key === 'Tab' &&
    !e.ctrlKey && !e.metaKey && !e.altKey && !e.shiftKey && !e.isComposing && !e.defaultPrevented &&
    !state.modal && isComposerActiveForQuote()
  ) {
    const q = resolveCurrentMessageQuote() || activeMessageQuote;
    if (q) {
      e.preventDefault();
      applyMessageQuoteToComposer(q);
      return;
    }
  }
  if (
    e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.isComposing && !e.defaultPrevented &&
    (e.key === 'ArrowUp' || e.key === 'ArrowDown') &&
    state.rightView === 'chat' && !state.modal && e.target === frame.getNode('composer')?.el &&
    !e.target.disabled && !e.target.readOnly
  ) {
    e.preventDefault();
    moveComposerLines(e.target, e.key === 'ArrowUp');
    return;
  }
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && !e.isComposing && (e.code === 'KeyC' || e.key.toLowerCase() === 'c')) {
    const selText = window.getSelection?.()?.toString() || '';
    const activeTag = String(document.activeElement?.tagName || '').toUpperCase();
    if (!selText && activeTag !== 'INPUT' && activeTag !== 'TEXTAREA' && !document.activeElement?.isContentEditable) {
      const m = state.modal;
      if (!m && state.rightView === 'viewer' && state.viewer?.file) {
        const vf = state.viewer.file;
        if (isTextViewerFile(vf)) {
          if (!vf.loading && !vf.error && vf.content) {
            e.preventDefault();
            copyTextToClipboard(vf.content);
            showNotice('текст скопирован');
          }
          return;
        }
        if (vf.url && vf.kind !== 'audio') {
          e.preventDefault();
          const nodeId = isVideoMedia(vf) ? 'vp-video' : 'vp-img';
          copyMediaFile(vf, { nodeId, copyKey: `media:${vf.url}`, pane: state });
          return;
        }
      }
      if (m?.kind === 'media-preview' && m.file) {
        if (isTextViewerFile(m.file)) {
          if (!m.file.loading && !m.file.error && m.file.content) {
            e.preventDefault();
            copyTextToClipboard(m.file.content);
            showNotice('текст скопирован');
          }
          return;
        }
        if (m.file.url && m.file.kind !== 'audio') {
          e.preventDefault();
          const nodeId = isVideoMedia(m.file) ? 'mp-video' : 'mp-img';
          copyMediaFile(m.file, { nodeId, copyKey: `media:${m.file.url}` });
          return;
        }
      }
      if (m?.kind === 'artifact-detail' && m.artifact) {
        const a = m.artifact;
        const isCloud = a.source === 'cloud';
        const previewUrl =
          a.url ||
          (!isCloud && a.localPath
            ? `/app/api/pc-file?path=${encodeURIComponent(a.localPath)}${a.deviceId ? '&deviceId=' + encodeURIComponent(a.deviceId) : ''}${a.shareId ? '&shareId=' + encodeURIComponent(a.shareId) : ''}${a.sessionKey ? '&sessionKey=' + encodeURIComponent(a.sessionKey) : ''}`
            : '');
        if ((a.kind === 'image' || a.kind === 'video') && previewUrl) {
          e.preventDefault();
          copyMediaFile({ ...a, url: previewUrl }, { nodeId: 'ad-media', copyKey: `media:${previewUrl}` });
          return;
        }
      }
    }
  }
  if ((e.ctrlKey || e.metaKey) && (e.code === 'KeyF' || e.key.toLowerCase() === 'f')) {
    if (state.screen === 'main' && state.rightView === 'chat' && !state.modal) {
      e.preventDefault();
      openChatSearch();
    } else if (state.screen === 'main' && state.rightView === 'plugins' && !state.modal) {
      e.preventDefault();
      if (!state.pluginsSearch) state.pluginsSearch = { open: false, query: '' };
      state.pluginsSearch.open = true;
      draw();
      const view = paneView(state) || frame;
      setTimeout(() => view?.focus?.('plg-search-in'), 0);
    }
    return;
  }
  if (e.key === 'Escape' && !state.modal && !frame.menu) {
    if (state.chatSearch.open) {
      e.preventDefault();
      closeChatSearch();
    } else if (state.rightView === 'plugins' && state.pluginsSearch?.open) {
      e.preventDefault();
      state.pluginsSearch.open = false;
      state.pluginsSearch.query = '';
      draw();
    } else if (state.globalSearch.open) {
      e.preventDefault();
      closeGlobalSearch();
    } else if (state.screen === 'main' && state.sidebarCollapsed && !state.narrowSidebarOpen) {
      e.preventDefault();
      try {
        document.activeElement?.blur?.();
      } catch {}
      if (isNarrowWindow()) {
        state.narrowSidebarOpen = true;
        draw();
      } else {
        setSidebarCollapsed(false);
      }
    }
  }
});

async function refreshSettingsContext(modal, verify = false) {
  const request = ++modal.contextRequest;
  if (!Number.isFinite(modal.usage?.contextUsed)) {
    modal.usage = null;
    draw();
  }
  const previous = modal.usage;
  clearTimeout(modal.contextTimer);
  try {
    const usage = await api(`/app/api/sessions/context?key=${encodeURIComponent(modal.sessionKey)}${verify ? '&verify=1' : ''}`);
    if (state.modal === modal && request === modal.contextRequest && modal.usage === previous) modal.usage = usage;
  } catch (err) {
    if (state.modal === modal && request === modal.contextRequest && modal.usage === previous) {
      modal.usage = { statusText: err.status === 404 && err.data?.error === 'Unknown API route'
        ? 'нужен перезапуск сервера' : 'ошибка загрузки' };
    }
  } finally {
    if (state.modal === modal && request === modal.contextRequest) {
      draw();
      modal.contextTimer = setTimeout(() => {
        if (state.modal === modal) refreshSettingsContext(modal, !Number.isFinite(modal.usage?.contextUsed));
      }, 5000);
    }
  }
}

function openChatSettings(session) {
  frame.closeMenus();
  const modal = { kind: 'chat-settings', sessionKey: session.key, contextRequest: 0, usage: null };
  state.modal = modal;
  draw();
  if (!session.legacy) refreshSettingsContext(modal, true);
}

async function compactActiveSession(targetKey = state.activeKey) {
  const key = targetKey || state.activeKey;
  if (!key || (key === state.activeKey && isSelfChatActive())) return;
  try {
    const res = await api('/app/api/sessions/compact', {
      method: 'POST',
      body: JSON.stringify({ sessionKey: key }),
    });
    if (key === state.activeKey && state.modal?.kind === 'chat-settings') state.modal = null;
    showNotice(res?.runId ? 'сжатие контекста запущено' : 'команда сжатия отправлена');
    if (key === state.activeKey) await refreshActiveHistory(false);
    await refreshSessions();
  } catch (err) {
    showNotice('ошибка сжатия: ' + err.message);
  }
}

function stopStreamRevealLoop(pane = state) {
  if (pane.streamRevealRaf) {
    cancelAnimationFrame(pane.streamRevealRaf);
    pane.streamRevealRaf = null;
  }
  pane.streamingTargetText = '';
  pane.streamingShownLen = 0;
  pane.streamRevealLastTs = 0;
}

function setStreamingTargetText(fullText, pane = state) {
  const target = String(fullText || '');
  pane.streamingTargetText = target;
  if (target.length < pane.streamingShownLen) {
    pane.streamingShownLen = 0;
    pane.streamingText = '';
  }
  if (!pane.streamRevealRaf && pane.streamingShownLen < target.length) {
    const step = (now) => {
      pane.streamRevealRaf = null;
      if (!pane.streamingRunId) return;
      const tgt = pane.streamingTargetText || '';
      const curLen = pane.streamingShownLen || 0;
      if (curLen >= tgt.length) return;
      // ~33fps buttery-smooth adaptive typewriter cadence
      if (now - (pane.streamRevealLastTs || 0) < 28) {
        pane.streamRevealRaf = requestAnimationFrame(step);
        return;
      }
      pane.streamRevealLastTs = now;
      const rem = tgt.length - curLen;
      const advance = Math.max(2, Math.min(rem, Math.ceil(rem * 0.22)));
      let nextLen = Math.min(tgt.length, curLen + advance);
      // Avoid splitting UTF-16 surrogate pairs (emojis)
      if (nextLen < tgt.length) {
        const code = tgt.charCodeAt(nextLen - 1);
        if (code >= 0xd800 && code <= 0xdbff) nextLen++;
      }
      pane.streamingShownLen = nextLen;
      const stickBottom = pane.screen === 'main' && paneView(pane)?.isNearBottom('scroll-messages');
      pane.streamingText = tgt.slice(0, nextLen);
      draw();
      if (stickBottom) paneView(pane)?.scrollToBottom('scroll-messages');
      if (nextLen < tgt.length) {
        pane.streamRevealRaf = requestAnimationFrame(step);
      }
    };
    pane.streamRevealRaf = requestAnimationFrame(step);
  }
}

async function createCustomProject(name, defaults = null, introWords = '', introExtra = null) {
  try {
    const payload = {
      name,
      defaults,
      introWords,
      ...(introExtra && typeof introExtra === 'object' ? introExtra : {}),
    };
    const res = await api('/app/api/projects', { method: 'POST', body: JSON.stringify(payload) });
    if (Array.isArray(res.projects)) state.projects = res.projects;
    else await refreshSessions();
    draw();
    showNotice(`проект «${res.project?.name || name}» создан`);
  } catch (err) {
    showNotice('ошибка создания проекта: ' + err.message);
  }
}

async function renameCustomProject(projectId, name) {
  try {
    const res = await api('/app/api/projects/patch', {
      method: 'POST',
      body: JSON.stringify({ id: projectId, name }),
    });
    if (Array.isArray(res.projects)) state.projects = res.projects;
    else await refreshSessions();
    draw();
    showNotice(`проект переименован: ${name}`);
  } catch (err) {
    showNotice('ошибка переименования: ' + err.message);
  }
}

async function saveProjectSettings(projectId, patch) {
  try {
    const res = await api('/app/api/projects/patch', {
      method: 'POST',
      body: JSON.stringify({ id: projectId, ...patch }),
    });
    if (Array.isArray(res.projects)) state.projects = res.projects;
    else await refreshSessions();
    draw();
    showNotice(patch.defaults ? 'настройки стандартного чата сохранены' : 'вступительный промпт сохранён');
    return true;
  } catch (err) {
    showNotice('ошибка сохранения настроек: ' + err.message);
    return false;
  }
}

async function saveUngroupedDefaults(defaults) {
  try {
    const res = await api('/app/api/projects/ungrouped-defaults', {
      method: 'POST',
      body: JSON.stringify({ defaults }),
    });
    if (res?.ungroupedDefaults) state.ungroupedDefaults = res.ungroupedDefaults;
    draw();
    showNotice('настройки стандартного чата сохранены');
  } catch (err) {
    showNotice('ошибка сохранения настроек: ' + err.message);
  }
}

async function deleteCustomProject(projectId, mode = 'dissolve') {
  try {
    const res = await api('/app/api/projects/delete', {
      method: 'POST',
      body: JSON.stringify({ id: projectId, mode }),
    });
    if (Array.isArray(res.projects)) state.projects = res.projects;
    if (Array.isArray(res.projectOrder) && !hasPendingProjectOrderSave()) {
      applyServerProjectOrder(res.projectOrder);
    }
    if (Array.isArray(res.collapsedProjects) && !hasPendingCollapsedProjectsSave()) {
      applyServerCollapsedProjects(res.collapsedProjects);
    }
    await refreshSessions();
    if (state.activeKey && !isSelfChatActive() && !state.sessions.some((s) => s.key === state.activeKey)) {
      state.activeKey = null;
      state.messages = [];
      if (state.sessions.length) await selectSession(state.sessions[0].key);
    }
    showNotice(
      mode === 'with_chats'
        ? `проект удалён (чатов удалено: ${res.deletedSessionsCount || 0})`
        : 'проект расформирован — чаты сохранены'
    );
  } catch (err) {
    showNotice('ошибка удаления проекта: ' + err.message);
  }
}

async function markProjectRead(projectId) {
  const targets = getUnreadProjectSessions(state.sessions, projectId, isSessionWorking);
  if (!targets.length) {
    showNotice('непрочитанных диалогов нет');
    return 0;
  }
  let clearedCount = 0;
  let failed = 0;
  const concurrency = 6;
  for (let i = 0; i < targets.length; i += concurrency) {
    const batch = targets.slice(i, i + concurrency);
    const results = await Promise.all(
      batch.map(async (target) => {
        try {
          const res = await api('/app/api/sessions/read', {
            method: 'POST',
            body: JSON.stringify({ sessionKey: target.key }),
          });
          manualUnreadByKey.delete(target.key);
          target.unread = false;
          const live = state.sessions.find((s) => s.key === target.key);
          if (live) live.unread = false;
          return { ok: true, cleared: Boolean(res?.cleared) };
        } catch {
          return { ok: false, cleared: false };
        }
      })
    );
    for (const r of results) {
      if (r.ok) {
        if (r.cleared) clearedCount += 1;
      } else {
        failed += 1;
      }
    }
  }
  draw();
  if (failed > 0 && clearedCount === 0) {
    showNotice('ошибка при прочтении диалогов');
  } else if (failed > 0) {
    showNotice(`прочитано диалогов: ${clearedCount} · ошибок: ${failed}`);
  } else if (clearedCount > 0) {
    showNotice(`прочитано диалогов: ${clearedCount}`);
  } else {
    showNotice('непрочитанных диалогов нет');
  }
  return clearedCount;
}

async function moveSessionToProject(sessionKey, projectId) {
  try {
    await api('/app/api/sessions/move', {
      method: 'POST',
      body: JSON.stringify({ sessionKey, projectId: projectId || '' }),
    });
    await refreshSessions();
    const proj = (state.projects || []).find((p) => p.id === projectId);
    showNotice(proj ? `диалог перемещён в «${proj.name}»` : 'диалог убран из проекта');
  } catch (err) {
    showNotice('ошибка перемещения: ' + err.message);
  }
}

function cloneWorkspaceDraft(ws) {
  if (!ws || typeof ws !== 'object') return { mode: 'none' };
  if (ws.mode === 'multi' && Array.isArray(ws.items)) {
    return { mode: 'multi', items: ws.items.map((x) => ({ ...x })) };
  }
  return { ...ws };
}

async function openProjectWorkspacePicker(projectDefaultsModal) {
  const ws = cloneWorkspaceDraft(projectDefaultsModal?.workspace);
  const draftWs = stripLegacyWorkspaceModes(ws, state.me?.devices || []);
  const allowedItems = workspaceItems(draftWs);
  const first = allowedItems[0] || null;
  const initialTab = first?.mode === 'ws' && first.wsId ? 'ws:' + first.wsId : '';
  state.modal = {
    kind: 'workspace', tab: initialTab,
    initialWs: cloneWorkspaceDraft(ws), draftWs: cloneWorkspaceDraft(draftWs),
    forProjectModal: projectDefaultsModal,
  };
  draw();
  refreshMe(true);
  const wsItem = allowedItems.find((i) => i.mode === 'ws' && i.wsId) || null;
  if (wsItem && (state.workspaces || []).some((w) => w?.id === wsItem.wsId && w.online)) {
    loadWsDirs(wsItem.wsId, '.').catch(() => {});
  }
}

async function openConversationLink(convId, label = 'разговор') {
  const cid = String(convId || '').trim();
  if (!cid) return;
  state.modal = {
    kind: 'conversation-view',
    convId: cid,
    label: String(label || 'разговор'),
    title: String(label || 'разговор'),
    loading: true,
    error: '',
    model: '',
    contextUsed: 0,
    contextLimit: 0,
    messages: [],
  };
  draw();
  try {
    const res = await api(`/app/api/conversation?id=${encodeURIComponent(cid)}`);
    if (state.modal?.kind !== 'conversation-view' || state.modal.convId !== cid) return;
    state.modal.loading = false;
    state.modal.title = res.title || label || 'разговор';
    state.modal.model = res.model || '';
    state.modal.contextUsed = Number(res.contextUsed || 0);
    state.modal.contextLimit = Number(res.contextLimit || 0);
    state.modal.messages = Array.isArray(res.messages) ? res.messages : [];
    draw();
  } catch (err) {
    if (state.modal?.kind === 'conversation-view' && state.modal.convId === cid) {
      state.modal.loading = false;
      state.modal.error = err.message || 'не удалось загрузить разговор';
      draw();
    }
  }
}

async function patchSession(key, patch) {
  try {
    await api('/app/api/sessions/patch', {
      method: 'POST',
      body: JSON.stringify({ sessionKey: key, ...patch }),
    });
    await refreshSessions();
    if (patch.title) showNotice(`переименовано: ${patch.title}`);
    else if (patch.pinned !== undefined) showNotice(patch.pinned ? 'диалог закреплён' : 'диалог откреплён');
    else if (patch.muted !== undefined) showNotice(patch.muted ? 'подчат замьючен' : 'подчат размьючен');
    else if (patch.unread !== undefined) showNotice(patch.unread ? 'диалог отмечен непрочитанным' : 'диалог отмечен прочитанным');
    else if (patch.autoApprove !== undefined) showNotice(patch.autoApprove ? 'автоапрув команд для диалога: вкл' : 'автоапрув команд для диалога: выкл');
    else if (patch.readOnly !== undefined) showNotice(patch.readOnly ? 'режим только чтение: вкл' : 'режим только чтение: выкл');
    else if (patch.model) showNotice(`модель: ${patch.model.split('/').pop()}`);
    else if (patch.thinkingLevel) showNotice(`усердие: ${patch.thinkingLevel}`);
    else if (typeof patch.telegramMirrorEnabled === 'boolean') {
      showNotice(patch.telegramMirrorEnabled ? 'дублирование в тг включено' : 'дублирование в тг выключено');
    }
  } catch (err) {
    showNotice('ошибка обновления: ' + err.message);
  }
}

async function patchActiveSession(patch, targetKey = state.activeKey) {
  const key = targetKey || state.activeKey;
  if (!key) return;
  await patchSession(key, patch);
}

async function syncActiveSessionToTelegram(targetKey = state.activeKey) {
  const key = targetKey || state.activeKey;
  if (!key) return;
  try {
    const res = await api('/app/api/sessions/telegram-sync', {
      method: 'POST',
      body: JSON.stringify({ sessionKey: key }),
    });
    await refreshSessions();
    const count = Number(res?.syncedCount || 0);
    if (res?.mode === 'created') {
      showNotice(count > 0 ? `перенесено в тг: ${count} сообщ.` : 'диалог связан с тг');
    } else if (res?.mode === 'appended') {
      showNotice(`досинхронизировано в тг: ${count} сообщ.`);
    } else if (res?.mode === 'rebuilt') {
      showNotice(`история в тг синхронизирована: ${count} сообщ.`);
    } else {
      showNotice('дублирование в тг включено');
    }
  } catch (err) {
    showNotice('ошибка переноса в тг: ' + err.message);
  }
}

async function togglePinSession(session) {
  await patchSession(session.key, { pinned: !session.pinned });
}

async function toggleMuteSession(session) {
  await patchSession(session.key, { muted: !session.muted });
}

async function toggleUnreadSession(session) {
  if (!session?.key || session.legacy) return;
  const next = !session.unread;
  const openPane = state.activeKey === session.key
    ? state
    : [...panes.values()].find((p) => p.activeKey === session.key);
  if (next) {
    if (openPane) {
      manualUnreadByKey.set(
        session.key,
        openPane.loadingHistory ? null : (openPane.messages.at(-1)?.entryId || '')
      );
    }
  } else {
    manualUnreadByKey.delete(session.key);
  }
  session.unread = next;
  draw();
  const ok = await patchSession(session.key, { unread: next });
  if (!ok) {
    if (next) manualUnreadByKey.delete(session.key);
    await refreshSessions().catch(() => {});
  }
}

async function toggleAutoApprove(session) {
  const next = !session.autoApprove;
  session.autoApprove = next;
  draw();
  await patchSession(session.key, { autoApprove: next });
}

async function toggleReadOnly(session) {
  const next = !session.readOnly;
  session.readOnly = next;
  draw();
  await patchSession(session.key, { readOnly: next });
}

async function setSessionPermissions(session, { readOnly = false, autoApprove = false } = {}) {
  const nextRo = Boolean(readOnly);
  const nextAuto = nextRo ? false : Boolean(autoApprove);
  session.readOnly = nextRo;
  session.autoApprove = nextAuto;
  draw();
  await patchSession(session.key, { readOnly: nextRo, autoApprove: nextAuto });
}

function clearDeletedChat(key) {
  manualUnreadByKey.delete(key);
  chatScrollStore.forgetChat(key);
  delete state.draftsBySession[key];
  delete state.draftAttachmentsBySession[key];
  delete state.uploadingAttachmentsBySession[key];
  delete state.draftDirtyBySession[key];
  delete state.lastSavedDraftBySession[key];
  delete state.lastSavedDraftSigBySession[key];
  let clearedActive = false;
  for (const pane of panes.values()) {
    pane.navigation.forgetChat(key);
    if (pane.activeKey !== key) continue;
    releasePane(pane);
    pane.activeKey = null;
    pane.messages = [];
    pane.pendingAttachments = [];
    pane.composerText = '';
    pane.composerClearFlag = true;
    pane.loadingHistory = false;
    pane.pendingQuestion = null;
  pane.pendingMcpRequest = null;
    pane.streamingRunId = null;
    pane.streamingText = '';
    pane.streamingStatus = '';
    clearedActive ||= pane === state && pane.rightView === 'chat';
  }
  savePaneLayout();
  return clearedActive;
}

async function deleteSession(key) {
  if (!key) return;
  try {
    await api('/app/api/sessions/delete', {
      method: 'POST',
      body: JSON.stringify({ sessionKey: key }),
    });
    const previous = state;
    const cleared = clearDeletedChat(key);
    await refreshSessions();
    if (cleared && panes.size === 1 && state === previous && !state.activeKey && state.sessions.length) {
      await selectSession(state.sessions[0].key);
    }
    showNotice('диалог удалён');
  } catch (err) {
    showNotice('ошибка удаления: ' + err.message);
  }
}

function inferActiveRunStart(messages) {
  if (!Array.isArray(messages) || !messages.length) return 0;
  const now = Date.now();
  for (let i = messages.length - 1; i >= 0; i--) {
    const m = messages[i];
    if (m && m.role === 'user') {
      const ts = Number(m.timestamp || 0);
      if (ts > 0 && ts <= now && now - ts < 6 * 60 * 60 * 1000) return ts;
      break;
    }
  }
  return 0;
}

function syncActiveRunFromHistory(hist, pane = state) {
  if (!hist || !hist.hasActiveRun) return;
  if (hist.activeRunId && pane.streamingRunId && pane.streamingRunId !== hist.activeRunId) {
    stopStreamRevealLoop(pane);
    pane.streamingRunId = null;
    pane.streamingText = '';
    pane.streamingSteps = [];
    pane.streamingStatus = '';
    pane.activeTools = [];
  }
  if (!pane.streamingRunId) {
    pane.streamingRunId = hist.activeRunId || 'active';
    startStreamWatchdog(pane);
  }
  const srvStart = Number(hist.activeRunStartedAt || 0);
  if (srvStart > 0) {
    pane.streamingStartedAt = srvStart;
  } else if (!pane.streamingStartedAt) {
    const s = activeSession(pane);
    pane.streamingStartedAt = Number(s?.activeRunStartedAt || 0) || inferActiveRunStart(hist.messages) || Date.now();
  }
  if (Array.isArray(hist.steps) && hist.steps.length) {
    pane.streamingSteps = hist.steps;
  }
  const srvStatus = String(hist.activeRunStatus || '').trim();
  if (srvStatus && (!pane.streamingStatus || pane.streamingStatus === 'отправка…' || pane.streamingStatus === 'ожидание ответа…')) {
    pane.streamingStatus = srvStatus;
  } else if (!pane.streamingStatus && pane.streamingSteps.length) {
    const curStep = pane.streamingSteps.find((st) => st && st.status === 'in_progress' && st.title);
    if (curStep?.title) pane.streamingStatus = String(curStep.title).trim();
  }
  if (typeof hist.activeRunText === 'string' && hist.activeRunText && !pane.streamingText) {
    pane.streamingText = hist.activeRunText;
    pane.streamingTargetText = hist.activeRunText;
    pane.streamingShownLen = hist.activeRunText.length;
  }
  if (Array.isArray(hist.activeRunTools) && hist.activeRunTools.length && !pane.activeTools.length) {
    pane.activeTools = [...hist.activeRunTools];
  }
}

async function refreshActiveHistory(forceClearIfIdle = false, pane = state) {
  const key = pane.activeKey;
  if (!key) return;
  if (!forceClearIfIdle && (pane.historyPolling || pane.sendingInFlight > 0)) return;
  const reqEpoch = ++pane.historyEpoch;
  const queueHead = deferredHead(key);
  if (!forceClearIfIdle) pane.historyPolling = true;
  try {
    const hist = await api(`/app/api/sessions/history?key=${encodeURIComponent(key)}&limit=600`);
    if (pane.activeKey !== key || reqEpoch !== pane.historyEpoch) return;
    if (!forceClearIfIdle && pane.sendingInFlight > 0) return;
    if (typeof hist.seq === 'number' && hist.seq > pane.lastSseSeq) {
      pane.lastSseSeq = hist.seq;
    }
    const stickBottom = pane.screen === 'main' && paneView(pane)?.isNearBottom('scroll-messages');
    const wasLoading = pane.loadingHistory;
    pane.loadingHistory = false;
    pane.messages = hist.messages || [];
    pane.queuedTurns = hist.queued || [];
    pane.pendingWaits = Array.isArray(hist.waits) ? hist.waits : [];
    pane.pendingEvents = Array.isArray(hist.events) ? hist.events : [];
    if (hist.defaultTimezone) state.defaultTimezone = String(hist.defaultTimezone);
    const _ws = activeSession(pane);
    if (_ws) _ws.activeWaitsCount = pane.pendingWaits.length;
    syncWaitCountdownTimer();
    pane.pendingQuestion = hist.pendingQuestion || null;
    pane.pendingMcpRequest = hist.pendingMcpRequest || null;
    if (hist.subagents) applySessionSubagents(key, hist.subagents);
    const s = activeSession(pane);
    if (s) {
      s.pendingQuestion = hist.pendingQuestion || null;
      if (hist.capabilities) s.capabilities = hist.capabilities;
      if (hist.workspace) s.workspace = hist.workspace;
      if (hist.activeRunStartedAt) s.activeRunStartedAt = hist.activeRunStartedAt;
    }
    if (hist.hasActiveRun) {
      syncActiveRunFromHistory(hist, pane);
    } else if (forceClearIfIdle || (pane.streamingRunId && pane.streamingRunId !== 'pending')) {
      stopStreamWatchdog(pane);
      stopStreamRevealLoop(pane);
      pane.streamingRunId = null;
      pane.streamingStartedAt = 0;
      pane.streamingText = '';
      pane.streamingStatus = '';
      pane.streamingSteps = [];
      pane.activeTools = [];
    }
    if (wasLoading) {
      pane._suppressScrollRemember = true;
      try {
        draw();
        if (pane.screen === 'main') {
          restorePaneChatScroll(pane, { fallbackToBottom: true });
        }
      } finally {
        pane._suppressScrollRemember = false;
      }
    } else {
      draw();
      if (pane.screen === 'main' && stickBottom) {
        paneView(pane)?.scrollToBottom('scroll-messages');
      }
    }
    resumeDeferredQueue(key, queueHead, hist);
    return hist;
  } catch (err) {
    if (pane.activeKey === key && reqEpoch === pane.historyEpoch && pane.loadingHistory) {
      pane.loadingHistory = false;
      draw();
    }
    if (forceClearIfIdle) showNotice('ошибка истории: ' + err.message);
    return null;
  } finally {
    if (!forceClearIfIdle) pane.historyPolling = false;
  }
}

function stopStreamWatchdog(pane = state) {
  if (pane.streamWatchdog) {
    clearInterval(pane.streamWatchdog);
    pane.streamWatchdog = null;
  }
}

function startStreamWatchdog(pane = state) {
  stopStreamWatchdog(pane);
  pane.lastStreamEventAt = Date.now();
  pane.streamWatchdog = setInterval(() => {
    if (!pane.streamingRunId) {
      stopStreamWatchdog(pane);
      return;
    }
    if (pane.sendingInFlight > 0) return;
    if (Date.now() - pane.lastStreamEventAt >= 12000) {
      refreshActiveHistory(false, pane).catch(() => {});
    }
  }, 5000);
}

async function selectSession(key, opts = {}) {
  const pane = state;
  rememberBeforeLeavingChat(pane);
  pane.selection = null;
  pane.hiddenScroll = null;
  const prevKey = pane.activeKey;
  if (prevKey && prevKey !== key) {
    manualUnreadByKey.delete(prevKey);
    speechPlayer.stop();
    if (pane.voiceRec?.status === 'recording') {
      stopVoiceRecording(true, pane.voiceRec);
    }
    if (!isLegacySessionKey(prevKey)) {
      pane.draftsBySession[prevKey] = pane.composerText;
      const readyPrev = normalizeDraftAttachments(pane.pendingAttachments.filter((a) => a.status === 'ready'));
      const inFlightPrev = pane.pendingAttachments.filter((a) => a.status === 'uploading' || a.status === 'error');
      if (inFlightPrev.length) state.uploadingAttachmentsBySession[prevKey] = inFlightPrev;
      else delete state.uploadingAttachmentsBySession[prevKey];
      state.draftAttachmentsBySession[prevKey] = readyPrev;
      persistDraftToServer(prevKey, pane.composerText, { attachments: readyPrev });
    }
    pane.pendingAttachments = [];
  }

  stopStreamWatchdog(pane);
  stopStreamRevealLoop(pane);
  const reqEpoch = ++pane.historyEpoch;
  pane.narrowSidebarOpen = false;
  pane.chatSearch = { open: false, query: '', activeIndex: 0, matchRows: [] };
  pane.queuedTurns = [];
  pane.pendingWaits = [];
  pane.pendingEvents = [];
  syncWaitCountdownTimer();
  if (pane.restoredAttachments[key]) {
    pane.pendingAttachments.push(...pane.restoredAttachments[key]);
    delete pane.restoredAttachments[key];
  }
  pane.navigation.visit('chat', key);
  pane.rightView = 'chat';
  pane.activeKey = key;
  savePaneLayout();
  const selected = activeSession(pane);
  if (selected) syncSessionHeaderContext(selected);
  if (selected?.engineThreadId && !selected.legacy && !selected.hasActiveRun && !selected.contextMeasuredAt) {
    // Warm an older thread's counter before the settings window is opened.
    warmSessionContext(key);
  }
  pane.messages = [];
  pane.messageRowMap = [];
  pane.loadingHistory = true;
  pane.streamingRunId = null;
  pane.streamingStartedAt = 0;
  pane.streamingText = '';
  pane.streamingStatus = '';
  pane.streamingSteps = [];
  pane.pendingQuestion = null;
  pane.pendingMcpRequest = null;
  pane.activeTools = [];
  if (pane.highlightTimer) {
    clearTimeout(pane.highlightTimer);
    pane.highlightTimer = null;
  }
  pane.highlightMsg = opts?.jumpTo || null;
  const s = activeSession(pane);
  const targetIsLegacy = Boolean(isLegacySessionKey(key) || s?.legacy);
  if (prevKey !== key) {
    pane.composerText = targetIsLegacy ? '' : (pane.draftsBySession[key] ?? '');
    if (targetIsLegacy) {
      pane.pendingAttachments = [];
    } else {
      const targetReady = getDraftAttachmentsForSession(key);
      const targetInFlight = Array.isArray(state.uploadingAttachmentsBySession[key]) ? state.uploadingAttachmentsBySession[key] : [];
      pane.pendingAttachments = mergePendingAttachmentsWithDraft(targetInFlight, targetReady);
      ensureVideoThumbsForAttachments(pane.pendingAttachments);
    }
    pane.composerClearFlag = true;
  } else if (targetIsLegacy && pane.composerText !== '') {
    pane.composerText = '';
    pane.composerClearFlag = true;
  }
  pane.thinking = s?.thinkingLevel || 'medium';
  draw();
  if (pane.screen === 'main') paneView(pane)?.scrollTo('scroll-messages', 0);

  syncDesktopFolderForSession(s);

  try {
    const queueHead = deferredHead(key);
    const ensureParam = opts?.jumpTo?.num ? `&ensureNum=${encodeURIComponent(opts.jumpTo.num)}` : '';
    const hist = await api(`/app/api/sessions/history?key=${encodeURIComponent(key)}&limit=600${ensureParam}`);
    if (pane.activeKey !== key || reqEpoch !== pane.historyEpoch) return;
    if (typeof hist.seq === 'number' && hist.seq > pane.lastSseSeq) {
      pane.lastSseSeq = hist.seq;
    }
    pane.loadingHistory = false;
    pane.messages = hist.messages || [];
    pane.queuedTurns = hist.queued || [];
    pane.pendingWaits = Array.isArray(hist.waits) ? hist.waits : [];
    pane.pendingEvents = Array.isArray(hist.events) ? hist.events : [];
    if (hist.defaultTimezone) state.defaultTimezone = String(hist.defaultTimezone);
    const _ws = activeSession(pane);
    if (_ws) _ws.activeWaitsCount = pane.pendingWaits.length;
    syncWaitCountdownTimer();
    pane.pendingQuestion = hist.pendingQuestion || null;
    pane.pendingMcpRequest = hist.pendingMcpRequest || null;
    if (hist.subagents) applySessionSubagents(key, hist.subagents);
    if (s) {
      s.pendingQuestion = hist.pendingQuestion || null;
      if (hist.capabilities) s.capabilities = hist.capabilities;
      if (hist.workspace) s.workspace = hist.workspace;
      if (hist.activeRunStartedAt) s.activeRunStartedAt = hist.activeRunStartedAt;
      if (hist.legacy !== undefined) s.legacy = Boolean(hist.legacy);
      if (hist.legacyRef) s.legacyRef = hist.legacyRef;
      if (hist.legacySnippet) s.legacySnippet = hist.legacySnippet;
    }
    if (hist.legacy || isLegacySessionKey(key)) {
      pane.pendingAttachments = [];
      if (pane.composerText !== '') {
        pane.composerText = '';
        pane.composerClearFlag = true;
      }
    } else if (typeof hist.draftText === 'string') {
      const hasHistAtts = Array.isArray(hist.draftAttachments);
      const histAtts = hasHistAtts ? normalizeDraftAttachments(hist.draftAttachments) : getDraftAttachmentsForSession(key);
      pane.lastSavedDraftBySession[key] = hist.draftText;
      pane.lastSavedDraftSigBySession[key] = draftStateSignature(hist.draftText, histAtts);
      if (!pane.draftDirtyBySession[key]) {
        pane.draftsBySession[key] = hist.draftText;
        if (hasHistAtts) {
          pane.draftAttachmentsBySession[key] = histAtts;
          pane.pendingAttachments = mergePendingAttachmentsWithDraft(pane.pendingAttachments, histAtts);
          ensureVideoThumbsForAttachments(pane.pendingAttachments);
        }
        if (pane.composerText !== hist.draftText) {
          pane.composerText = hist.draftText;
          pane.composerClearFlag = true;
        }
      }
    }
    if (hist.hasActiveRun) {
      syncActiveRunFromHistory(hist, pane);
    }
    pane._suppressScrollRemember = true;
    try {
      draw();
      if (pane.screen === 'main') {
        const jt = opts?.jumpTo;
      if (jt && Array.isArray(pane.messageRowMap) && pane.messageRowMap.length) {
        const needle = String(jt.text || '').trim();
        let hit = jt.num ? pane.messageRowMap.find((r) => r.num && r.num === Number(jt.num)) : null;
        if (!hit && jt.entryId) {
          hit = pane.messageRowMap.find((r) => r.entryId && r.entryId === jt.entryId);
        }
        if (!hit && jt.timestamp) {
          hit = pane.messageRowMap.find((r) => r.timestamp === Number(jt.timestamp) && (!needle || r.text === needle));
        }
        if (!hit && needle) {
          const nl = needle.toLowerCase();
          hit = pane.messageRowMap.find((r) => r.text === needle || r.text.toLowerCase().includes(nl));
        }
        if (hit) {
          const focusRow = Number.isInteger(hit.quoteRow) && hit.quoteRow >= 0 ? hit.quoteRow : hit.y;
          const holdMs = jt.quote ? QUOTE_HIGHLIGHT_MS : 2600;
          scrollPaneToHighlightedMessage(pane, Math.max(0, focusRow - 3), holdMs);
        } else {
          pane.highlightMsg = null;
          paneView(pane)?.scrollToBottom('scroll-messages');
          showNotice(jt.num ? `сообщение #${jt.num} не найдено` : 'сообщение не найдено в последних 600 сообщениях');
        }
      } else {
        if (jt?.num) {
          pane.highlightMsg = null;
          showNotice(`сообщение #${jt.num} не найдено`);
        }
        if (jt?.num) {
          paneView(pane)?.scrollToBottom('scroll-messages');
        } else {
          restorePaneChatScroll(pane, { fallbackToBottom: true });
        }
      }
      }
    } finally {
      pane._suppressScrollRemember = false;
    }
    if (!ensureParam) resumeDeferredQueue(key, queueHead, hist);
  } catch (err) {
    if (pane.activeKey === key && reqEpoch === pane.historyEpoch) {
      pane.loadingHistory = false;
      pane.highlightMsg = null;
      draw();
    }
    showNotice('ошибка истории: ' + err.message);
  }
}

async function createProject(title, engine = 'codex', projectId = '', extraOpts = {}) {
  try {
    const payload = {
      title,
      nodeId: extraOpts.nodeId === 'auto' ? 'auto' : defaultNodeId(extraOpts.nodeId),
      routeRoll: extraOpts.routeRoll,
      engine,
      ...(projectId ? { projectId } : {}),
      ...(extraOpts.model ? { model: extraOpts.model } : {}),
      ...(extraOpts.thinkingLevel ? { thinkingLevel: extraOpts.thinkingLevel } : {}),
      ...(extraOpts.workspace ? { workspace: extraOpts.workspace } : {}),
      ...(Array.isArray(extraOpts.mcps) ? { mcps: extraOpts.mcps } : {}),
      ...(extraOpts.mirrorTelegram !== undefined ? { mirrorTelegram: Boolean(extraOpts.mirrorTelegram) } : {}),
      readIntroWords: extraOpts.readIntroWords !== false,
      ...(extraOpts.readOnly !== undefined ? { readOnly: Boolean(extraOpts.readOnly) } : {}),
      ...(extraOpts.autoApprove !== undefined ? { autoApprove: Boolean(extraOpts.autoApprove) } : {}),
      ...(extraOpts.parentKey ? { parentKey: extraOpts.parentKey } : {}),
      ...(extraOpts.initialDraft ? { initialDraft: extraOpts.initialDraft } : {}),
    };
    const res = await api('/app/api/sessions', {
      method: 'POST',
      body: JSON.stringify(payload),
    });
    const seedDraft =
      typeof res.draftText === 'string'
        ? res.draftText
        : typeof extraOpts.initialDraft === 'string'
          ? extraOpts.initialDraft
          : '';
    if (res.session?.key && seedDraft) {
      state.draftsBySession[res.session.key] = seedDraft;
      rememberSavedDraft(res.session.key, seedDraft, []);
    }
    await refreshSessions();
    if (res.session?.key) await selectSession(res.session.key);
    const resolvedEng = res.session?.source === 'agy' || res.session?.engine === 'agy'
      ? 'agy'
      : res.session?.source === 'claude' || res.session?.engine === 'claude'
        ? 'claude'
        : (engine === 'claude' ? 'claude' : engine === 'agy' ? 'agy' : 'codex');
    showNotice(
      resolvedEng === 'agy'
        ? res.telegramCreated
          ? 'диалог antigravity создан и добавлен в Telegram'
          : 'диалог antigravity создан'
        : resolvedEng === 'claude'
          ? res.telegramCreated
            ? 'диалог claude создан и добавлен в Telegram'
            : 'диалог claude создан · только в Amadeus'
        : res.telegramCreated
          ? 'диалог codex создан и добавлен в Telegram'
          : 'диалог codex создан · только в Amadeus'
    );
    frame.focus('composer');
    const compEl = frame.getNode('composer')?.el;
    if (compEl && typeof compEl.setSelectionRange === 'function') {
      const len = compEl.value.length;
      compEl.setSelectionRange(len, len);
    }
  } catch (err) {
    showNotice('не удалось создать диалог: ' + err.message);
  }
}

function openForkModal(entryId, excerpt) {
  const s = activeSession();
  state.modal = {
    kind: 'fork',
    entryId,
    excerpt: String(excerpt || '').replace(/\s+/g, ' ').slice(0, 80),
    title: `дивергенция: ${s?.title || 'диалог'}`.slice(0, 64),
  };
  draw();
  setTimeout(() => frame.focus('fk-input'), 0);
}

async function performFork(entryId, title) {
  try {
    const res = await api('/app/api/sessions/fork', {
      method: 'POST',
      body: JSON.stringify({ sessionKey: state.activeKey, entryId, title }),
    });
    await refreshSessions();
    if (res.session?.key) {
      if (typeof res.editorText === 'string') {
        state.draftsBySession[res.session.key] = res.editorText;
        rememberSavedDraft(res.session.key, res.editorText, res.editorAttachments || []);
      }
      await selectSession(res.session.key);
      if (Array.isArray(res.editorAttachments) && res.editorAttachments.length) {
        setSessionDraftAttachments(res.session.key, res.editorAttachments, { syncServer: false, syncPanes: true });
        draw();
      }
      if (res.editorText) {
        applyComposerTextForActive(res.editorText, { syncServer: false });
        draw();
      }
      frame.focus('composer');
      playSfx('timeleap');
      showNotice(`новая мировая линия «${res.session.title}»`);
    }
  } catch (err) {
    showNotice('ошибка дивергенции: ' + err.message);
  }
}

async function performTimeLeap(entryId) {
  if (!state.activeKey || !entryId) return;
  try {
    const res = await api('/app/api/sessions/rewind', {
      method: 'POST',
      body: JSON.stringify({ sessionKey: state.activeKey, entryId, clientId: state.clientId }),
    });
    const targetKey = state.activeKey;
    if (typeof res.editorText === 'string' && targetKey) {
      state.draftsBySession[targetKey] = res.editorText;
      const restoredAtts = Array.isArray(res.editorAttachments)
        ? normalizeDraftAttachments(res.editorAttachments)
        : getDraftAttachmentsForSession(targetKey);
      rememberSavedDraft(targetKey, res.editorText, restoredAtts);
      syncPanesForSessionDraft(targetKey, { syncText: false, syncAttachments: true });
      delete state.draftDirtyBySession[targetKey];
    }
    await selectSession(targetKey);
    if (Array.isArray(res.editorAttachments)) {
      setSessionDraftAttachments(targetKey, res.editorAttachments, { syncServer: false, syncPanes: true });
      draw();
    }
    if (res.editorText) {
      applyComposerTextForActive(res.editorText, { syncServer: false });
      draw();
    }
    frame.focus('composer');
    playSfx('timeleap');
    showNotice('скачок в прошлое выполнен — нажми enter чтобы повторить');
  } catch (err) {
    showNotice('ошибка скачка в прошлое: ' + err.message);
  }
}

function selfChatKey() {
  return state.me?.owner ? `self:${state.me.owner}` : '';
}

function isSelfChatActive(pane = state) {
  const k = selfChatKey();
  return Boolean(k && pane.rightView === 'chat' && pane.activeKey === k);
}

async function openSelfChat() {
  const k = selfChatKey();
  if (!k) return;
  await selectSession(k);
}

function openEditSelfChatModal(msg) {
  if (!msg?.entryId) return;
  state.modal = {
    kind: 'edit-selfchat',
    entryId: msg.entryId,
    text: String(msg.text || ''),
    hasFiles: Array.isArray(msg.files) && msg.files.length > 0,
    busy: false,
  };
  draw();
  setTimeout(() => frame.focus('esc-input'), 0);
}

async function editSelfChatMessage(entryId, text) {
  if (!entryId) return;
  try {
    const res = await api('/app/api/selfchat/edit', {
      method: 'POST',
      body: JSON.stringify({ entryId, text }),
    });
    if (res?.message) {
      const idx = state.messages.findIndex((m) => m.entryId === entryId);
      if (idx >= 0) state.messages[idx] = res.message;
    }
    if (state.modal?.kind === 'edit-selfchat') state.modal = null;
    draw();
  } catch (err) {
    if (state.modal?.kind === 'edit-selfchat') state.modal.busy = false;
    draw();
    showNotice('ошибка редактирования: ' + err.message);
  }
}

async function sendComposerToSelfChat() {
  const pane = state;
  const selfKey = selfChatKey();
  if (!selfKey) return;
  if (state.pendingAttachments.some((a) => a.status === 'uploading')) {
    showNotice('дождись окончания загрузки файлов…');
    return;
  }
  const originKey = state.activeKey;
  if (originKey && !isLegacySessionKey(originKey)) {
    const hasContent =
      Boolean(state.composerText.trim()) ||
      state.pendingAttachments.some((a) => a.status === 'ready' && (a.relPath || a.token));
    if (hasContent) {
      state.draftAttachmentsBySession[originKey] = [];
    }
  }
  const text = state.composerText.trim();
  const readyAtts = state.pendingAttachments.filter((a) => a.status === 'ready' && (a.relPath || a.token));
  if (!text && !readyAtts.length) return;
  applyComposerTextForActive('', { syncServer: true, immediate: true });
  state.pendingAttachments = [];
  playSfx('send');
  draw();
  try {
    await api('/app/api/sessions/send', {
      method: 'POST',
      body: JSON.stringify({
        sessionKey: selfKey,
        sessionTitle: 'самочат',
        message: text,
        attachments: readyAtts.map(attachmentRef),
        clientId: state.clientId,
        clearDraft: originKey === selfKey,
      }),
    });
    showNotice('отправлено в самочат');
    setTimeout(() => frame.focus('composer'), 0);
  } catch (err) {
    // Restore draft if sending failed
    if (text && !state.composerText && state.activeKey === originKey) {
      applyComposerTextForActive(text, { syncServer: true, immediate: true });
    }
    if (readyAtts.length && originKey && !isLegacySessionKey(originKey)) {
      const mergedRestored = normalizeDraftAttachments([...getDraftAttachmentsForSession(originKey), ...readyAtts]);
      setSessionDraftAttachments(originKey, mergedRestored, { syncServer: true, immediate: true, syncPanes: true });
    }
    draw();
    showNotice('ошибка отправки в самочат: ' + err.message);
  }
}

async function forwardMessageToSelfChat(msg) {
  if (!msg || !state.activeKey || isSelfChatActive()) return;
  const mediaTokens = (Array.isArray(msg.files) ? msg.files : [])
    .filter((f) => f && !f.missing && f.token)
    .map((f) => f.token);
  const text = String(msg.text || '').trim();
  if (!text && !mediaTokens.length) {
    showNotice('сообщение пустое');
    return;
  }
  const cur = activeSession();
  try {
    await api('/app/api/selfchat/forward', {
      method: 'POST',
      body: JSON.stringify({
        text,
        mediaTokens,
        origin: {
          sessionKey: state.activeKey,
          sessionTitle: cur?.title || '',
          entryId: msg.entryId || '',
          role: msg.role === 'assistant' ? 'assistant' : 'user',
          timestamp: Number(msg.timestamp || 0),
        },
      }),
    });
    showNotice('отправлено в самочат');
  } catch (err) {
    showNotice('ошибка отправки в самочат: ' + err.message);
  }
}

async function jumpToSelfChatOrigin(msg) {
  const origin = msg?.origin;
  if (!origin?.sessionKey) return;
  let target = state.sessions.find((s) => s.key === origin.sessionKey);
  if (!target) {
    try {
      await refreshSessions();
      target = state.sessions.find((s) => s.key === origin.sessionKey);
    } catch {}
  }
  if (!target) {
    showNotice('исходный диалог не найден или удалён');
    return;
  }
  await selectSession(origin.sessionKey, {
    jumpTo: {
      entryId: origin.entryId || '',
      timestamp: Number(origin.timestamp || 0),
      text: String(msg.text || ''),
    },
  });
}

async function deleteSelfChatMessage(entryId) {
  if (!entryId) return;
  try {
    await api('/app/api/selfchat/delete', {
      method: 'POST',
      body: JSON.stringify({ entryId }),
    });
    state.messages = state.messages.filter((m) => m.entryId !== entryId);
    draw();
  } catch (err) {
    showNotice('ошибка удаления: ' + err.message);
  }
}

async function openLimitsModal() {
  state.modal = { kind: 'limits', nodeId: defaultNodeId(activeSession()?.nodeId) };
  await loadLimits();
}

function loadLimits(force = false) {
  return loadNodeLimits({ state, api, draw }, force);
}

function cleanMicLabel(raw) {
  return String(raw || '').replace(/\bmicrophone\b/gi, ' ').replace(/[()]/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
}

function selectMicDevice(deviceId, label) {
  state.micDeviceId = String(deviceId || '');
  state.micDeviceLabel = cleanMicLabel(label);
  savePref('amadeus.micDeviceId', state.micDeviceId);
  savePref('amadeus.micDeviceLabel', state.micDeviceLabel);
  draw();
}

async function refreshAudioInputDevices(requestPermission = false) {
  if (!navigator.mediaDevices?.enumerateDevices) {
    if (requestPermission && typeof window !== 'undefined' && !window.isSecureContext && !navigator.mediaDevices?.getUserMedia) {
      showNotice('микрофон недоступен по http в локальной сети · нужен https или localhost');
    }
    return;
  }
  if (requestPermission) {
    if (!navigator.mediaDevices.getUserMedia) {
      if (typeof window !== 'undefined' && !window.isSecureContext) {
        showNotice('микрофон недоступен по http в локальной сети · нужен https или localhost');
      }
      return;
    }
    try {
      const s = await navigator.mediaDevices.getUserMedia({ audio: true });
      s.getTracks().forEach((t) => t.stop());
    } catch (err) {
      showNotice(err?.name === 'NotAllowedError' ? 'нет доступа к микрофону' : (err?.message || 'ошибка микрофона'));
      return;
    }
  }
  try {
    const all = await navigator.mediaDevices.enumerateDevices();
    const seen = new Set();
    const inputs = [];
    for (const d of all) {
      if (d.kind !== 'audioinput') continue;
      if (!d.deviceId || d.deviceId === 'default' || d.deviceId === 'communications') continue;
      if (seen.has(d.deviceId)) continue;
      seen.add(d.deviceId);
      inputs.push({ deviceId: d.deviceId, label: cleanMicLabel(d.label) || (d.label ? 'микрофон' : '') });
    }
    state.audioInputDevices = inputs;
    if (state.micDeviceId) {
      const cur = inputs.find((d) => d.deviceId === state.micDeviceId);
      if (cur?.label && cur.label !== state.micDeviceLabel) {
        state.micDeviceLabel = cur.label;
        savePref('amadeus.micDeviceLabel', cur.label);
      }
    }
    draw();
  } catch {}
}

if (typeof navigator !== 'undefined' && navigator.mediaDevices) {
  refreshAudioInputDevices(false);
  try {
    navigator.mediaDevices.addEventListener?.('devicechange', () => refreshAudioInputDevices(false));
  } catch {}
}

function cleanupVoiceRecStream(vr) {
  if (vr.timer) {
    clearInterval(vr.timer);
    vr.timer = null;
  }
  if (vr.stream) {
    try {
      vr.stream.getTracks().forEach((t) => t.stop());
    } catch {}
    vr.stream = null;
  }
  vr.recorder = null;
}

async function startVoiceRecording() {
  const sessionKey = state.activeKey;
  const epoch = state.authEpoch;
  const vr = state.voiceRec;
  if (vr.status !== 'idle' || !state.activeKey || isLegacyActive() || isActiveNodeUnavailable()) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    showNotice(
      typeof window !== 'undefined' && !window.isSecureContext
        ? 'микрофон недоступен по http в локальной сети · нужен https или localhost'
        : 'запись голоса недоступна в этом браузере'
    );
    return;
  }
  if (typeof MediaRecorder === 'undefined') {
    showNotice('запись голоса недоступна в этом браузере');
    return;
  }
  try {
    let stream;
    if (state.micDeviceId) {
      try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { deviceId: { exact: state.micDeviceId } } });
      } catch (e) {
        if (e?.name === 'OverconstrainedError' || e?.name === 'NotFoundError') {
          stream = await navigator.mediaDevices.getUserMedia({ audio: true });
        } else {
          throw e;
        }
      }
    } else {
      stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    }
    if (sessionKey !== state.activeKey || epoch !== state.authEpoch || vr.status !== 'idle') {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    refreshAudioInputDevices(false);
    const candidates = ['audio/ogg;codecs=opus', 'audio/webm;codecs=opus', 'audio/webm', 'audio/mp4'];
    const mimeType = candidates.find((m) => MediaRecorder.isTypeSupported?.(m)) || '';
    const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);

    vr.status = 'recording';
    vr.startedAt = Date.now();
    vr.elapsedSec = 0;
    vr.stream = stream;
    vr.recorder = recorder;
    vr.chunks = [];
    vr.cancelled = false;

    recorder.ondataavailable = (ev) => {
      if (ev.data && ev.data.size > 0) vr.chunks.push(ev.data);
    };
    recorder.onstop = async () => {
      const wasCancelled = vr.cancelled;
      const mime = recorder.mimeType || mimeType || 'audio/webm';
      const chunks = vr.chunks.slice();
      vr.chunks = [];
      cleanupVoiceRecStream(vr);
      if (wasCancelled || !chunks.length) {
        vr.status = 'idle';
        vr.elapsedSec = 0;
        draw();
        return;
      }
      const blob = new Blob(chunks, { type: mime });
      if (blob.size < 64) {
        vr.status = 'idle';
        vr.elapsedSec = 0;
        showNotice('запись слишком короткая');
        draw();
        return;
      }
      vr.status = 'transcribing';
      draw();
      try {
        const audioBuf = await blob.arrayBuffer();
        let res = await fetch('/app/api/stt', {
          method: 'POST',
          credentials: 'same-origin',
          headers: { 'Content-Type': mime },
          body: audioBuf,
        });
        let data = await res.json().catch(() => ({}));
        if (res.status === 400 && data?.emptyBody && audioBuf.byteLength >= 32) {
          res = await fetch('/app/api/stt?encoding=base64', {
            method: 'POST',
            credentials: 'same-origin',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ mime, dataBase64: arrayBufferToBase64(audioBuf) }),
          });
          data = await res.json().catch(() => ({}));
        }
        if (res.status === 429 || data?.rateLimited) {
          showNotice(data?.error || 'голосовое api кончилось — напиши текстом');
        } else if (!res.ok || !data?.ok) {
          showNotice(data?.error || 'ошибка расшифровки голоса');
        } else if (data.text) {
          if (epoch !== state.authEpoch) return;
          const active = sessionKey === state.activeKey && state.rightView === 'chat';
          const draft = active ? state.composerText : (state.draftsBySession[sessionKey] ?? '');
          const separator = draft && !draft.endsWith('\n') ? '\n' : '';
          const text = draft + separator + data.text;
          if (active) {
            applyComposerTextForActive(text, { syncServer: true });
            setTimeout(() => { if (sessionKey === state.activeKey) frame.focus('composer'); }, 0);
          } else {
            scheduleDraftSave(sessionKey, text);
          }
        } else {
          showNotice('речь не распознана');
        }
      } catch (err) {
        showNotice(err?.message || 'ошибка отправки голосового');
      } finally {
        vr.status = 'idle';
        vr.elapsedSec = 0;
        draw();
      }
    };

    vr.timer = setInterval(() => {
      if (vr.status !== 'recording') return;
      vr.elapsedSec = Math.floor((Date.now() - vr.startedAt) / 1000);
      draw();
      if (vr.elapsedSec >= 600) stopVoiceRecording(false, vr);
    }, 500);

    recorder.start(250);
    playSfx('click');
    draw();
  } catch (err) {
    cleanupVoiceRecStream(vr);
    vr.status = 'idle';
    const msg =
      err?.name === 'NotAllowedError' || err?.name === 'PermissionDeniedError'
        ? isAndroidClient()
          ? 'нет доступа к микрофону — разреши доступ в настройках приложения'
          : 'нет доступа к микрофону'
        : err?.message || 'не удалось включить микрофон';
    showNotice(msg);
    draw();
  }
}

function stopVoiceRecording(cancel = false, vr = state.voiceRec) {
  if (vr.status !== 'recording') return;
  vr.cancelled = Boolean(cancel);
  try {
    if (vr.recorder && vr.recorder.state !== 'inactive') {
      vr.recorder.stop();
      return;
    }
  } catch {}
  cleanupVoiceRecStream(vr);
  vr.status = 'idle';
  vr.elapsedSec = 0;
  draw();
}

async function openWorkspaceModal(s) {
  if (!s || s.legacy || isLegacySessionKey(s.key)) return;
  const ws = cloneWorkspaceDraft(s.workspace);
  const draftWs = stripLegacyWorkspaceModes(ws, state.me?.devices || []);
  const allowedItems = workspaceItems(draftWs);
  const first = allowedItems[0] || null;
  const initialTab = first?.mode === 'ws' && first.wsId ? 'ws:' + first.wsId : '';
  state.modal = {
    kind: 'workspace', sessionKey: s.key, tab: initialTab,
    initialWs: cloneWorkspaceDraft(ws), draftWs: cloneWorkspaceDraft(draftWs),
  };
  draw();
  refreshMe(true);
  const wsItem = allowedItems.find((i) => i.mode === 'ws' && i.wsId) || null;
  if (wsItem && (state.workspaces || []).some((w) => w?.id === wsItem.wsId && w.online)) {
    loadWsDirs(wsItem.wsId, '.').catch(() => {});
  }
}

async function loadWsDirs(wsId, relPath = '.') {
  const id = String(wsId || '').trim();
  if (!id) return;
  if (!state.wsBrowse || typeof state.wsBrowse !== 'object') state.wsBrowse = {};
  const entry = state.wsBrowse[id] || (state.wsBrowse[id] = {
    relPath: '.',
    dirs: [],
    loading: false,
    loaded: false,
    error: '',
    newDirName: '',
  });
  entry.loading = true;
  entry.error = '';
  draw();
  try {
    const qs = new URLSearchParams({ wsId: id, path: relPath || '.' });
    const data = await api(`/app/api/ws/dirs?${qs.toString()}`);
    entry.relPath = data.currentRel || relPath || '.';
    entry.dirs = Array.isArray(data.dirs) ? data.dirs : [];
    entry.loaded = true;
  } catch (err) {
    entry.error = err.message || 'не удалось загрузить папки';
  } finally {
    entry.loading = false;
    draw();
  }
}

async function bindWorkspace(payload, sessionKey) {
  if (!sessionKey) return;
  try {
    const res = await api('/app/api/sessions/workspace', {
      method: 'POST',
      body: JSON.stringify({ sessionKey, ...payload }),
    });
    const s = state.sessions.find(session => session.key === sessionKey);
    if (s) s.workspace = res.workspace;
    state.modal = null;
    draw();
    showNotice(
      workspaceItems(res.workspace).length === 0
        ? 'среда отвязана от чата'
        : `среда: ${formatWorkspaceSummary(res.workspace, state.me?.devices, getDeviceDisplayName(state), state.workspaces)}`
    );
  } catch (err) {
    showNotice('ошибка привязки: ' + err.message);
  }
}

// --- Uploads, Artifacts & Personal Storage ---

let hiddenFileInput = null;
let pendingFilePickTarget = 'chat';

function openFilePicker(target = 'chat') {
  if (target === 'chat' && isLegacyActive()) {
    showNotice('это архивный диалог — прикрепление недоступно');
    return;
  }
  if (target === 'chat' && isActiveNodeUnavailable()) {
    showNotice('нода диалога недоступна — доступен только просмотр');
    return;
  }
  pendingFilePickTarget = target;
  if (!hiddenFileInput) {
    hiddenFileInput = document.createElement('input');
    hiddenFileInput.type = 'file';
    hiddenFileInput.multiple = true;
    hiddenFileInput.style.display = 'none';
    document.body.appendChild(hiddenFileInput);
    hiddenFileInput.addEventListener('change', () => {
      const files = Array.from(hiddenFileInput.files || []);
      hiddenFileInput.value = '';
      if (files.length) handleIncomingFiles(files, pendingFilePickTarget);
    });
  }
  hiddenFileInput.click();
}

const BASE64_UPLOAD_CHUNK_BYTES = 3 * 1024 * 1024;

function arrayBufferToBase64(buf) {
  const bytes = new Uint8Array(buf);
  const parts = [];
  const step = 0x4000;
  for (let i = 0; i < bytes.length; i += step) {
    parts.push(String.fromCharCode.apply(null, bytes.subarray(i, i + step)));
  }
  return btoa(parts.join(''));
}

async function uploadFileChunked(file, { targetDir = '', sessionKey = '', sessionTitle = '', recordArtifact = true, onProgress = null, signal, wsId = '' } = {}) {
  const filename = file.name || `clipboard-${Date.now()}.${(file.type || 'image/png').split('/')[1] || 'bin'}`;
  const isMediaFile =
    /^(?:image|video|audio)\//i.test(file.type || '') ||
    /\.(?:png|jpe?g|gif|webp|avif|bmp|heic|heif|svg|mp4|mov|webm|mkv|mp3|wav|ogg|m4a)$/i.test(filename);
  if (file.size === 0 && isMediaFile) {
    throw new Error('файл пустой или нет доступа к файлу — проверь права доступа к папкам');
  }
  const initRes = await api('/app/api/storage/upload/init', {
    method: 'POST', signal,
    body: JSON.stringify({
      filename,
      totalSize: file.size,
      mime: file.type || '',
      ...(wsId ? { wsId } : {}),
      targetDir,
    }),
  });
  const uploadId = initRes.uploadId;
  const chunkSize = initRes.chunkSize || 8 * 1024 * 1024;
  const supportsBase64 = Boolean(initRes.supportsBase64);
  let useBase64 = false;
  let offset = 0;

  const postBase64Slices = async (buf, baseOffset) => {
    let subOffset = 0;
    while (subOffset < buf.byteLength) {
      const subEnd = Math.min(buf.byteLength, subOffset + BASE64_UPLOAD_CHUNK_BYTES);
      const subBuf = buf.slice(subOffset, subEnd);
      const res = await fetch(
        `/app/api/storage/upload/chunk?uploadId=${encodeURIComponent(uploadId)}&encoding=base64${wsId ? `&wsId=${encodeURIComponent(wsId)}` : ''}`,
        {
          method: 'POST', signal,
          credentials: 'include',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ dataBase64: arrayBufferToBase64(subBuf) }),
        }
      );
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(data.error || `HTTP ${res.status}`);
      }
      const expected = baseOffset + subEnd;
      if (Number(data.receivedBytes ?? 0) < expected) {
        throw new Error('сервер не получил данные файла');
      }
      subOffset = subEnd;
      onProgress?.(Math.min(99, Math.round(((baseOffset + subOffset) / file.size) * 100)));
    }
  };

  if (file.size === 0) {
    onProgress?.(100);
  } else {
    while (offset < file.size) {
      const stepSize = useBase64 ? Math.min(chunkSize, BASE64_UPLOAD_CHUNK_BYTES) : chunkSize;
      const slice = file.slice(offset, Math.min(file.size, offset + stepSize));
      // macOS WKWebView (Wails WKURLSchemeHandler) drops Blob fetch bodies; send ArrayBuffer, with base64 JSON fallback.
      let buf;
      try {
        buf = await slice.arrayBuffer();
      } catch (err) {
        throw new Error('нет доступа к файлу — проверь права доступа к папкам');
      }
      if (buf.byteLength === 0) {
        throw new Error('не удалось прочитать файл: 0 байт — проверь права доступа к папкам');
      }
      if (useBase64) {
        await postBase64Slices(buf, offset);
      } else {
        const res = await fetch(`/app/api/storage/upload/chunk?uploadId=${encodeURIComponent(uploadId)}${wsId ? `&wsId=${encodeURIComponent(wsId)}` : ''}`, {
          method: 'POST', signal,
          credentials: 'include',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: buf,
        });
        const data = await res.json().catch(() => ({}));
        if (!res.ok) {
          throw new Error(data.error || `HTTP ${res.status}`);
        }
        const expected = offset + buf.byteLength;
        const received = Number(data.receivedBytes ?? 0);
        if (received < expected) {
          if (supportsBase64 && received === offset) {
            useBase64 = true;
            await postBase64Slices(buf, offset);
          } else {
            throw new Error('сервер не получил данные файла');
          }
        }
      }
      offset += buf.byteLength;
      onProgress?.(Math.min(99, Math.round((offset / file.size) * 100)));
    }
  }
  const fin = await api('/app/api/storage/upload/finish', {
    method: 'POST', signal,
    body: JSON.stringify({ uploadId, sessionKey, sessionTitle, recordArtifact, ...(wsId ? { wsId } : {}) }),
  });
  if (file.size > 0 && (!fin?.file || Number(fin.file.size) !== file.size)) {
    throw new Error('файл загружен не полностью');
  }
  onProgress?.(100);
  if (fin.usage) state.artifactsUsage = fin.usage;
  return fin;
}

async function handleIncomingFiles(files, target = 'chat') {
  if (!files || !files.length) return;
  if (editingLayout) return;
  if (target === 'storage') {
    const storage = state.storage;
    const dir = storage.currentRel || '.';
    const wsId = String(storage.currentRoot || '').startsWith('ws:') ? String(storage.currentRoot).slice(3) : '';
    const totalFiles = files.length;
    const uploadKey = `upload:${Date.now()}:${Math.random().toString(36).slice(2, 8)}`;
    let okCount = 0;
    let failCount = 0;
    for (let idx = 0; idx < totalFiles; idx++) {
      const f = files[idx];
      const fileLabel = f.name || 'файла';
      const prefix = totalFiles > 1 ? `загрузка (${idx + 1}/${totalFiles}) ${fileLabel}` : `загрузка ${fileLabel}`;
      let lastPct = -1;
      showNotice(`${prefix}…`, 10000, { key: uploadKey, silent: idx > 0 });
      try {
        await uploadFileChunked(f, {
          targetDir: dir,
          wsId,
          recordArtifact: true,
          onProgress: (pct) => {
            const p = Math.max(0, Math.min(100, Math.round(Number(pct) || 0)));
            if (p === lastPct) return;
            lastPct = p;
            showNotice(`${prefix}: ${p}%`, 10000, { key: uploadKey, silent: true });
          },
        });
        okCount++;
      } catch (err) {
        failCount++;
        showNotice(
          `ошибка загрузки ${fileLabel}: ${err.message}`,
          6000,
          totalFiles === 1 ? { key: uploadKey } : null
        );
      }
    }
    if (okCount > 0) {
      const doneMsg = totalFiles === 1
        ? `загружено: ${files[0].name || 'файл'}`
        : failCount > 0
          ? `загружено файлов: ${okCount} из ${totalFiles}`
          : `загружено файлов: ${okCount}`;
      showNotice(doneMsg, 4000, { key: uploadKey });
      await loadStorageDir(dir, '', null, storage);
    } else if (totalFiles > 1 && failCount > 0) {
      showNotice(`ошибка загрузки файлов: ${failCount}`, 6000, { key: uploadKey });
    }
    return;
  }

  // Chat attachment mode
  if (state.rightView !== 'chat') return;
  if (!state.activeKey) {
    showNotice('сначала выбери диалог');
    return;
  }
  if (isLegacyActive()) {
    showNotice('это архивный диалог — прикрепление недоступно');
    return;
  }
  if (isActiveNodeUnavailable()) {
    showNotice('нода диалога недоступна — доступен только просмотр');
    return;
  }
  const s = activeSession();
  const targetPane = state;
  const uploadSessionKey = state.activeKey;
  for (const f of files) {
    const localId = 'att_' + Math.random().toString(36).slice(2, 10);
    const name = f.name || `clipboard-${Date.now()}.${(f.type || 'image/png').split('/')[1] || 'png'}`;
    const kind = inferAttachmentKind(name, f.type || '');
    const previewUrl =
      (kind === 'image' || kind === 'video') && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function'
        ? URL.createObjectURL(f)
        : '';
    const abortController = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const entry = {
      id: localId,
      name,
      size: f.size,
      mime: f.type || '',
      kind,
      relPath: '',
      url: '',
      downloadUrl: '',
      previewUrl,
      thumbUrl: '',
      textSnippet: [],
      abortController,
      status: 'uploading',
      progress: 0,
      error: '',
    };
    targetPane.pendingAttachments.push(entry);
    (state.uploadingAttachmentsBySession[uploadSessionKey] ||= []).push(entry);
    draw();
    frame.scrollToEndX('scroll-composer-attachments');

    if (kind === 'video' && previewUrl) {
      generateVideoThumbnail(previewUrl).then((thumb) => {
        if (!thumb || !targetPane.pendingAttachments.includes(entry)) return;
        entry.thumbUrl = thumb;
        draw();
      });
    } else if (kind === 'file' && isTextPreviewable(name, f.type || '')) {
      extractTextSnippet(f).then((snippet) => {
        if (!snippet.length || !targetPane.pendingAttachments.includes(entry)) return;
        entry.textSnippet = snippet;
        draw();
      });
    }

    uploadFileChunked(f, {
      sessionKey: state.activeKey,
      sessionTitle: s?.title || '',
      recordArtifact: true,
      signal: abortController?.signal,
      onProgress: (pct) => {
        if (!targetPane.pendingAttachments.includes(entry)) return;
        entry.progress = pct;
        draw();
      },
    })
      .then((fin) => {
        entry.abortController = null;
        const upList = state.uploadingAttachmentsBySession[uploadSessionKey];
        if (Array.isArray(upList)) {
          const nextUp = upList.filter((x) => x !== entry);
          if (nextUp.length) state.uploadingAttachmentsBySession[uploadSessionKey] = nextUp;
          else delete state.uploadingAttachmentsBySession[uploadSessionKey];
        }
        if (entry._removed) {
          revokeAttachmentPreview(entry);
          return;
        }
        if (fin?.file) {
          entry.name = fin.file.name;
          entry.size = fin.file.size;
          entry.mime = fin.file.mime;
          entry.kind = fin.file.kind || inferAttachmentKind(fin.file.name, fin.file.mime);
          entry.relPath = fin.file.relPath;
          entry.token =
            fin.file.token ||
            (typeof fin.file.url === 'string' && fin.file.url.startsWith('/app/api/media/')
              ? fin.file.url.slice('/app/api/media/'.length).split('?')[0]
              : '');
          entry.url = fin.file.url;
          entry.downloadUrl = fin.file.downloadUrl;
          entry.status = 'ready';
          entry.progress = 100;
          if (!targetPane.pendingAttachments.includes(entry)) {
            revokeAttachmentPreview(entry);
          }
          const nextDraftAtts = normalizeDraftAttachments([
            ...getDraftAttachmentsForSession(uploadSessionKey),
            entry,
          ]);
          setSessionDraftAttachments(uploadSessionKey, nextDraftAtts, {
            syncServer: true,
            immediate: true,
            syncPanes: true,
          });
          entry.progress = 100;
          if (entry.kind === 'video' && !entry.thumbUrl && (entry.previewUrl || entry.url)) {
            generateVideoThumbnail(entry.previewUrl || entry.url).then((thumb) => {
              if (!thumb || !targetPane.pendingAttachments.includes(entry)) return;
              entry.thumbUrl = thumb;
              draw();
            });
          }
        }
        draw();
      })
      .catch((err) => {
        entry.abortController = null;
        if (err?.name === 'AbortError' || entry._removed) {
          const upList = state.uploadingAttachmentsBySession[uploadSessionKey];
          if (Array.isArray(upList)) {
            const nextUp = upList.filter((x) => x !== entry);
            if (nextUp.length) state.uploadingAttachmentsBySession[uploadSessionKey] = nextUp;
            else delete state.uploadingAttachmentsBySession[uploadSessionKey];
          }
          return;
        }
        entry.status = 'error';
        entry.error = err.message || 'ошибка';
        showNotice(`не удалось загрузить ${entry.name}: ${entry.error}`, 6000);
        draw();
      });
  }
}

async function loadArtifacts() {
  state.artifactsLoading = true;
  draw();
  try {
    const data = await api('/app/api/artifacts');
    state.artifacts = Array.isArray(data.items) ? data.items : [];
    if (data.usage) state.artifactsUsage = data.usage;
  } catch (err) {
    showNotice('ошибка загрузки галереи: ' + err.message);
  } finally {
    state.artifactsLoading = false;
    draw();
  }
}

function buildWsStorageRoots() {
  return (Array.isArray(state.workspaces) ? state.workspaces : [])
    .filter((ws) => ws && ws.id && ws.online)
    .map((ws) => ({
      id: 'ws:' + ws.id,
      wsId: ws.id,
      label: ws.name ? 'ср · ' + ws.name : ws.id,
      folderName: '',
    }));
}

function syncStorageWorkspaceRoots(storage) {
  if (!storage) return;
  const serverPc = Array.isArray(storage.serverPcRoots)
    ? storage.serverPcRoots
    : (Array.isArray(state.me?.activeDevices)
        ? state.me.activeDevices
            .filter((d) => d && d.id)
            .map((d) => ({
              id: `pc:${d.id}`,
              deviceId: d.id,
              bindingId: d.bindingId || '',
              label: d.label || d.shortId || 'пк',
              folderName: d.folderName || 'project',
            }))
        : []);
  const wsRoots = buildWsStorageRoots();
  storage.pcRoots = [...serverPc.filter((r) => r && !String(r.id || '').startsWith('ws:')), ...wsRoots];
}

function syncAllStorageWorkspaceRoots() {
  for (const p of panes.values()) {
    if (p?.storage) syncStorageWorkspaceRoots(p.storage);
  }
}

function normalizeWsStorageFiles(root, files) {
  if (!String(root || '').startsWith('ws:') || !Array.isArray(files)) return Array.isArray(files) ? files : [];
  const wsId = String(root).slice(3);
  return files.map((f) => {
    if (!f || typeof f !== 'object') return f;
    const rel = String(f.relPath || f.name || '').trim();
    const dl = `/app/api/storage/download?wsId=${encodeURIComponent(wsId)}&path=${encodeURIComponent(rel)}`;
    return {
      ...f,
      wsId,
      source: 'ws',
      url: f.url || dl,
      downloadUrl: f.downloadUrl || dl,
    };
  });
}

function enhanceStorageWsItems(content, storage) {
  if (!Array.isArray(content) || !storage) return;
  const curRoot = String(storage.currentRoot || 'cloud');
  if (curRoot.startsWith('ws:')) {
    const wsId = curRoot.slice(3);
    const wsObj = (state.workspaces || []).find((w) => w && w.id === wsId);
    const wsLabel = wsObj?.name ? `ср · ${wsObj.name}` : wsId;
    const pathItem = content.find((i) => i && i.id === 'st-exp-path');
    if (pathItem) {
      pathItem.text = `⌘ ${wsLabel}/${storage.currentRel === '.' ? '' : storage.currentRel}`;
    }
  }
  const scroll = content.find((i) => i && i.id === 'scroll-artifacts' && Array.isArray(i.items));
  if (!scroll) return;
  const innerW = Math.max(1, (scroll.width || 20) - 1);
  const extra = [];
  const byId = new Map(scroll.items.map((it) => [it.id, it]));
  for (const it of scroll.items) {
    if (!it?.id) continue;
    if (it.id.startsWith('st-tname-ws:')) {
      const nKey = it.id.slice('st-tname-'.length);
      const sepIdx = nKey.indexOf('::');
      if (sepIdx < 0) continue;
      const rootId = nKey.slice(0, sepIdx);
      const relPath = nKey.slice(sepIdx + 2);
      if (!relPath || relPath === '.') continue;
      const wsId = rootId.slice(3);
      const delId = `st-dir-${nKey}-del`;
      if (byId.has(delId)) continue;
      const delX = innerW - 3;
      if (delX <= it.x + 3) continue;
      it.width = Math.max(3, Math.min(it.width ?? (delX - it.x), delX - 1 - it.x));
      const label = String(it.text || relPath);
      extra.push({
        id: delId,
        type: 'button',
        x: delX,
        y: it.y,
        width: 3,
        text: '[×]',
        label: 'удалить ' + label,
        intent: 'danger',
        onActivate: () => {
          state.modal = { kind: 'confirm-delete-storage', relPath, label, isDir: true, wsId };
          draw();
        },
      });
    } else if (it.id.startsWith('st-tfile-ws:')) {
      const rest = it.id.slice('st-tfile-'.length);
      const lastDash = rest.lastIndexOf('-');
      if (lastDash < 0) continue;
      const nKey = rest.slice(0, lastDash);
      const fi = Number(rest.slice(lastDash + 1));
      const sepIdx = nKey.indexOf('::');
      if (sepIdx < 0) continue;
      const rootId = nKey.slice(0, sepIdx);
      const wsId = rootId.slice(3);
      const fileEntry = storage.treeFiles?.[nKey]?.[fi];
      if (!fileEntry?.relPath) continue;
      const baseId = `st-file-${nKey}-${fi}`;
      const delId = baseId + '-del';
      if (byId.has(delId)) continue;
      const delX = innerW - 3;
      const dlBtn = byId.get(baseId + '-download');
      const sizeTxt = byId.get(baseId + '-size');
      if (dlBtn) {
        if (dlBtn.x - 4 <= it.x + 3) continue;
        dlBtn.x -= 4;
        if (sizeTxt) {
          if (sizeTxt.x - 4 <= it.x + 6) {
            sizeTxt.width = 0;
            sizeTxt.text = '';
          } else {
            sizeTxt.x -= 4;
          }
        }
      }
      const rightLimit = sizeTxt && sizeTxt.text ? sizeTxt.x - 2 : (dlBtn ? dlBtn.x - 1 : delX - 1);
      if (rightLimit <= it.x + 3) continue;
      it.width = Math.max(3, Math.min(it.width ?? (rightLimit - it.x), rightLimit - it.x));
      extra.push({
        id: delId,
        type: 'button',
        x: delX,
        y: it.y,
        width: 3,
        text: '[×]',
        label: 'удалить ' + (fileEntry.name || fileEntry.relPath),
        intent: 'danger',
        onActivate: () => {
          state.modal = {
            kind: 'confirm-delete-storage',
            relPath: fileEntry.relPath,
            label: fileEntry.name || fileEntry.relPath,
            isDir: false,
            wsId,
          };
          draw();
        },
      });
    }
  }
  if (extra.length) scroll.items.push(...extra);
}

function storageNodeKey(root, relPath = '.') {
  const r = root || 'cloud';
  const rel = relPath || '.';
  return r === 'cloud' ? rel : `${r}::${rel}`;
}

async function loadStorageTreeChildren(relPath = '.', { force = false, root = 'cloud', storage = state.storage } = {}) {
  const r = root || 'cloud';
  const rel = relPath || '.';
  const nodeKey = storageNodeKey(r, rel);
  if (!force && Array.isArray(storage.treeChildren[nodeKey]) && Array.isArray(storage.treeFiles[nodeKey])) {
    return storage.treeChildren[nodeKey];
  }
  if (storage.treeLoading[nodeKey]) return storage.treeChildren[nodeKey] || [];
  delete storage.treeErrors[nodeKey];
  storage.treeLoading[nodeKey] = true;
  draw();
  try {
    const q = r === 'cloud'
      ? `path=${encodeURIComponent(rel)}`
      : r.startsWith('ws:')
        ? `wsId=${encodeURIComponent(r.slice(3))}&path=${encodeURIComponent(rel)}`
        : `root=${encodeURIComponent(r)}&path=${encodeURIComponent(rel)}`;
    const data = r.startsWith('pc:owner:') ? await ownerFiles.list(r, rel) : await api(`/app/api/storage/list?${q}`);
    if (data.truncated) showNotice('показаны первые 50000 записей');
    const resolvedRel = data.currentRel || rel;
    const resolvedKey = storageNodeKey(r, resolvedRel);
    const dirs = Array.isArray(data.dirs) ? data.dirs : [];
    const files = normalizeWsStorageFiles(r, data.files);
    storage.treeChildren[resolvedKey] = dirs;
    storage.treeFiles[resolvedKey] = files;
    if (r === 'cloud' && Array.isArray(data.pcRoots)) {
      storage.serverPcRoots = data.pcRoots;
      syncStorageWorkspaceRoots(storage);
    }
    if (data.usage) state.artifactsUsage = data.usage;
    return dirs;
  } catch (err) {
    storage.treeErrors[nodeKey] = err.message || 'ошибка чтения папки';
    return storage.treeChildren[nodeKey] || [];
  } finally {
    delete storage.treeLoading[nodeKey];
    draw();
  }
}

async function toggleStorageTreeNode(relPath = '.', root = 'cloud') {
  const storage = state.storage;
  const r = root || 'cloud';
  const rel = relPath || '.';
  const nodeKey = storageNodeKey(r, rel);
  const isOpen = Boolean(storage.expandedDirs[nodeKey]);
  if (isOpen) {
    storage.expandedDirs[nodeKey] = false;
    draw();
    return;
  }
  storage.expandedDirs[nodeKey] = true;
  draw();
  await loadStorageTreeChildren(rel, { force: false, root: r, storage });
}

async function loadStorageDir(relPath = '.', highlightRel = '', root = null, storage = state.storage) {
  const request = storage.request = (storage.request || 0) + 1;
  const r = root !== null && root !== undefined ? root : (storage.currentRoot || 'cloud');
  storage.currentRoot = r;
  storage.loading = true;
  storage.error = '';
  if (highlightRel !== undefined) storage.highlightRel = highlightRel;
  draw();
  try {
    const q = r === 'cloud'
      ? `path=${encodeURIComponent(relPath || '.')}`
      : r.startsWith('ws:')
        ? `wsId=${encodeURIComponent(r.slice(3))}&path=${encodeURIComponent(relPath || '.')}`
        : `root=${encodeURIComponent(r)}&path=${encodeURIComponent(relPath || '.')}`;
    const data = r.startsWith('pc:owner:') ? await ownerFiles.list(r, relPath || '.') : await api(`/app/api/storage/list?${q}`);
    if (data.truncated) showNotice('показаны первые 50000 записей');
    if (request !== storage.request) return;
    const cur = data.currentRel || '.';
    const curNodeKey = storageNodeKey(r, cur);
    storage.currentRel = cur;
    storage.parentRel = data.parentRel ?? null;
    storage.dirs = Array.isArray(data.dirs) ? data.dirs : [];
    storage.files = normalizeWsStorageFiles(r, data.files);
    delete storage.treeErrors[curNodeKey];
    storage.treeChildren[curNodeKey] = storage.dirs;
    storage.treeFiles[curNodeKey] = storage.files;
    if (r === 'cloud' && Array.isArray(data.pcRoots)) {
      storage.serverPcRoots = data.pcRoots;
      syncStorageWorkspaceRoots(storage);
    }
    const rootNodeKey = storageNodeKey(r, '.');
    storage.expandedDirs[rootNodeKey] = true;
    const ancestors = ['.'];
    if (cur !== '.') {
      const parts = cur.split('/').filter(Boolean);
      let acc = '';
      for (const p of parts) {
        acc = acc ? `${acc}/${p}` : p;
        storage.expandedDirs[storageNodeKey(r, acc)] = true;
        if (acc !== cur) ancestors.push(acc);
      }
    }
    if (data.usage) state.artifactsUsage = data.usage;
    for (const anc of ancestors) {
      const ancKey = storageNodeKey(r, anc);
      if (anc !== cur && (!Array.isArray(storage.treeChildren[ancKey]) || !Array.isArray(storage.treeFiles[ancKey]))) {
        loadStorageTreeChildren(anc, { root: r, storage }).catch(() => {});
      }
    }
  } catch (err) {
    if (request === storage.request) storage.error = err.message || 'ошибка чтения обзора сред';
  } finally {
    if (request === storage.request) storage.loading = false;
    draw();
  }
}

function consoleAppearanceMessage() {
  return {
    type: 'amadeus-console-theme',
    palette: {
      background: PALETTE.background,
      foreground: PALETTE.foreground,
      line: PALETTE.line,
      light: PALETTE.light,
      muted: PALETTE.muted,
      dim: PALETTE.dim,
      selectionBg: PALETTE.selectionBg,
    },
    scheme: PALETTE.scheme || 'dark',
    fontSize: state.fontSize,
    fontFamily: fontFamilyCss(activeFont()),
  };
}

function syncConsoleIframes() {
  const msg = consoleAppearanceMessage();
  for (const [paneId, win] of consoleFrames.entries()) {
    try {
      if (!win || win.closed) {
        consoleFrames.delete(paneId);
        continue;
      }
      win.postMessage(msg, window.location.origin);
    } catch {
      consoleFrames.delete(paneId);
    }
  }
}

async function loadConsoleDevices(pane = state) {
  const cs = pane.console;
  const epoch = ++cs.requestEpoch;
  cs.loading = true;
  if (!cs.devices.length) cs.notice = '';
  draw();
  try {
    const goApp = window.go?.main?.App;
    const localStatePromise = goApp?.GetFolderStatus ? goApp.GetFolderStatus().catch(() => null) : Promise.resolve(null);
    const [meRes, devRes, localState] = await Promise.all([
      fetch('/app/api/me', { credentials: 'same-origin' }),
      fetch('/app/api/console/devices', {
        method: 'POST',
        credentials: 'same-origin',
        headers: { 'Content-Type': 'application/json' },
        body: '{}',
      }),
      localStatePromise,
    ]);
    const me = meRes.ok ? await meRes.json() : null;
    const devData = await devRes.json().catch(() => ({}));
    if (!meRes.ok) throw new Error('не удалось загрузить устройства');
    if (!devRes.ok) throw new Error(devData.error || 'ошибка загрузки устройств');
    if (epoch !== cs.requestEpoch) return;
    cs.localDeviceId = localState?.deviceId || '';
    if (Array.isArray(me?.workspaces)) state.workspaces = me.workspaces;
    cs.devices = buildConsoleDevices(devData.devices, me?.pairedDevices || []);
    cs.notice = '';
  } catch (err) {
    if (epoch !== cs.requestEpoch) return;
    cs.notice = err?.message || 'ошибка загрузки устройств';
  } finally {
    if (epoch === cs.requestEpoch) {
      cs.loading = false;
      draw();
    }
  }
}

function isLocalConsoleDevice(pane, device) {
  const native = getNative();
  if (!native?.startLocalConsole || !window.runtime?.EventsOn) return false;
  const localId = pane?.console?.localDeviceId || state.pcMount?.deviceId || '';
  return Boolean(localId && device && device === localId);
}

function makeLocalConsoleId(paneId) {
  if (window.crypto?.randomUUID) return `${paneId}-${window.crypto.randomUUID()}`;
  return `${paneId}-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
}

async function wsConsoleRequest(action, body) {
  const res = await fetch('/app/api/console/' + action, {
    method: 'POST',
    credentials: 'same-origin',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || 'ошибка подключения консоли');
  return data;
}

function enqueueWsConsoleOp(pane, sess, action, payload) {
  if (!sess?.ws || !sess.remoteId) return;
  sess.wsWrites = (sess.wsWrites || Promise.resolve()).then(async () => {
    if (pane.console.session !== sess || !sess.remoteId) return;
    await wsConsoleRequest(action, { id: sess.remoteId, ...payload });
  }).catch((err) => {
    if (pane.console.session !== sess) return;
    const message = err?.message || 'ошибка консоли';
    const win = consoleFrames.get(pane.paneId);
    if (win && !win.closed) {
      try {
        win.postMessage({ type: 'amadeus-console-local-closed', sessionId: sess.localId, error: message }, window.location.origin);
      } catch {}
    }
    if (sess.remoteId) closeRemoteConsoleSession(sess.remoteId);
    localConsoleSessions.delete(sess.localId);
    consoleFrames.delete(pane.paneId);
    pane.console.session = null;
    pane.console.notice = message;
    draw();
  });
}

async function startWsConsoleSession(pane, sess, sessionId, cols, rows) {
  try {
    const openPayload = {
      device: sess.device,
      target: sess.target,
      ...(sess.project ? { project: sess.project } : {}),
    };
    const openRes = await wsConsoleRequest('open', openPayload);
    if (pane.console.session !== sess || sess.localId !== sessionId) {
      if (openRes?.id) closeRemoteConsoleSession(openRes.id);
      return;
    }
    sess.remoteId = openRes.id;
    remoteConsoleSessions.set(openRes.id, pane);
    let readStatus = 'pending';
    let announcedReady = false;
    while (pane.console.session === sess && sess.localId === sessionId && sess.remoteId === openRes.id) {
      const reply = await wsConsoleRequest('read', { id: openRes.id, status: readStatus });
      if (pane.console.session !== sess || sess.localId !== sessionId) return;
      const win = consoleFrames.get(pane.paneId);
      if (!announcedReady && (reply.status === 'ready' || reply.data)) {
        announcedReady = true;
        sess.status = 'ready';
        if (win && !win.closed) {
          try {
            win.postMessage({ type: 'amadeus-console-local-ready', sessionId }, window.location.origin);
          } catch {}
        }
        if (Number.isInteger(cols) && Number.isInteger(rows)) {
          enqueueWsConsoleOp(pane, sess, 'resize', { cols, rows });
        }
        draw();
      }
      readStatus = reply.status || readStatus;
      if (reply.data && win && !win.closed) {
        try {
          win.postMessage({ type: 'amadeus-console-local-data', sessionId, data: reply.data }, window.location.origin);
        } catch {}
      }
      if (reply.status === 'closed') {
        remoteConsoleSessions.delete(openRes.id);
        localConsoleSessions.delete(sessionId);
        if (win && !win.closed) {
          try {
            win.postMessage({ type: 'amadeus-console-local-closed', sessionId, error: reply.error || 'соединение закрыто' }, window.location.origin);
          } catch {}
        }
        consoleFrames.delete(pane.paneId);
        pane.console.session = null;
        pane.console.notice = reply.error || 'соединение закрыто';
        draw();
        return;
      }
    }
  } catch (err) {
    localConsoleSessions.delete(sessionId);
    if (sess.remoteId) closeRemoteConsoleSession(sess.remoteId);
    if (pane.console.session !== sess || sess.localId !== sessionId) return;
    const message = err?.message || String(err || 'не удалось запустить терминал');
    const win = consoleFrames.get(pane.paneId);
    if (win && !win.closed) {
      try {
        win.postMessage({ type: 'amadeus-console-local-closed', sessionId, error: message }, window.location.origin);
      } catch {}
    }
    consoleFrames.delete(pane.paneId);
    pane.console.session = null;
    pane.console.notice = message;
    draw();
  }
}

function connectConsole(pane, device, target, label, project = '') {
  const isWs = String(device || '').startsWith('ws:');
  if (!device) return;
  if (pane.console.session?.localId) {
    closeLocalConsoleSession(pane.console.session.localId);
  }
  if (pane.console.session?.remoteId) {
    closeRemoteConsoleSession(pane.console.session.remoteId);
  }
  pane.console.notice = '';
  pane.console.session = {
    device,
    target,
    label,
    status: 'pending',
    project: String(project || ''),
    local: !isWs && isLocalConsoleDevice(pane, device),
    ws: isWs,
    wsWrites: Promise.resolve(),
    localId: '',
    remoteId: '',
  };
  draw();
}

function disconnectConsole(pane) {
  const sess = pane.console.session;
  const remoteId = sess?.remoteId || '';
  if (sess?.localId) {
    closeLocalConsoleSession(sess.localId);
  }
  if (remoteId) {
    closeRemoteConsoleSession(remoteId);
  }
  const win = consoleFrames.get(pane.paneId);
  if (win) {
    try {
      win.postMessage(
        { type: 'amadeus-console-disconnect', alreadyClosed: Boolean(remoteId) },
        window.location.origin,
      );
    } catch {}
    consoleFrames.delete(pane.paneId);
  }
  pane.console.session = null;
  pane.console.notice = 'соединение закрыто';
  draw();
}

function sendComposerToConsole(pane = state) {
  if (pane.console.session?.status !== 'ready') return;
  const raw = pane.console.inputText;
  if (!raw.trim()) return;
  const win = consoleFrames.get(pane.paneId);
  if (!win || win.closed) {
    showNotice('терминал не подключён');
    return;
  }
  const payload = raw.replace(/\r?\n/g, '\r') + '\r';
  try {
    win.postMessage({ type: 'amadeus-console-input', text: payload }, window.location.origin);
  } catch {
    showNotice('не удалось отправить команду в консоль');
    return;
  }
  pane.console.inputText = '';
  pane.console.inputClearFlag = true;
  playSfx('send');
  draw();
  setTimeout(() => frame.focus('composer'), 0);
}

async function sendConsoleInputToSelfChat(pane = state) {
  const selfKey = selfChatKey();
  if (!selfKey) return;
  const text = pane.console.inputText.trim();
  if (!text) return;
  pane.console.inputText = '';
  pane.console.inputClearFlag = true;
  playSfx('send');
  draw();
  try {
    await api('/app/api/sessions/send', {
      method: 'POST',
      body: JSON.stringify({
        sessionKey: selfKey,
        sessionTitle: 'самочат',
        message: text,
        attachments: [],
        clearDraft: false,
      }),
    });
    showNotice('отправлено в самочат');
    setTimeout(() => frame.focus('composer'), 0);
  } catch (err) {
    if (!pane.console.inputText) {
      pane.console.inputText = text;
      pane.console.inputClearFlag = true;
    }
    draw();
    showNotice('ошибка отправки в самочат: ' + err.message);
  }
}

async function enableLocalConsole(pane) {
  const goApp = window.go?.main?.App;
  if (!goApp?.EnableConsole) return;
  try {
    await goApp.EnableConsole();
    pane.console.notice = 'подтверди привязку пк, затем обнови список';
  } catch {
    pane.console.notice = 'не удалось подключить пк';
  }
  draw();
}

window.addEventListener('message', (event) => {
  if (event.origin !== window.location.origin) return;
  const msg = event.data;
  if (!msg || typeof msg !== 'object') return;
  const consoleMsgTypes = [
    'amadeus-console-ready',
    'amadeus-console-state',
    'amadeus-console-remote-id',
    'amadeus-console-local-open',
    'amadeus-console-local-write',
    'amadeus-console-local-resize',
    'amadeus-console-local-close',
  ];
  if (!consoleMsgTypes.includes(msg.type)) return;
  const pane = panes.get(msg.paneId) || panes.get(Number(msg.paneId));
  if (!pane) {
    if (msg.type === 'amadeus-console-local-close' && msg.sessionId) {
      closeLocalConsoleSession(msg.sessionId);
    } else if (msg.type === 'amadeus-console-remote-id' && msg.sessionId) {
      closeRemoteConsoleSession(msg.sessionId);
    }
    return;
  }
  if (msg.type === 'amadeus-console-ready') {
    if (event.source) consoleFrames.set(pane.paneId, event.source);
    try {
      event.source?.postMessage(consoleAppearanceMessage(), window.location.origin);
      const sess = pane.console.session;
      if (sess) {
        if (sess.local || sess.ws) {
          if (sess.localId) closeLocalConsoleSession(sess.localId);
          const sessionId = makeLocalConsoleId(pane.paneId);
          sess.localId = sessionId;
          localConsoleSessions.set(sessionId, pane);
          event.source?.postMessage(
            { type: 'amadeus-console-connect', mode: 'local', sessionId },
            window.location.origin,
          );
        } else {
          event.source?.postMessage(
            { type: 'amadeus-console-connect', mode: 'remote', device: sess.device, target: sess.target, label: sess.label },
            window.location.origin,
          );
        }
      }
    } catch {}
    return;
  }
  if (msg.type === 'amadeus-console-local-open') {
    const sess = pane.console.session;
    if (sess?.ws && msg.sessionId && sess.localId === msg.sessionId) {
      const cols = Number.isInteger(msg.cols) ? msg.cols : 80;
      const rows = Number.isInteger(msg.rows) ? msg.rows : 24;
      void startWsConsoleSession(pane, sess, msg.sessionId, cols, rows);
      return;
    }
    if (!sess || !sess.local || !msg.sessionId || sess.localId !== msg.sessionId) return;
    const native = getNative();
    if (!native?.startLocalConsole) return;
    const cols = Number.isInteger(msg.cols) ? msg.cols : 80;
    const rows = Number.isInteger(msg.rows) ? msg.rows : 24;
    native.startLocalConsole(msg.sessionId, sess.target, cols, rows).then(() => {
      if (pane.console.session?.localId !== msg.sessionId) {
        closeLocalConsoleSession(msg.sessionId);
        return;
      }
      pane.console.session.status = 'ready';
      const win = consoleFrames.get(pane.paneId);
      if (win && !win.closed) {
        try {
          win.postMessage({ type: 'amadeus-console-local-ready', sessionId: msg.sessionId }, window.location.origin);
        } catch {}
      }
      draw();
    }).catch((err) => {
      localConsoleSessions.delete(msg.sessionId);
      if (pane.console.session?.localId !== msg.sessionId) return;
      const message = err?.message || String(err || 'не удалось запустить терминал');
      const win = consoleFrames.get(pane.paneId);
      if (win && !win.closed) {
        try {
          win.postMessage({ type: 'amadeus-console-local-closed', sessionId: msg.sessionId, error: message }, window.location.origin);
        } catch {}
      }
      consoleFrames.delete(pane.paneId);
      pane.console.session = null;
      pane.console.notice = message;
      draw();
    });
    return;
  }
  if (msg.type === 'amadeus-console-local-write') {
    if (!msg.sessionId || typeof msg.data !== 'string') return;
    if (pane.console.session?.localId !== msg.sessionId) return;
    if (pane.console.session?.ws) {
      enqueueWsConsoleOp(pane, pane.console.session, 'write', { data: msg.data });
      return;
    }
    getNative()?.writeLocalConsole?.(msg.sessionId, msg.data)?.catch?.(() => {});
    return;
  }
  if (msg.type === 'amadeus-console-local-resize') {
    if (!msg.sessionId) return;
    if (pane.console.session?.localId !== msg.sessionId) return;
    const cols = Number(msg.cols);
    const rows = Number(msg.rows);
    if (Number.isInteger(cols) && Number.isInteger(rows)) {
      if (pane.console.session?.ws) {
        enqueueWsConsoleOp(pane, pane.console.session, 'resize', { cols, rows });
        return;
      }
      getNative()?.resizeLocalConsole?.(msg.sessionId, cols, rows)?.catch?.(() => {});
    }
    return;
  }
  if (msg.type === 'amadeus-console-local-close') {
    if (pane.console.session?.ws && pane.console.session.localId === msg.sessionId) {
      localConsoleSessions.delete(msg.sessionId);
      if (pane.console.session.remoteId) closeRemoteConsoleSession(pane.console.session.remoteId);
      return;
    }
    if (msg.sessionId) closeLocalConsoleSession(msg.sessionId);
    return;
  }
  if (msg.type === 'amadeus-console-remote-id') {
    if (!msg.sessionId) return;
    const sess = pane.console.session;
    if (!sess || sess.local) {
      closeRemoteConsoleSession(msg.sessionId);
      return;
    }
    if (sess.remoteId && sess.remoteId !== msg.sessionId) {
      closeRemoteConsoleSession(sess.remoteId);
    }
    sess.remoteId = msg.sessionId;
    remoteConsoleSessions.set(msg.sessionId, pane);
    return;
  }
  if (msg.type === 'amadeus-console-state') {
    if (!pane.console.session) return;
    if (msg.status === 'ready') {
      pane.console.session.status = 'ready';
      draw();
    } else if (msg.status === 'closed') {
      if (pane.console.session.remoteId) {
        remoteConsoleSessions.delete(pane.console.session.remoteId);
      }
      consoleFrames.delete(pane.paneId);
      pane.console.session = null;
      pane.console.notice = msg.error || 'соединение закрыто';
      draw();
    }
  }
});

function openConsoleView() {
  if (!state.me?.consoleEnabled && !(state.workspaces && state.workspaces.length)) return;
  rememberBeforeLeavingChat(state);
  state.narrowSidebarOpen = false;
  state.navigation.visit('console');
  state.rightView = 'console';
  savePaneLayout();
  draw();
  if (!state.console.session) {
    loadConsoleDevices(state);
  }
}

const webPane = createWebPane({ api, draw, copyTextToClipboard, showNotice, getOwner: () => state.me?.owner });
const snapshotsPane = createSnapshotsPane({
  api,
  draw,
  copyTextToClipboard,
  showNotice,
  getOwner: () => state.me?.owner,
  selectSession,
  getSessions: () => state.sessions || [],
  refreshSessions,
});

async function openSnapshotsView() {
  rememberBeforeLeavingChat(state);
  state.narrowSidebarOpen = false;
  state.navigation.visit('snapshots');
  state.rightView = 'snapshots';
  savePaneLayout();
  await snapshotsPane.refresh();
}

function updateSessionSnapshotCount(sessionKey, count) {
  const s = (state.sessions || []).find((x) => x.key === sessionKey);
  if (s) s.snapshotCount = Math.max(0, Number(count || 0));
}

async function openChatSnapshotsModal(session) {
  const s = session || activeSession();
  if (!s || s.legacy || isLegacySessionKey(s.key)) return;
  const modal = {
    kind: 'chat-snapshots',
    sessionKey: s.key,
    title: s.title || 'диалог',
    loading: true,
    creating: false,
    updatingId: '',
    busy: false,
    items: [],
    confirmId: '',
    error: '',
  };
  state.modal = modal;
  draw();
  try {
    const res = await api(`/app/api/snapshots?sessionKey=${encodeURIComponent(s.key)}`);
    if (state.modal !== modal) return;
    modal.items = Array.isArray(res?.snapshots) ? res.snapshots : [];
    modal.loading = false;
    updateSessionSnapshotCount(s.key, modal.items.length);
    draw();
  } catch (err) {
    if (state.modal !== modal) return;
    modal.loading = false;
    modal.error = err?.message || 'не удалось загрузить снапшоты';
    draw();
  }
}

async function createChatSnapshot(sessionKey) {
  if (!sessionKey) return;
  const modal = state.modal?.kind === 'chat-snapshots' && state.modal.sessionKey === sessionKey ? state.modal : null;
  if (modal) {
    modal.creating = true;
    modal.busy = true;
    modal.error = '';
    modal.confirmId = '';
    draw();
  }
  try {
    const res = await api('/app/api/snapshots', {
      method: 'POST',
      body: JSON.stringify({ sessionKey }),
    });
    const created = res?.snapshot;
    if (created) {
      if (modal && state.modal === modal) {
        modal.items = [created, ...(modal.items || [])];
        updateSessionSnapshotCount(sessionKey, modal.items.length);
      } else {
        const s = (state.sessions || []).find((x) => x.key === sessionKey);
        if (s) s.snapshotCount = Number(s.snapshotCount || 0) + 1;
      }
      const copied = await copyTextToClipboard(created.url);
      showNotice(copied ? 'снапшот создан · ссылка скопирована' : 'снапшот создан');
      if (state.rightView === 'snapshots') snapshotsPane.refresh().catch(() => {});
    }
  } catch (err) {
    const msg = err?.message || 'не удалось создать снапшот';
    if (modal && state.modal === modal) modal.error = msg;
    showNotice(msg);
  } finally {
    if (modal && state.modal === modal) {
      modal.creating = false;
      modal.busy = false;
      draw();
    }
  }
}

async function updateChatSnapshot(id, sessionKey = '') {
  if (!id) return;
  const modal = state.modal?.kind === 'chat-snapshots' ? state.modal : null;
  if (modal) {
    modal.busy = true;
    modal.updatingId = id;
    modal.confirmId = '';
    modal.error = '';
    draw();
  }
  try {
    const res = await api('/app/api/snapshots/update', {
      method: 'POST',
      body: JSON.stringify({ id }),
    });
    const updated = res?.snapshot;
    if (updated && modal && state.modal === modal) {
      modal.items = [updated, ...(modal.items || []).filter((x) => x.id !== id)];
      updateSessionSnapshotCount(sessionKey || modal.sessionKey, modal.items.length);
    }
    showNotice('снапшот обновлён');
    if (state.rightView === 'snapshots') snapshotsPane.refresh().catch(() => {});
  } catch (err) {
    const msg = err?.message || 'не удалось обновить снапшот';
    if (modal && state.modal === modal) modal.error = msg;
    showNotice(msg);
  } finally {
    if (modal && state.modal === modal) {
      modal.busy = false;
      modal.updatingId = '';
      draw();
    }
  }
}

async function revokeChatSnapshot(id, sessionKey = '') {
  if (!id) return;
  const modal = state.modal?.kind === 'chat-snapshots' ? state.modal : null;
  if (modal) {
    modal.busy = true;
    modal.confirmId = '';
    modal.error = '';
    draw();
  }
  try {
    await api('/app/api/snapshots/revoke', {
      method: 'POST',
      body: JSON.stringify({ id }),
    });
    if (modal && state.modal === modal) {
      modal.items = (modal.items || []).filter((x) => x.id !== id);
      updateSessionSnapshotCount(sessionKey || modal.sessionKey, modal.items.length);
    } else if (sessionKey) {
      const s = (state.sessions || []).find((x) => x.key === sessionKey);
      if (s) s.snapshotCount = Math.max(0, Number(s.snapshotCount || 0) - 1);
    }
    showNotice('снапшот отозван');
    if (state.rightView === 'snapshots') snapshotsPane.refresh().catch(() => {});
  } catch (err) {
    const msg = err?.message || 'не удалось отозвать снапшот';
    if (modal && state.modal === modal) modal.error = msg;
    showNotice(msg);
  } finally {
    if (modal && state.modal === modal) {
      modal.busy = false;
      draw();
    }
  }
}

async function openWebArtifacts() {
  rememberBeforeLeavingChat(state);
  state.narrowSidebarOpen = false;
  state.navigation.visit('web-artifacts');
  state.rightView = 'web-artifacts';
  savePaneLayout();
  await webPane.refresh();
}

async function openArtifactsView(tab = null) {
  if (tab === 'storage') {
    await openStorageView();
    return;
  }
  rememberBeforeLeavingChat(state);
  state.narrowSidebarOpen = false;
  state.navigation.visit('artifacts');
  state.rightView = 'artifacts';
  if (tab === 'media' || tab === 'files') {
    state.artifactsTab = tab;
  } else if (state.artifactsTab !== 'files') {
    state.artifactsTab = 'media';
  }
  savePaneLayout();
  draw();
  await loadArtifacts();
}

async function openStorageView(relPath = null, highlightRel = '', root = null) {
  rememberBeforeLeavingChat(state);
  state.narrowSidebarOpen = false;
  state.navigation.visit('storage');
  state.rightView = 'storage';
  const r = root !== null && root !== undefined ? root : (relPath !== null && relPath !== undefined ? 'cloud' : (state.storage.currentRoot || 'cloud'));
  const dir = relPath !== null && relPath !== undefined ? relPath : (state.storage.currentRel || '.');
  state.storage.currentRoot = r;
  state.storage.currentRel = dir;
  savePaneLayout();
  draw();
  await loadStorageDir(dir, highlightRel, r);
}

const pluginRuntime = createPluginRuntime({
  uploadFileChunked,
  requestPluginInstall: (spec) => requestPluginInstall(sharedState, draw, spec),
  getClientEnv: () => ({ platform: state.platform, desktopVersion: state.desktopVersion }),
  getOwner: () => state.me?.owner,
  getClientId: () => state.clientId,
  api,
  draw: () => draw(),
  showNotice: (msg, msOrOpts, opts) => showNotice(msg, msOrOpts, opts),
  openPluginSettingsTab: (pluginId) => openSettingsModal(`plugin:${pluginId}`),
  openPluginSettings: (pluginId) => openPluginSettings(getUiCtx(), pluginId),
  closePluginSettingsTab: (pluginId) => {
    if (state.modal?.kind === 'footer-settings' && (!pluginId || state.modal.tab === `plugin:${pluginId}`)) {
      try { state.modal._activePluginSpec?.onClose?.(); } catch {}
      state.modal._activePluginSpec = null;
      state.modal = null;
      draw();
    }
  },
  onPluginDeactivated: (pluginId) => {
    for (const pane of panes.values()) {
      const rv = String(pane.rightView || '');
      if (rv === pluginId || rv === 'plugin:' + pluginId || rv.startsWith('plugin:' + pluginId + ':')) {
        pane.rightView = 'chat';
      }
    }
    savePaneLayout();
  },
  getHostContext: () => ({
    state,
    sharedState,
    panes,
    layout,
    editingLayout,
    frame,
    surface: typeof document !== 'undefined' ? document.getElementById('surface') : null,
    PALETTE,
    THEMES,
    ui: { FrameMono, textWidth, fitText, wrapWords, withButtonSurface },
    paneView: (p = state) => paneView(p),
    openInNewPane: (openFn) => openInNewPane(openFn),
    activatePane: (id) => activatePane(id),
    closePane: (id) => closePane(id),
    createPane: (id) => createPane(id),
    savePaneLayout: (opts) => savePaneLayout(opts),
    draw: () => draw(),
    requestDraw: (scope = 'content') => requestDraw(scope),
    showNotice: (msg, msOrOpts, opts) => showNotice(msg, msOrOpts, opts),
    api,
  }),
});

const mcpAdminBridge = createMcpAdminBridge({ api, getNative, getOwner: () => state.me?.owner, getClientId: () => state.clientId, getPcMount: () => state.pcMount, getPlatform: () => state.platform, onLocalMcpsChanged: (servers) => { sharedState.localMcps = Array.isArray(servers) ? servers : []; refreshMe(true); draw(); } });
window.addEventListener('pagehide', event => {
  if (!event.persisted) { pluginRuntime.stopAll(); mcpAdminBridge.stop(true); }
});

async function openPluginsView() {
  rememberBeforeLeavingChat(state);
  state.pluginAction = null;
  state.narrowSidebarOpen = false;
  state.navigation.visit('plugins');
  state.rightView = 'plugins';
  savePaneLayout();
  draw();
  await pluginRuntime.refreshCatalog({ silent: pluginRuntime.state.catalog.length > 0 });
}

function cleanupUnusedBlobUrl(url) {
  if (!url || !String(url).startsWith('blob:')) return;
  if (sharedState.modal?.ownedBlobUrl === url) return;
  for (const p of panes.values()) {
    if (p?.viewer?.ownedBlobUrl === url) return;
  }
  try { URL.revokeObjectURL(url); } catch {}
}

function setViewerTarget(viewer, file, { artifact = null, ownedBlobUrl = '', initialZoom = null } = {}) {
  const prevBlob = viewer.ownedBlobUrl || '';
  viewer.file = file || null;
  viewer.artifact = artifact || null;
  viewer.zoom = initialZoom ? createViewerZoomState(initialZoom) : createViewerZoomState();
  viewer.ownedBlobUrl = ownedBlobUrl || '';
  if (prevBlob && prevBlob !== viewer.ownedBlobUrl) {
    cleanupUnusedBlobUrl(prevBlob);
  }
}

function findLastViewerPane() {
  const targetId = selectViewerPaneId({
    panes,
    lastViewerPaneId,
    activePaneId: state?.paneId ?? null,
    visibleIds: layout.visibleCells,
  });
  return targetId != null ? panes.get(targetId) || null : null;
}

function isViewerHoldingDoc(doc) {
  if (!doc) return false;
  if (sharedState.modal?.file === doc) return true;
  for (const p of panes.values()) {
    if (p?.viewer?.file === doc) return true;
  }
  return false;
}

function replaceViewerDocWithFile(doc, nextFile, { artifact = null, ownedBlobUrl = '' } = {}) {
  let replaced = false;
  if (sharedState.modal?.file === doc) {
    const prevBlob = sharedState.modal.ownedBlobUrl || '';
    sharedState.modal.file = nextFile;
    sharedState.modal.artifact = artifact;
    sharedState.modal.viewer = createViewerZoomState();
    sharedState.modal.ownedBlobUrl = ownedBlobUrl || '';
    if (prevBlob && prevBlob !== sharedState.modal.ownedBlobUrl) cleanupUnusedBlobUrl(prevBlob);
    replaced = true;
  }
  for (const p of panes.values()) {
    if (p?.viewer?.file === doc) {
      setViewerTarget(p.viewer, nextFile, { artifact, ownedBlobUrl });
      replaced = true;
    }
  }
  if (replaced) {
    savePaneLayout();
    draw();
  }
  return replaced;
}

function loadViewerTextFromUrl(doc) {
  if (!doc || !isTextViewerFile(doc) || !doc.url || doc._fetchStarted) return;
  doc._fetchStarted = true;
  doc.loading = true;
  doc.error = '';
  const targetUrl = doc.url;
  let fetchUrl = targetUrl;
  let expectArtifactJson = false;
  try {
    const parsed = new URL(targetUrl, window.location?.origin || 'http://localhost');
    const qWsId = parsed.searchParams.get('wsId') || doc.wsId || '';
    const qPath = parsed.searchParams.get('path') || doc.relPath || '';
    if (qWsId && qPath && parsed.pathname.endsWith('/app/api/storage/download')) {
      fetchUrl = `/app/api/artifact-text?wsId=${encodeURIComponent(qWsId)}&path=${encodeURIComponent(qPath)}`;
      expectArtifactJson = true;
    }
  } catch {}
  fetch(fetchUrl, { credentials: 'include' })
    .then(async (res) => {
      if (!res.ok) {
        const j = await res.json().catch(() => null);
        throw new Error(j?.error || `HTTP ${res.status}`);
      }
      let raw;
      if (expectArtifactJson && (res.headers.get('content-type') || '').includes('application/json')) {
        const j = await res.json().catch(() => null);
        raw = typeof j?.content === 'string' ? j.content : '';
      } else {
        raw = await res.text();
      }
      if (doc.url !== targetUrl) return;
      doc.content = raw.length > 256 * 1024 ? raw.slice(0, 256 * 1024) + '\n\n… (файл обрезан для предпросмотра)' : raw;
      doc.loading = false;
      doc.error = '';
      if (isViewerHoldingDoc(doc)) draw();
    })
    .catch((err) => {
      if (doc.url !== targetUrl) return;
      doc.loading = false;
      doc.error = String(err?.message || err || 'не удалось загрузить файл');
      if (isViewerHoldingDoc(doc)) draw();
    });
}

function openViewerView(file = undefined, opts = {}) {
  rememberBeforeLeavingChat(state);
  state.narrowSidebarOpen = false;
  state.navigation.visit('viewer');
  state.rightView = 'viewer';
  if (!state.viewer) state.viewer = createViewerState();
  if (file !== undefined) {
    setViewerTarget(state.viewer, file, opts);
    if (isTextViewerFile(file) && file.url && file.loading && !file._fetchStarted) {
      loadViewerTextFromUrl(file);
    }
  }
  lastViewerPaneId = state.paneId;
  savePaneLayout();
  draw();
}

function openViewerFullscreen(targetPane = state) {
  const viewer = targetPane?.viewer;
  const f = viewer?.file;
  if (!f || (!isTextViewerFile(f) && !f.url)) return false;
  const isText = isTextViewerFile(f);
  if (!isText) {
    const view = paneView(targetPane);
    view?.getNode('vp-video')?.mediaEl?.pause();
    view?.getNode('vp-audio')?.el?.pause();
  }
  state.modal = {
    kind: 'media-preview',
    file: f,
    artifact: viewer.artifact || null,
    ownedBlobUrl: viewer.ownedBlobUrl || '',
    fullscreen: true,
    fromPaneId: targetPane.paneId,
    viewer: isText ? null : createViewerZoomState(viewer.zoom),
    _viewerHandled: true,
  };
  draw();
  return true;
}

function closeMediaModal(modal) {
  if (sharedState.modal === modal) {
    if (modal?.fromPaneId != null && modal.viewer) {
      const originPane = panes.get(modal.fromPaneId);
      if (originPane?.viewer && originPane.viewer.file === modal.file) {
        originPane.viewer.zoom = createViewerZoomState(modal.viewer);
      }
    }
    state.modal = null;
    draw();
  }
}

function openAttachmentInViewer(att, mediaSrc = '') {
  if (!att) return false;
  const candidate = {
    source: att.source || 'cloud',
    ...att,
    url: mediaSrc || att.url || att.previewUrl || '',
    downloadUrl: att.downloadUrl || att.url || mediaSrc || '',
  };
  const mediaFile = resolveArtifactMediaFile(candidate);
  if (mediaFile) {
    openMediaViewer(mediaFile, { artifact: candidate.id ? candidate : null });
    return true;
  }
  const textFile = resolveArtifactTextFile(candidate);
  if (textFile) {
    openMediaViewer(textFile, { artifact: candidate.id ? candidate : null });
    return true;
  }
  if (candidate.url) {
    state.modal = { kind: 'artifact-detail', artifact: candidate };
    draw();
    return true;
  }
  return false;
}

async function openCloudFileByPath(cleanFilePath, label = '') {
  const ownerId = state.me?.owner || '';
  const norm = String(cleanFilePath || '').replace(/\\/g, '/');
  let rel = '';
  if (/^\/(?:repo|files)\//.test(norm)) {
    rel = norm.replace(/^\/(?:repo|files)\/+/, '');
  } else if (ownerId) {
    for (const mk of [`/users/${ownerId}/`, `/user-repos/${ownerId}/`]) {
      const idx = norm.indexOf(mk);
      if (idx >= 0) {
        rel = norm.slice(idx + mk.length).replace(/^\/+/, '');
        break;
      }
    }
  }
  rel = rel.replace(/\/+$/, '');
  if (!rel) return;
  const parts = rel.split('/');
  const baseName = parts[parts.length - 1] || '';
  const dirRel = parts.length > 1 ? parts.slice(0, -1).join('/') : '.';
  try {
    const q = `root=cloud&path=${encodeURIComponent(dirRel)}`;
    const data = await api(`/app/api/storage/list?${q}`);
    const files = Array.isArray(data?.files) ? data.files : [];
    const hit =
      files.find((f) => f && f.relPath === rel) ||
      files.find((f) => f && String(f.name || '').toLowerCase() === baseName.toLowerCase());
    if (hit) {
      const art = {
        id: hit.token || hit.relPath,
        source: 'cloud',
        inStorage: true,
        name: hit.name || label || baseName,
        kind: hit.kind,
        mime: hit.mime,
        size: hit.size,
        relPath: hit.relPath,
        dirRel: hit.dirRel || dirRel,
        url: hit.url,
        downloadUrl: hit.downloadUrl,
        createdAt: hit.mtime,
      };
      if (openAttachmentInViewer(art)) return;
    }
    const dirs = Array.isArray(data?.dirs) ? data.dirs : [];
    if (dirs.some((d) => d && d.relPath === rel)) {
      openStorageView(rel, '', 'cloud');
      return;
    }
    showNotice(`файл «${label || baseName || rel}» не найден в хранилище`);
  } catch (err) {
    showNotice('не удалось открыть файл: ' + (err?.message || err));
  }
}

let activeMessageQuote = null;
let quoteSelectionRaf = 0;

function isComposerActiveForQuote() {
  return (
    state.screen === 'main' &&
    state.rightView === 'chat' &&
    Boolean(state.activeKey) &&
    !isLegacyActive() &&
    !state.modal &&
    !editingLayout &&
    !visiblePairing() &&
    state.voiceRec?.status === 'idle'
  );
}

function resolveCurrentMessageQuote() {
  if (!isComposerActiveForQuote()) return null;
  const candidatePanes = [state];
  for (const id of layout.ids) {
    const p = panes.get(id);
    if (p && p !== state) candidatePanes.push(p);
  }
  for (const p of candidatePanes) {
    if (!p || p.rightView !== 'chat' || !p.activeKey) continue;
    const msgView = paneView(p)?.getNode('scroll-messages')?.view;
    const info = msgView?.getSelectionInfo?.();
    if (!info || !info.text) continue;
    let msgNum = Number(info.msgNum || 0);
    if (msgNum < 1 && Array.isArray(p.messageRowMap)) {
      const hit =
        (info.entryId ? p.messageRowMap.find((r) => r.entryId && r.entryId === info.entryId) : null) ||
        (info.msgIdx >= 0 ? p.messageRowMap.find((r) => r.idx === info.msgIdx) : null);
      if (hit?.num > 0) msgNum = hit.num;
    }
    if (msgNum < 1) continue;
    const sess = isSelfChatActive(p)
      ? { key: p.activeKey }
      : state.sessions.find((s) => s.key === p.activeKey) || { key: p.activeKey };
    const chatRef = getSessionRefUri(sess);
    if (!chatRef) continue;
    return {
      paneId: p.paneId,
      chatRef,
      msgNum,
      entryId: info.entryId || '',
      text: info.text,
      view: msgView,
    };
  }
  return null;
}

function syncMessageQuoteSelection() {
  const prev = activeMessageQuote;
  const next = resolveCurrentMessageQuote();
  activeMessageQuote = next;
  if (
    Boolean(prev) !== Boolean(next) ||
    (prev && next && (prev.text !== next.text || prev.msgNum !== next.msgNum || prev.chatRef !== next.chatRef || prev.paneId !== next.paneId))
  ) {
    draw();
  }
}

function scheduleSyncMessageQuoteSelection() {
  if (quoteSelectionRaf) return;
  quoteSelectionRaf = requestAnimationFrame(() => {
    quoteSelectionRaf = 0;
    syncMessageQuoteSelection();
  });
}

if (typeof document !== 'undefined') {
  document.addEventListener('selectionchange', scheduleSyncMessageQuoteSelection);
}
if (typeof window !== 'undefined') {
  window.addEventListener('pointerup', syncMessageQuoteSelection, { passive: true });
}

function insertSnippetIntoComposer(snippet) {
  const ref = String(snippet || '');
  if (!ref) return false;
  const el = frame.getNode('composer')?.el;
  if (el && !el.disabled && !el.readOnly) {
    const prevVal = el.value;
    if (insertTextAtSelection(el, ref)) {
      if (state.composerText !== el.value) {
        state.composerText = el.value;
        if (state.activeKey && !isLegacyActive()) {
          scheduleDraftSave(state.activeKey, el.value, 350);
        }
        if (el.value !== prevVal) draw();
      }
      return true;
    }
  }
  const cur = String(state.composerText || '');
  const sel = Array.isArray(state.selection) ? state.selection : null;
  const start = sel && Number.isFinite(sel[0]) ? Math.max(0, Math.min(sel[0], cur.length)) : cur.length;
  const end = sel && Number.isFinite(sel[1]) ? Math.max(start, Math.min(sel[1], cur.length)) : start;
  const next = cur.slice(0, start) + ref + cur.slice(end);
  const caret = start + ref.length;
  state.composerText = next;
  state.composerClearFlag = true;
  state.selection = [caret, caret, 'forward', sel?.[3] || 0];
  if (state.activeKey && !isLegacyActive()) {
    scheduleDraftSave(state.activeKey, next, 350);
  }
  draw();
  setTimeout(() => {
    const nodeEl = frame.getNode('composer')?.el;
    if (nodeEl) {
      nodeEl.focus({ preventScroll: true });
      nodeEl.setSelectionRange?.(caret, caret);
    }
  }, 0);
  return true;
}

function applyMessageQuoteToComposer(quote = null) {
  const q = quote || resolveCurrentMessageQuote() || activeMessageQuote;
  if (!q || !isComposerActiveForQuote()) return false;
  const ref = buildMessageQuoteRef({ chatRef: q.chatRef, msgNum: q.msgNum, text: q.text });
  if (!ref) return false;
  activeMessageQuote = null;
  q.view?.clearSelection?.();
  try {
    window.getSelection()?.removeAllRanges();
  } catch {}
  insertSnippetIntoComposer(ref);
  draw();
  return true;
}

function insertQuoteForAttachment(att) {
  const ref = buildAttachmentQuoteRef(att, { workspace: activeSession()?.workspace || null });
  if (!ref) return;
  insertSnippetIntoComposer(ref);
}

function openMediaViewer(file, opts = {}) {
  const isText = isTextViewerFile(file);
  if (!file || (!isText && !file.url)) return false;
  if (isText && file.url && file.loading && !file._fetchStarted) {
    loadViewerTextFromUrl(file);
  }
  const targetPane = findLastViewerPane();
  if (targetPane) {
    const prevModal = sharedState.modal;
    if (prevModal?.kind === 'media-preview' || prevModal?.kind === 'artifact-detail' || prevModal?.kind === 'artifact-md') {
      state.modal = null;
    }
    if (!targetPane.viewer) targetPane.viewer = createViewerState();
    setViewerTarget(targetPane.viewer, file, {
      artifact: opts.artifact || null,
      ownedBlobUrl: opts.ownedBlobUrl || '',
    });
    lastViewerPaneId = targetPane.paneId;
    state.narrowSidebarOpen = false;
    if (targetPane.paneId !== state.paneId) {
      activatePane(targetPane.paneId);
    } else {
      savePaneLayout();
      draw();
    }
    return true;
  }
  state.modal = {
    kind: 'media-preview',
    file,
    artifact: opts.artifact || null,
    ownedBlobUrl: opts.ownedBlobUrl || '',
    fullscreen: false,
    viewer: createViewerZoomState(),
    _viewerHandled: true,
  };
  draw();
  return true;
}

function embedModalInViewerPane(modal) {
  if (!modal?.file || (!isTextViewerFile(modal.file) && !modal.file.url)) return;
  const file = modal.file;
  const artifact = modal.artifact || null;
  const initialZoom = modal.viewer ? createViewerZoomState(modal.viewer) : null;
  const ownedBlobUrl = modal.ownedBlobUrl || '';
  if (modal.ownedBlobUrl) modal.ownedBlobUrl = '';
  if (sharedState.modal === modal) state.modal = null;
  editingLayout = false;
  const openInCurrent = () => openViewerView(file, { artifact, ownedBlobUrl, initialZoom });
  if (!layout.choices().length || !openInNewPane(openInCurrent)) {
    openInCurrent();
  }
}

async function openCloudLocationInStorage(art) {
  state.modal = null;
  await openStorageView(art.dirRel || '.', art.relPath || '', 'cloud');
}

async function deleteArtifactById(art) {
  try {
    const res = await api('/app/api/artifacts/delete', {
      method: 'POST',
      body: JSON.stringify({ id: art.id }),
    });
    if (res.usage) state.artifactsUsage = res.usage;
    state.artifacts = state.artifacts.filter((a) => a.id !== art.id);
    state.modal = null;
    draw();
    showNotice(`файл «${art.name}» удалён из хранилища`);
  } catch (err) {
    showNotice('ошибка удаления: ' + err.message);
  }
}

async function deleteStorageItem(relPath, label, wsId = '') {
  const effectiveWsId = String(wsId || (String(state.storage.currentRoot || '').startsWith('ws:') ? String(state.storage.currentRoot).slice(3) : '')).trim();
  const targetRoot = effectiveWsId ? 'ws:' + effectiveWsId : 'cloud';
  try {
    const res = await api('/app/api/storage/delete', {
      method: 'POST',
      body: JSON.stringify(effectiveWsId ? { wsId: effectiveWsId, relPath } : { relPath }),
    });
    if (res.usage) state.artifactsUsage = res.usage;
    state.modal = null;
    // Purge deleted directory & its descendants from cached tree
    const cleanDel = String(relPath || '').replace(/^\/+|\/+$/g, '');
    if (cleanDel) {
      for (const k of Object.keys(state.storage.treeChildren)) {
        const delKey = storageNodeKey(targetRoot, cleanDel);
        if (k === delKey || k.startsWith(delKey + '/')) {
          delete state.storage.treeChildren[k];
          delete state.storage.treeFiles[k];
          delete state.storage.expandedDirs[k];
          delete state.storage.treeErrors[k];
        }
      }
    }
    const cur = state.storage.currentRel || '.';
    const parent = cleanDel.includes('/') ? cleanDel.slice(0, cleanDel.lastIndexOf('/')) : '.';
    showNotice(`удалено: ${label}`);
    if (state.storage.currentRoot === targetRoot && (cur === parent || cur === cleanDel || cur.startsWith(cleanDel + '/'))) {
      await loadStorageDir(parent, '', targetRoot);
    } else {
      // A different branch can be open beside the current selection.
      await loadStorageTreeChildren(parent, { root: targetRoot, force: true });
    }
  } catch (err) {
    showNotice('ошибка удаления: ' + err.message);
  }
}

async function openMarkdownArtifactModal(art) {
  if (!art?.url) return;
  const doc = {
    viewerKind: 'text',
    kind: 'text',
    title: art.title || art.name || 'artifact.md',
    name: art.name || 'artifact.md',
    source: art.source || 'cloud',
    localPath: art.localPath || '',
    ownerDevice: art.ownerDevice || '',
    size: art.size || 0,
    url: art.url,
    downloadUrl: art.downloadUrl || art.url,
    loading: true,
    error: '',
    content: '',
  };
  openMediaViewer(doc, { artifact: art });
}

async function openMarkdownArtifactByPath(absPath, label = '', ownerDevice = '') {
  const cleanP = String(absPath || '')
    .replace(/^file:\/\/\/(?=[A-Za-z]:)/i, '')
    .replace(/^file:\/\//i, '')
    .replace(/^\/+(?=[A-Za-z]:[\\/])/, '');
  const baseName = cleanP.split(/[\\/]/).pop() || 'document.md';
  const doc = {
    viewerKind: 'text',
    kind: 'text',
    title: label || baseName,
    name: baseName,
    localPath: '',
    source: 'cloud',
    url: '',
    downloadUrl: '',
    size: 0,
    loading: true,
    error: '',
    content: '',
    _fetchStarted: true,
  };
  openMediaViewer(doc);
  try {
    const absolute = /^(?:[a-z]:[\\/]|\/)/i.test(cleanP);
    const ownerId = state.me?.owner || '';
    const personal =
      (ownerId && cleanP.includes(`/users/${ownerId}`)) ||
      cleanP.includes('/data/users/') ||
      cleanP.includes('/user-repos/') ||
      cleanP.startsWith('/repo/') ||
      cleanP.startsWith('/files/') ||
      /^\/project-\d+\//.test(cleanP);
    if (absolute && !personal) {
      const roots = ownerRoots(state.me?.devices, state.pcMount, getNative());
      doc.sources = roots.map(root => ({
        label: root.local ? 'этот пк' : root.label,
        open: () => openMarkdownArtifactByPath(cleanP, label, root.id.slice('pc:owner:'.length)),
      }));
      if (!ownerDevice && !cleanP.startsWith('/run/amadeus-workspaces/')) {
        if (roots[0]?.local) ownerDevice = 'local';
        else if (roots.length === 1) ownerDevice = roots[0].deviceId;
        else if (roots.length > 1) throw new Error('выбери пк для открытия файла');
      }
    }
    if (ownerDevice) {
      doc.ownerDevice = ownerDevice;
      doc.source = 'pc';
      doc.localPath = cleanP;
      const image = /\.(png|gif|jpe?g|webp|bmp|avif)$/i.test(baseName);
      const video = /\.(mp4|mov|webm|m4v)$/i.test(baseName);
      const audio = inferAttachmentKind(baseName) === 'audio';
      if (image || video || audio) {
        const blob = await ownerFiles.read(doc);
        if (!isViewerHoldingDoc(doc)) return;
        const url = URL.createObjectURL(blob);
        const art = {
          name: baseName,
          source: 'pc',
          ownerDevice,
          localPath: cleanP,
          url,
          downloadUrl: url,
          size: blob.size,
          kind: image ? 'image' : audio ? 'audio' : 'video',
          deviceId: ownerDevice,
        };
        if (!replaceViewerDocWithFile(doc, art, { artifact: art, ownedBlobUrl: url })) {
          cleanupUnusedBlobUrl(url);
        }
        return;
      }
      doc.content = await ownerFiles.read(doc, true);
      doc.loading = false;
      if (isViewerHoldingDoc(doc)) draw();
      return;
    }
    const sk = state.activeKey ? `&sessionKey=${encodeURIComponent(state.activeKey)}` : '';
    const data = await api(`/app/api/artifact-text?path=${encodeURIComponent(cleanP)}${sk}`);
    doc.name = data.name || doc.name;
    doc.title = label || doc.name;
    doc.source = data.source || 'cloud';
    doc.localPath = data.source === 'pc' && data.localPath ? data.localPath : '';
    doc.url = data.url || '';
    doc.downloadUrl = data.downloadUrl || '';
    doc.size = Number(data.size || 0) || doc.size;
    doc.content = data.content || '';
    doc.loading = false;
    if (isViewerHoldingDoc(doc)) {
      savePaneLayout();
      draw();
    }
  } catch (err) {
    doc.loading = false;
    doc.error = String(err?.message || err || 'файл недоступен');
    if (isViewerHoldingDoc(doc)) draw();
  }
}

function openAskQuestionModal(qPayload) {
  if (!qPayload || !Array.isArray(qPayload.questions) || !qPayload.questions.length) return;
  const targetKey = qPayload.sessionKey || state.activeKey;
  if (!targetKey) return;
  const key = questionFormKey(targetKey, qPayload);
  const existing = questionForms.get(key);
  if (existing) existing.collapsed = false;
  draw();
}

function attachmentRef(a) {
  return { relPath: a.relPath, token: a.token, name: a.name, mime: a.mime };
}

function getQueueForSession(key) {
  if (!key) return [];
  const list = state.queuedBySession[key];
  return Array.isArray(list) ? list : [];
}

function enqueueComposerMessage(opts = null) {
  if (!state.activeKey || isSelfChatActive() || isLegacyActive() || isActiveNodeUnavailable()) return;
  if (state.pendingAttachments.some((a) => a.status === 'uploading')) {
    showNotice('дождись окончания загрузки файлов…');
    return;
  }
  const text = state.composerText.trim();
  const readyAtts = state.pendingAttachments.filter((a) => a.status === 'ready' && (a.relPath || a.token));
  if (!text && !readyAtts.length) {
    showNotice('введи текст или прикрепи файл');
    setTimeout(() => frame.focus('composer'), 0);
    return;
  }
  const key = state.activeKey;
  if (!Array.isArray(state.queuedBySession[key])) state.queuedBySession[key] = [];
  const separate = Boolean(opts?.separate) && state.queuedBySession[key].length > 0;
  state.draftAttachmentsBySession[key] = [];
  state.queuedBySession[key].push({
    id: 'q_' + Date.now() + '_' + Math.random().toString(36).slice(2, 6),
    text,
    attachments: readyAtts.map((a) => ({ ...a })),
    files: readyAtts.map((a) => ({ name: a.name, kind: a.kind, mime: a.mime, size: a.size, url: a.url, downloadUrl: a.downloadUrl })),
    createdAt: Date.now(),
    separate,
  });
  applyComposerTextForActive('', { syncServer: true, immediate: true });
  state.pendingAttachments = [];
  playSfx('send');
  draw();
  frame.scrollToBottom('scroll-messages');
  setTimeout(() => frame.focus('composer'), 0);
}

async function sendNowFromComposer() {
  if (!state.activeKey || isSelfChatActive() || isLegacyActive() || isActiveNodeUnavailable()) return;
  if (state.pendingAttachments.some((a) => a.status === 'uploading')) {
    showNotice('дождись окончания загрузки файлов…');
    return;
  }
  const text = state.composerText.trim();
  const readyAtts = state.pendingAttachments.filter((a) => a.status === 'ready' && (a.relPath || a.token));
  const key = state.activeKey;
  if (!text && !readyAtts.length) {
    if (getQueueForSession(key).length > 0) {
      if (await abortRun() && state.activeKey === key) await flushQueueForSession(key);
    } else {
      showNotice('введи текст или прикрепи файл');
      setTimeout(() => frame.focus('composer'), 0);
    }
    return;
  }
  if (activeSession()?.engine === 'agy') return sendMessage(null, { sendNow: true });
  const submittedDraft = state.composerText;
  if (!await abortRun() || state.activeKey !== key || state.streamingRunId) return;
  if (state.composerText === submittedDraft) {
    applyComposerTextForActive('', { syncServer: true, immediate: true });
  }
  state.pendingAttachments = state.pendingAttachments.filter(a => !readyAtts.includes(a));
  setSessionDraftAttachments(key, state.pendingAttachments.filter((a) => a.status === 'ready'), {
    syncServer: true,
    immediate: true,
    syncPanes: true,
  });
  await sendMessage(text, {
    attachments: readyAtts,
    files: readyAtts.map((a) => ({ name: a.name, kind: a.kind, mime: a.mime, size: a.size, url: a.url, downloadUrl: a.downloadUrl })),
  });
}

async function sendQueuedItemNow(sessionKey, qId) {
  if (state.queuedTurns.some(item => item.id === qId && item.error)) {
    return changeWaitingTurn(sessionKey, qId, 'send');
  }
  if (state.activeKey !== sessionKey || !getQueueForSession(sessionKey).some(item => item.id === qId)) return;
  const sendNow = activeSession()?.engine === 'agy';
  if (!sendNow && (!await abortRun() || state.activeKey !== sessionKey || state.streamingRunId)) return;
  const list = getQueueForSession(sessionKey);
  const { removed: item, rest } = removeDeferredItem(list, qId);
  if (!item) return;
  if (rest.length) state.queuedBySession[sessionKey] = rest;
  else delete state.queuedBySession[sessionKey];
  draw();
  await sendMessage(item.text, { attachments: item.attachments, files: item.files, sendNow });
}

function toggleQueuedItemMode(sessionKey, qId) {
  const list = getQueueForSession(sessionKey);
  const res = toggleDeferredItemMode(list, qId);
  if (!res.changed) return;
  state.queuedBySession[sessionKey] = res.items;
  draw();
}

async function changeWaitingTurn(sessionKey, id, action) {
  const pane = state;
  const item = pane.queuedTurns.find(item => item.id === id);
  if (pane.activeKey !== sessionKey || !item) return;
  try {
    await api('/app/api/sessions/queued', {
      method: 'POST', body: JSON.stringify({ sessionKey, id, action: action === 'restore' ? 'cancel' : action }),
    });
    if (action === 'restore') returnToComposer(sessionKey, item, pane);
    if (action === 'send') showNotice('сообщение возвращено в очередь');
  } catch (err) {
    showNotice(err.message);
  } finally {
    if (pane.activeKey === sessionKey) await refreshActiveHistory(true, pane);
  }
}

function restoreQueuedItemToComposer(sessionKey, qId) {
  if (state.queuedTurns.some(item => item.id === qId)) {
    return changeWaitingTurn(sessionKey, qId, 'restore');
  }
  const list = getQueueForSession(sessionKey);
  const { removed: item, rest } = removeDeferredItem(list, qId);
  if (!item) return;
  if (rest.length) state.queuedBySession[sessionKey] = rest;
  else delete state.queuedBySession[sessionKey];
  returnToComposer(sessionKey, item, state);
}

function returnToComposer(key, item, originPane) {
  const pane = originPane.activeKey === key ? originPane : [...panes.values()].find(p => p.activeKey === key);
  if (item.text) {
    const draft = pane?.composerText ?? state.draftsBySession[key] ?? '';
    const merged = draft.trim() ? draft + '\n\n' + item.text : item.text;
    if (pane) {
      pane.composerText = merged;
      pane.composerClearFlag = true;
    }
    scheduleDraftSave(key, merged);
  }
  if (Array.isArray(item.attachments) && item.attachments.length) {
    const restoredReady = normalizeDraftAttachments([
      ...getDraftAttachmentsForSession(key),
      ...(pane ? pane.pendingAttachments.filter((a) => a.status === 'ready') : []),
      ...item.attachments,
    ]);
    setSessionDraftAttachments(key, restoredReady, { syncServer: true, immediate: true, syncPanes: true });
  }
  const attachments = pane ? pane.pendingAttachments : [];
  for (const att of item.attachments || []) {
    if ((att.relPath || att.token) && !attachments.some(a => (att.relPath && a.relPath === att.relPath) || (att.token && a.token === att.token))) {
      const restored = { ...att, kind: att.kind || inferAttachmentKind(att.name, att.mime), status: 'ready' };
      attachments.push(restored);
      if (restored.kind === 'video' && !restored.thumbUrl && (restored.previewUrl || restored.url)) {
        generateVideoThumbnail(restored.previewUrl || restored.url).then((thumb) => {
          if (!thumb || !attachments.includes(restored)) return;
          restored.thumbUrl = thumb;
          draw();
        });
      }
    }
  }
  draw();
  if (pane === state) setTimeout(() => frame.focus('composer'), 0);
}

function removeQueuedItem(sessionKey, qId) {
  if (state.queuedTurns.some(item => item.id === qId)) {
    return changeWaitingTurn(sessionKey, qId, 'cancel');
  }
  const list = getQueueForSession(sessionKey);
  const { removed, rest } = removeDeferredItem(list, qId);
  if (!removed) return;
  if (rest.length) state.queuedBySession[sessionKey] = rest;
  else delete state.queuedBySession[sessionKey];
  draw();
}

let waitCountdownTimer = null;
function syncWaitCountdownTimer() {
  let hasTimerWait = false;
  for (const pane of panes.values()) {
    if (
      pane.rightView === 'chat' &&
      ((Array.isArray(pane.pendingWaits) && pane.pendingWaits.some((w) => w?.kind === 'timer')) ||
        (Array.isArray(pane.pendingEvents) && pane.pendingEvents.some((ev) => ev && ev.enabled !== false && Number(ev.nextFireAt || 0) > 0)))
    ) {
      hasTimerWait = true;
      break;
    }
  }
  if (hasTimerWait && !waitCountdownTimer) {
    waitCountdownTimer = setInterval(() => {
      if (state.screen === 'main' && !document.hidden) requestDraw();
    }, 1000);
  } else if (!hasTimerWait && waitCountdownTimer) {
    clearInterval(waitCountdownTimer);
    waitCountdownTimer = null;
  }
  syncBlinkTimer();
}

function openEventConfigModal(sessionKey, event) {
  if (!sessionKey || !event?.id) return;
  let currentEvents = [];
  for (const pane of panes.values()) {
    if (pane.activeKey === sessionKey && Array.isArray(pane.pendingEvents)) {
      currentEvents = pane.pendingEvents;
      break;
    }
  }
  const hasOtherRecurring = currentEvents.some((ev) => ev && ev.recurring && ev.id !== event.id);
  state.modal = createEventConfigModalState(event, sessionKey, {
    hasOtherRecurring,
    defaultTimezone: state.defaultTimezone || '',
  });
  draw();
}

async function updateChatEvent(sessionKey, eventId, patch) {
  if (!sessionKey || !eventId) return { ok: false, error: 'не указано событие' };
  try {
    const res = await api('/app/api/sessions/events/update', {
      method: 'POST',
      body: JSON.stringify({ sessionKey, eventId, ...(patch || {}) }),
    });
    const nextEvents = Array.isArray(res?.events) ? res.events : [];
    for (const pane of panes.values()) {
      if (pane.activeKey === sessionKey) pane.pendingEvents = nextEvents;
    }
    syncWaitCountdownTimer();
    draw();
    return { ok: true, event: res?.event, events: nextEvents };
  } catch (err) {
    return { ok: false, error: err?.message || 'ошибка сохранения' };
  }
}

async function deleteChatEvent(sessionKey, eventId) {
  if (!sessionKey || !eventId) return { ok: false, error: 'не указано событие' };
  try {
    const res = await api('/app/api/sessions/events/delete', {
      method: 'POST',
      body: JSON.stringify({ sessionKey, eventId }),
    });
    const nextEvents = Array.isArray(res?.events) ? res.events : [];
    for (const pane of panes.values()) {
      if (pane.activeKey === sessionKey) pane.pendingEvents = nextEvents;
    }
    syncWaitCountdownTimer();
    draw();
    return { ok: true, events: nextEvents };
  } catch (err) {
    return { ok: false, error: err?.message || 'ошибка удаления' };
  }
}

async function cancelWait(sessionKey, waitId) {
  if (!sessionKey || !waitId) return;
  try {
    const res = await api('/app/api/sessions/waits/cancel', {
      method: 'POST',
      body: JSON.stringify({ sessionKey, waitId }),
    });
    const nextWaits = Array.isArray(res?.waits) ? res.waits : [];
    for (const pane of panes.values()) {
      if (pane.activeKey === sessionKey) pane.pendingWaits = nextWaits;
    }
    const sess = state.sessions.find((x) => x.key === sessionKey);
    if (sess) sess.activeWaitsCount = nextWaits.length;
    syncWaitCountdownTimer();
    draw();
  } catch (err) {
    showNotice('не удалось отменить ожидание: ' + (err?.message || 'ошибка'));
  }
}

const flushingQueues = new Set();

// Capture the head before each request. Two panes or a delayed sync must not
// use the same idle response to release the next, separate wave.
function deferredHead(key) {
  if (flushingQueues.has(key) || stoppingSessions.has(key)) return null;
  return getQueueForSession(key)[0];
}

function resumeDeferredQueue(key, head, snapshot) {
  if (!head || head.error || head !== deferredHead(key)) return;
  if (snapshot && !canResumeDeferredQueue(snapshot)) return;
  if (isSessionNodeUnavailable(state.sessions.find(s => s.key === key))) return;
  for (const pane of panes.values()) {
    if (pane.activeKey === key && (pane.streamingRunId || pane.sendingInFlight || pane.queuedTurns.some(q => !q.error))) return;
  }
  return flushQueueForSession(key);
}

async function flushQueueForSession(sessionKey) {
  if (!sessionKey || flushingQueues.has(sessionKey)) return false;
  const list = getQueueForSession(sessionKey);
  if (!list.length) return false;
  flushingQueues.add(sessionKey);
  const { batch, rest } = takeNextDeferredWave(list);
  if (rest.length) state.queuedBySession[sessionKey] = rest;
  else delete state.queuedBySession[sessionKey];
  const combinedText = batch.map((x) => x.text).filter(Boolean).join('\n\n');
  const combinedAtts = batch.flatMap((x) => x.attachments || []);
  const combinedFiles = batch.flatMap((x) => x.files || []);
  const clientMessageId = makeClientMessageId();
  try {
    if (state.activeKey === sessionKey && state.rightView === 'chat') {
      await sendMessage(combinedText, { attachments: combinedAtts, files: combinedFiles, queueMessageId: clientMessageId });
    } else {
      const targetSess = state.sessions.find((s) => s.key === sessionKey);
      const deliver = Boolean(
        targetSess &&
          (targetSess.tgMirrorEnabled !== undefined
            ? targetSess.tgMirrorEnabled
            : targetSess.source === 'telegram' && state.mirrorTelegram)
      );
      await api('/app/api/sessions/send', {
        method: 'POST',
        retryOnTransient: true,
        body: JSON.stringify({
          sessionKey, clientMessageId, approvalClient, clientId: state.clientId,
          sessionTitle: targetSess?.title || '',
          message: combinedText,
          attachments: combinedAtts.map(attachmentRef),
          thinking: targetSess?.thinkingLevel || undefined,
          deliver,
          clearDraft: false,
        }),
      });
      if (isSessionOpenInAnyPane(sessionKey)) draw();
      refreshSessions().catch(() => {});
    }
    return true;
  } catch (err) {
    // Keep the entire wave for manual retry. Never loop on a failed POST.
    batch[0].error = 'ошибка отправки очереди';
    state.queuedBySession[sessionKey] = [...batch, ...getQueueForSession(sessionKey)];
    showNotice('ошибка отправки очереди: ' + err.message);
    draw();
    return false;
  } finally {
    flushingQueues.delete(sessionKey);
  }
}

async function sendMessage(overrideText = null, opts = null) {
  const pane = opts?.pane || state;
  if (pane.rightView !== 'chat' || !pane.activeKey || (pane.streamingRunId && !opts?.sendNow) || isLegacyActive() || (!isSelfChatActive(pane) && isActiveNodeUnavailable(pane))) {
    if (opts?.queueMessageId) throw new Error('диалог недоступен');
    return;
  }
  const isOverride = typeof overrideText === 'string';
  const text = (isOverride ? overrideText : pane.composerText).trim();
  if (!isOverride && /^\/artifact\b/i.test(text)) {
    applyComposerTextForActive('', { syncServer: true, immediate: true });
    let latestArt = null;
    for (let i = pane.messages.length - 1; i >= 0; i--) {
      const arts = pane.messages[i]?.artifacts;
      if (Array.isArray(arts) && arts.length) {
        latestArt = arts[arts.length - 1];
        break;
      }
    }
    if (latestArt) {
      openMarkdownArtifactModal(latestArt);
    } else {
      showNotice('в этом диалоге пока нет файлов .md');
      draw();
    }
    return;
  }
  if (!isOverride && pane.pendingAttachments.some((a) => a.status === 'uploading')) {
    showNotice('дождись окончания загрузки файлов…');
    return;
  }
  const readyAtts = Array.isArray(opts?.attachments)
    ? opts.attachments.filter((a) => a && (a.relPath || a.token))
    : isOverride
      ? []
      : pane.pendingAttachments.filter((a) => a.status === 'ready' && (a.relPath || a.token));
  const displayFiles = Array.isArray(opts?.files)
    ? opts.files
    : readyAtts.map((a) => ({ name: a.name, kind: a.kind, mime: a.mime, size: a.size, url: a.url, downloadUrl: a.downloadUrl }));
  if (!text && !readyAtts.length) return;

  if (isSelfChatActive()) {
    if (!isOverride) {
      if (pane.draftSaveTimers[pane.activeKey]) {
        clearTimeout(pane.draftSaveTimers[pane.activeKey]);
        delete pane.draftSaveTimers[pane.activeKey];
      }
      delete pane.draftDirtyBySession[pane.activeKey];
      pane.draftsBySession[pane.activeKey] = '';
      clearSessionDraftLocal(pane.activeKey);
      syncPanesForSessionDraft(pane.activeKey, { syncText: true, syncAttachments: true });
      pane.composerText = '';
      pane.composerClearFlag = true;
      pane.pendingAttachments = [];
    }
    const optimistic = {
      role: 'user',
      text,
      entryId: null,
      files: readyAtts.map((a) => ({ name: a.name, kind: a.kind, mime: a.mime, size: a.size, url: a.url, downloadUrl: a.downloadUrl })),
      timestamp: Date.now(),
    };
    pane.messages.push(optimistic);
    playSfx('send');
    draw();
    paneView(pane)?.scrollToBottom('scroll-messages');
    const selfClientMessageId = makeClientMessageId();
    const selfSendKey = pane.activeKey;
    try {
      const res = await api('/app/api/sessions/send', {
        method: 'POST',
        retryOnTransient: true,
        body: JSON.stringify({
          sessionKey: selfSendKey,
          sessionTitle: 'самочат',
          clientId: state.clientId,
          clientMessageId: selfClientMessageId,
          message: text,
          attachments: readyAtts.map(attachmentRef),
          ...(isOverride ? { clearDraft: false } : {}),
        }),
      });
      if (res?.message?.entryId) {
        const dupIdx = pane.messages.findIndex((m) => m !== optimistic && m.entryId === res.message.entryId);
        if (dupIdx >= 0) {
          pane.messages = pane.messages.filter((m) => m !== optimistic);
        } else {
          optimistic.entryId = res.message.entryId;
          optimistic.timestamp = res.message.timestamp || optimistic.timestamp;
          if (res.message.files) optimistic.files = res.message.files;
        }
        draw();
      }
    } catch (err) {
      pane.messages = pane.messages.filter((m) => m !== optimistic);
      if (!isOverride) returnToComposer(selfSendKey, { text, attachments: readyAtts }, pane);
      showNotice('ошибка отправки: ' + err.message);
      draw();
    }
    return;
  }

  const s = activeSession(pane);
  const deliver = Boolean(
    s &&
      (s.tgMirrorEnabled !== undefined
        ? s.tgMirrorEnabled
        : s.source === 'telegram' && pane.mirrorTelegram)
  );
  const thinking = effectiveThinking(pane.thinking, s);

  if (!isOverride) {
    if (pane.draftSaveTimers[pane.activeKey]) {
      clearTimeout(pane.draftSaveTimers[pane.activeKey]);
      delete pane.draftSaveTimers[pane.activeKey];
    }
    delete pane.draftDirtyBySession[pane.activeKey];
    pane.draftsBySession[pane.activeKey] = '';
    clearSessionDraftLocal(pane.activeKey);
    syncPanesForSessionDraft(pane.activeKey, { syncText: true, syncAttachments: true });
    pane.composerText = '';
    pane.composerClearFlag = true;
    pane.pendingAttachments = [];
  }
  const sendKey = pane.activeKey;
  manualUnreadByKey.delete(sendKey);
  const clientMessageId = opts?.queueMessageId || makeClientMessageId();
  const postMessage = () => api('/app/api/sessions/send', {
    method: 'POST',
    retryOnTransient: true,
    body: JSON.stringify({
      sessionKey: sendKey, approvalClient, clientId: state.clientId, clientMessageId, sessionTitle: s?.title || '', message: text,
      attachments: readyAtts.map(attachmentRef),
      thinking, deliver, ...(opts?.sendNow ? { interruptRunId: pane.streamingRunId } : {}),
      ...(isOverride ? { clearDraft: false } : {}),
    }),
  });
  if (s?.engine === 'agy') {
    pane.historyEpoch++;
    pane.sendingInFlight++;
    playSfx('send');
    draw();
    try {
      await postMessage();
    } catch (err) {
      if (opts?.queueMessageId) throw err;
      returnToComposer(sendKey, { text, attachments: readyAtts }, pane);
      showNotice('ошибка отправки: ' + err.message);
    } finally {
      pane.sendingInFlight--;
      if (pane.activeKey === sendKey) {
        await refreshActiveHistory(true, pane);
        paneView(pane)?.scrollToBottom('scroll-messages');
      }
    }
    return;
  }
  pane.pendingQuestion = null;
  pane.pendingMcpRequest = null;
  if (s) s.pendingQuestion = null;
  pane.historyEpoch++;
  pane.sendingInFlight++;
  const optimisticUserMsg = {
    role: 'user',
    text,
    files: displayFiles,
    timestamp: Date.now(),
  };
  pane.messages.push(optimisticUserMsg);
  stopStreamRevealLoop(pane);
  pane.streamingRunId = 'pending';
  pane.streamingStartedAt = Date.now();
  pane.streamingText = '';
  pane.streamingStatus = 'отправка…';
  pane.streamingSteps = [];
  pane.activeTools = [];
  startStreamWatchdog(pane);
  playSfx('send');
  draw();
  paneView(pane)?.scrollToBottom('scroll-messages');

  try {
    const res = await postMessage();
    if (res?.queued) {
      pane.messages = pane.messages.filter((m) => m !== optimisticUserMsg);
      if (pane.activeKey === sendKey) {
        stopStreamWatchdog(pane);
        pane.streamingRunId = null;
        pane.streamingStartedAt = 0;
        await refreshActiveHistory(true, pane);
        paneView(pane)?.scrollToBottom('scroll-messages');
      }
      return;
    }
    if (res?.entryId) optimisticUserMsg.entryId = res.entryId;
    if (Number.isSafeInteger(res?.num) && res.num > 0) optimisticUserMsg.num = res.num;
    if (typeof res?.seq === 'number' && res.seq > pane.lastSseSeq) {
      pane.lastSseSeq = res.seq;
    }
    if (pane.activeKey === sendKey && pane.streamingRunId === 'pending') {
      pane.streamingRunId = res.runId || 'active';
      pane.lastStreamEventAt = Date.now();
    }
    draw();
  } catch (err) {
    pane.messages = pane.messages.filter((m) => m !== optimisticUserMsg);
    if (!isOverride) returnToComposer(sendKey, { text, attachments: readyAtts }, pane);
    if (pane.activeKey === sendKey) {
      stopStreamWatchdog(pane);
      pane.streamingRunId = null;
      pane.streamingStartedAt = 0;
      if (!opts?.queueMessageId) showNotice('ошибка отправки: ' + err.message);
      draw();
      paneView(pane)?.scrollToBottom('scroll-messages');
    }
    if (opts?.queueMessageId) throw err;
  } finally {
    pane.sendingInFlight = Math.max(0, pane.sendingInFlight - 1);
  }
}

const stoppingSessions = new Set();

async function abortRun() {
  const key = state.activeKey;
  if (!key || stoppingSessions.has(key)) return false;
  if (!state.streamingRunId) return true;
  stoppingSessions.add(key);
  try {
    // A pending send may not have reached the server yet.
    const deadline = Date.now() + 15000;
    while (state.activeKey === key && state.streamingRunId === 'pending' && Date.now() < deadline) {
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    if (state.activeKey !== key) return false;
    if (state.streamingRunId === 'pending') {
      showNotice('отправка ещё не подтверждена');
      return false;
    }
    const runId = state.streamingRunId;
    if (runId) await api('/app/api/sessions/abort', {
      method: 'POST', body: JSON.stringify({ sessionKey: key, runId }),
    });

    // The abort acknowledgement can precede the saved partial reply.
    const stopDeadline = Date.now() + 15000;
    let delay = 200;
    while (state.activeKey === key) {
      const hist = await refreshActiveHistory(true);
      if (state.activeKey !== key || hist === null) return false;
      if (hist && !hist.hasActiveRun) return true;
      if (hist?.activeRunId && runId && runId !== 'active' && hist.activeRunId !== runId) return false;
      if (Date.now() >= stopDeadline) break;
      await new Promise(resolve => setTimeout(resolve, delay));
      delay = Math.min(delay * 2, 1000);
    }
    if (state.activeKey === key) showNotice('остановка ответа ещё не подтверждена');
    return false;
  } catch (err) {
    showNotice('ошибка остановки: ' + err.message);
    return false;
  } finally {
    stoppingSessions.delete(key);
  }
}

function extractText(msg) {
  if (!msg) return '';
  if (typeof msg === 'string') return msg;
  if (typeof msg.text === 'string') return msg.text;
  if (Array.isArray(msg.content)) {
    return msg.content.filter((b) => b && b.type === 'text' && typeof b.text === 'string').map((b) => b.text).join('\n');
  }
  return '';
}

window.addEventListener('focus', () => syncPcApprovals().catch(() => {}));

let sessionsSyncTimer = null;
function scheduleSessionsSync() {
  if (sessionsSyncTimer) return;
  sessionsSyncTimer = setTimeout(() => {
    sessionsSyncTimer = null;
    refreshSessions().catch(() => {});
  }, 250);
}

function updatePaneFromEvent(pane, eventName, p) {
  if (eventName === 'selfchat') {
    const stickBottom = pane.screen === 'main' && paneView(pane)?.isNearBottom('scroll-messages');
    if (p.action === 'append' && p.message) {
      const eid = p.message.entryId;
      if (eid && pane.messages.some((m) => m.entryId === eid)) return;
      const optIdx = pane.messages.findIndex(
        (m) => !m.entryId && m.role === 'user' && m.text === p.message.text && Math.abs((m.timestamp || 0) - (p.message.timestamp || 0)) < 10_000
      );
      if (optIdx >= 0) {
        pane.messages[optIdx] = p.message;
      } else {
        pane.messages.push(p.message);
      }
      draw();
      if (stickBottom) paneView(pane)?.scrollToBottom('scroll-messages');
    } else if (p.action === 'edit' && p.message?.entryId) {
      const idx = pane.messages.findIndex((m) => m.entryId === p.message.entryId);
      if (idx >= 0) {
        pane.messages[idx] = p.message;
        draw();
      }
    } else if (p.action === 'delete' && p.entryId) {
      pane.messages = pane.messages.filter((m) => m.entryId !== p.entryId);
      draw();
    }
    return;
  }
  if (eventName === 'status') {
    pane.lastStreamEventAt = Date.now();
    if (!pane.streamingRunId) {
      pane.streamingRunId = p.runId || 'active';
      startStreamWatchdog(pane);
    }
    if (!pane.streamingStartedAt) pane.streamingStartedAt = Date.now();
    const nextStatus = String(p.text || '').trim();
    if (nextStatus !== pane.streamingStatus) {
      pane.streamingStatus = nextStatus;
      draw();
    }
    return;
  }
  if (eventName === 'steps') {
    pane.lastStreamEventAt = Date.now();
    if (!pane.streamingRunId) {
      pane.streamingRunId = p.runId || 'active';
      startStreamWatchdog(pane);
    }
    if (!pane.streamingStartedAt) pane.streamingStartedAt = Date.now();
    pane.streamingSteps = Array.isArray(p.steps) ? p.steps : [];
    const curStep = pane.streamingSteps.find((st) => st && st.status === 'in_progress' && st.title);
    if (curStep?.title) pane.streamingStatus = String(curStep.title).trim();
    draw();
    return;
  }
  if (eventName === 'tool') {
    pane.lastStreamEventAt = Date.now();
    const name = p.data?.name || p.data?.tool;
    if (name) {
      if (!pane.activeTools.includes(name)) pane.activeTools.push(name);
      if (!pane.streamingStatus || pane.streamingStatus === 'отправка…' || pane.streamingStatus === 'ожидание ответа…') {
        pane.streamingStatus = `выполняет ${name}…`;
      }
      draw();
    }
    return;
  }
  if (eventName === 'chat' && p.state === 'delta') {
    pane.lastStreamEventAt = Date.now();
    const stickBottom = pane.screen === 'main' && paneView(pane)?.isNearBottom('scroll-messages');
    if (p.runId && pane.streamingRunId && pane.streamingRunId !== 'pending' && pane.streamingRunId !== 'active' && p.runId !== pane.streamingRunId) {
      return;
    }
    pane.streamingRunId = p.runId || pane.streamingRunId || 'active';
    if (!pane.streamingStartedAt) pane.streamingStartedAt = Date.now();
    const t = extractText(p.message);
    if (t) {
      pane.streamingStatus = 'пишет…';
      setStreamingTargetText(t, pane);
    } else {
      draw();
      if (stickBottom) paneView(pane)?.scrollToBottom('scroll-messages');
    }
    return;
  }
  if (eventName === 'chat' && p.state === 'transfer_notice' && (p.entryId || p.message?.entryId)) {
    const eid = p.entryId || p.message.entryId;
    const stickBottom = pane.screen === 'main' && paneView(pane)?.isNearBottom('scroll-messages');
    const hitIdx = pane.messages.findIndex((m) => m.entryId === eid);
    if (hitIdx >= 0) {
      if (p.message && typeof p.message === 'object') {
        pane.messages[hitIdx] = { ...pane.messages[hitIdx], ...p.message };
      } else if (typeof p.text === 'string') {
        pane.messages[hitIdx].text = p.text;
      }
      draw();
    } else if (p.message) {
      pane.messages.push(p.message);
      draw();
      if (stickBottom) paneView(pane)?.scrollToBottom('scroll-messages');
    }
    return;
  }
  if (eventName === 'chat' && p.state === 'transfer_cancelled' && p.entryId) {
    const before = pane.messages.length;
    pane.messages = pane.messages.filter((m) => m.entryId !== p.entryId);
    if (pane.messages.length !== before) draw();
    return;
  }
  if (eventName === 'chat' && p.state === 'question_answer' && p.message?.entryId) {
    const stickBottom = pane.screen === 'main' && paneView(pane)?.isNearBottom('scroll-messages');
    let added = false;
    if (p.preMessage?.entryId && !pane.messages.some((m) => m.entryId === p.preMessage.entryId)) {
      pane.messages.push(p.preMessage);
      stopStreamRevealLoop(pane);
      pane.streamingText = '';
      pane.streamingTargetText = '';
      pane.streamingShownLen = 0;
      added = true;
    }
    if (!pane.messages.some((m) => m.entryId === p.message.entryId)) {
      pane.messages.push(p.message);
      added = true;
    }
    if (added) {
      draw();
      if (stickBottom) paneView(pane)?.scrollToBottom('scroll-messages');
    }
    return;
  }
}

async function handleStreamEvent(eventName, rawData) {
  try {
    const p = typeof rawData === 'string' ? JSON.parse(rawData) : rawData;
    if (!p || typeof p !== 'object') return;
    if (typeof p.seq === 'number' && p.seq > state.lastSseSeq) {
      state.lastSseSeq = p.seq;
    }
    const matching = p.sessionKey ? [...panes.values()].filter(pane => pane.activeKey === p.sessionKey) : [];
    if (eventName === 'status' && p.sessionKey) {
      state.liveStatusBySession[p.sessionKey] = String(p.text || '').trim();
      for (const pane of matching) updatePaneFromEvent(pane, eventName, p);
      if (isTargetWatchedInOpenPane(p.sessionKey)) requestDraw('content');
      return;
    }
    if (['selfchat', 'status', 'steps', 'tool'].includes(eventName) || (eventName === 'chat' && (p.state === 'delta' || p.state === 'question_answer' || p.state === 'transfer_notice' || p.state === 'transfer_cancelled'))) {
      for (const pane of matching) updatePaneFromEvent(pane, eventName, p);
      return;
    }
    if (eventName === 'pc-approval') return await syncPcApprovals();
    if (eventName === 'plugins') return await pluginRuntime.handleSseEvent(p, state.clientId);
    if (eventName === 'mcp-admin') return mcpAdminBridge.handleSseEvent(p);
    if (eventName === 'clients') return clientsStore.handleSseEvent(p);
    if (eventName === 'nodes') {
      await refreshNodes({ reloadModels: false }).catch(() => {});
      return;
    }
    if (eventName === 'sessions') {
      if (p.action === 'mcp_policy' && Array.isArray(p.disabledBuiltinMcps)) { if (state.me) state.me.disabledBuiltinMcps = p.disabledBuiltinMcps; draw(); return; }
      if (p.action === 'nodes_changed') {
        await refreshNodes({ reloadModels: false }).catch(() => {});
        scheduleSessionsSync();
        return;
      }
      if (p.action === 'project_order_changed') {
        if (p.clientId && p.clientId === state.clientId) return;
        if (!hasPendingProjectOrderSave() && Array.isArray(p.projectOrder)) {
          applyServerProjectOrder(p.projectOrder);
          draw();
        }
        return;
      }
      if (p.action === 'project_collapsed_changed') {
        if (p.clientId && p.clientId === state.clientId) return;
        if (!hasPendingCollapsedProjectsSave() && Array.isArray(p.collapsedProjects)) {
          applyServerCollapsedProjects(p.collapsedProjects);
          draw();
        }
        return;
      }
      if (p.action === 'waits_changed') {
        const session = state.sessions.find((s) => s.key === p.sessionKey);
        if (session) {
          session.activeWaitsCount = Number(p.activeWaitsCount || 0);
          draw();
        }
        return;
      }
      if (p.action === 'queue_changed') {
        await Promise.all(matching.filter(pane => !pane.sendingInFlight).map(pane => refreshActiveHistory(true, pane)));
        return;
      }
      const modal = state.modal?.kind === 'chat-settings' && state.modal.sessionKey === p.sessionKey ? state.modal : null;
      if (modal && ['sent', 'patched', 'rewound', 'turn_completed'].includes(p.action)) {
        if (p.action !== 'turn_completed') modal.usage = null;
        refreshSettingsContext(modal);
        draw();
      }
      if (p.action === 'context_usage') {
        if (modal) modal.usage = p;
        const session = state.sessions.find(s => s.key === p.sessionKey);
        if (session) {
          Object.assign(session, { contextUsed: p.contextUsed, contextLimit: p.contextLimit, contextMeasuredAt: p.contextMeasuredAt });
          const headerChanged = syncSessionHeaderContext(session);
          if ((headerChanged && isSessionOpenInAnyPane(p.sessionKey)) || state.modal?.sessionKey === p.sessionKey) draw();
        }
        return;
      }
      if (p.action === 'sent') {
        const session = state.sessions.find(s => s.key === p.sessionKey);
        if (session) {
          session.hasActiveRun = true;
          if (!session.activeRunStartedAt) session.activeRunStartedAt = Date.now();
          syncSessionHeaderContext(session);
          draw();
        }
      }
      if (p.action === 'turn_completed') {
        if (p.sessionKey) delete state.liveStatusBySession[p.sessionKey];
        if (p.sessionKey && isTargetWatchedInOpenPane(p.sessionKey)) requestDraw('content');
        const session = state.sessions.find(s => s.key === p.sessionKey);
        if (session) {
          session.hasActiveRun = false;
          syncSessionHeaderContext(session, { force: true });
          draw();
          if (isSessionOpenInAnyPane(p.sessionKey) && session.engineThreadId && !session.contextMeasuredAt) {
            warmSessionContext(p.sessionKey, { force: true });
          }
        }
      }
      if (p.action === 'rewound' && isSessionOpenInAnyPane(p.sessionKey)) {
        warmSessionContext(p.sessionKey, { force: true });
      }
      for (const pane of matching) {
        if (p.action === 'compacted' || (p.action === 'sent' && !pane.sendingInFlight)) refreshActiveHistory(false, pane);
      }
      scheduleSessionsSync();
      if (p.action === 'resync') {
        refreshOpenHistories();
        return;
      }
      if (p.action === 'workspace' && p.sessionKey === state.activeKey && p.workspace) {
        const s = activeSession();
        if (s) {
          s.workspace = p.workspace;
          draw();
        }
      }
      if (p.action === 'mcps' && p.sessionKey && Array.isArray(p.mcps)) {
        const s = state.sessions.find((x) => x.key === p.sessionKey);
        if (s) {
          s.mcps = cloneMcpList(p.mcps);
          draw();
        }
      } else if (p.action === 'deleted' && p.sessionKey) {
        const previous = state;
        const cleared = clearDeletedChat(p.sessionKey);
        await refreshSessions().catch(() => {});
        if (cleared && panes.size === 1 && state === previous && !state.activeKey && state.sessions.length) {
          await selectSession(state.sessions[0].key);
        }
      }
      if (p.action === 'deleted' && p.sessionKey) {
        delete state.draftsBySession[p.sessionKey];
        delete state.draftAttachmentsBySession[p.sessionKey];
        delete state.uploadingAttachmentsBySession[p.sessionKey];
        delete state.lastSavedDraftBySession[p.sessionKey];
        delete state.lastSavedDraftSigBySession[p.sessionKey];
        delete state.draftDirtyBySession[p.sessionKey];
        if (state.draftSaveTimers[p.sessionKey]) {
          clearTimeout(state.draftSaveTimers[p.sessionKey]);
          delete state.draftSaveTimers[p.sessionKey];
        }
      }
      return;
    }
    if (eventName === 'web-pages') {
      const open = [...panes.values()].some((pane) => pane.rightView === 'web-artifacts');
      if (open) webPane.refresh().catch(() => {});
      return;
    }
    if (eventName === 'draft') {
      const dk = String(p.sessionKey || '');
      if (!dk || isLegacySessionKey(dk)) return;
      if (p.clientId && p.clientId === state.clientId) return;
      const txt = String(p.draftText || '');
      const hasAtts = Array.isArray(p.draftAttachments);
      const atts = hasAtts ? normalizeDraftAttachments(p.draftAttachments) : getDraftAttachmentsForSession(dk);
      rememberSavedDraft(dk, txt, atts);
      delete state.draftDirtyBySession[dk];
      if (syncPanesForSessionDraft(dk, { syncText: true, syncAttachments: hasAtts })) {
        draw();
      }
      state.draftsBySession[dk] = txt;
      state.lastSavedDraftBySession[dk] = txt;
      delete state.draftDirtyBySession[dk];
      if (dk === state.activeKey && !isLegacyActive() && state.composerText !== txt) {
        state.composerText = txt;
        state.composerClearFlag = true;
        draw();
      }
      return;
    }

    if (eventName === 'events') {
      const nextEvents = Array.isArray(p.items) ? p.items : [];
      for (const pane of matching) {
        const stickBottom = pane.screen === 'main' && paneView(pane)?.isNearBottom('scroll-messages');
        pane.pendingEvents = nextEvents;
        if (stickBottom) setTimeout(() => paneView(pane)?.scrollToBottom('scroll-messages'), 0);
      }
      if (state.modal?.kind === 'event-config' && state.modal.sessionKey === p.sessionKey) {
        const stillExists = nextEvents.some((ev) => ev?.id === state.modal.eventId);
        if (!stillExists && !state.modal.busy) {
          state.modal = null;
        } else if (stillExists) {
          state.modal.hasOtherRecurring = nextEvents.some((ev) => ev?.recurring && ev.id !== state.modal.eventId);
        }
      }
      syncWaitCountdownTimer();
      draw();
      return;
    }

    if (eventName === 'waits') {
      const nextWaits = Array.isArray(p.items) ? p.items : [];
      for (const pane of matching) {
        const stickBottom = pane.screen === 'main' && paneView(pane)?.isNearBottom('scroll-messages');
        pane.pendingWaits = nextWaits;
        if (stickBottom) setTimeout(() => paneView(pane)?.scrollToBottom('scroll-messages'), 0);
      }
      const sess = state.sessions.find((x) => x.key === p.sessionKey);
      if (sess) sess.activeWaitsCount = nextWaits.length;
      syncWaitCountdownTimer();
      draw();
      return;
    }

    if (eventName === 'subagents') {
      if (p.sessionKey) {
        applySessionSubagents(p.sessionKey, {
          active: p.active,
          total: p.total,
          items: Array.isArray(p.items) ? p.items : undefined,
        });
        if (state.modal?.kind === 'subagents' && state.modal.sessionKey === p.sessionKey) {
          state.modal.loading = false;
          state.modal.error = '';
          draw();
        } else if (isSessionOpenInAnyPane(p.sessionKey)) {
          draw();
        }
      }
      return;
    }

    if (eventName === 'mcp_request') {
      const nextReq = p.request && p.request.name ? p.request : null;
      for (const pane of matching) {
        const stickBottom = pane.screen === 'main' && paneView(pane)?.isNearBottom('scroll-messages');
        pane.pendingMcpRequest = nextReq;
        if (nextReq && stickBottom) setTimeout(() => paneView(pane)?.scrollToBottom('scroll-messages'), 0);
      }
      const targetSess = state.sessions.find((x) => x.key === p.sessionKey) || null;
      if (targetSess) targetSess.pendingMcpRequest = nextReq;
      syncBlinkTimer();
      draw();
      return;
    }

    if (eventName === 'question') {
      for (const pane of matching) pane.pendingQuestion = p.question?.questions?.length ? p.question : null;
      const targetSess = state.sessions.find((x) => x.key === p.sessionKey) || null;
      if (!p.question?.questions?.length) {
        clearQuestionFormsForSession(p.sessionKey);
        if (targetSess) targetSess.pendingQuestion = null;
        if (p.sessionKey === state.activeKey) state.pendingQuestion = null;
        draw();
        return;
      }
      const incomingKey = questionFormKey(p.sessionKey, p.question);
      const incomingSig = questionSignature(p.question);
      const prevForm = questionForms.get(incomingKey);
      if (!prevForm || prevForm.signature !== incomingSig) {
        clearQuestionFormsForSession(p.sessionKey);
      }
      if (targetSess) targetSess.pendingQuestion = p.question;
      playSfx('question');
      const qCount = p.question.questions.length;
      const firstQ = String(p.question.questions[0]?.question || '').replace(/\s+/g, ' ').trim().slice(0, 140);
      notifyUser(
        sessionNotificationTitle(p.sessionKey, 'вопрос от Kurisu'),
        firstQ ? `вопрос: ${firstQ}` : `нужен ответ (${qCount})`,
        { force: p.sessionKey !== state.activeKey }
      );
      if (p.sessionKey === state.activeKey) state.pendingQuestion = p.question;
      syncBlinkTimer();
      draw();
      return;
    }
    if (eventName === 'chat' && ['final', 'aborted', 'error'].includes(p.state)) {
      const relevant = matching.filter(pane => !(p.state === 'aborted' && pane.streamingRunId === 'pending') &&
        (!p.runId || !pane.streamingRunId || ['pending', 'active', p.runId].includes(pane.streamingRunId)));
      if (matching.length && !relevant.length) return;
      const eventSession = state.sessions.find(s => s.key === p.sessionKey);
      const isMutedSubchat = Boolean(eventSession?.parentKey && eventSession?.muted);
      if (p.state === 'final' && !p.silent && !isMutedSubchat) {
        playSfx('reply');
        const preview = extractText(p.message).replace(/\s+/g, ' ').trim().slice(0, 140) || 'ответ готов';
        notifyUser(
          sessionNotificationTitle(p.sessionKey, p.kind === 'compaction' ? 'сжатие контекста' : 'Kurisu ответила'),
          preview
        );
        const chatRef = getSessionRefUri(eventSession || { key: p.sessionKey });
        const doneNotice = formatChatFinishedNotice({ session: eventSession, sessionKey: p.sessionKey, kind: p.kind, preview, chatRef });
        showNotice(doneNotice.text, 5000, doneNotice.link ? { link: doneNotice.link } : null);
      } else if (p.state !== 'final' && matching.includes(state)) {
        playSfx('error');
        if (p.errorMessage) showNotice('ошибка: ' + p.errorMessage);
      }
      const queueHead = p.state === 'final' ? deferredHead(p.sessionKey) : null;
      const doneSession = state.sessions.find(s => s.key === p.sessionKey);
      if (doneSession) {
        doneSession.hasActiveRun = false;
        syncSessionHeaderContext(doneSession, { force: true });
        draw();
      }
      scheduleSessionsSync();
      await Promise.all(relevant.map(pane => refreshActiveHistory(true, pane)));
      // Silent turns can finish without a persisted assistant message.
      if (queueHead) await resumeDeferredQueue(p.sessionKey, queueHead);
    }
  } catch {}
}

function refreshOpenHistories() {
  for (const pane of panes.values()) {
    if (pane.activeKey && pane.rightView === 'chat') refreshActiveHistory(false, pane);
  }
}

function connectSSE() {
  // Desktop Wails app streams SSE directly from Go via runtime.EventsEmit("amadeus:sse")
  // (bypasses Wails AssetServer's buffered HTTP ResponseWriter!).
  if (getNative() && window.runtime?.EventsOn) {
    if (!state.nativeSseWired) {
      state.nativeSseWired = true;
      window.runtime.EventsOn('amadeus:sse', (msg) => {
        if (!state.authed) return;
        if (msg && msg.event) handleStreamEvent(msg.event, msg.data);
      });
    }
    return;
  }
  if (state.es) state.es.close();
  let sseOpenedOnce = false;
  const esUrl = state.lastSseSeq > 0 ? `/app/api/events?afterSeq=${state.lastSseSeq}` : '/app/api/events';
  const es = new EventSource(esUrl, { withCredentials: true });
  state.es = es;
  es.addEventListener('open', () => {
    if (sseOpenedOnce && state.authed) {
      refreshNodes({ reloadModels: false }).catch(() => {});
      refreshSessions().catch(() => {});
      refreshOpenHistories();
    }
    syncPcApprovals().catch(() => {});
    sseOpenedOnce = true;
  });
  es.addEventListener('tool', (ev) => handleStreamEvent('tool', ev.data));
  es.addEventListener('status', (ev) => handleStreamEvent('status', ev.data));
  es.addEventListener('chat', (ev) => handleStreamEvent('chat', ev.data));
  es.addEventListener('steps', (ev) => handleStreamEvent('steps', ev.data));
  es.addEventListener('subagents', (ev) => handleStreamEvent('subagents', ev.data));
  es.addEventListener('waits', (ev) => handleStreamEvent('waits', ev.data));
  es.addEventListener('events', (ev) => handleStreamEvent('events', ev.data));
  es.addEventListener('question', (ev) => handleStreamEvent('question', ev.data));
  es.addEventListener('mcp_request', (ev) => handleStreamEvent('mcp_request', ev.data));
  es.addEventListener('selfchat', (ev) => handleStreamEvent('selfchat', ev.data));
  es.addEventListener('sessions', (ev) => handleStreamEvent('sessions', ev.data));
  es.addEventListener('nodes', (ev) => handleStreamEvent('nodes', ev.data));
  es.addEventListener('pc-approval', (ev) => handleStreamEvent('pc-approval', ev.data));
  es.addEventListener('draft', (ev) => handleStreamEvent('draft', ev.data));
  es.addEventListener('plugins', (ev) => handleStreamEvent('plugins', ev.data));
  es.addEventListener('mcp-admin', (ev) => handleStreamEvent('mcp-admin', ev.data));
  es.addEventListener('clients', (ev) => handleStreamEvent('clients', ev.data));
  es.addEventListener('web-pages', (ev) => handleStreamEvent('web-pages', ev.data));
}

function wireWindowEdgeGrips() {
  let activeEdge = null;
  let rafPending = false;
  document.querySelectorAll('.win-edge').forEach((el) => {
    el.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      const native = getNative();
      if (!native || state.maximized) return;
      e.preventDefault();
      activeEdge = el.dataset.edge;
      el.setPointerCapture(e.pointerId);
      native.beginResize(activeEdge);
    });
    el.addEventListener('pointermove', () => {
      if (!activeEdge || rafPending) return;
      rafPending = true;
      requestAnimationFrame(() => {
        rafPending = false;
        if (activeEdge) getNative()?.updateResize();
      });
    });
    const finish = () => {
      if (!activeEdge) return;
      activeEdge = null;
      getNative()?.endResize();
      scheduleReflowBurst();
    };
    el.addEventListener('pointerup', finish);
    el.addEventListener('pointercancel', finish);
    el.addEventListener('lostpointercapture', finish);
  });
}

window.addEventListener('paste', (e) => {
  if (state.screen !== 'main' || !state.authed || state.modal) return;
  const cd = e.clipboardData;
  if (!cd) return;
  const files = [];
  if (cd.files && cd.files.length) {
    for (const f of cd.files) files.push(f);
  } else if (cd.items) {
    for (const it of cd.items) {
      if (it.kind === 'file') {
        const f = it.getAsFile();
        if (f) files.push(f);
      }
    }
  }
  if (!files.length) return;
  e.preventDefault();
  const target = state.rightView === 'storage' ? 'storage' : 'chat';
  handleIncomingFiles(files, target);
});

let dragDepth = 0;
window.addEventListener('dragenter', (e) => {
  if (state.screen !== 'main' || !state.authed) return;
  if (!e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault();
  if (state.rightView !== 'storage' && (!state.activeKey || isLegacyActive() || isActiveNodeUnavailable())) return;
  dragDepth++;
  if (!state.dragOver) {
    state.dragOver = true;
    draw();
  }
});
window.addEventListener('dragover', (e) => {
  if (state.screen !== 'main' || !state.authed) return;
  if (!e.dataTransfer?.types?.includes('Files')) return;
  e.preventDefault();
  if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
});
window.addEventListener('dragleave', () => {
  if (dragDepth > 0) dragDepth--;
  if (dragDepth === 0 && state.dragOver) {
    state.dragOver = false;
    draw();
  }
});
window.addEventListener('drop', (e) => {
  dragDepth = 0;
  if (state.dragOver) {
    state.dragOver = false;
    draw();
  }
  if (state.screen !== 'main' || !state.authed) return;
  const files = Array.from(e.dataTransfer?.files || []);
  if (!files.length) return;
  e.preventDefault();
  const target = state.rightView === 'storage' ? 'storage' : 'chat';
  handleIncomingFiles(files, target);
});

window.addEventListener('keydown', (e) => {
  if ((e.ctrlKey || e.metaKey) && !e.altKey) {
    if (e.key === '=' || e.key === '+') {
      e.preventDefault();
      stepFontSize(1);
      return;
    }
    if (e.key === '-') {
      e.preventDefault();
      stepFontSize(-1);
      return;
    }
    if (e.key === '0') {
      e.preventDefault();
      applyFontSize(DEFAULT_FONT_SIZE);
      return;
    }
  }
  if (state.screen === 'splash' && !state.modal && (e.key === 'Enter' || e.key === ' ')) {
    const active = document.activeElement;
    if (active && active.tagName === 'BUTTON') return;
    e.preventDefault();
    enterWorkspace();
    return;
  }
  if (e.key === 'Escape' && visiblePairing()) {
    e.preventDefault();
    hidePairing();
    return;
  }
  if (e.key === 'Escape' && state.modal) {
    e.preventDefault();
    if (state.modal.kind === 'approval') return void respondToPcApproval(state.modal, 'deny');
    if (state.modal.kind === 'help') return void closeHelpModal();
    if (exitViewerFullscreen(state.modal, { closeMediaModal, setModal: (v) => { state.modal = v; }, draw })) return;
    if (state.modal.kind === 'footer-settings') {
      try { state.modal._activePluginSpec?.onClose?.(); } catch {}
      state.modal._activePluginSpec = null;
    }
    state.modal = null;
    draw();
  }
});

async function syncWindowMaximized() {
  const native = getNative();
  if (!native) return;
  try {
    const next = Boolean(await native.isMaximized());
    if (next !== state.maximized) {
      state.maximized = next;
      updateResizeHandlesVisibility();
      draw();
    }
  } catch {}
}

let resizeTimer = null;
const onViewportChange = () => {
  clearTimeout(resizeTimer);
  resizeTimer = setTimeout(() => {
    reflowGridNow(false);
    syncWindowMaximized();
  }, 30);
  scheduleReflowBurst();
};
window.addEventListener('resize', onViewportChange);
window.addEventListener('orientationchange', () => scheduleReflowBurst());
if (window.visualViewport) {
  window.visualViewport.addEventListener('resize', onViewportChange);
}
if (typeof ResizeObserver !== 'undefined') {
  let roRaf = 0;
  const ro = new ResizeObserver(() => {
    if (roRaf) return;
    roRaf = requestAnimationFrame(() => {
      roRaf = 0;
      reflowGridNow(false);
    });
  });
  ro.observe(document.documentElement);
  const surfEl = document.getElementById('surface');
  if (surfEl) ro.observe(surfEl);
}

let lastAutoRefreshAt = Date.now();
function silentAutoRefreshIfStale() {
  if (!state.authed || document.hidden) return;
  checkConnection();
  const now = Date.now();
  if (now - lastAutoRefreshAt < 45_000) return;
  lastAutoRefreshAt = now;
  refreshSessions().catch(() => {});
  refreshOpenHistories();
}

window.addEventListener('pointerup', () => setTimeout(() => { reflowGridNow(false); syncWindowMaximized(); }, 80), { passive: true });

function focusComposerOnActivation() {
  if (isMobileClient() || document.hidden || !document.hasFocus() ||
      state.screen !== 'main' || state.modal || visiblePairing() || editingLayout ||
      (state.sidebarCollapsed && state.narrowSidebarOpen) || document.querySelector('[role="menu"]')) return;

  const composer = frame.getNode('composer')?.el;
  const active = document.activeElement;
  if (!composer || composer.disabled || composer.readOnly || active === composer ||
      active?.matches('input, textarea, select, iframe') || active?.isContentEditable ||
      window.getSelection()?.isCollapsed === false) return;
  composer.focus({ preventScroll: true });
}

function onWindowActivated() {
  scheduleReflowBurst();
  silentAutoRefreshIfStale();
  void checkDesktopRelease();
  void checkWebRelease();
  // Let the activating click finish moving focus before restoring the caret.
  requestAnimationFrame(focusComposerOnActivation);
}

window.addEventListener('focus', onWindowActivated, { passive: true });
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    flushActiveDraft({ keepalive: true });
    rememberAllVisibleChatScrolls();
    chatScrollStore.flush();
    flushCollapsedProjects({ keepalive: true });
    savePaneLayout();
  } else {
    onWindowActivated();
  }
});
window.addEventListener('beforeunload', () => {
  flushActiveDraft({ keepalive: true });
  rememberAllVisibleChatScrolls();
  chatScrollStore.flush();
  flushCollapsedProjects({ keepalive: true });
  savePaneLayout();
});
window.addEventListener('storage', (ev) => {
  if (!ev || !ev.key) return;
  const ownerKey = collapsedProjectsPrefKey(state.me?.owner || '');
  if ((ev.key === ownerKey || (!state.me?.owner && ev.key === LEGACY_COLLAPSED_PROJECTS_KEY)) && !hasPendingCollapsedProjectsSave()) {
    state.collapsedProjects = loadCollapsedProjectsFromStorage(state.me?.owner || '');
    draw();
  }
});

// Global two-finger pinch-to-zoom gesture on touch devices: gradually changes font size anywhere in the app
(() => {
  let pinchStartDist = 0;
  let pinchStartIdx = 0;
  let pinchLastIdx = -1;
  let pinchPendingIdx = -1;
  let pinchRaf = 0;

  // Touch targets stay fixed for the gesture, even when fingers move outside the viewer.
  const viewerPinch = (touches) =>
    Array.from(touches).some(touch => touch.target?.closest?.('.fm-media-viewport'));
  const touchDist = (t0, t1) => Math.hypot(t1.clientX - t0.clientX, t1.clientY - t0.clientY);
  const currentFontIdx = () => {
    const exact = FONT_SIZES.indexOf(state.fontSize);
    if (exact >= 0) return exact;
    let best = 0;
    for (let i = 1; i < FONT_SIZES.length; i++) {
      if (Math.abs(FONT_SIZES[i] - state.fontSize) < Math.abs(FONT_SIZES[best] - state.fontSize)) best = i;
    }
    return best;
  };

  const flushPinch = () => {
    pinchRaf = 0;
    if (pinchPendingIdx < 0 || pinchPendingIdx === pinchLastIdx) return;
    pinchLastIdx = pinchPendingIdx;
    const nextSize = FONT_SIZES[pinchLastIdx];
    applyFontSize(nextSize);
    showNotice(`кегль: ${nextSize}`, 800);
  };

  window.addEventListener(
    'touchstart',
    (e) => {
      if (e.touches && e.touches.length === 2) {
        if (viewerPinch(e.touches)) return;
        const d = touchDist(e.touches[0], e.touches[1]);
        if (d > 8) {
          e.preventDefault();
          pinchStartDist = d;
          pinchStartIdx = currentFontIdx();
          pinchLastIdx = pinchStartIdx;
          pinchPendingIdx = pinchStartIdx;
        }
      }
    },
    { passive: false, capture: true }
  );

  window.addEventListener(
    'touchmove',
    (e) => {
      if (!e.touches || e.touches.length !== 2) return;
      if (viewerPinch(e.touches)) return;
      const d = touchDist(e.touches[0], e.touches[1]);
      if (d <= 8) return;
      e.preventDefault();
      if (pinchStartDist <= 0) {
        pinchStartDist = d;
        pinchStartIdx = currentFontIdx();
        pinchLastIdx = pinchStartIdx;
        pinchPendingIdx = pinchStartIdx;
        return;
      }
      const ratio = d / pinchStartDist;
      const deltaSteps = Math.round(Math.log(ratio) / Math.log(1.085));
      const targetIdx = Math.max(0, Math.min(FONT_SIZES.length - 1, pinchStartIdx + deltaSteps));
      if (targetIdx !== pinchLastIdx && targetIdx !== pinchPendingIdx) {
        pinchPendingIdx = targetIdx;
        if (!pinchRaf) pinchRaf = requestAnimationFrame(flushPinch);
      }
    },
    { passive: false, capture: true }
  );

  const endPinch = (e) => {
    if (!e.touches || e.touches.length < 2) {
      if (pinchRaf) {
        cancelAnimationFrame(pinchRaf);
        flushPinch();
      }
      pinchStartDist = 0;
      pinchLastIdx = -1;
      pinchPendingIdx = -1;
    }
  };
  window.addEventListener('touchend', endPinch, { passive: true, capture: true });
  window.addEventListener('touchcancel', endPinch, { passive: true, capture: true });
})();

// Mobile horizontal swipe left/right between panels in fullscreen (collapsed sidebar) mode
(() => {
  let swActive = false;
  let swMulti = false;
  let swStartX = 0;
  let swStartY = 0;
  let swStartAt = 0;

  window.addEventListener(
    'touchstart',
    (e) => {
      if (!e.touches || e.touches.length !== 1) {
        swMulti = true;
        swActive = false;
        return;
      }
      if (state.screen !== 'main' || state.modal || !state.sidebarCollapsed || paneDrag.ownsTouch(e)) {
        swActive = false;
        return;
      }
      const tag = e.target?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || e.target?.isContentEditable || e.target?.closest?.('.fm-rich-textarea')) {
        swActive = false;
        return;
      }
      const t = e.touches[0];
      swStartX = t.clientX;
      swStartY = t.clientY;
      swStartAt = Date.now();
      swMulti = false;
      swActive = true;
    },
    { passive: true }
  );

  window.addEventListener(
    'touchmove',
    (e) => {
      if (!swActive) return;
      if (e.touches && e.touches.length > 1) {
        swMulti = true;
        swActive = false;
      }
    },
    { passive: true }
  );

  window.addEventListener(
    'touchend',
    (e) => {
      if (!swActive || swMulti) {
        swActive = false;
        return;
      }
      swActive = false;
      const t = e.changedTouches?.[0];
      if (!t || state.screen !== 'main' || state.modal || !state.sidebarCollapsed) return;
      const dx = t.clientX - swStartX;
      const dy = t.clientY - swStartY;
      const dt = Date.now() - swStartAt;
      if (dt > 700 || Math.abs(dx) < 56 || Math.abs(dx) < Math.abs(dy) * 1.6) return;

      if (dx > 0 && !state.narrowSidebarOpen) {
        try {
          document.activeElement?.blur?.();
        } catch {}
        if (isNarrowWindow()) {
          state.narrowSidebarOpen = true;
          draw();
        } else {
          setSidebarCollapsed(false);
        }
      } else if (dx < 0 && state.narrowSidebarOpen) {
        try {
          document.activeElement?.blur?.();
        } catch {}
        state.narrowSidebarOpen = false;
        draw();
      }
    },
    { passive: true }
  );

  window.addEventListener(
    'touchcancel',
    () => {
      swActive = false;
      swMulti = false;
    },
    { passive: true }
  );
})();

// Android WebView hardware Back button integration
window.__amadeusBack = () => {
  if (visiblePairing()) {
    hidePairing();
    return true;
  }
  if (state.voiceRec?.status === 'recording') {
    stopVoiceRecording(true);
    return true;
  }
  if (frame?.menu) {
    frame.closeMenu();
    return true;
  }
  if (state.modal) {
    if (state.modal.kind === 'approval') {
      respondToPcApproval(state.modal, 'deny');
      return true;
    }
    if (state.modal.kind === 'help') {
      closeHelpModal();
      return true;
    }
    if (exitViewerFullscreen(state.modal, { closeMediaModal, setModal: (v) => { state.modal = v; }, draw })) {
      return true;
    }
    state.modal = state.modal.forProjectModal || null;
    draw();
    return true;
  }
  if (editingLayout) { togglePaneEditor(); return true; }
  if (state.screen === 'splash' && state.authed) {
    enterWorkspace();
    return true;
  }
  if (state.chatSearch?.open) {
    closeChatSearch();
    return true;
  }
  if (state.globalSearch?.open) {
    closeGlobalSearch();
    return true;
  }
  if (
    state.rightView === 'web-artifacts' ||
    state.rightView === 'snapshots' ||
    state.rightView === 'artifacts' ||
    state.rightView === 'storage' ||
    state.rightView === 'console' ||
    state.rightView === 'plugins' ||
    state.rightView === 'viewer'
  ) {
    state.navigation.visit('chat', state.activeKey);
    state.rightView = 'chat';
    if (state.sidebarCollapsed) state.narrowSidebarOpen = true;
    savePaneLayout();
    draw();
    if (state.activeKey && !state.loadingHistory) {
      restorePaneChatScroll(state, { fallbackToBottom: true });
    }
    return true;
  }
  if (state.sidebarCollapsed && !state.narrowSidebarOpen) {
    state.narrowSidebarOpen = true;
    draw();
    return true;
  }
  return false;
};

let lastAnim = 0;
function animTick(now) {
  requestAnimationFrame(animTick);
  if (document.hidden || state.screen !== 'splash') return;
  if (now - lastAnim < 50) return;
  lastAnim = now;
  frame.repaint();
}

async function loadAuthenticatedData({ epoch = state.authEpoch, openWorkspaceIfPending = true } = {}) {
  const meRes = await api('/app/api/me');
  if (epoch !== state.authEpoch) return false;
  if (!meRes.owner) throw new Error('missing account');
  state.authed = true;
  state.authChecking = false;
  applyMe(meRes);
  if (paneLayoutRestoredOwner !== state.me.owner) {
    paneLayoutRestoredOwner = state.me.owner;
    restoreSavedPaneLayout(state.me.owner);
  }
  if (!state.pcMount?.connected && state.pcMount?.match && !state.pendingPairing) pollPendingPairing();
  lastMeCheck = Date.now();
  if (state.me.thinkingDefault) state.thinking = state.me.thinkingDefault;
  if (state.modal?.kind === 'login-code') {
    state.modal = null;
  }
  const shouldEnter = openWorkspaceIfPending && (state.pendingEnter || isMobileClient());
  state.pendingEnter = false;
  if (shouldEnter) {
    enterWorkspace();
  } else {
    draw();
  }

  connectSSE();
  syncPcApprovals().catch(() => {});
  pluginRuntime.refreshCatalog({ silent: true }).catch(() => {});
  clientsStore.refresh().catch(() => {});
  state.nodes = null;
  state.nodeModels = {};
  state.models = [];
  refreshNodes().catch(() => {});

  state.loadingSessions = true;
  draw();
  try {
    await refreshSessions();
    if (epoch !== state.authEpoch || !state.authed) return true;
    const restored = await restorePendingPaneViews(epoch);
    if (epoch !== state.authEpoch || !state.authed) return true;
    if (!restored && state.sessions.length && !state.activeKey && !isMobileClient()) {
      await selectSession(state.sessions[0].key);
    }
  } catch {} finally {
    if (epoch === state.authEpoch) {
      state.loadingSessions = false;
      draw();
    }
  }
  return true;
}

function finishUnauthenticatedCheck(epoch) {
  if (epoch !== state.authEpoch) return;
  state.authed = false;
  state.authChecking = false;
  if (state.pendingEnter) {
    state.pendingEnter = false;
    enterWorkspace();
  } else {
    draw();
  }
}

function init() {
  setMarkdownUiHandlers({
    getChatTitle: uri => findChatRefSession(uri)?.title,
    onRedraw: () => draw(),
    onPreviewImage: (file) => {
      if (!file?.url) return;
      openMediaViewer(file);
      draw();
    },
  });
  return _initAsync();
}

function captureInviteFromHash({ redraw = true } = {}) {
  const rawHash = String(window.location.hash || '');
  const m = /^#?(inv_[A-Za-z0-9_-]{20,80})(?:$|[?&#])/.exec(rawHash);
  if (!m) return false;
  const token = m[1];
  try {
    history.replaceState(null, '', window.location.pathname + window.location.search);
  } catch {}
  state.modal = { kind: 'auth-invite', token };
  if (redraw) draw();
  return true;
}

window.addEventListener('hashchange', () => {
  captureInviteFromHash({ redraw: true });
});

async function _initAsync() {
  captureInviteFromHash({ redraw: false });
  await frame.fontReady;
  if (state.fontId !== 'pt-mono') {
    applyFontFamily(state.fontId, { persist: false, repaint: false });
  }
  wireWindowEdgeGrips();

  const native = getNative();
  let desktopHasAuth = true;
  if (native) {
    try {
      state.platform = (await native.getPlatform()) || 'windows';
      state.desktopVersion = String((await native.getAppVersion()) || '').trim();
      state.maximized = Boolean(await native.isMaximized());
      desktopHasAuth = Boolean(await native.hasAuth());
      if (native.consumePendingInvite) {
        try {
          const pendingInvite = await native.consumePendingInvite();
          const parsedPending = extractInviteFromInput(
            typeof pendingInvite === 'string'
              ? pendingInvite
              : (pendingInvite?.token || pendingInvite?.invite || '')
          );
          if (parsedPending?.token) {
            state.modal = { kind: 'auth-invite', token: parsedPending.token };
          }
        } catch {}
      }
      desktopWindowSlot = Number(await window.go?.main?.App?.GetWindowSlot?.()) || 0;
    } catch {
      state.platform = 'windows';
    }
    updateResizeHandlesVisibility();
    syncMinWindowSize();
    native.setAutoApprove(false);
    native.getFolderStatus().then(updatePcStatus).catch(() => {});
    window.runtime?.EventsOn('amadeus:folder', (st) => updatePcStatus(st));
    window.runtime?.EventsOn('amadeus:webview-error', (plugin, code) => {
      const reason = ({
        6: 'сервер недоступен', 7: 'истекло время ожидания', 8: 'неверный ответ сервера',
        9: 'соединение прервано', 10: 'сервер сбросил соединение', 11: 'нет сети',
        12: 'не удалось подключиться к серверу', 13: 'не удалось найти адрес сайта',
        15: 'ошибка перенаправления', 17: 'нужна авторизация', 18: 'нужна авторизация на прокси',
      })[code] || (code >= 1 && code <= 5 ? 'ошибка сертификата' : 'страница не загрузилась');
      showNotice(`webview · ${plugin} · ${reason} (код ${code})`, 8000);
    });
    window.runtime?.EventsOn('amadeus:self-update', (ev) => {
      if (!ev || typeof ev !== 'object') return;
      const stage = String(ev.stage || '');
      sharedState.selfUpdate = {
        busy: stage !== 'error' && stage !== '',
        stage,
        downloaded: Number(ev.downloaded || 0),
        total: Number(ev.total || 0),
        percent: Number(ev.percent || 0),
        message: String(ev.message || ''),
        error: stage === 'error' ? String(ev.message || 'не удалось обновить Amadeus') : '',
      };
      draw();
    });
    window.runtime?.EventsOn('amadeus:download', handleNativeDownloadEvent);
    window.runtime?.EventsOn('amadeus:approval', handleNativeApproval);
    window.runtime?.EventsOn('amadeus:approval-ended', id => {
      const before = localPcApprovals.length;
      removePcApprovalById(id, false);
      if (localPcApprovals.length !== before) {
        draw();
        syncPcApprovals().catch(() => {});
      }
    });
    window.runtime?.EventsOn('amadeus:local-console-data', (ev) => {
      if (!ev?.id || !ev.data) return;
      const pane = localConsoleSessions.get(ev.id);
      if (!pane || pane.console.session?.localId !== ev.id) return;
      const win = consoleFrames.get(pane.paneId);
      if (!win || win.closed) return;
      try {
        win.postMessage(
          { type: 'amadeus-console-local-data', sessionId: ev.id, data: ev.data },
          window.location.origin,
        );
      } catch {}
    });
    window.runtime?.EventsOn('amadeus:local-console-closed', (ev) => {
      if (!ev?.id) return;
      const pane = localConsoleSessions.get(ev.id);
      localConsoleSessions.delete(ev.id);
      if (!pane || pane.console.session?.localId !== ev.id) return;
      const win = consoleFrames.get(pane.paneId);
      if (win && !win.closed) {
        try {
          win.postMessage(
            { type: 'amadeus-console-local-closed', sessionId: ev.id, error: ev.error || '' },
            window.location.origin,
          );
        } catch {}
      }
      consoleFrames.delete(pane.paneId);
      pane.console.session = null;
      pane.console.notice = ev.error || 'соединение закрыто';
      draw();
    });
  } else {
    state.platform = 'web';
  }

  const epoch = state.authEpoch;
  if (native && !desktopHasAuth) {
    state.authed = false;
    state.authChecking = false;
  }

  draw();
  requestAnimationFrame(animTick);

  window.AmadeusKAS1?.loadReel().catch(() => {});
  startMidiIfWanted();
  if (state.modal?.kind === 'auth-invite') {
    draw();
  }

  if (native && !desktopHasAuth) {
    return;
  }

  try {
    await loadAuthenticatedData({ epoch });
  } catch (err) {
    if (epoch !== state.authEpoch) return;
    if (err?.status === 401 && native?.ensureAuth) {
      try {
        await native.ensureAuth();
        if (epoch !== state.authEpoch) return;
        await loadAuthenticatedData({ epoch });
        return;
      } catch {
        finishUnauthenticatedCheck(epoch);
        return;
      }
    }
    if (err?.status === 401) {
      finishUnauthenticatedCheck(epoch);
      return;
    }
    state.authChecking = false;
    state.pendingEnter = false;
    draw();
    showNotice('ошибка загрузки: ' + err.message, 10000);
  }
}

init();
