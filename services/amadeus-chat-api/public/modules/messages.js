import { buildMessageTrayPlan, emitMessageTrayItems } from './message-tray.js';
import {
  getWebLinkOpenersVersion,
  hasCustomWebLinkOpener,
  openExternalAppLink,
  openWebLink,
  openWebLinkExternal,
  parseExternalAppUrl,
} from './web-links.js';
import { resolveArtifactMediaFile, resolveArtifactTextFile } from './media-viewer.js';
import { highlightQuoteInMessageItems, parseQuoteLabel } from './message-quotes.js';
import { buildMessageSelectionRegion, fitButtonText, fitText, textWidth, wrapWords } from '/app/framemono/index.js';
import { BRAILLE_SPINNER, PALETTE, TYPING_DOTS } from './constants.js';
import { buildStepsDividerItems, formatBytes, formatCountdownCompact, formatElapsed, formatShortTime, formatTokensShort, resolveMessageBubbleBodyWidth, resolveMessageTrackLayout } from './formatters.js';
import {
  SHORT_BUBBLE_FRAME_W,
  chatRefLabel,
  extractExplorerLinks,
  getMarkdownBlockRenderersVersion,
  hasMarkdownBlockRenderer,
  parseMessageBlocks,
  renderMarkdownBlocksToItems,
} from './markdown.js?v=3.0.12';
import { buildChatSettingsCardItems } from './modals.js?v=3.0.51';
import { describeDeferredQueue, describeServerQueue, QUEUE_STATUS_WAIT } from './deferred-queue.js?v=1.0.2';
import { formatEventScheduleRu } from './event-schedule.js?v=1.0.0';

const messageLayoutCache = new WeakMap();
const wholeMessageCache = new WeakMap();
const MAX_VARIANTS_PER_MSG = 3;
const MAX_WHOLE_VARIANTS_PER_MSG = 3;
const PREVIEW_ROWS = 20;

function filesStateSig(files) {
  if (!Array.isArray(files) || !files.length) return '';
  let out = '';
  for (let i = 0; i < files.length; i++) {
    const f = files[i];
    if (i) out += '|';
    out += `${f?.missing ? 1 : 0}:${f?.kind || ''}:${f?.url || ''}:${f?.previewUrl || ''}:${f?.thumbUrl ? 1 : 0}:${f?.name || ''}:${f?.size || 0}`;
  }
  return out;
}

function artifactsStateSig(arts) {
  if (!Array.isArray(arts) || !arts.length) return '';
  let out = '';
  const n = Math.min(arts.length, 6);
  for (let i = 0; i < n; i++) {
    const a = arts[i];
    if (i) out += '|';
    out += `${a?.missing ? 1 : 0}:${a?.name || ''}:${a?.title || ''}:${a?.size || 0}`;
  }
  return out;
}

function stepsStateSig(steps) {
  if (!Array.isArray(steps) || !steps.length) return '';
  let out = '';
  for (let i = 0; i < steps.length; i++) {
    const s = steps[i];
    if (i) out += '|';
    out += `${s?.status || ''}:${s?.title || ''}`;
  }
  return out;
}

function snapshotRelativeMessageItems(items, fromIdx, baseY) {
  const len = items.length - fromIdx;
  const rel = new Array(len);
  for (let i = 0; i < len; i++) {
    const it = items[fromIdx + i];
    if (it.type === 'selectionRegion') {
      rel[i] = {
        ...it,
        y: it.y - baseY,
        headerY: it.headerY - baseY,
        footerY: it.footerY - baseY,
        footerEndY: it.footerEndY - baseY,
        rows: Array.isArray(it.rows) ? it.rows.map((r) => ({ ...r, y: r.y - baseY })) : [],
        frameRows: Array.isArray(it.frameRows) ? it.frameRows.map((ry) => ry - baseY) : [],
        rowMap: undefined,
      };
    } else if (it.type === 'rich' && Array.isArray(it.runs)) {
      rel[i] = { ...it, y: it.y - baseY, runs: it.runs.map((r) => ({ ...r })) };
    } else {
      rel[i] = { ...it, y: it.y - baseY };
    }
  }
  return rel;
}

function emitShiftedCachedItems(dest, relItems, yOff) {
  for (let i = 0; i < relItems.length; i++) {
    const it = relItems[i];
    if (it.type === 'selectionRegion') {
      dest.push({
        ...it,
        y: it.y + yOff,
        headerY: it.headerY + yOff,
        footerY: it.footerY + yOff,
        footerEndY: it.footerEndY + yOff,
        rows: it.rows.map((r) => ({ ...r, y: r.y + yOff })),
        frameRows: it.frameRows.map((ry) => ry + yOff),
        rowMap: undefined,
      });
    } else if (it.type === 'rich' && Array.isArray(it.runs)) {
      dest.push({ ...it, y: it.y + yOff, runs: it.runs.map((r) => ({ ...r })) });
    } else {
      dest.push({ ...it, y: it.y + yOff });
    }
  }
}

const PREVIEWABLE_FILE_EXT_RE =
  /\.(?:md|markdown|txt|json|jsonl|log|csv|tsv|yml|yaml|toml|ini|cfg|conf|js|mjs|cjs|ts|tsx|jsx|cs|csproj|sln|gd|tscn|tres|py|go|rs|c|cc|cpp|h|hpp|java|kt|rb|php|sh|bash|zsh|ps1|bat|cmd|sql|html|htm|css|scss|xml|svg)$/i;

function cleanFileUrlToPath(url) {
  let p = String(url || '')
    .replace(/^file:\/\/\/(?=[A-Za-z]:)/i, '')
    .replace(/^file:\/\//i, '')
    .replace(/#.*$/, '');
  try {
    p = decodeURIComponent(p);
  } catch {}
  return p.replace(/^\/+(?=[A-Za-z]:[\\/])/, '');
}

const BUILTIN_TOOL_SHORT = {
  read_file: 'read',
  view_file: 'read',
  edit_file: 'edit',
  replace_file_content: 'edit',
  multi_replace_file_content: 'edit',
  str_replace_editor: 'edit',
  apply_patch: 'patch',
  write_file: 'write',
  write_to_file: 'write',
  create_file: 'write',
  delete_file: 'delete',
  remove_file: 'delete',
  run_command: 'bash',
  gateway_exec: 'bash',
  command_status: 'bash',
  bash: 'bash',
  list_dir: 'list',
  find_by_name: 'find',
  grep_search: 'grep',
  search_web: 'web',
  web_search: 'web',
  web_fetch: 'fetch',
  invoke_subagent: 'subagent',
  define_subagent: 'subagent',
  manage_subagents: 'subagent',
  run_workflow: 'workflow',
  read_terminal: 'terminal',
};

export function formatToolsSummary(tools) {
  if (!Array.isArray(tools) || !tools.length) return '';
  const pcTools = [];
  const otherTools = [];
  const seenPc = new Set();
  const seenOther = new Set();
  for (const raw of tools) {
    const name = String(raw || '').trim();
    if (!name) continue;
    const low = name.toLowerCase();
    if (/^bash(?:\s*:|$)/.test(low)) {
      if (!seenOther.has('bash')) {
        seenOther.add('bash');
        otherTools.push('bash');
      }
      continue;
    }
    const isPc = /^(?:mcp_(?:amadeus-pc|pc)_|(?:amadeus-pc|pc):|amadeus_)/.test(low);
    if (isPc) {
      const short = low
        .replace(/^mcp_(?:amadeus-pc|pc)_/, '')
        .replace(/^(?:amadeus-pc|pc):/, '')
        .replace(/^amadeus_/, '')
        .replace(/[_-]+/g, ' ')
        .trim();
      if (short && !seenPc.has(short)) {
        seenPc.add(short);
        pcTools.push(short);
      }
      continue;
    }
    const short = BUILTIN_TOOL_SHORT[low] || low.replace(/^mcp_/, '').replace(/[_-]+/g, ' ').trim();
    if (short && !seenOther.has(short)) {
      seenOther.add(short);
      otherTools.push(short);
    }
  }
  const parts = [];
  if (pcTools.length) parts.push(`pc: ${pcTools.join(', ')}`);
  if (otherTools.length) parts.push(otherTools.join(', '));
  return parts.join(' · ');
}

function measureRenderedItemsWidth(arr) {
  let maxW = 0;
  for (let i = 0; i < arr.length; i++) {
    const it = arr[i];
    if (!it || it.hitOnly) continue;
    let w = 0;
    if (it.type === 'rich' && Array.isArray(it.runs)) {
      if (it.runs.length === 1 && it.runs[0]?.text === ' ') {
        w = 0;
      } else {
        for (let j = 0; j < it.runs.length; j++) {
          w += textWidth(String(it.runs[j]?.text || ''));
        }
      }
    } else if (it.type === 'text' || it.type === 'button' || it.type === 'link') {
      w = textWidth(String(it.text || '').trimEnd());
    } else if (it.type === 'image' || it.type === 'video' || it.type === 'iframe' || it.type === 'box') {
      w = Number(it.width || 0);
    }
    const rightEdge = (Number(it.x) || 0) + w;
    if (rightEdge > maxW) maxW = rightEdge;
  }
  return maxW;
}

function playbackTime(seconds) {
  const whole = Math.floor(seconds);
  return Math.floor(whole / 60) + ':' + String(whole % 60).padStart(2, '0');
}

function applyMessageTextBg(items, fromIdx, bg) {
  if (!bg) return;
  for (let i = fromIdx; i < items.length; i++) {
    const it = items[i];
    if (!it || it.hitOnly || it.bg || it.textBg) continue;
    if (it.type === 'rich' || it.type === 'text' || it.type === 'button' || it.type === 'link' || it.type === 'menu') {
      it.textBg = bg;
    }
  }
}

function addMessageFooter(items, idx, y, innerW, alignRight, color, menu, media, timestamp, toggle, maxWidth = 0) {
  const edge = alignRight ? Math.max(4, innerW - 2) : 1;
  const fullAvailable = alignRight ? edge : Math.max(1, innerW - 2);
  const available = maxWidth > 0 ? Math.min(fullAvailable, Math.max(16, maxWidth)) : fullAvailable;
  const fields = [];
  if (menu) fields.push({ id: `mact-${idx}`, type: 'menu', compact: true, text: '[···]', options: menu, label: 'действия с сообщением' });
  fields.push(...media);
  if (timestamp) fields.push({ id: `mts-${idx}`, type: 'text', text: timestamp });
  if (toggle) fields.push(toggle);

  let x = edge;
  const place = (part) => {
    const width = textWidth(part.text);
    items.push({ ...part, color: part.color ?? color, width, x: alignRight ? x - width + 1 : x, y });
    x += alignRight ? -width : width;
  };
  place({ id: `mfl-${idx}`, type: 'text', text: alignRight ? '─╯' : '╰─' });
  fields.forEach((field, i) => {
    const used = Math.abs(x - edge);
    if (used + (i ? 1 : 0) + textWidth(field.text) > available) {
      y++;
      x = edge;
    } else if (i) {
      place({ id: `mf-div-${idx}-${i}`, type: 'text', text: '─' });
    }
    place(field);
  });
  const fill = Math.min(timestamp || toggle ? 6 : 8, available - Math.abs(x - edge));
  if (fill > 0) place({ id: `mf-${idx}`, type: 'text', text: '─'.repeat(fill) });
  return y;
}

export function buildMessageItems(ctx, innerW, viewH) {
  const {
    state,
    draw,
    showNotice,
    getNative,
    activeSession,
    selectSession,
    isSelfChatActive,
    getQueueForSession,
    sendQueuedItemNow,
    toggleQueuedItemMode,
    restoreQueuedItemToComposer,
    removeQueuedItem,
    cancelWait,
    openEventConfigModal,
    openEditSelfChatModal,
    editSelfChatMessage,
    deleteSelfChatMessage,
    forwardMessageToSelfChat,
    jumpToSelfChatOrigin,
    openForkModal,
    performTimeLeap,
    openExplorerLink,
    openConversationLink,
    openChatRef,
    openArtifactsView,
    openStorageView,
    loadStorageDir,
    openMarkdownArtifactByPath,
    openMarkdownArtifactModal,
    openCloudFileByPath,
    downloadMediaFile,
    openMediaViewer,
    copyCode,
    copyMessageRefLink,
    openAskQuestionModal,
  } = ctx;
  const items = [];
  let y = 0;

  if (state.loadingHistory || (state.loadingSessions && !state.activeKey)) {
    const boxW = Math.max(26, Math.min(innerW - 4, 44));
    const boxH = 5;
    const boxX = Math.max(2, Math.floor((innerW - boxW) / 2));
    const boxY = Math.max(1, Math.floor((viewH - boxH) / 2));
    const spin = BRAILLE_SPINNER[state.animFrame % BRAILLE_SPINNER.length];
    const dots = TYPING_DOTS[Math.floor(state.animFrame / 3) % TYPING_DOTS.length];
    const msg = `${spin} загрузка диалога${dots}`;
    items.push(
      {
        id: 'loading-box',
        type: 'box',
        x: boxX,
        y: boxY,
        width: boxW,
        height: boxH,
        title: 'Amadeus',
        color: PALETTE.line,
        titleColor: PALETTE.muted,
      },
      {
        id: 'loading-text',
        type: 'rich',
        x: boxX + Math.max(2, Math.floor((boxW - textWidth(msg)) / 2)),
        y: boxY + 2,
        width: Math.max(10, boxW - 4),
        runs: [
          { text: `${spin} `, color: PALETTE.amber },
          { text: `загрузка диалога${dots}`, color: PALETTE.foreground },
        ],
      }
    );
    return { items, contentRows: Math.max(viewH, boxY + boxH + 2) };
  }

  if (!state.activeKey) {
    const msg = 'чат не выбран';
    const boxW = Math.max(22, Math.min(innerW - 4, textWidth(msg) + 10));
    const boxH = 5;
    const boxX = Math.max(2, Math.floor((innerW - boxW) / 2));
    const boxY = Math.max(1, Math.floor((viewH - boxH) / 2));
    items.push(
      {
        id: 'welcome-box',
        type: 'box',
        x: boxX,
        y: boxY,
        width: boxW,
        height: boxH,
        title: 'Amadeus',
        color: PALETTE.line,
        titleColor: PALETTE.muted,
      },
      {
        id: 'whint-0',
        type: 'text',
        x: boxX + Math.max(2, Math.floor((boxW - textWidth(msg)) / 2)),
        y: boxY + 2,
        width: Math.max(10, boxW - 4),
        text: msg,
        color: PALETTE.muted,
      }
    );
    return { items, contentRows: Math.max(viewH, boxY + boxH + 2) };
  }

  const deferredMessages = getQueueForSession(state.activeKey);
  const pendingWaits = Array.isArray(state.pendingWaits) ? state.pendingWaits : [];
  const pendingEvents = Array.isArray(state.pendingEvents) ? state.pendingEvents : [];
  const hasPendingQuestion = Boolean(state.pendingQuestion?.questions?.length);
  const pendingMcp = state.pendingMcpRequest && state.pendingMcpRequest.name ? state.pendingMcpRequest : null;
  const hasUserPromptWait = hasPendingQuestion || Boolean(pendingMcp);
  if (!state.messages.length && !state.streamingRunId && !state.queuedTurns.length && !deferredMessages.length && !pendingWaits.length && !pendingEvents.length && !hasUserPromptWait) {
    if (isSelfChatActive()) {
      const msg = 'записная книжка';
      const boxW = Math.max(24, Math.min(innerW - 4, textWidth(msg) + 10));
      const boxH = 5;
      const boxX = Math.max(2, Math.floor((innerW - boxW) / 2));
      const boxY = Math.max(1, Math.floor((viewH - boxH) / 2));
      items.push(
        {
          id: 'welcome-box',
          type: 'box',
          x: boxX,
          y: boxY,
          width: boxW,
          height: boxH,
          title: 'самочат',
          color: PALETTE.line,
          titleColor: PALETTE.muted,
        },
        {
          id: 'whint-0',
          type: 'text',
          x: boxX + Math.max(2, Math.floor((boxW - textWidth(msg)) / 2)),
          y: boxY + 2,
          width: Math.max(10, boxW - 4),
          text: msg,
          color: PALETTE.muted,
        }
      );
      return { items, contentRows: Math.max(viewH, boxY + boxH + 2) };
    }

    const s = activeSession();
    const availW = Math.max(28, innerW - 4);
    const probe = buildChatSettingsCardItems(ctx, {
      session: s,
      maxWidth: availW,
      offsetX: 0,
      offsetY: 0,
      title: 'новый диалог',
      idPrefix: 'empty-cs',
      showClose: false,
      isModal: false,
      borderColor: PALETTE.line,
      titleColor: PALETTE.muted,
    });
    if (probe) {
      const boxX = Math.max(1, Math.floor((innerW - probe.width) / 2));
      const boxY = Math.max(1, Math.floor((viewH - probe.height) / 2));
      const placed = buildChatSettingsCardItems(ctx, {
        session: s,
        maxWidth: availW,
        offsetX: boxX,
        offsetY: boxY,
        title: 'новый диалог',
        idPrefix: 'empty-cs',
        showClose: false,
        isModal: false,
        borderColor: PALETTE.line,
        titleColor: PALETTE.muted,
      });
      if (placed) {
        items.push(...placed.items);
        return { items, contentRows: Math.max(viewH, boxY + placed.height + 2) };
      }
    }
  }

  const list = [...state.messages];
  if (state.streamingRunId) {
    const dots = TYPING_DOTS[Math.floor(state.animFrame / 3) % TYPING_DOTS.length];
    const spin = BRAILLE_SPINNER[state.animFrame % BRAILLE_SPINNER.length];
    const liveStatus = String(state.streamingStatus || '').trim();
    const hasLiveContent = Boolean(String(state.streamingText || '').trim() || state.streamingSteps?.length);
    if (!hasUserPromptWait || hasLiveContent) {
      list.push({
        role: liveStatus === 'сжатие контекста…' ? 'system' : 'assistant',
        kind: liveStatus === 'сжатие контекста…' ? 'compaction' : 'chat',
        text: state.streamingText || '',
        liveStatus: liveStatus || (state.streamingText ? '' : `ожидание ответа${dots}`),
        liveSpin: spin,
        startedAt: Number(state.streamingStartedAt || 0),
        tools: [...state.activeTools],
        steps: state.streamingSteps.length ? [...state.streamingSteps] : undefined,
        streaming: true,
        pausedForUserWait: hasUserPromptWait,
      });
    }
  }
  if (hasPendingQuestion) {
    list.push({
      role: 'system',
      kind: 'wait',
      wait: { id: 'pending-question', kind: 'question' },
      timestamp: 0,
    });
  }
  if (pendingMcp) {
    list.push({
      role: 'system',
      kind: 'wait',
      wait: { id: 'pending-mcp', kind: 'mcp', name: pendingMcp.name, label: pendingMcp.label || '' },
      timestamp: 0,
    });
  }
  function addQueuedMessage(qItem, canSendNow, queueMeta = null) {
    list.push({
      role: 'user',
      text: qItem.text,
      files: qItem.files || [],
      queued: true,
      queueId: qItem.id,
      queueError: qItem.error,
      queueStatus: queueMeta?.statusLabel || '',
      queueSeparate: Boolean(queueMeta?.separate),
      canToggleQueueMode: Boolean(queueMeta?.canToggleSeparate),
      canSendNow,
      timestamp: qItem.createdAt,
    });
  }
  for (const entry of describeServerQueue(state.queuedTurns)) addQueuedMessage(entry.item, false, entry);
  const deferredReason = String(state.streamingStatus || '').trim() === 'сжатие контекста…' ? 'compacting' : 'chat_busy';
  for (const entry of describeDeferredQueue(deferredMessages, { reason: deferredReason })) addQueuedMessage(entry.item, true, entry);
  for (const ev of pendingEvents) {
    list.push({
      role: 'system',
      kind: 'event',
      event: ev,
      timestamp: ev.createdAt || 0,
    });
  }
  for (const w of pendingWaits) {
    list.push({
      role: 'system',
      kind: 'wait',
      wait: w,
      timestamp: w.createdAt || 0,
    });
  }

  const curWs = activeSession()?.workspace || { mode: 'none' };
  const { trackW, offsetX: trackOffsetX } = resolveMessageTrackLayout(innerW);
  const contentW = Math.max(20, trackW - 3);
  const leftBubbleBodyW = resolveMessageBubbleBodyWidth(trackW, { alignRight: false });
  const rightBubbleBodyW = resolveMessageBubbleBodyWidth(trackW, { alignRight: true });
  const myNick = state.me?.username || 'вы';
  const rowMap = [];
  const hl = state.highlightMsg;
  const rawSearchQ = state.chatSearch?.open ? String(state.chatSearch.query || '').trim() : '';
  const searchHighlight = rawSearchQ
    ? {
        needleLower: rawSearchQ.toLowerCase(),
        activeIndex: Number(state.chatSearch.activeIndex || 0),
        counter: { n: 0 },
        matchRows: [],
      }
    : null;

  const canOpenDeviceFile = (path, personal) => {
    if (personal || !/^(?:[a-z]:[\\/]|\/)/i.test(path)) return false;
    const native = getNative();
    if (!native) return state.me?.devices?.some(d => d.online || d.mcpOnline);
    return native.ownerFile && /\.(?:png|gif|jpe?g|webp|bmp|avif|mp4|mov|webm|m4v)$/i.test(path);
  };
  const extractCloudRelPath = (cleanFilePath, ownerId) => {
    const norm = String(cleanFilePath || '').replace(/\\/g, '/');
    if (/^\/(?:repo|files)\//.test(norm)) {
      return norm.replace(/^\/(?:repo|files)\/+/, '');
    }
    const markers = ownerId ? [`/users/${ownerId}/`, `/user-repos/${ownerId}/`] : [];
    for (const mk of markers) {
      const idx = norm.indexOf(mk);
      if (idx >= 0) return norm.slice(idx + mk.length).replace(/^\/+/, '');
    }
    return '';
  };
  const matchFileCandidate = (candidates, cleanFilePath, relPath, baseNameLower) => {
    if (!Array.isArray(candidates) || !candidates.length) return null;
    const normClean = String(cleanFilePath || '').replace(/\\/g, '/').toLowerCase();
    const normRel = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
    if (normRel) {
      for (const f of candidates) {
        if (!f || f.missing || (!f.url && !f.previewUrl)) continue;
        const fRel = String(f.relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
        if (fRel && fRel === normRel) return f;
        const fAbs = String(f.absPath || '').replace(/\\/g, '/').toLowerCase();
        if (fAbs && (fAbs === normClean || fAbs.endsWith('/' + normRel))) return f;
      }
    }
    if (baseNameLower) {
      for (const f of candidates) {
        if (!f || f.missing || (!f.url && !f.previewUrl)) continue;
        if (String(f.name || '').trim().toLowerCase() === baseNameLower) return f;
      }
    }
    return null;
  };
  const findAttachmentForPath = (cleanFilePath, msg, ownerId) => {
    const relPath = extractCloudRelPath(cleanFilePath, ownerId);
    const baseNameLower = (cleanFilePath.split(/[\\/]/).pop() || '').trim().toLowerCase();
    if (!relPath && !baseNameLower) return null;
    const direct = matchFileCandidate(msg?.files, cleanFilePath, relPath, baseNameLower);
    if (direct) return direct;
    const msgs = Array.isArray(state.messages) ? state.messages : [];
    for (let mi = msgs.length - 1; mi >= 0; mi--) {
      if (msgs[mi] === msg) continue;
      const hit = matchFileCandidate(msgs[mi]?.files, cleanFilePath, relPath, baseNameLower);
      if (hit) return hit;
    }
    const pendingHit = matchFileCandidate(state.pendingAttachments, cleanFilePath, relPath, baseNameLower);
    if (pendingHit) return pendingHit;
    const artHit = matchFileCandidate(state.artifacts, cleanFilePath, relPath, baseNameLower);
    if (artHit) return artHit;
    return null;
  };
  const openMatchedAttachment = (hit) => {
    if (!hit) return false;
    const normalized = {
      source: hit.source || 'cloud',
      ...hit,
      url: hit.url || hit.previewUrl || '',
    };
    const mediaFile = resolveArtifactMediaFile(normalized);
    if (mediaFile) {
      state.modal = { kind: 'media-preview', file: mediaFile, artifact: normalized.id ? normalized : null };
      draw();
      return true;
    }
    const textFile = resolveArtifactTextFile(normalized);
    if (textFile) {
      state.modal = { kind: 'media-preview', file: textFile, artifact: normalized.id ? normalized : null };
      draw();
      return true;
    }
    if (normalized.url) {
      state.modal = { kind: 'artifact-detail', artifact: normalized };
      draw();
      return true;
    }
    return false;
  };
  const openInlineOrCardLink = (rawUrl, label = '', msg = null) => {
    const url = String(rawUrl || '').trim();
    if (!url) return;
    const ownerId = state.me?.owner || '';
    if (state.snapshotMode) {
      if (/^https?:\/\//i.test(url)) {
        openWebLink(url);
      } else if (/^file:\/\//i.test(url)) {
        const cleanFilePath = cleanFileUrlToPath(url);
        const hit = findAttachmentForPath(cleanFilePath, msg, ownerId);
        if (hit) openMatchedAttachment(hit);
      } else if (parseExternalAppUrl(url)) {
        openExternalAppLink(url);
      }
      return;
    }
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
      openExplorerLink({ path: target, label: label || target });
    } else if (/^file:\/\//i.test(url)) {
      const cleanFilePath = cleanFileUrlToPath(url);
      const baseName = cleanFilePath.split(/[\\/]/).pop() || '';
      const isPreviewable = PREVIEWABLE_FILE_EXT_RE.test(cleanFilePath);
      const storageMarkers = ownerId ? [`/users/${ownerId}`, `/user-repos/${ownerId}`] : [];
      const matchedStorageMarker = storageMarkers.find((mk) => cleanFilePath.includes(mk)) || '';
      const inPersonalStorage = Boolean(matchedStorageMarker);
      const isSandboxPersonal = /^\/(?:repo|files)\//.test(cleanFilePath);
      const isSandboxPath = isSandboxPersonal || /^\/project-\d+\//.test(cleanFilePath);
      if (inPersonalStorage || isSandboxPersonal) {
        const matched = findAttachmentForPath(cleanFilePath, msg, ownerId);
        if (matched && openMatchedAttachment(matched)) return;
      }
      if (inPersonalStorage && !/\.(?:md|markdown)$/i.test(cleanFilePath)) {
        if (openCloudFileByPath) {
          openCloudFileByPath(cleanFilePath, label || baseName);
          return;
        }
        const rel = cleanFilePath.slice(cleanFilePath.indexOf(matchedStorageMarker) + matchedStorageMarker.length).replace(/^\/+/, '');
        const parts = rel ? rel.split('/') : [];
        const dirRel = parts.length > 1 ? parts.slice(0, -1).join('/') : '.';
        openStorageView?.(dirRel, rel);
      } else if (isSandboxPersonal && !isPreviewable) {
        if (openCloudFileByPath) {
          openCloudFileByPath(cleanFilePath, label || baseName);
          return;
        }
        const rel = cleanFilePath.replace(/^\/(?:repo|files)\/+/, '');
        const parts = rel ? rel.split('/') : [];
        const dirRel = parts.length > 1 ? parts.slice(0, -1).join('/') : '.';
        openStorageView?.(dirRel, rel);
      } else if (isPreviewable || canOpenDeviceFile(cleanFilePath, inPersonalStorage || isSandboxPath)) {
        openMarkdownArtifactByPath(cleanFilePath, label || baseName);
      } else if (!isSandboxPath && getNative()?.openInExplorer) {
        openExplorerLink({ path: cleanFilePath, label: baseName || cleanFilePath });
      } else {
        navigator.clipboard?.writeText(cleanFilePath).catch(() => {});
        showNotice(`путь скопирован: ${cleanFilePath}`);
      }
    } else if (parseExternalAppUrl(url)) {
      openExternalAppLink(url);
    }
  };

  // Precompute nearest previous/next user entryId in O(N) instead of O(N^2)
  const isTurnUserEntry = (msg) =>
    msg.role === 'user' && msg.kind !== 'context' && msg.kind !== 'question_answer' && msg.kind !== 'mcp_decision' && msg.entryId;
  const prevUserIds = new Array(list.length);
  const nextUserIds = new Array(list.length);
  let lastUserEid = null;
  for (let i = 0; i < list.length; i++) {
    prevUserIds[i] = lastUserEid;
    if (isTurnUserEntry(list[i])) lastUserEid = list[i].entryId;
  }
  const isKurisuReply = m => m.role === 'assistant' ||
    (m.role === 'user' && m.origin?.source === 'agent') ||
    (isSelfChatActive() && m.origin?.role === 'assistant');
  let latestReply = -1;
  let nextUserEid = null;
  for (let i = list.length - 1; i >= 0; i--) {
    const message = list[i];
    if (latestReply < 0 && message.kind !== 'context' && message.text && isKurisuReply(message)) latestReply = i;
    nextUserIds[i] = nextUserEid;
    if (isTurnUserEntry(list[i])) nextUserEid = list[i].entryId;
  }

  const liveIndicatorIds = [];
  const perfCounters = ctx.perfCounters || null;
  const curSessForCache = activeSession();
  const capsForCache = curSessForCache?.capabilities || {
    fork: curSessForCache?.source !== 'agy',
    rewind: curSessForCache?.source !== 'agy',
  };
  const selfChatForCache = isSelfChatActive();
  const deviceOnlineSig = getNative() ? 'N' : state.me?.devices?.some(d => d.online || d.mcpOnline) ? '1' : '0';
  const cacheEnvPrefix = `${trackW}|${selfChatForCache ? 1 : 0}|${myNick}|${state.snapshotMode ? 1 : 0}|${state.me?.owner || ''}|${capsForCache.fork ? 1 : 0}${capsForCache.rewind ? 1 : 0}|${deviceOnlineSig}|${curWs?.mode || ''}|${state.pcMount?.localPath || ''}|${PALETTE.background}|${PALETTE.cardBg}|${PALETTE.line}|${PALETTE.foreground}|${PALETTE.userAccent}|${PALETTE.muted}|${PALETTE.dim}|${PALETTE.codeInk}|${PALETTE.light}|${PALETTE.green}|${PALETTE.amber}|${PALETTE.negative}|${new Date().toDateString()}|mbr${getMarkdownBlockRenderersVersion()}|wlo${getWebLinkOpenersVersion()}`;

  let lastMsgNum = 0;
  for (let idx = 0; idx < list.length; idx++) {
    const m = list[idx];
    if (m.kind === 'context') continue; // Legacy synthetic entries from older servers.
    const isUser = m.role === 'user';
    const isQueued = Boolean(m.queued);
    const isCompaction = (m.kind === 'compaction' || m.kind === 'transfer') && m.role === 'system';
    const isWait = m.kind === 'wait' && m.role === 'system' && Boolean(m.wait);
    const isEvent = m.kind === 'event' && m.role === 'system' && Boolean(m.event);
    const msgNum =
      !isCompaction && !isWait && !isEvent && !isQueued && !m.streaming
        ? Number.isSafeInteger(m.num) && m.num > 0
          ? m.num
          : lastMsgNum + 1
        : 0;
    if (msgNum > 0) lastMsgNum = msgNum;
    const isHighlighted =
      Boolean(hl) &&
      !isQueued &&
      !m.streaming &&
      ((hl.num && msgNum && Number(hl.num) === Number(msgNum)) ||
        (hl.entryId && m.entryId && hl.entryId === m.entryId) ||
        (hl.timestamp && m.timestamp && Number(hl.timestamp) === Number(m.timestamp) && String(m.text || '').trim() === String(hl.text || '').trim()));

    const speechKey = JSON.stringify([state.activeKey, m.entryId || [idx, m.timestamp]]);
    const player = ctx.speechPlayer;
    const bodyKey = JSON.stringify([state.activeKey, m.streaming ? 'stream:' + state.streamingRunId :
      isQueued ? 'queue:' + m.queueId : m.entryId || [m.timestamp, idx]]);
    // A live answer and its saved copy follow the same turn-starting user entry.
    const question = list[idx - 1];
    const foldAnchor = prevUserIds[idx] || (question?.role === 'user' && question.entryId ? question.entryId : null);
    const foldKey = m.role === 'assistant' && foldAnchor
      ? JSON.stringify([state.activeKey, 'reply', foldAnchor])
      : bodyKey;
    const highlightQuote = isHighlighted && hl?.quote ? String(hl.quote) : '';
    const expanded = highlightQuote ? true : (state.messageBodyExpansion?.get(foldKey) ?? (idx === latestReply));
    const copiedThis = state.copiedCodeKey && state.copiedCodeKey.startsWith(`m${idx}-`) ? state.copiedCodeKey : '';
    const canCacheWhole = !isEvent &&
      !isCompaction && !isWait &&
      !isQueued &&
      !m.streaming &&
      !rawSearchQ &&
      !highlightQuote &&
      player?.key !== speechKey;

    let wholeCacheKey = '';
    let wholeFilesSig = '';
    let wholeArtifactsSig = '';
    let wholeStepsSig = '';
    if (canCacheWhole) {
      wholeFilesSig = filesStateSig(m.files);
      wholeArtifactsSig = artifactsStateSig(m.artifacts);
      wholeStepsSig = stepsStateSig(m.steps);
      wholeCacheKey = `${cacheEnvPrefix}|${idx}|${msgNum}|${isHighlighted ? 1 : 0}|${expanded ? 1 : 0}|${copiedThis}|${prevUserIds[idx] || ''}|${nextUserIds[idx] || ''}|${m.model || ''}|${m.thinkingLevel || ''}|${m.origin?.sessionKey || ''}|${m.origin?.sessionTitle || ''}|${m.origin?.source || ''}|${m.origin?.role || ''}`;
      const wholeVariants = wholeMessageCache.get(m);
      const hit = wholeVariants?.get(wholeCacheKey);
      if (
        hit &&
        hit.text === m.text &&
        hit.editedAt === m.editedAt &&
        hit.timestamp === m.timestamp &&
        hit.paneRef === state &&
        hit.activeKey === state.activeKey &&
        hit.filesSig === wholeFilesSig &&
        hit.artifactsSig === wholeArtifactsSig &&
        hit.stepsSig === wholeStepsSig &&
        hit.toolsLen === (m.tools?.length || 0) &&
        hit.execsLen === (m.execs?.length || 0) &&
        (!hit.chatLinks.length || !hit.chatLinks.some((link) => chatRefLabel(link.url) !== link.label))
      ) {
        // Refresh LRU order
        wholeVariants.delete(wholeCacheKey);
        wholeVariants.set(wholeCacheKey, hit);
        if (perfCounters) perfCounters.messageCacheHits += 1;
        const msgHeight = Math.max(1, Number(hit.height) || 1);
        rowMap.push({ idx, num: msgNum, entryId: m.entryId || '', timestamp: Number(m.timestamp || 0), text: hit.trimmedText, y, endY: y + msgHeight, height: msgHeight });
        emitShiftedCachedItems(items, hit.relItems, y);
        y += hit.height;
        continue;
      }
    }
    if (perfCounters && !isCompaction && !isWait && !isEvent) perfCounters.messageCacheMisses += 1;

    const msgStartY = y;
    const msgStartItem = items.length;
    let msgHasDynamicBlock = false;
    const trimmedMsgText = String(m.text || '').trim();
    const rowMapEntry = { idx, num: msgNum, entryId: m.entryId || '', timestamp: Number(m.timestamp || 0), text: trimmedMsgText, y, endY: y + 1, height: 1, quoteRow: -1 };
    const finalizeRowMapEntry = () => {
      const endY = Math.max(msgStartY + 1, y);
      rowMapEntry.endY = endY;
      rowMapEntry.height = endY - msgStartY;
    };
    rowMap.push(rowMapEntry);
    if (isEvent) {
      const ev = m.event;
      const railColor = PALETTE.dim;
      const bodyW = leftBubbleBodyW;
      const maxBoxW = Math.max(24, Math.min(contentW, bodyW + 3));
      const schedText = String(ev.scheduleText || formatEventScheduleRu(ev.schedule) || 'событие').trim().toLowerCase();
      const isPaused = ev.enabled === false;
      const rem = !isPaused && ev.nextFireAt ? formatCountdownCompact(ev.nextFireAt) : '';
      const headKind = ev.recurring ? 'событие · повтор' : 'событие';
      const headTitle = isPaused
        ? `${headKind} · пауза`
        : rem
          ? `${headKind} · ${rem}`
          : headKind;

      const headerLeft = fitText(`╭─ ${headTitle} `, Math.max(4, maxBoxW - 2), true);
      const topW = Math.min(maxBoxW, Math.max(SHORT_BUBBLE_FRAME_W, textWidth(headerLeft) + 1));
      const topFill = Math.max(1, topW - textWidth(headerLeft));
      const botW = Math.max(2, Math.min(maxBoxW, SHORT_BUBBLE_FRAME_W));

      items.push({
        id: `ev-${idx}-top`,
        type: 'text',
        x: 1,
        y: y++,
        width: topW,
        text: headerLeft + '─'.repeat(topFill),
        color: railColor,
      });

      const schedLines = wrapWords(schedText, Math.max(10, bodyW - 2)).slice(0, 2);
      const iconChar = isPaused ? '◦' : ev.recurring ? '↻' : '◇';
      const iconColor = isPaused ? PALETTE.dim : PALETTE.amber;
      schedLines.forEach((line, li) => {
        items.push({ id: `ev-${idx}-sr-${li}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor });
        if (li === 0) {
          items.push({ id: `ev-${idx}-ic`, type: 'text', x: 3, y, width: 2, text: `${iconChar} `, color: iconColor });
        }
        items.push({
          id: `ev-${idx}-sc-${li}`,
          type: 'text',
          x: 5,
          y,
          width: Math.max(10, bodyW - 2),
          text: line,
          color: isPaused ? PALETTE.dim : PALETTE.foreground,
        });
        y++;
      });

      const noteText = String(ev.label || ev.prompt || '').replace(/\s+/g, ' ').trim().toLowerCase();
      if (noteText) {
        const noteLines = wrapWords(noteText, Math.max(10, bodyW - 2)).slice(0, 3);
        noteLines.forEach((line, li) => {
          items.push({ id: `ev-${idx}-nr-${li}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor });
          items.push({
            id: `ev-${idx}-nt-${li}`,
            type: 'text',
            x: 5,
            y,
            width: Math.max(10, bodyW - 2),
            text: line,
            color: isPaused ? PALETTE.dim : PALETTE.muted,
          });
          y++;
        });
      }

      if (!state.snapshotMode && openEventConfigModal) {
        items.push(
          { id: `ev-${idx}-br`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor },
          {
            id: `ev-${idx}-cfg`,
            type: 'button',
            x: 5,
            y,
            text: '[настроить]',
            color: PALETTE.muted,
            label: 'настроить событие',
            onActivate: () => openEventConfigModal(state.activeKey, ev),
          }
        );
        y++;
      }

      items.push({
        id: `ev-${idx}-bot`,
        type: 'text',
        x: 1,
        y,
        width: botW,
        text: '╰' + '─'.repeat(Math.max(1, botW - 1)),
        color: railColor,
      });
      applyMessageTextBg(items, msgStartItem, PALETTE.background);
      y += 2;
      finalizeRowMapEntry();
      continue;
    }
    if (isWait) {
      const w = m.wait;
      const railColor = PALETTE.dim;
      const spin = BRAILLE_SPINNER[state.animFrame % BRAILLE_SPINNER.length];
      const bodyW = leftBubbleBodyW;
      const maxBoxW = Math.max(24, Math.min(contentW, bodyW + 3));

      let headTitle = 'ожидание';
      let contentMaxW = 0;
      const timerNoteLines = [];
      const preparedTargets = [];

      if (w.kind === 'question' || w.kind === 'mcp') {
        headTitle = w.kind === 'mcp' ? 'доступ к мсп' : 'вопрос';
        const promptLine =
          w.kind === 'mcp' && w.name
            ? `ожидание ответа · ${String(w.name).trim().toLowerCase()}`
            : 'ожидание ответа';
        for (const line of wrapWords(promptLine, Math.max(10, bodyW - 2)).slice(0, 2)) {
          timerNoteLines.push(line);
          contentMaxW = Math.max(contentMaxW, 4 + textWidth(line));
        }
      } else if (w.kind === 'timer') {
        const rem = formatCountdownCompact(w.fireAt) || 'скоро';
        headTitle = `таймер · ${rem}`;
        const noteText = String(w.label || w.prompt || '').replace(/\s+/g, ' ').trim().toLowerCase() || 'таймер';
        for (const line of wrapWords(noteText, Math.max(10, bodyW - 2)).slice(0, 3)) {
          timerNoteLines.push(line);
          contentMaxW = Math.max(contentMaxW, 4 + textWidth(line));
        }
      } else {
        const targets = Array.isArray(w.targets) ? w.targets : [];
        const total = targets.length;
        const doneCount = targets.filter((t) => t.done).length;
        headTitle = total > 1 ? `ожидание · ${doneCount}/${total}` : 'ожидание';
        const rowAvailW = Math.max(10, bodyW - 2);
        for (const t of targets) {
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
          const rowTotalW = 4 + linkW + (fittedStatus ? textWidth(sep) + textWidth(fittedStatus) : 0);
          contentMaxW = Math.max(contentMaxW, rowTotalW);
          preparedTargets.push({ t, isErr, linkUrl, rawLinkLabel, fittedLink, linkW, sep, fittedStatus });
        }
      }

      const headerLeft = fitText(`╭─ ${headTitle} `, Math.max(4, maxBoxW - 2), true);
      const topW = Math.min(maxBoxW, Math.max(SHORT_BUBBLE_FRAME_W, textWidth(headerLeft) + 1));
      const topFill = Math.max(1, topW - textWidth(headerLeft));
      const botW = Math.max(2, Math.min(maxBoxW, SHORT_BUBBLE_FRAME_W));
      items.push({
        id: `wait-${idx}-top`,
        type: 'text',
        x: 1,
        y: y++,
        width: topW,
        text: headerLeft + '─'.repeat(topFill),
        color: railColor,
      });

      if (w.kind === 'timer' || w.kind === 'question' || w.kind === 'mcp') {
        timerNoteLines.forEach((line, li) => {
          items.push({ id: `wait-${idx}-tr-${li}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor });
          if (li === 0) {
            const spinId = `wait-${idx}-tspin`;
            liveIndicatorIds.push(spinId);
            items.push({
              id: spinId,
              type: 'text',
              x: 3,
              y,
              width: 2,
              text: `${spin} `,
              color: PALETTE.amber,
              _liveMeta: { kind: 'waitSpin' },
            });
          }
          items.push({
            id: `wait-${idx}-tn-${li}`,
            type: 'text',
            x: 5,
            y,
            width: Math.max(10, bodyW - 2),
            text: line,
            color: PALETTE.muted,
          });
          y++;
        });
      } else {
        preparedTargets.forEach(({ t, isErr, linkUrl, rawLinkLabel, fittedLink, linkW, sep, fittedStatus }, ti) => {
          items.push({ id: `wait-${idx}-r-${ti}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor });
          if (t.done) {
            items.push({
              id: `wait-${idx}-ic-${ti}`,
              type: 'text',
              x: 3,
              y,
              width: 2,
              text: `${isErr ? '✕' : '✓'} `,
              color: isErr ? PALETTE.negative : PALETTE.green,
            });
          } else {
            const spinId = `wait-${idx}-sp-${ti}`;
            liveIndicatorIds.push(spinId);
            items.push({
              id: spinId,
              type: 'text',
              x: 3,
              y,
              width: 2,
              text: `${spin} `,
              color: PALETTE.amber,
              _liveMeta: { kind: 'waitSpin' },
            });
          }

          if (!state.snapshotMode && linkUrl && openChatRef) {
            items.push({
              id: `wait-${idx}-lnk-${ti}`,
              type: 'button',
              buttonGroup: Symbol(),
              x: 5,
              y,
              width: Math.max(1, linkW),
              fullHitWidth: true,
              text: rawLinkLabel,
              color: PALETTE.muted,
              label: `открыть ссылку ${rawLinkLabel}`,
              onActivate: () => openChatRef(linkUrl),
            });
          } else {
            items.push({
              id: `wait-${idx}-lnk-${ti}`,
              type: 'text',
              x: 5,
              y,
              width: Math.max(1, linkW),
              text: fittedLink,
              color: PALETTE.muted,
            });
          }

          if (fittedStatus) {
            const stX = 5 + linkW;
            const stW = textWidth(sep) + textWidth(fittedStatus);
            items.push({
              id: `wait-${idx}-st-${ti}`,
              type: 'rich',
              x: stX,
              y,
              width: stW,
              runs: [
                { text: sep, color: PALETTE.dim },
                { text: fittedStatus, color: t.done ? (isErr ? PALETTE.negative : PALETTE.dim) : PALETTE.amber },
              ],
            });
          }
          y++;
        });
      }

      items.push({
        id: `wait-${idx}-bot`,
        type: 'text',
        x: 1,
        y,
        width: botW,
        text: '╰' + '─'.repeat(Math.max(1, botW - 1)),
        color: railColor,
      });
      applyMessageTextBg(items, msgStartItem, PALETTE.background);
      y += 2;
      finalizeRowMapEntry();
      continue;
    }
    if (isCompaction) {
      const isLastItem = idx === list.length - 1;
      const curSess = m.kind === 'transfer' ? activeSession?.() : null;
      const pt = curSess?.pendingTransfer;
      const canCancelTransfer =
        m.kind === 'transfer' &&
        isLastItem &&
        Boolean(pt && pt.fromNodeId && pt.fromEngine && (!pt.noticeEntryId || pt.noticeEntryId === m.entryId)) &&
        !state.streamingRunId;
      const cancelBusy = Boolean(canCancelTransfer && state.cancellingTransferKey === curSess?.key);
      const cancelTxt = cancelBusy ? '[отмена…]' : '[отмена]';
      const cancelW = canCancelTransfer ? textWidth(cancelTxt) : 0;
      const lines = wrapWords(m.text || m.liveStatus, leftBubbleBodyW);
      let lastLineY = y;
      let lastLineW = 0;
      for (const [i, line] of lines.entries()) {
        const isFinalLine = i === lines.length - 1;
        const lineW = textWidth(line);
        const inlineCancel = canCancelTransfer && isFinalLine && lineW + 2 + cancelW <= leftBubbleBodyW;
        lastLineY = y;
        lastLineW = lineW;
        items.push({
          id: `compact-${idx}-${i}`,
          type: 'text',
          x: 1,
          y: y++,
          width: inlineCancel ? lineW : leftBubbleBodyW,
          text: line,
          color: PALETTE.muted,
        });
      }
      if (canCancelTransfer) {
        const inlineCancel = lines.length > 0 && lastLineW + 2 + cancelW <= leftBubbleBodyW;
        items.push({
          id: `transfer-cancel-${idx}`,
          type: 'button',
          x: inlineCancel ? 1 + lastLineW + 2 : 1,
          y: inlineCancel ? lastLineY : y++,
          text: cancelTxt,
          color: PALETTE.muted,
          disabled: cancelBusy,
          label: 'отменить переезд',
          onActivate: () => ctx.cancelTransferDialog?.(curSess.key, m.entryId),
        });
      }
      applyMessageTextBg(items, msgStartItem, PALETTE.background);
      y++;
      finalizeRowMapEntry();
      continue;
    }
    const railColor = isHighlighted ? PALETTE.muted : PALETTE.dim;
    const isAgentOrigin = isUser && m.origin?.source === 'agent';
    const who =
      (isSelfChatActive() && m.origin?.role === 'assistant') || isAgentOrigin
        ? '@kurisu'
        : isUser
          ? myNick
          : '@kurisu';
    const canSpeak = isKurisuReply(m);
    const originTag =
      (isSelfChatActive() || isAgentOrigin) && m.origin?.sessionTitle
        ? ` · из: ${m.origin.sessionTitle}`
        : '';

    // Actions dropdown (···) on finished messages AND queued messages
    let menuOpts = null;
    if (isQueued) {
      const qKey = state.activeKey;
      const qId = m.queueId;
      menuOpts = [
        { text: 'вернуть в поле ввода', onActivate: () => restoreQueuedItemToComposer(qKey, qId) },
        { text: 'удалить', onActivate: () => removeQueuedItem(qKey, qId) },
      ];
      if (m.canToggleQueueMode && toggleQueuedItemMode) {
        menuOpts.unshift({
          text: m.queueSeparate ? 'отправить вместе' : 'отправить ещё позже',
          onActivate: () => toggleQueuedItemMode(qKey, qId),
        });
      }
      if (m.canSendNow || m.queueError) {
        menuOpts.unshift({
          text: m.canSendNow ? 'отправить сейчас' : 'повторить',
          onActivate: () => sendQueuedItemNow(qKey, qId),
        });
      }
    } else if (!m.streaming) {
      const opts = [];
      const rawCopyText = String(m.text || '');
      if (rawCopyText.trim()) {
        opts.push({
          text: 'копировать текст',
          onActivate: () => {
            if (navigator.clipboard?.writeText) {
              navigator.clipboard.writeText(rawCopyText).catch(() => {});
            } else {
              try {
                const ta = document.createElement('textarea');
                ta.value = rawCopyText;
                ta.style.position = 'fixed';
                ta.style.opacity = '0';
                document.body.appendChild(ta);
                ta.select();
                document.execCommand('copy');
                ta.remove();
              } catch {}
            }
            showNotice('текст скопирован');
          },
        });
      }
      if (!state.snapshotMode && !isSelfChatActive() && msgNum > 0 && copyMessageRefLink) {
        opts.push({
          text: 'агентская ссылка',
          onActivate: () => copyMessageRefLink(activeSession(), msgNum),
        });
      }
      if (!state.snapshotMode && canSpeak && rawCopyText.trim()) {
        opts.push({ text: 'озвучить', onActivate: () => ctx.speechPlayer.start(speechKey, rawCopyText) });
      }
      let forkTargetId = null;
      let rewindTargetId = null;
      if (state.snapshotMode) {
        // Read-only snapshot viewer: only text copy is available.
      } else if (isSelfChatActive()) {
        if (m.origin?.sessionKey) {
          opts.push({
            text: 'найти в диалоге',
            onActivate: () => jumpToSelfChatOrigin(m),
          });
        }
        if (m.entryId) {
          opts.push(
            {
              text: 'редактировать',
              onActivate: () => openEditSelfChatModal(m),
            },
            {
              text: 'зачеркнуть',
              disabled: !rawCopyText.trim(),
              onActivate: () => editSelfChatMessage(m.entryId, '~~' + rawCopyText + '~~'),
            },
            {
              text: 'удалить',
              onActivate: () => deleteSelfChatMessage(m.entryId),
            }
          );
        }
      } else {
        if (isAgentOrigin && m.origin?.sessionKey) {
          opts.push({
            text: 'открыть диалог-источник',
            onActivate: () => selectSession?.(m.origin.sessionKey),
          });
        }
        opts.push({
          text: 'отправить в самочат',
          onActivate: () => forwardMessageToSelfChat(m),
        });
        const curSess = activeSession();
        const caps = curSess?.capabilities || {
          fork: curSess?.source !== 'agy',
          rewind: curSess?.source !== 'agy',
        };
        if (isUser && m.entryId) {
          if (m.kind !== 'question_answer' && m.kind !== 'mcp_decision') {
            if (caps.fork) forkTargetId = m.entryId;
            if (caps.rewind) rewindTargetId = m.entryId;
          }
        } else if (!isUser) {
          const prevUserId = prevUserIds[idx];
          const nextUserId = nextUserIds[idx];
          if (caps.fork) forkTargetId = nextUserId || prevUserId || null;
          if (caps.rewind) rewindTargetId = prevUserId || null;
        }
      }
      if (forkTargetId) {
        opts.push({
          text: 'дивергенция',
          onActivate: () => openForkModal(forkTargetId, m.text),
        });
      }
      if (rewindTargetId) {
        opts.push({
          text: 'изменить прошлое',
          onActivate: () => performTimeLeap(rewindTargetId),
        });
      }
      if (opts.length) menuOpts = opts;
    }

    const isSelfAssistant = isSelfChatActive() && m.origin?.role === 'assistant';
    const isInteractionAnswer = isUser && (m.kind === 'question_answer' || m.kind === 'mcp_decision');
    const alignRight = isUser && !isSelfAssistant && !isInteractionAnswer;
    const rightRailX = Math.max(4, trackW - 2);
    const bodyW = alignRight ? rightBubbleBodyW : leftBubbleBodyW;
    const bubbleFrameW = Math.min(alignRight ? rightRailX : contentW, bodyW + 2);

    if (!alignRight && !isUser) {
      const toolsSummary = formatToolsSummary(m.tools);
      const metaW = Math.max(12, bodyW);
      if (toolsSummary) {
        const toolLines = wrapWords(toolsSummary, metaW);
        for (let ti = 0; ti < toolLines.length; ti++) {
          items.push({
            id: `mt-${idx}-${ti}`,
            type: 'text',
            x: 2,
            y,
            width: metaW,
            ellipsis: false,
            marquee: false,
            text: toolLines[ti],
            color: PALETTE.dim,
          });
          y++;
        }
      }
    }

    const maxBubbleTopW = Math.max(22, Math.min(bubbleFrameW, 74));
    let mhItem = null;
    if (alignRight) {
      // Placeholder updated once body + attachments width is known
      mhItem = { id: `mh-${idx}`, type: 'text', x: 1, y, width: 1, text: '', color: railColor };
      items.push(mhItem);
      y++;
    } else {
      const curSess = activeSession();
      const rawMsgModel = m.model || (m.streaming ? curSess?.model || '' : '');
      const rawMsgEffort = m.thinkingLevel || (m.streaming ? state.thinking || curSess?.thinkingLevel || '' : '');
      const shortModel = rawMsgModel
        ? String(rawMsgModel).includes('/')
          ? String(rawMsgModel).split('/').pop()
          : String(rawMsgModel)
        : '';
      const effortTag = rawMsgEffort && rawMsgEffort !== 'off' ? ` · ${rawMsgEffort}` : '';
      const modelMetaTag = !isUser && shortModel ? ` · ${shortModel}${effortTag}` : '';
      const headerTitle = isInteractionAnswer
        ? (m.kind === 'mcp_decision' ? 'доступ к мсп' : 'вопрос')
        : `${who}${modelMetaTag}${originTag}`;
      const headerLeft = fitText(`╭─ ${headerTitle} `, maxBubbleTopW - 3, true);
      const bubbleLineW = isInteractionAnswer
        ? Math.min(maxBubbleTopW, Math.max(textWidth(headerLeft) + 1, SHORT_BUBBLE_FRAME_W))
        : Math.min(maxBubbleTopW, Math.max(textWidth(headerLeft) + 4, 28));
      const ruleFill = Math.max(1, bubbleLineW - textWidth(headerLeft));
      items.push({ id: `mh-${idx}`, type: 'text', x: 1, y, width: bubbleLineW, text: headerLeft + '─'.repeat(ruleFill), color: railColor });
      y++;
    }

    const bodyStartY = y;
    const firstBodyItem = items.length;
    let rightBubbleMaxW = 0;

    const hasFiles = Array.isArray(m.files) && m.files.length > 0;
    const hasArtifacts = Array.isArray(m.artifacts) && m.artifacts.length > 0;
    const explorerLinks = !isUser && !m.streaming ? extractExplorerLinks(m.text, curWs, state.pcMount) : [];
    let displayRawText = explorerLinks.length
      ? String(m.text || '').replace(/\[([^\]]+)\]\(explorer:\/\/[^)]+\)/gi, '').trim()
      : String(m.text || '');
    if (hasFiles && m.files.some((f) => f.kind === 'image') && !/```+\s*carousel/i.test(displayRawText)) {
      displayRawText = displayRawText.replace(/!\[[^\]]*\]\((?:\/|file:\/\/\/)[^)\n]+\)/gi, '').trim();
    }
    const baseTextColor = isQueued ? PALETTE.muted : isInteractionAnswer ? PALETTE.foreground : isUser ? PALETTE.userAccent : PALETTE.foreground;
    const mdLinks = [];
    const seenMdLinks = new Set();
    const collectLink = (lnk) => {
      if (!lnk?.url || seenMdLinks.has(lnk.url)) return;
      seenMdLinks.add(lnk.url);
      mdLinks.push(lnk);
    };
    const strikeMultiline = isSelfChatActive() && displayRawText.includes('\n') && displayRawText.startsWith('~~') &&
      displayRawText.indexOf('~~', 2) === displayRawText.length - 2;
    const rawBlocks = parseMessageBlocks(strikeMultiline ? displayRawText.slice(2, -2) : displayRawText, { allowUnclosedFence: Boolean(m.streaming) });
    // Trim leading/trailing empty 'line' blocks around code/tables without mutating cached blocks
    let bStart = 0;
    let bEnd = rawBlocks.length;
    while (bEnd - bStart > 1 && rawBlocks[bStart].kind === 'line' && !rawBlocks[bStart].text.trim()) bStart++;
    while (bEnd - bStart > 1 && rawBlocks[bEnd - 1].kind === 'line' && !rawBlocks[bEnd - 1].text.trim()) bEnd--;
    const blocks = bStart === 0 && bEnd === rawBlocks.length ? rawBlocks : rawBlocks.slice(bStart, bEnd);

    const hasDynamicBlock = blocks.some((b) => b.kind === 'mermaid' || b.kind === 'math' || b.kind === 'carousel' || b.kind === 'image' || (b.kind === 'code' && hasMarkdownBlockRenderer(b.lang)));
    if (hasDynamicBlock) msgHasDynamicBlock = true;
    const hasBodyText = Boolean(displayRawText.trim());
    if ((displayRawText || !m.streaming) && !(hasFiles && !hasBodyText && !m.streaming)) {
      const canCacheLayout =
        !m.streaming &&
        !isQueued &&
        !rawSearchQ &&
        !highlightQuote &&
        !hasDynamicBlock;
      if (canCacheLayout) {
        let variants = messageLayoutCache.get(m);
        if (!variants) {
          variants = new Map();
          messageLayoutCache.set(m, variants);
        }
        const alignTag = alignRight ? 'R' : 'L';
        const cacheKey = `${alignTag}|${idx}|${bodyW}|${baseTextColor}|${railColor}|${PALETTE.background}|${PALETTE.codeInk}|${PALETTE.light}|${PALETTE.dim}|${PALETTE.muted}|${copiedThis}|wlo${getWebLinkOpenersVersion()}`;
        let cached = variants.get(cacheKey);
        if (!cached || cached.rawText !== displayRawText || cached.chatLinks.some(link => chatRefLabel(link.url) !== link.label)) {
          const cachedLinks = [];
          const seenCached = new Set();
          const rendered = renderMarkdownBlocksToItems(blocks, {
            idPrefix: `m${idx}`,
            startY: 0,
            bodyX: alignRight ? 0 : 3,
            bodyW,
            railColor: alignRight ? null : railColor,
            baseTextColor,
            copiedCodeKey: copiedThis || null,
            onCopyCode: copyCode,
            onCollectLink: (lnk) => {
              if (!lnk?.url || seenCached.has(lnk.url)) return;
              seenCached.add(lnk.url);
              cachedLinks.push(lnk);
            },
            onOpenLink: (url, label) => openInlineOrCardLink(url, label, m),
            searchHighlight: null,
            isStreaming: false,
            messageFiles: m.files || null,
          });
          const measuredW = alignRight ? measureRenderedItemsWidth(rendered.items) : 0;
          const chatLinks = cachedLinks.filter(link => !parseQuoteLabel(link.label) && /^amadeus:\/\/(?:chat|legacy|self)\//i.test(link.url));
          cached = { rawText: displayRawText, items: rendered.items, height: rendered.endY, links: cachedLinks, chatLinks, measuredW };
          if (variants.size >= MAX_VARIANTS_PER_MSG) {
            const oldestKey = variants.keys().next().value;
            variants.delete(oldestKey);
          }
          variants.set(cacheKey, cached);
        } else {
          // Refresh LRU order
          variants.delete(cacheKey);
          variants.set(cacheKey, cached);
        }
        const actualW = alignRight ? Math.max(1, Math.min(bodyW, cached.measuredW || 1)) : 0;
        const xOff = alignRight ? Math.max(1, rightRailX - 1 - actualW) : 0;
        if (alignRight && actualW > rightBubbleMaxW) rightBubbleMaxW = actualW;
        const yOff = y;
        const relItems = cached.items;
        for (let k = 0; k < relItems.length; k++) {
          const it = relItems[k];
          if (it.type === 'rich' && Array.isArray(it.runs)) {
            items.push(
              xOff
                ? { ...it, x: it.x + xOff, y: it.y + yOff, runs: it.runs.map((r) => ({ ...r })) }
                : { ...it, y: it.y + yOff, runs: it.runs.map((r) => ({ ...r })) }
            );
          } else {
            items.push(xOff ? { ...it, x: it.x + xOff, y: it.y + yOff } : { ...it, y: it.y + yOff });
          }
        }
        for (let k = 0; k < cached.links.length; k++) collectLink(cached.links[k]);
        y += cached.height;
      } else {
        const rendered = renderMarkdownBlocksToItems(blocks, {
          idPrefix: `m${idx}`,
          startY: y,
          bodyX: alignRight ? 0 : 3,
          bodyW,
          railColor: alignRight ? null : railColor,
          baseTextColor,
          copiedCodeKey: state.copiedCodeKey,
          onCopyCode: copyCode,
          onCollectLink: collectLink,
          onOpenLink: (url, label) => openInlineOrCardLink(url, label, m),
          searchHighlight,
          isStreaming: Boolean(m.streaming),
          messageFiles: m.files || null,
        });
        if (alignRight) {
          const measuredW = measureRenderedItemsWidth(rendered.items);
          const actualW = Math.max(1, Math.min(bodyW, measuredW || 1));
          const xOff = Math.max(1, rightRailX - 1 - actualW);
          if (actualW > rightBubbleMaxW) rightBubbleMaxW = actualW;
          for (let k = 0; k < rendered.items.length; k++) {
            const it = rendered.items[k];
            items.push({ ...it, x: it.x + xOff });
          }
        } else {
          items.push(...rendered.items);
        }
        y = rendered.endY;
      }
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

    // Only the Markdown body folds. Attachments, tools and actions keep their own layout.
    const canFold = !rawSearchQ && y - bodyStartY > PREVIEW_ROWS;
    const folded = canFold && !expanded;
    if (folded || strikeMultiline) {
      const end = folded ? bodyStartY + PREVIEW_ROWS : y;
      let writeAt = firstBodyItem;
      for (let i = firstBodyItem; i < items.length; i++) {
        let item = items[i];
        if (item.y >= end) continue;
        if (item.height && item.y + item.height > end) item = { ...item, height: end - item.y };
        const isRail = item.type === 'text' && item.x === 1 && item.text === '│ ';
        const alpha = folded && item.y >= end - 2 && !isRail ? (item.y === end - 1 ? 0.40 : 0.65) : 1;
        if (item.type === 'rich' && (alpha < 1 || strikeMultiline)) {
          item = { ...item, runs: item.runs.map(run => ({
            ...run, alpha: (run.alpha ?? 1) * alpha, ...(strikeMultiline ? { strike: true } : {}),
          })) };
        } else if (alpha < 1) {
          item = { ...item, alpha };
        }
        items[writeAt++] = item;
      }
      items.length = writeAt;
      y = end;
    }

    const foldButton = canFold ? {
      id: `mfold-${idx}`, type: 'button', text: expanded ? '[свернуть]' : '[показать целиком]',
      onActivate: () => {
        state.messageBodyExpansion ??= new Map();
        state.messageBodyExpansion.set(foldKey, !expanded);

        draw();
      },
    } : null;

    const hasSteps = !alignRight && Array.isArray(m.steps) && m.steps.length > 0;
    const renderLiveStatus = () => {
      if (!(m.streaming && !m.pausedForUserWait && (m.liveStatus || m.startedAt))) return;
      const elapsed = m.startedAt ? formatElapsed(m.startedAt, 0) : '';
      const rawBody = m.liveStatus
        ? `${m.liveStatus}${elapsed ? ' · ' + elapsed : ''}`
        : elapsed;
      const spinGlyph = m.liveSpin || '◐';
      const statusLines = wrapWords(rawBody, Math.max(10, bodyW - 2));
      const liveMeta = {
        kind: 'liveStatus',
        idx,
        startedAt: Number(m.startedAt || 0),
        baseStatus: String(state.streamingStatus || '').trim(),
        hasStreamingText: Boolean(state.streamingText),
        bodyW,
        lineCount: statusLines.length,
      };
      statusLines.forEach((line, li) => {
        const prefix = li === 0 ? `${spinGlyph} ` : '  ';
        const statusId = `mlst-${idx}-${li}`;
        if (li === 0) liveIndicatorIds.push(statusId);
        items.push(
          { id: `mlst-r-${idx}-${li}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor },
          {
            id: statusId,
            type: 'text',
            x: 3,
            y,
            width: bodyW,
            text: prefix + line,
            color: PALETTE.amber,
            ...(li === 0 ? { _liveMeta: liveMeta } : {}),
          }
        );
        y++;
      });
    };

    const tray = buildMessageTrayPlan({
      idx,
      m,
      isUser,
      bodyW,
      state,
      hasArtifacts,
      hasFiles,
      mdLinks,
      explorerLinks,
      hasCustomWebOpener: hasCustomWebLinkOpener(),
      cleanFileUrlToPath,
      previewableFileExtRe: PREVIEWABLE_FILE_EXT_RE,
      canOpenDeviceFile,
      getNative,
      showNotice,
      draw,
      downloadMediaFile,
      openMediaViewer,
      openMarkdownArtifactModal,
      openMarkdownArtifactByPath,
      openConversationLink,
      openStorageView,
      openExplorerLink,
      openWebLink,
      openWebLinkExternal,
      openFileLink: (url, label) => openInlineOrCardLink(url, label, m),
    });
    const hasLowerDivider = !alignRight && (hasSteps || (tray.hasTray && hasBodyText));

    // Separate checklist steps and/or the bottom links & files tray with a crossbar off the side rail (├─);
    // fold toggle moves into this crossbar whenever the lower section is present.
    if (hasLowerDivider) {
      const divider = buildStepsDividerItems({
        idx,
        y,
        innerW: Math.min(trackW, bubbleFrameW + 2),
        color: railColor,
        toggle: foldButton,
        measure: textWidth,
      });
      items.push(...divider.items);
      y = divider.nextY;
    }

    if (hasSteps) {
      const stepTextW = Math.max(8, bodyW - 4);
      m.steps.forEach((st, si) => {
        const icon =
          st.status === 'done'
            ? '✓ '
            : st.status === 'in_progress'
              ? `${m.streaming && m.liveSpin ? m.liveSpin : '◐'} `
              : st.status === 'failed'
                ? '✕ '
                : '○ ';
        const col =
          st.status === 'done'
            ? PALETTE.green
            : st.status === 'in_progress'
              ? PALETTE.amber
              : st.status === 'failed'
                ? PALETTE.negative
                : PALETTE.dim;
        const stepLines = wrapWords(String(st.title || ''), stepTextW);
        stepLines.forEach((line, li) => {
          const stepId = `mst-${idx}-${si}-${li}`;
          const isLiveStep = Boolean(m.streaming && st.status === 'in_progress' && li === 0);
          if (isLiveStep) liveIndicatorIds.push(stepId);
          items.push(
            { id: `mst-r-${idx}-${si}-${li}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor },
            {
              id: stepId,
              type: 'rich',
              x: 3,
              y,
              width: bodyW,
              ...(isLiveStep ? { _liveMeta: { kind: 'liveStep' } } : {}),
              runs: [
                li === 0
                  ? { text: '  ' + icon, color: col, bold: st.status === 'in_progress' }
                  : { text: '    ', color: col },
                {
                  text: line,
                  color: st.status === 'done' ? PALETTE.muted : PALETTE.foreground,
                  strike: st.status === 'skipped',
                },
              ],
            }
          );
          y++;
        });
      });
      renderLiveStatus();
      if (tray.hasTray) {
        items.push({ id: `mtr-gap-${idx}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor });
        y++;
      }
    } else {
      renderLiveStatus();
    }

    if (tray.hasTray) {
      const emitted = emitMessageTrayItems({
        items,
        idx,
        startY: y,
        bodyW,
        alignRight,
        rightRailX,
        railColor,
        fileCards: tray.fileCards,
        chips: tray.chips,
        hasBodyText,
      });
      y = emitted.nextY;
      if (alignRight && emitted.maxRightW > rightBubbleMaxW) rightBubbleMaxW = emitted.maxRightW;
    }

    // Render clickable (изменения: n) and/or (команды: n) buttons inside Kurisu's bubble
    const hasDiffsBtn = !isUser && !m.streaming && Array.isArray(m.diffs) && m.diffs.length > 0;
    const msgExecs = !isUser && !m.streaming && Array.isArray(m.execs) ? m.execs.filter((e) => e && e.cmd) : [];
    const hasExecsBtn = msgExecs.length > 0;
    if (hasDiffsBtn || hasExecsBtn) {
      items.push({ id: `mdf-r-${idx}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor });
      let bx = 3;
      if (hasDiffsBtn) {
        const diffBtnTxt = `[изменения: ${m.diffs.length}]`;
        items.push({
          id: `mdf-${idx}`,
          type: 'button',
          x: bx,
          y,
          text: diffBtnTxt,
          label: `показать изменённые файлы (${m.diffs.length})`,
          onActivate: () => {
            state.modal = {
              kind: 'message-diffs',
              diffs: m.diffs,
              selectedIdx: -1,
              viewMode: 'diff',
              filePreview: null,
            };
            draw();
          },
        });
        bx += textWidth(diffBtnTxt) + 1;
      }
      if (hasExecsBtn) {
        const execBtnTxt = `[команды: ${msgExecs.length}]`;
        const execBtnW = textWidth(execBtnTxt);
        if (hasDiffsBtn && bx + execBtnW > 3 + bodyW) {
          y++;
          items.push({ id: `mexb-r-${idx}`, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor });
          bx = 3;
        }
        items.push({
          id: `mexb-${idx}`,
          type: 'button',
          x: bx,
          y,
          text: execBtnTxt,
          label: `показать выполненные команды (${msgExecs.length})`,
          onActivate: () => {
            state.modal = {
              kind: 'message-execs',
              execs: msgExecs,
              selectedIdx: msgExecs.length === 1 ? 0 : -1,
            };
            draw();
          },
        });
      }
      y++;
    }

    // Finalize right-aligned user bubble: draw right vertical rail + header + mirrored footer
    const rawTs = m.timestamp ? formatShortTime(m.timestamp) : '';
    const tsLabel = isQueued ? ` ${m.queueError || m.queueStatus || QUEUE_STATUS_WAIT} ` : rawTs ? (m.editedAt ? `${rawTs} · ред.` : rawTs) : m.editedAt ? 'ред.' : '';
    if (alignRight) {
      for (let ry = bodyStartY; ry < y; ry++) {
        items.push({ id: `mrr-${idx}-${ry}`, type: 'text', x: rightRailX - 1, y: ry, width: 2, text: ' │', color: railColor });
      }
      const whoRightPart = fitText(`${who}${originTag}`, Math.max(6, maxBubbleTopW - 6), true);
      const headerSuffix = ` ${whoRightPart} ─╮`;
      const headerSuffixW = textWidth(headerSuffix);
      const targetTopW = Math.min(maxBubbleTopW, Math.max(headerSuffixW + 4, Math.min(rightBubbleMaxW + 4, maxBubbleTopW), 22));
      const ruleFill = Math.max(1, targetTopW - headerSuffixW);
      const topText = '─'.repeat(ruleFill) + headerSuffix;
      const topW = textWidth(topText);
      mhItem.x = Math.max(1, rightRailX + 1 - topW);
      mhItem.width = topW;
      mhItem.text = topText;

    }
    const endBodyItem = items.length;
    const footerStartY = y;
    const ttsStatusId = `tts-status-${idx}`;
    const hasTtsProcessing = Boolean(player?.key === speechKey && player.processing);
    if (hasTtsProcessing) liveIndicatorIds.push(ttsStatusId);
    const media = player?.key === speechKey ? [
      { id: `tts-pause-${idx}`, type: 'button', text: player.paused ? '[▸]' : '[‖]', label: player.paused ? 'продолжить' : 'пауза', onActivate: player.togglePause },
      { id: `tts-stop-${idx}`, type: 'button', text: '[■]', label: 'стоп', onActivate: player.stop },
      { id: `tts-back-${idx}`, type: 'button', text: '[-5]', label: 'назад на пять секунд', disabled: player.processing, onActivate: () => player.seekBy(-5) },
      { id: `tts-forward-${idx}`, type: 'button', text: '[+5]', label: 'вперёд на пять секунд', disabled: player.processing, onActivate: () => player.seekBy(5) },
      {
        id: ttsStatusId,
        type: 'text',
        color: PALETTE.amber,
        ...(hasTtsProcessing ? { _liveMeta: { kind: 'ttsProcessing' } } : {}),
        text: player.processing
          ? `${BRAILLE_SPINNER[state.animFrame % BRAILLE_SPINNER.length]} обработка`
          : `${playbackTime(player.elapsed)}/${player.duration == null ? '…' : playbackTime(player.duration)}`,
      },
    ] : [];
    y = addMessageFooter(items, idx, y, trackW, alignRight, railColor, menuOpts, media, tsLabel, hasLowerDivider ? null : foldButton, bubbleFrameW);
    applyMessageTextBg(items, msgStartItem, PALETTE.background);
    items.push(
      buildMessageSelectionRegion({
        id: `msel-${idx}`,
        items,
        firstBodyItem,
        endBodyItem,
        headerY: bodyStartY - 1,
        bodyStartY,
        footerY: footerStartY,
        footerEndY: y + 1,
        alignRight,
        railX: alignRight ? rightRailX : 1,
        msgIdx: idx,
        msgNum,
        entryId: m.entryId || '',
        measure: textWidth,
      })
    );
    y += 2;
    finalizeRowMapEntry();

    if (canCacheWhole && !msgHasDynamicBlock) {
      let wholeVariants = wholeMessageCache.get(m);
      if (!wholeVariants) {
        wholeVariants = new Map();
        wholeMessageCache.set(m, wholeVariants);
      }
      if (wholeVariants.size >= MAX_WHOLE_VARIANTS_PER_MSG) {
        const oldestKey = wholeVariants.keys().next().value;
        wholeVariants.delete(oldestKey);
      }
      const chatLinks = mdLinks.filter((link) => !parseQuoteLabel(link.label) && /^amadeus:\/\/(?:chat|legacy|self)\//i.test(link.url));
      wholeVariants.set(wholeCacheKey, {
        text: m.text,
        trimmedText: trimmedMsgText,
        editedAt: m.editedAt,
        timestamp: m.timestamp,
        paneRef: state,
        activeKey: state.activeKey,
        filesSig: wholeFilesSig,
        artifactsSig: wholeArtifactsSig,
        stepsSig: wholeStepsSig,
        toolsLen: m.tools?.length || 0,
        execsLen: m.execs?.length || 0,
        chatLinks,
        height: y - msgStartY,
        relItems: snapshotRelativeMessageItems(items, msgStartItem, msgStartY),
      });
    }
  }

  state.messageRowMap = rowMap;
  if (state.chatSearch) {
    state.chatSearch.matchRows = searchHighlight ? searchHighlight.matchRows : [];
    if (state.chatSearch.matchRows.length && state.chatSearch.activeIndex >= state.chatSearch.matchRows.length) {
      state.chatSearch.activeIndex = 0;
    }
  }
  if (trackOffsetX > 0) {
    for (let i = 0; i < items.length; i++) {
      const it = items[i];
      if (!it) continue;
      it.x = (Number(it.x) || 0) + trackOffsetX;
      if (it.type === 'selectionRegion') {
        it.railX = (Number(it.railX) || 0) + trackOffsetX;
        if (Array.isArray(it.rows)) {
          for (let j = 0; j < it.rows.length; j++) {
            it.rows[j].startX += trackOffsetX;
            it.rows[j].endX += trackOffsetX;
          }
        }
        it.rowMap = undefined;
      }
    }
  }
  return { items, contentRows: Math.max(viewH, y), liveIndicatorIds };
}
