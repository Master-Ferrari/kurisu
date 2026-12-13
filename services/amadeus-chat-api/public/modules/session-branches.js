// Sessions arrive in priority order. A busy or pinned child lifts its whole
// branch, while the root keeps its own project and settings.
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
