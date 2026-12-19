// Sessions arrive in priority order. A busy or pinned child lifts its whole
// branch, while the root keeps its own project and settings.
export const BRANCH_DEFAULT_LIMIT = 2;
export const PROJECT_DEFAULT_LIMIT = 6;

export function groupBranches(sessions) {
  const byKey = new Map(sessions.map(s => [s.key, s]));
  const branches = new Map();
  for (const session of sessions) {
    const root = byKey.get(session.parentKey) || session;
    if (!branches.has(root.key)) branches.set(root.key, { root, children: [] });
    if (root !== session) branches.get(root.key).children.push(session);
  }
  return branches;
}

export function getBranchLimit(rootKey, limits = null) {
  const raw = limits && Object.prototype.hasOwnProperty.call(limits, rootKey)
    ? Number(limits[rootKey])
    : NaN;
  return Number.isFinite(raw) && raw > BRANCH_DEFAULT_LIMIT
    ? Math.floor(raw)
    : BRANCH_DEFAULT_LIMIT;
}

export function nextBranchLimit(limit = BRANCH_DEFAULT_LIMIT) {
  const cur = Number.isFinite(limit) && limit >= BRANCH_DEFAULT_LIMIT
    ? Math.floor(limit)
    : BRANCH_DEFAULT_LIMIT;
  if (cur < 5) return 5;
  if (cur < 8) return 8;
  return cur + 10;
}

export function nextProjectLimit(limit = PROJECT_DEFAULT_LIMIT) {
  const cur = Number.isFinite(limit) && limit >= PROJECT_DEFAULT_LIMIT
    ? Math.floor(limit)
    : PROJECT_DEFAULT_LIMIT;
  return cur < 12 ? 12 : cur + 10;
}

export function paginateBranchChildren(children, { limit = BRANCH_DEFAULT_LIMIT, isHot } = {}) {
  if (!Array.isArray(children) || !children.length) {
    return {
      visible: [],
      hiddenCount: 0,
      hiddenUnread: 0,
      hiddenHasCompleteUnread: false,
      canCollapse: false,
      nextLimit: null,
    };
  }
  const effectiveLimit = Number.isFinite(limit) && limit >= BRANCH_DEFAULT_LIMIT
    ? Math.floor(limit)
    : BRANCH_DEFAULT_LIMIT;

  const visibleSet = new Set();
  for (const child of children) {
    if (typeof isHot === 'function' && isHot(child)) visibleSet.add(child);
  }
  for (const child of children) {
    if (visibleSet.size >= effectiveLimit) break;
    visibleSet.add(child);
  }

  const visible = [];
  let hiddenCount = 0;
  let hiddenUnread = 0;
  let hiddenHasCompleteUnread = false;
  for (const child of children) {
    if (visibleSet.has(child)) {
      visible.push(child);
    } else {
      hiddenCount++;
      if (child?.unread && !child?.muted) {
        hiddenUnread++;
        if (child.lastTurnStatus === 'complete') hiddenHasCompleteUnread = true;
      }
    }
  }

  const canCollapse = effectiveLimit > BRANCH_DEFAULT_LIMIT && children.length > BRANCH_DEFAULT_LIMIT;
  const nextLimit = hiddenCount > 0 ? nextBranchLimit(effectiveLimit) : null;
  return {
    visible,
    hiddenCount,
    hiddenUnread,
    hiddenHasCompleteUnread,
    canCollapse,
    nextLimit,
  };
}

export function paginateProjectBranches(branches, { limit = PROJECT_DEFAULT_LIMIT, isHotSession } = {}) {
  if (!Array.isArray(branches) || !branches.length) {
    return {
      visible: [],
      hiddenCount: 0,
      hiddenUnread: 0,
      hiddenHasCompleteUnread: false,
      canCollapse: false,
      nextLimit: null,
    };
  }
  const effectiveLimit = Number.isFinite(limit) && limit >= PROJECT_DEFAULT_LIMIT
    ? Math.floor(limit)
    : PROJECT_DEFAULT_LIMIT;

  const isBranchHot = (branch) => {
    if (typeof isHotSession !== 'function') return false;
    if (branch?.root && isHotSession(branch.root)) return true;
    return Array.isArray(branch?.children) && branch.children.some((c) => isHotSession(c));
  };

  const visibleSet = new Set();
  for (const branch of branches) {
    if (isBranchHot(branch)) visibleSet.add(branch);
  }
  for (const branch of branches) {
    if (visibleSet.size >= effectiveLimit) break;
    visibleSet.add(branch);
  }

  const visible = [];
  let hiddenCount = 0;
  let hiddenUnread = 0;
  let hiddenHasCompleteUnread = false;
  const countUnread = (s) => {
    if (!s?.unread) return;
    hiddenUnread++;
    if (s.lastTurnStatus === 'complete') hiddenHasCompleteUnread = true;
  };
  for (const branch of branches) {
    if (visibleSet.has(branch)) {
      visible.push(branch);
    } else {
      hiddenCount++;
      countUnread(branch?.root);
      if (Array.isArray(branch?.children)) {
        for (const child of branch.children) {
          if (child?.muted) continue;
          countUnread(child);
        }
      }
    }
  }

  const canCollapse = effectiveLimit > PROJECT_DEFAULT_LIMIT && branches.length > PROJECT_DEFAULT_LIMIT;
  const nextLimit = hiddenCount > 0 ? nextProjectLimit(effectiveLimit) : null;
  return {
    visible,
    hiddenCount,
    hiddenUnread,
    hiddenHasCompleteUnread,
    canCollapse,
    nextLimit,
  };
}

export function formatBranchFooterRow({
  hiddenCount = 0,
  canCollapse = false,
  hiddenUnread = 0,
  hiddenHasCompleteUnread = false,
  maxWidth = 40,
  itemNoun = 'подчаты',
} = {}) {
  const hasMore = hiddenCount > 0;
  if (!hasMore && !canCollapse) return null;

  const fullMore = `[▸ ещё ${hiddenCount}]`;
  const shortMore = `[▸ ${hiddenCount}]`;
  const fullCollapse = '[▴ скрыть]';
  const shortCollapse = '[▴]';
  const unreadSuffix = hasMore && hiddenUnread > 0 ? ` · ● ${hiddenUnread}` : '';

  let moreText = null;
  let collapseText = null;
  let showUnread = false;

  if (hasMore && canCollapse) {
    if (unreadSuffix) {
      if (fullMore.length + 1 + fullCollapse.length + unreadSuffix.length <= maxWidth) {
        moreText = fullMore;
        collapseText = fullCollapse;
        showUnread = true;
      } else if (shortMore.length + 1 + fullCollapse.length + unreadSuffix.length <= maxWidth) {
        moreText = shortMore;
        collapseText = fullCollapse;
        showUnread = true;
      } else if (shortMore.length + 1 + shortCollapse.length + unreadSuffix.length <= maxWidth) {
        moreText = shortMore;
        collapseText = shortCollapse;
        showUnread = true;
      } else {
        moreText = shortMore;
        collapseText = shortCollapse;
      }
    } else if (fullMore.length + 1 + fullCollapse.length <= maxWidth) {
      moreText = fullMore;
      collapseText = fullCollapse;
    } else if (shortMore.length + 1 + fullCollapse.length <= maxWidth) {
      moreText = shortMore;
      collapseText = fullCollapse;
    } else {
      moreText = shortMore;
      collapseText = shortCollapse;
    }
  } else if (hasMore) {
    if (unreadSuffix) {
      if (fullMore.length + unreadSuffix.length <= maxWidth) {
        moreText = fullMore;
        showUnread = true;
      } else if (shortMore.length + unreadSuffix.length <= maxWidth) {
        moreText = shortMore;
        showUnread = true;
      } else {
        moreText = shortMore;
      }
    } else {
      moreText = fullMore.length <= maxWidth ? fullMore : shortMore;
    }
  } else {
    collapseText = fullCollapse.length <= maxWidth ? fullCollapse : shortCollapse;
  }

  return {
    moreText,
    moreLabel: hasMore ? `показать ещё ${itemNoun} (скрыто ${hiddenCount})` : '',
    collapseText,
    collapseLabel: canCollapse ? `скрыть ${itemNoun}` : '',
    showUnread,
    hiddenUnread: showUnread ? hiddenUnread : 0,
    unreadColor: hiddenHasCompleteUnread ? 'green' : 'dim',
  };
}

export function installBranchDrag(frame, { mobile, sessions, commit, redraw }) {
  let targetKey = null;
  function setTarget(key) {
    if (key === targetKey) return;
    targetKey = key;
    redraw();
  }

  let enabled = !mobile;
  let suppressClick = false;
  const root = frame.element;
  root.addEventListener('click', event => {
    if (suppressClick && event.detail) {
      suppressClick = false;
      event.preventDefault();
      event.stopImmediatePropagation();
    }
  }, true);

  root.addEventListener('pointerdown', start => {
    if (!start.isPrimary || start.button !== 0) return;
    suppressClick = false;
    const list = frame.nodes.get('scroll-sessions');
    if (!enabled || !list?.view.selection.contains(start.target)) return;
    const { x, y } = list.view.cellAt(start);
    const hit = list.view.hitAt(x, y);
    if (!hit?.id?.startsWith('sess-')) return;
    const key = hit.id.slice(5);
    // Avoid text selection and the long-press action while moving chats.
    start.preventDefault();
    if (start.pointerType !== 'mouse') start.stopPropagation();
    const source = sessions().find(s => s.key === key);
    if (!source) return;
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    let dragging = false;
    let timer, point;
    const blocked = sessions().some(s => s.parentKey === key);

    function dropTarget() {
      const rect = list.el.getBoundingClientRect();
      const { clientX, clientY } = point;
      if (!list.el.isConnected) return;
      const inside = clientX >= rect.left && clientX < rect.right && clientY >= rect.top && clientY < rect.bottom;
      const { x, y } = list.view.cellAt(point);
      const row = inside && list.item.items.find(item => item.y === y && item.id.startsWith('sess-'));
      const target = row && sessions().find(s => s.key === row.id.slice(5));
      const detach = inside && source.parentKey && x < 3;
      const parent = detach ? '' : target && target.key !== key ? target.parentKey || target.key : null;
      const valid = parent != null && parent !== key && parent !== (source.parentKey || '');
      return valid ? parent : null;
    }

    function update() {
      setTarget(dropTarget() || null);
    }

    function move(event) {
      if (event.pointerId !== start.pointerId) return;
      point = event;
      if (!dragging) {
        if (Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < 6) return;
        suppressClick = true;
        if (blocked) return cancel();
        dragging = true;
        list.el.setPointerCapture(event.pointerId);
        list.el.addEventListener('scroll', update, { signal: controller.signal });
        list.el.addEventListener('lostpointercapture', e => {
          if (e.target === list.el && e.pointerId === start.pointerId) cancel();
        }, { signal: controller.signal });
        timer = setInterval(() => {
          const r = list.el.getBoundingClientRect();
          if (point.clientX < r.left || point.clientX > r.right || point.clientY < r.top || point.clientY > r.bottom) return;
          const step = point.clientY < r.top + 16 ? -1 : point.clientY > r.bottom - 16 ? 1 : 0;
          if (step) list.el.scrollTop += step * frame.cellHeight;
        }, 100);
      }
      update();
    }

    function cancel() {
      controller.abort();
      clearInterval(timer);
      setTarget(null);
      if (list.el.hasPointerCapture(start.pointerId)) list.el.releasePointerCapture(start.pointerId);
    }
    window.addEventListener('pointermove', move, options);
    window.addEventListener('pointerup', event => {
      if (event.pointerId !== start.pointerId) return;
      point = event;
      const parent = dragging ? dropTarget() : null;
      cancel();
      if (parent != null) commit(key, parent);
    }, options);
    window.addEventListener('pointercancel', e => { if (e.pointerId === start.pointerId) cancel(); }, options);
    window.addEventListener('blur', cancel, options);
    window.addEventListener('keydown', e => { if (e.key === 'Escape') cancel(); }, options);
  }, true);
  return {
    get enabled() { return enabled; },
    get targetKey() { return targetKey; },
    toggle() {
      enabled = !enabled;
      root.classList.toggle('branch-mode', enabled);
    },
  };
}
