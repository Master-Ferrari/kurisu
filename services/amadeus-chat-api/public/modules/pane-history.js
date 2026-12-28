export const MAX_PANE_HISTORY_ENTRIES = 100;

function sameEntry(a, b) {
  if (!a || !b) return !a && !b;
  return a.view === b.view && (a.key ?? null) === (b.key ?? null);
}

function normalizeEntry(view, key = null) {
  if (typeof view !== 'string') return null;
  const normalizedView = view.trim();
  if (!normalizedView) return null;
  if (normalizedView === 'chat') {
    if (typeof key !== 'string' || !key.trim()) return null;
    return { view: 'chat', key };
  }
  return { view: normalizedView, key: null };
}

function normalizeRawEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  return normalizeEntry(raw.view, raw.key ?? null);
}

function trimStack(stack, limit = MAX_PANE_HISTORY_ENTRIES) {
  if (stack.length > limit) {
    stack.splice(0, stack.length - limit);
  }
}

function cleanStack(entries, current, limit = MAX_PANE_HISTORY_ENTRIES) {
  if (!Array.isArray(entries)) return [];
  const cleaned = [];
  for (const raw of entries) {
    const entry = normalizeRawEntry(raw);
    if (!entry) continue;
    if (cleaned.length && sameEntry(cleaned.at(-1), entry)) continue;
    cleaned.push(entry);
  }
  while (current && cleaned.length && sameEntry(cleaned.at(-1), current)) {
    cleaned.pop();
  }
  trimStack(cleaned, limit);
  return cleaned;
}

// History belongs to the pane. The empty starting view has no entry.
export class PaneHistory {
  back = [];
  forward = [];
  current = null;

  visit(view, key = null) {
    const entry = normalizeEntry(view, key);
    if (sameEntry(this.current, entry)) return;
    this.setCurrent(entry, this.back);
    this.forward.length = 0;
  }

  move(direction) {
    if (direction !== 'back' && direction !== 'forward') return null;
    const backward = direction === 'back';
    const source = backward ? this.back : this.forward;
    if (!source.length) return null;
    this.setCurrent(source.pop(), backward ? this.forward : this.back);
    return this.current;
  }

  setCurrent(entry, trail) {
    const normalized = entry === null ? null : normalizeRawEntry(entry);
    if (this.current && !sameEntry(trail.at(-1), this.current)) {
      trail.push(this.current);
    }
    this.current = normalized;
    while (normalized && sameEntry(trail.at(-1), normalized)) trail.pop();
    trimStack(trail);
  }

  forgetChat(key) {
    if (typeof key !== 'string' || !key) return;
    this.prune({ isChatValid: (chatKey) => chatKey !== key });
  }

  serialize() {
    const current = normalizeRawEntry(this.current);
    return {
      back: cleanStack(this.back, current),
      forward: cleanStack(this.forward, current),
      current,
    };
  }

  restore(raw) {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      this.back.length = 0;
      this.forward.length = 0;
      this.current = null;
      return false;
    }
    const current = normalizeRawEntry(raw.current);
    const back = cleanStack(raw.back, current);
    const forward = cleanStack(raw.forward, current);
    this.current = current;
    this.back.splice(0, this.back.length, ...back);
    this.forward.splice(0, this.forward.length, ...forward);
    return Boolean(this.current || this.back.length || this.forward.length);
  }

  prune(options = {}) {
    const { isChatValid, isViewValid } = options || {};
    const keep = (entry) => {
      if (!entry) return false;
      if (typeof isViewValid === 'function' && !isViewValid(entry.view)) return false;
      if (entry.view === 'chat' && typeof isChatValid === 'function' && !isChatValid(entry.key)) return false;
      return true;
    };

    const current = normalizeRawEntry(this.current);
    this.current = current && keep(current) ? current : null;

    for (const stack of [this.back, this.forward]) {
      const kept = [];
      for (const raw of stack) {
        const entry = normalizeRawEntry(raw);
        if (entry && keep(entry)) kept.push(entry);
      }
      const next = cleanStack(kept, this.current);
      stack.splice(0, stack.length, ...next);
    }
  }

  reconcileCurrent(view, key = null) {
    const entry = normalizeEntry(view, key);
    if (sameEntry(this.current, entry)) return;
    this.current = entry;
    if (!entry) return;
    for (const stack of [this.back, this.forward]) {
      while (stack.length && sameEntry(stack.at(-1), entry)) {
        stack.pop();
      }
    }
  }
}
