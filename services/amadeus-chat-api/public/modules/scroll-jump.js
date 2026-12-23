// Chat scroll-jump button "(▾ вниз)" / "(▴ обратно)" with Discord-like capped-duration animation.
// Pure state machine + animation math so it is 100% unit-testable outside the browser.

export const SCROLL_JUMP_FORGET_ROWS = 10;
export const SCROLL_JUMP_MAX_DURATION_MS = 500;
export const SCROLL_JUMP_MIN_DURATION_MS = 140;
export const SCROLL_JUMP_MAX_CONTINUOUS_ROWS = 56;
export const SCROLL_JUMP_AVG_ROWS_PER_SEC =
  SCROLL_JUMP_MAX_CONTINUOUS_ROWS / (SCROLL_JUMP_MAX_DURATION_MS / 1000); // 112 rows/sec

const FORGET_EPS = 0.05;
const BOTTOM_EPS = 0.5;

function defaultTextWidth(str) {
  return [...String(str ?? '')].length;
}

export function createScrollJumpState() {
  return {
    sessionKey: '',
    returnRow: null,
    animating: null,
    mode: 'hidden', // 'hidden' | 'down' | 'back'
  };
}

export function resetScrollJumpState(st, sessionKey = '') {
  if (!st) return { mode: 'hidden', changed: false };
  const prevMode = st.mode;
  st.sessionKey = String(sessionKey || '');
  st.returnRow = null;
  st.animating = null;
  st.mode = 'hidden';
  return { mode: 'hidden', changed: prevMode !== 'hidden' };
}

/**
 * Recompute visible button mode ('hidden' | 'down' | 'back') from current scroll metrics.
 * Returns { mode, changed } so callers only redraw when the button state actually changes.
 */
export function syncScrollJumpState(st, metrics) {
  if (!st) return { mode: 'hidden', changed: false };
  const prevMode = st.mode;
  const sessionKey = String(metrics?.sessionKey || '');
  if (st.sessionKey !== sessionKey) {
    st.sessionKey = sessionKey;
    st.returnRow = null;
    st.animating = null;
  }

  const maxRow = Math.max(0, Number(metrics?.maxRow || 0));
  const remainingRows = Math.max(0, Number(metrics?.remainingRows || 0));
  let nextMode = 'hidden';

  if (maxRow <= BOTTOM_EPS) {
    st.returnRow = null;
    st.animating = null;
    nextMode = 'hidden';
  } else if (st.animating) {
    // Keep the clicked direction's label visible until the scroll finishes.
    nextMode = st.animating.direction === 'back' ? 'back' : 'down';
  } else if (st.returnRow !== null) {
    if (remainingRows > SCROLL_JUMP_FORGET_ROWS + FORGET_EPS) {
      st.returnRow = null;
      nextMode = 'down';
    } else {
      nextMode = 'back';
    }
  } else {
    nextMode = remainingRows >= BOTTOM_EPS ? 'down' : 'hidden';
  }

  st.mode = nextMode;
  return { mode: nextMode, changed: nextMode !== prevMode };
}

/**
 * Begin a jump triggered by clicking the button.
 * Returns a target descriptor { direction: 'down' | 'back', targetMode: 'bottom' | 'row', targetRow } or null.
 */
export function beginScrollJump(st, metrics) {
  if (!st || st.animating) return null;
  const sessionKey = String(metrics?.sessionKey || '');
  const topRow = Math.max(0, Number(metrics?.topRow || 0));
  const maxRow = Math.max(0, Number(metrics?.maxRow || 0));
  const remainingRows = Math.max(0, Number(metrics?.remainingRows || 0));

  syncScrollJumpState(st, { sessionKey, topRow, maxRow, remainingRows });
  if (maxRow <= BOTTOM_EPS) return null;

  if (st.mode === 'down') {
    const returnRowCandidate = Math.max(0, Math.round(topRow));
    st.animating = { direction: 'down', returnRowCandidate };
    return { direction: 'down', targetMode: 'bottom', targetRow: maxRow };
  }

  if (st.mode === 'back' && st.returnRow !== null) {
    const targetRow = Math.max(0, Math.min(maxRow, st.returnRow));
    st.animating = { direction: 'back', targetRow };
    return { direction: 'back', targetMode: 'row', targetRow };
  }

  return null;
}

/**
 * Complete an active scroll-jump animation once it reaches its target.
 */
export function completeScrollJump(st, metrics) {
  if (!st) return { mode: 'hidden', changed: false };
  const anim = st.animating;
  st.animating = null;
  if (anim?.direction === 'down') {
    st.returnRow = anim.returnRowCandidate;
  } else if (anim?.direction === 'back') {
    st.returnRow = null;
  }
  return syncScrollJumpState(st, metrics);
}

/**
 * Cancel an active scroll-jump animation (e.g. user scrolled manually mid-flight).
 */
export function interruptScrollJump(st, metrics) {
  if (!st) return { mode: 'hidden', changed: false };
  if (st.animating) {
    // Neither an unfinished downward jump nor an interrupted return should leave a stale return anchor.
    st.returnRow = null;
    st.animating = null;
  }
  return syncScrollJumpState(st, metrics);
}

/**
 * Plan a Discord-like smooth scroll:
 * - Speed is capped (AVG_ROWS_PER_SEC, peak 2x avg) with a hard duration cap (MAX_DURATION_MS).
 * - If distance <= MAX_CONTINUOUS_ROWS, scrolls smoothly with ease-in-out and no jump.
 * - If distance > MAX_CONTINUOUS_ROWS, accelerates for half the cap, jumps across the middle at t=0.5,
 *   and decelerates smoothly into the target during the second half.
 */
export function planScrollJump({ fromPx, toPx, cellHeight = 14 }) {
  const ch = Math.max(1, Number(cellHeight) || 14);
  const start = Math.max(0, Number(fromPx) || 0);
  const end = Math.max(0, Number(toPx) || 0);
  const distPx = Math.abs(end - start);
  const distRows = distPx / ch;
  const dir = end >= start ? 1 : -1;

  if (distPx < 0.5) {
    return {
      fromPx: start,
      toPx: end,
      dir,
      cellHeight: ch,
      distRows: 0,
      durationMs: 0,
      hasJump: false,
      halfTravelPx: 0,
      jumpRows: 0,
    };
  }

  const maxHalfPx = (SCROLL_JUMP_MAX_CONTINUOUS_ROWS / 2) * ch;
  if (distRows <= SCROLL_JUMP_MAX_CONTINUOUS_ROWS) {
    const durationMs = Math.max(
      SCROLL_JUMP_MIN_DURATION_MS,
      Math.min(SCROLL_JUMP_MAX_DURATION_MS, Math.round((distRows / SCROLL_JUMP_AVG_ROWS_PER_SEC) * 1000))
    );
    return {
      fromPx: start,
      toPx: end,
      dir,
      cellHeight: ch,
      distRows,
      durationMs,
      hasJump: false,
      halfTravelPx: distPx / 2,
      jumpRows: 0,
    };
  }

  return {
    fromPx: start,
    toPx: end,
    dir,
    cellHeight: ch,
    distRows,
    durationMs: SCROLL_JUMP_MAX_DURATION_MS,
    hasJump: true,
    halfTravelPx: maxHalfPx,
    jumpRows: distRows - SCROLL_JUMP_MAX_CONTINUOUS_ROWS,
  };
}

/**
 * Sample the scroll offset in pixels at normalized progress t in [0, 1].
 * Accepts liveToPx so scrolling to bottom tracks streaming growth cleanly.
 */
export function sampleScrollJump(plan, t, liveToPx = plan?.toPx) {
  if (!plan) return 0;
  const target = Math.max(0, Number(liveToPx ?? plan.toPx) || 0);
  if (t <= 0) return plan.fromPx;
  if (t >= 1) return target;

  const dir = target >= plan.fromPx ? 1 : -1;
  const maxHalfPx = (SCROLL_JUMP_MAX_CONTINUOUS_ROWS / 2) * plan.cellHeight;
  const halfPx = Math.min(maxHalfPx, Math.abs(target - plan.fromPx) / 2);

  if (t < 0.5) {
    const u = t * 2; // 0..1
    return plan.fromPx + dir * halfPx * (u * u);
  }
  const v = (t - 0.5) * 2; // 0..1
  const rem = 1 - v;
  return target - dir * halfPx * (rem * rem);
}

/**
 * Build the FrameMono button placed in the bottom-right border of the dialog box.
 * Folds from "(▾ вниз)" / "(▴ обратно)" to "(▾)" / "(▴)" when space is tight.
 */
export function buildChatScrollButtonItem({
  mode,
  boxX = 0,
  boxWidth,
  bottomY,
  textWidth = defaultTextWidth,
  onActivate,
}) {
  if (mode !== 'down' && mode !== 'back') return null;
  if (!Number.isFinite(boxWidth) || boxWidth < 7) return null;
  const fullText = mode === 'back' ? '[▴ обратно]' : '[▾ вниз]';
  const compactText = mode === 'back' ? '[▴]' : '[▾]';
  const fullW = textWidth(fullText);
  const compactW = textWidth(compactText);
  // Keep at least 12 border cells to the left + 2 ("─╯") to the right before folding to compact arrow.
  const text = boxWidth >= fullW + 14 ? fullText : compactText;
  const width = text === fullText ? fullW : compactW;
  const x = boxX + boxWidth - 2 - width;
  if (x <= boxX) return null;
  return {
    id: 'btn-chat-scroll-jump',
    type: 'button',
    x,
    y: bottomY,
    width,
    text,
    buttonSurface: 'header',
    label: mode === 'back' ? 'вернуться к прежней позиции' : 'промотать вниз',
    onActivate,
  };
}

/**
 * Per-pane controller that drives smooth/jumping rAF scroll animations and syncs button visibility.
 */
export function createScrollJumpController({
  getSessionKey,
  isChatActive = () => true,
  getMetrics,
  setScrollTopPx,
  onChange,
  now = () => (typeof performance !== 'undefined' ? performance.now() : Date.now()),
  requestFrame = (fn) => requestAnimationFrame(fn),
  cancelFrame = (id) => cancelAnimationFrame(id),
}) {
  const state = createScrollJumpState();
  let rafId = 0;
  let anim = null;

  function stopRaf({ invokeDone = false } = {}) {
    if (rafId) {
      cancelFrame(rafId);
      rafId = 0;
    }
    const prev = anim;
    anim = null;
    if (invokeDone && prev?.onDone) {
      const cb = prev.onDone;
      prev.onDone = null;
      cb();
    }
  }

  function currentSessionKey() {
    return String(getSessionKey?.() || '');
  }

  function buildMetricsInput(m, sessionKey = currentSessionKey()) {
    return {
      sessionKey,
      topRow: m?.topRow || 0,
      maxRow: m?.maxRow || 0,
      remainingRows: m?.remainingRows || 0,
    };
  }

  function reset(sessionKey = currentSessionKey()) {
    stopRaf();
    const res = resetScrollJumpState(state, sessionKey);
    if (res.changed) onChange?.();
    return res;
  }

  function cancel({ resetState = false } = {}) {
    if (resetState) return reset();
    const hadAnim = Boolean(anim || state.animating);
    stopRaf({ invokeDone: true });
    const res = interruptScrollJump(state, buildMetricsInput(getMetrics?.()));
    if (hadAnim || res.changed) onChange?.();
    return res;
  }

  function onScroll(m) {
    if (anim && m && !anim.writing && Math.abs(m.topPx - anim.lastWrittenPx) > m.cellHeight * 1.5) {
      cancel();
      return;
    }
    const res = syncScrollJumpState(state, buildMetricsInput(m));
    if (res.changed) onChange?.();
  }

  function onUserInput() {
    if (anim || state.animating) cancel();
  }

  function syncSession(sessionKey = currentSessionKey()) {
    const key = String(sessionKey || '');
    if (state.sessionKey !== key) {
      stopRaf();
      resetScrollJumpState(state, key);
    }
  }

  function activate() {
    if (anim || state.animating) return false;
    const m = getMetrics?.();
    if (!m || m.maxRow <= BOTTOM_EPS) return false;
    const sessionKey = currentSessionKey();
    const req = beginScrollJump(state, buildMetricsInput(m, sessionKey));
    if (!req) return false;

    const toPx = req.targetMode === 'bottom' ? m.maxPx : Math.min(m.maxPx, req.targetRow * m.cellHeight);
    const plan = planScrollJump({ fromPx: m.topPx, toPx, cellHeight: m.cellHeight });

    const finish = () => {
      stopRaf();
      if (!isChatActive() || currentSessionKey() !== sessionKey) {
        reset(currentSessionKey());
        return;
      }
      const fresh = getMetrics?.();
      const ch = fresh?.cellHeight || m.cellHeight;
      const finalPx =
        req.targetMode === 'bottom'
          ? fresh?.maxPx ?? toPx
          : Math.min(fresh?.maxPx ?? toPx, Math.round(req.targetRow) * ch);
      setScrollTopPx?.(finalPx);
      const after = getMetrics?.();
      completeScrollJump(state, buildMetricsInput(after, sessionKey));
      onChange?.();
    };

    if (plan.durationMs <= 0) {
      finish();
      return true;
    }

    const activeAnim = {
      sessionKey,
      startedAt: now(),
      plan,
      targetMode: req.targetMode,
      targetRow: req.targetRow,
      lastWrittenPx: m.topPx,
      writing: false,
    };
    anim = activeAnim;

    const step = (ts) => {
      if (anim !== activeAnim) return;
      rafId = 0;
      if (!isChatActive() || currentSessionKey() !== sessionKey) {
        reset(currentSessionKey());
        return;
      }
      const curNow = Number.isFinite(ts) ? ts : now();
      const elapsed = Math.max(0, curNow - activeAnim.startedAt);
      const t = Math.min(1, elapsed / plan.durationMs);
      if (t >= 1) {
        finish();
        return;
      }
      const fresh = getMetrics?.();
      const ch = fresh?.cellHeight || plan.cellHeight;
      const liveToPx =
        activeAnim.targetMode === 'bottom'
          ? fresh?.maxPx ?? plan.toPx
          : Math.min(fresh?.maxPx ?? plan.toPx, activeAnim.targetRow * ch);
      const nextPx = sampleScrollJump(plan, t, liveToPx);
      activeAnim.writing = true;
      activeAnim.lastWrittenPx = nextPx;
      setScrollTopPx?.(nextPx);
      activeAnim.writing = false;
      rafId = requestFrame(step);
    };

    rafId = requestFrame(step);
    return true;
  }

  function scrollToRow(targetRow, { onDone = null } = {}) {
    stopRaf({ invokeDone: true });
    state.animating = null;
    const m = getMetrics?.();
    if (!m) {
      onDone?.();
      return false;
    }
    const sessionKey = currentSessionKey();
    const ch = Math.max(1, Number(m.cellHeight) || 14);
    const clampedRow = Math.max(0, Math.min(Math.max(0, Number(m.maxRow) || 0), Number(targetRow) || 0));
    const toPx = Math.max(0, Math.min(Math.max(0, Number(m.maxPx) || 0), clampedRow * ch));
    const plan = planScrollJump({ fromPx: m.topPx, toPx, cellHeight: ch });

    const finish = () => {
      const doneCb = anim?.onDone || onDone;
      if (anim) anim.onDone = null;
      stopRaf();
      if (!isChatActive() || currentSessionKey() !== sessionKey) {
        reset(currentSessionKey());
        doneCb?.();
        return;
      }
      const fresh = getMetrics?.();
      const freshCh = Math.max(1, Number(fresh?.cellHeight) || ch);
      const finalPx = Math.max(0, Math.min(fresh?.maxPx ?? toPx, Math.round(clampedRow) * freshCh));
      setScrollTopPx?.(finalPx);
      const after = getMetrics?.();
      const res = syncScrollJumpState(state, buildMetricsInput(after, sessionKey));
      if (res.changed) onChange?.();
      doneCb?.();
    };

    if (plan.durationMs <= 0) {
      finish();
      return true;
    }

    const activeAnim = {
      sessionKey,
      startedAt: now(),
      plan,
      targetMode: 'row',
      targetRow: clampedRow,
      lastWrittenPx: m.topPx,
      writing: false,
      onDone,
    };
    anim = activeAnim;

    const step = (ts) => {
      if (anim !== activeAnim) return;
      rafId = 0;
      if (!isChatActive() || currentSessionKey() !== sessionKey) {
        const doneCb = activeAnim.onDone;
        activeAnim.onDone = null;
        reset(currentSessionKey());
        doneCb?.();
        return;
      }
      const curNow = Number.isFinite(ts) ? ts : now();
      const elapsed = Math.max(0, curNow - activeAnim.startedAt);
      const t = Math.min(1, elapsed / plan.durationMs);
      if (t >= 1) {
        finish();
        return;
      }
      const fresh = getMetrics?.();
      const freshCh = Math.max(1, Number(fresh?.cellHeight) || plan.cellHeight);
      const liveToPx = Math.max(0, Math.min(fresh?.maxPx ?? plan.toPx, clampedRow * freshCh));
      const nextPx = sampleScrollJump(plan, t, liveToPx);
      activeAnim.writing = true;
      activeAnim.lastWrittenPx = nextPx;
      setScrollTopPx?.(nextPx);
      activeAnim.writing = false;
      rafId = requestFrame(step);
    };

    rafId = requestFrame(step);
    return true;
  }

  return {
    get state() {
      return state;
    },
    get mode() {
      return state.mode;
    },
    activate,
    scrollToRow,
    onScroll,
    onUserInput,
    syncSession,
    cancel,
    reset,
    dispose: stopRaf,
  };
}

