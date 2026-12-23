// Scoped draw coalescer and privacy-safe performance tracer for Amadeus UI.
// Traces strictly numbers and operation types (never message contents).

export const DRAW_SCOPES = Object.freeze(['blink', 'eq', 'header', 'content', 'geometry']);

export function normalizeDrawScope(scope) {
  if (scope === 'blink' || scope === 'eq' || scope === 'header' || scope === 'content' || scope === 'geometry') {
    return scope;
  }
  return 'content';
}

function emptyScopes() {
  return { blink: false, eq: false, header: false, content: false, geometry: false };
}

function hasAnyScope(scopes) {
  return Boolean(scopes.blink || scopes.eq || scopes.header || scopes.content || scopes.geometry);
}

function mergeScope(target, scope) {
  const s = normalizeDrawScope(scope);
  target[s] = true;
  return target;
}

export function describeScopes(scopes) {
  if (scopes.geometry) return 'geometry';
  if (scopes.content) return 'content';
  const parts = [];
  if (scopes.header) parts.push('header');
  if (scopes.blink) parts.push('blink');
  if (scopes.eq) parts.push('eq');
  return parts.length ? parts.join('+') : 'none';
}

export function createDrawScheduler({
  runDraw,
  runIndicators = null,
  requestFrame = (fn) => requestAnimationFrame(fn),
  cancelFrame = (id) => cancelAnimationFrame(id),
} = {}) {
  let rafId = null;
  let drawing = false;
  let pending = emptyScopes();
  let deferred = emptyScopes();

  function scheduleRafIfNeeded() {
    if (rafId !== null || drawing) return;
    if (!hasAnyScope(pending)) return;
    rafId = requestFrame(() => {
      rafId = null;
      flushPending();
    });
  }

  function flushPending() {
    if (drawing || !hasAnyScope(pending)) return;
    const batch = pending;
    pending = emptyScopes();
    drawing = true;
    try {
      if (batch.geometry || batch.content || typeof runIndicators !== 'function') {
        const reason = batch.geometry ? 'geometry' : batch.content ? 'content' : describeScopes(batch);
        runDraw(reason);
      } else {
        const result = runIndicators(batch);
        if (result && result.fallback) {
          const fallbackReason = typeof result.fallback === 'string' ? result.fallback : 'content';
          runDraw(fallbackReason);
        }
      }
    } finally {
      drawing = false;
      if (hasAnyScope(deferred)) {
        const next = deferred;
        deferred = emptyScopes();
        if (next.blink) pending.blink = true;
        if (next.eq) pending.eq = true;
        if (next.header) pending.header = true;
        if (next.content) pending.content = true;
        if (next.geometry) pending.geometry = true;
        scheduleRafIfNeeded();
      }
    }
  }

  function requestDraw(scope = 'content') {
    const normalized = normalizeDrawScope(scope);
    if (drawing) {
      mergeScope(deferred, normalized);
      return;
    }
    mergeScope(pending, normalized);
    scheduleRafIfNeeded();
  }

  function drawSync(reason = 'sync') {
    if (rafId !== null) {
      cancelFrame(rafId);
      rafId = null;
    }
    const priorReason = hasAnyScope(pending) ? describeScopes(pending) : '';
    pending = emptyScopes();
    const effectiveReason = reason === 'sync' && priorReason === 'geometry' ? 'geometry' : reason;
    const wasDrawing = drawing;
    drawing = true;
    try {
      runDraw(effectiveReason);
    } finally {
      drawing = wasDrawing;
      if (!drawing && hasAnyScope(deferred)) {
        const next = deferred;
        deferred = emptyScopes();
        if (next.blink) pending.blink = true;
        if (next.eq) pending.eq = true;
        if (next.header) pending.header = true;
        if (next.content) pending.content = true;
        if (next.geometry) pending.geometry = true;
        scheduleRafIfNeeded();
      }
    }
  }

  function dispose() {
    if (rafId !== null) {
      cancelFrame(rafId);
      rafId = null;
    }
    pending = emptyScopes();
    deferred = emptyScopes();
  }

  return {
    requestDraw,
    drawSync,
    flushPending,
    isDrawing: () => drawing,
    hasPending: () => hasAnyScope(pending) || hasAnyScope(deferred),
    dispose,
  };
}

export function createPerfTracer({
  perf = typeof performance !== 'undefined' ? performance : null,
  maxSamples = 200,
  marks = true,
} = {}) {
  let seq = 0;
  const stageTotals = Object.create(null);
  const samples = [];
  const counters = {
    fullDraws: 0,
    indicatorDraws: 0,
    indicatorFallbacks: 0,
    skippedTicks: 0,
    messageCacheHits: 0,
    messageCacheMisses: 0,
    lastMessages: 0,
    lastRows: 0,
    lastPanes: 0,
    lastReason: '',
  };

  let marksEnabled = Boolean(marks);

  function now() {
    return perf && typeof perf.now === 'function' ? perf.now() : Date.now();
  }

  function recordStage(name, durationMs) {
    let st = stageTotals[name];
    if (!st) {
      st = { count: 0, totalMs: 0, maxMs: 0, lastMs: 0 };
      stageTotals[name] = st;
    }
    st.count += 1;
    st.totalMs += durationMs;
    st.lastMs = durationMs;
    if (durationMs > st.maxMs) st.maxMs = durationMs;
  }

  function begin(name) {
    const t0 = now();
    let startMark = '';
    if (marksEnabled && perf && typeof perf.mark === 'function') {
      startMark = `amadeus:${name}:s:${++seq}`;
      try {
        perf.mark(startMark);
      } catch {
        startMark = '';
      }
    }
    return { name, t0, startMark };
  }

  function end(span, detail = null) {
    if (!span) return 0;
    const dur = Math.max(0, now() - span.t0);
    recordStage(span.name, dur);
    if (span.startMark && marksEnabled && perf && typeof perf.measure === 'function') {
      const endMark = `${span.startMark}:e`;
      try {
        perf.mark(endMark);
        if (detail && typeof detail === 'object') {
          perf.measure(`amadeus.${span.name}`, { start: span.startMark, end: endMark, detail });
        } else {
          perf.measure(`amadeus.${span.name}`, span.startMark, endMark);
        }
      } catch {
        try {
          perf.measure(`amadeus.${span.name}`, span.startMark, endMark);
        } catch {}
      }
      try {
        perf.clearMarks(span.startMark);
        perf.clearMarks(endMark);
      } catch {}
    }
    return dur;
  }

  function recordSample(sample) {
    if (!sample || typeof sample !== 'object') return;
    samples.push(sample);
    if (samples.length > maxSamples) samples.shift();
  }

  function summary() {
    const stages = {};
    for (const [k, v] of Object.entries(stageTotals)) {
      stages[k] = {
        count: v.count,
        avgMs: v.count ? Number((v.totalMs / v.count).toFixed(3)) : 0,
        maxMs: Number(v.maxMs.toFixed(3)),
        lastMs: Number(v.lastMs.toFixed(3)),
      };
    }
    return {
      counters: { ...counters },
      stages,
      recentSamples: samples.slice(-25),
    };
  }

  function reset() {
    for (const k of Object.keys(stageTotals)) delete stageTotals[k];
    samples.length = 0;
    counters.fullDraws = 0;
    counters.indicatorDraws = 0;
    counters.indicatorFallbacks = 0;
    counters.skippedTicks = 0;
    counters.messageCacheHits = 0;
    counters.messageCacheMisses = 0;
    counters.lastMessages = 0;
    counters.lastRows = 0;
    counters.lastPanes = 0;
    counters.lastReason = '';
    if (perf && typeof perf.clearMeasures === 'function') {
      try {
        perf.clearMeasures();
      } catch {}
    }
  }

  return {
    get marks() {
      return marksEnabled;
    },
    set marks(v) {
      marksEnabled = Boolean(v);
    },
    counters,
    begin,
    end,
    recordStage,
    recordSample,
    summary,
    reset,
  };
}

export function createHeaderTimerManager({
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id),
} = {}) {
  let timerId = null;
  let scheduledKeySig = '';
  let scheduledDueAt = 0;

  function clear() {
    if (timerId !== null) {
      clearTimer(timerId);
      timerId = null;
    }
    scheduledKeySig = '';
    scheduledDueAt = 0;
  }

  function sync({ active, workingKeys, dueAt, onFire, now = Date.now(), toleranceMs = 50 } = {}) {
    const keys = workingKeys ? [...workingKeys].sort() : [];
    if (!active || !keys.length || !dueAt) {
      clear();
      return false;
    }
    const keySig = keys.join('\0');
    if (timerId !== null && scheduledKeySig === keySig && Math.abs(scheduledDueAt - dueAt) < toleranceMs) {
      return false;
    }
    clear();
    scheduledKeySig = keySig;
    scheduledDueAt = dueAt;
    const delay = Math.max(1000, dueAt - now + 25);
    timerId = setTimer(() => {
      timerId = null;
      scheduledKeySig = '';
      scheduledDueAt = 0;
      onFire?.(new Set(keys));
    }, delay);
    return true;
  }

  return {
    sync,
    clear,
    isScheduled: () => timerId !== null,
    getState: () => ({ scheduled: timerId !== null, keySig: scheduledKeySig, dueAt: scheduledDueAt }),
  };
}

export function applyIndicatorTick(ctx) {
  const {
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
  } = ctx;

  if (!scopes || state.screen !== 'main' || !frame) {
    return { changed: false, fallback: false };
  }

  let anyChanged = false;

  if (scopes.eq && state.midiWanted && state.midiPlaying) {
    const nextEq = state.audioEq || sampleAudioEq();
    const res = frame.patchItems([{ id: 'st-audio-eq', text: nextEq }]);
    if (!res.patched) return { changed: anyChanged, fallback: 'content' };
    if (res.changed) anyChanged = true;
  }

  if (scopes.blink) {
    const sessView = frame.nodes?.get?.('scroll-sessions')?.view;
    if (sessView) {
      const sessPatches = [];
      for (const s of state.sessions) {
        const isWorking = isSessionWorking(s);
        const isWaiting = typeof isSessionWaiting === 'function'
          ? isSessionWaiting(s)
          : Number(s?.activeWaitsCount || 0) > 0;
        if (!isWorking && !isWaiting) continue;
        const dotId = `sdot-${s.key}`;
        if (sessView._itemIndexById?.has(dotId)) {
          const isActive = state.rightView === 'chat' && s.key === state.activeKey;
          const hasQuestion = sessionHasQuestion(s);
          const isBranchTarget = branchDrag?.targetKey === s.key;
          const rawIndicator = isBranchTarget
            ? { text: '→', color: PALETTE.amber, bold: true }
            : sessionIndicator(s, { hasQuestion, isWorking, isWaiting, blinkOn: state.blinkOn });
          const indicator =
            isActive && !isBranchTarget && (rawIndicator.color === PALETTE.dim || rawIndicator.color === PALETTE.muted)
              ? { ...rawIndicator, color: PALETTE.foreground }
              : rawIndicator;
          sessPatches.push({
            id: dotId,
            runs: [{ ...indicator, text: indicator.text + ' ' }],
          });
        }
        const metaId = `smeta-${s.key}`;
        const metaIdx = sessView._itemIndexById?.get(metaId);
        if (metaIdx !== undefined) {
          const metaItem = sessView.items[metaIdx];
          const em = metaItem?._elapsedMeta;
          if (em && em.runStart && Array.isArray(metaItem.runs) && metaItem.runs.length) {
            const nextTime = formatElapsedCompact(em.runStart, 0);
            const nextRunText = em.prefix + (nextTime || '').padStart(em.dateColW, ' ');
            const lastIdx = metaItem.runs.length - 1;
            const lastRun = metaItem.runs[lastIdx];
            if (lastRun && lastRun.text !== nextRunText) {
              if (textWidth(nextRunText) !== textWidth(lastRun.text)) {
                return { changed: anyChanged, fallback: 'content' };
              }
              const nextRuns = metaItem.runs.map((r, i) => (i === lastIdx ? { ...r, text: nextRunText } : r));
              sessPatches.push({ id: metaId, runs: nextRuns });
            }
          }
        }
      }
      if (sessPatches.length) {
        const res = sessView.patchItems(sessPatches);
        if (!res.patched) return { changed: anyChanged, fallback: 'content' };
        if (res.changed) anyChanged = true;
      }
    }

    const spin = BRAILLE_SPINNER[state.animFrame % BRAILLE_SPINNER.length];
    const dots = TYPING_DOTS[Math.floor(state.animFrame / 3) % TYPING_DOTS.length];
    for (const pane of panes.values()) {
      const pView = paneView(pane);
      const scrollEntry = pView?.nodes?.get?.('scroll-messages');
      const msgView = scrollEntry?.view;
      if (!msgView) continue;

      const msgPatches = [];
      if (pane.loadingHistory || (pane.loadingSessions && !pane.activeKey)) {
        if (!msgView._itemIndexById?.has('loading-text')) {
          return { changed: anyChanged, fallback: 'content' };
        }
        msgPatches.push({
          id: 'loading-text',
          runs: [
            { text: `${spin} `, color: PALETTE.amber },
            { text: `загрузка диалога${dots}`, color: PALETTE.foreground },
          ],
        });
      }

      const liveIds = scrollEntry.item?.liveIndicatorIds;
      if (Array.isArray(liveIds) && liveIds.length) {
        for (let i = 0; i < liveIds.length; i++) {
          const lid = liveIds[i];
          const itemIdx = msgView._itemIndexById?.get(lid);
          if (itemIdx === undefined) return { changed: anyChanged, fallback: 'content' };
          const item = msgView.items[itemIdx];
          const meta = item?._liveMeta;
          if (!meta) continue;
          if (meta.kind === 'liveStatus') {
            if (!pane.streamingRunId) return { changed: anyChanged, fallback: 'content' };
            const elapsed = meta.startedAt ? formatElapsed(meta.startedAt, 0) : '';
            const statusText = meta.baseStatus || (meta.hasStreamingText ? '' : `ожидание ответа${dots}`);
            const rawBody = statusText ? `${statusText}${elapsed ? ' · ' + elapsed : ''}` : elapsed;
            const statusLines = wrapWords(rawBody, Math.max(10, meta.bodyW - 2));
            if (statusLines.length !== meta.lineCount) {
              return { changed: anyChanged, fallback: 'content' };
            }
            for (let li = 0; li < statusLines.length; li++) {
              const prefix = li === 0 ? `${spin} ` : '  ';
              msgPatches.push({
                id: `mlst-${meta.idx}-${li}`,
                text: prefix + statusLines[li],
              });
            }
          } else if (meta.kind === 'liveStep') {
            if (!pane.streamingRunId) return { changed: anyChanged, fallback: 'content' };
            if (!Array.isArray(item.runs) || !item.runs.length) continue;
            const nextRuns = item.runs.map((r, ri) => (ri === 0 ? { ...r, text: `  ${spin} ` } : r));
            msgPatches.push({ id: item.id, runs: nextRuns });
          } else if (meta.kind === 'waitSpin') {
            msgPatches.push({ id: item.id, text: `${spin} ` });
          } else if (meta.kind === 'ttsProcessing') {
            if (!speechPlayer?.processing) return { changed: anyChanged, fallback: 'content' };
            msgPatches.push({ id: item.id, text: `${spin} обработка` });
          }
        }
      } else if (pane.streamingRunId || (speechPlayer?.processing && speechPlayer?.key)) {
        // Fallback if a live indicator is active in this pane but wasn't registered yet.
        const needFull =
          Boolean(pane.streamingRunId && !pane.streamingText) ||
          Boolean(speechPlayer?.processing && speechPlayer?.key);
        if (needFull) return { changed: anyChanged, fallback: 'content' };
      }

      if (msgPatches.length) {
        const res = msgView.patchItems(msgPatches);
        if (!res.patched) return { changed: anyChanged, fallback: 'content' };
        if (res.changed) anyChanged = true;
      }
    }
  }

  if (scopes.header) {
    for (const pane of panes.values()) {
      if (editingLayout || pane.rightView !== 'chat' || !pane.activeKey || isSelfChatActive(pane)) continue;
      const pView = paneView(pane);
      if (!pView) continue;
      const s = activeSession(pane);
      if (!s || s.legacy) continue;
      const ctxIdx = pView._itemIndexById?.get('lbl-chat-context');
      if (ctxIdx === undefined) {
        const ctxData = headerContext.get(s.key);
        if (ctxData) return { changed: anyChanged, fallback: 'content' };
        continue;
      }
      const ctxItem = pView.items[ctxIdx];
      const hm = ctxItem?._headerCtxMeta;
      if (!hm) return { changed: anyChanged, fallback: 'content' };
      const ctxInfo = formatHeaderContext(headerContext.get(s.key), {
        availWidth: hm.availWidth,
        titleWidth: hm.titleWidth,
        readOnly: hm.readOnly,
        measure: textWidth,
      });
      if (!ctxInfo || ctxInfo.width !== ctxItem.width) {
        return { changed: anyChanged, fallback: 'content' };
      }
      const res = pView.patchItems([
        { id: 'lbl-chat-context', text: ctxInfo.text, color: ctxInfo.color },
      ]);
      if (!res.patched) return { changed: anyChanged, fallback: 'content' };
      if (res.changed) anyChanged = true;
    }
  }

  return { changed: anyChanged, fallback: false };
}

