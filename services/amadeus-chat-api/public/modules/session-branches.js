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

export function installBranchDrag(frame, { mobile, sessions, commit, palette, notice }) {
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
    const button = list.view.selection;
    // Avoid text selection and the long-press action while moving chats.
    start.preventDefault();
    if (start.pointerType !== 'mouse') start.stopPropagation();
    const source = sessions().find(s => s.key === key);
    if (!source) return;
    const controller = new AbortController();
    const options = { capture: true, signal: controller.signal };
    let preview, timer, point;
    const blocked = sessions().some(s => s.parentKey === key);

    function update() {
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
      const bounds = valid && !detach && list.view.nodes.get(row.id)?.el.getBoundingClientRect();
      const colors = palette();
      preview.textContent = detach ? '← в основной список' : (valid ? '╰─ ' : '') + source.title;
      Object.assign(preview.style, {
        left: (bounds ? bounds.left : Math.min(clientX + 8, rect.right - 80)) + 'px',
        top: (bounds ? bounds.bottom : clientY - 32) + 'px',
        color: valid ? colors.positive : colors.muted,
        borderTop: '1px solid ' + (valid ? colors.positive : 'transparent'),
      });
      return valid ? parent : null;
    }

    function move(event) {
      if (event.pointerId !== start.pointerId) return;
      point = event;
      if (!preview) {
        if (Math.hypot(event.clientX - start.clientX, event.clientY - start.clientY) < 6) return;
        suppressClick = true;
        if (blocked) {
          notice('сначала отделите подчаты этой ветки');
          return cancel();
        }
        list.el.setPointerCapture(event.pointerId);
        preview = document.createElement('div');
        Object.assign(preview.style, {
          position: 'fixed', pointerEvents: 'none', zIndex: '10000', padding: '1px 5px',
          whiteSpace: 'nowrap', overflow: 'hidden', textOverflow: 'ellipsis',
          maxWidth: list.el.clientWidth * 0.8 + 'px', font: getComputedStyle(button).font,
          background: palette().activeBg,
        });
        document.body.append(preview);
        timer = setInterval(() => {
          const r = list.el.getBoundingClientRect();
          if (point.clientX < r.left || point.clientX > r.right || point.clientY < r.top || point.clientY > r.bottom) return;
          const step = point.clientY < r.top + 16 ? -1 : point.clientY > r.bottom - 16 ? 1 : 0;
          if (step) {
            list.el.scrollTop += step * frame.cellHeight;
            update();
          }
        }, 100);
      }
      update();
    }

    function cancel() {
      controller.abort();
      clearInterval(timer);
      preview?.remove();
      if (list.el.hasPointerCapture(start.pointerId)) list.el.releasePointerCapture(start.pointerId);
    }
    window.addEventListener('pointermove', move, options);
    window.addEventListener('pointerup', event => {
      if (event.pointerId !== start.pointerId) return;
      point = event;
      const parent = preview ? update() : null;
      cancel();
      if (parent != null) commit(key, parent);
    }, options);
    window.addEventListener('pointercancel', e => { if (e.pointerId === start.pointerId) cancel(); }, options);
    window.addEventListener('blur', cancel, options);
    window.addEventListener('keydown', e => { if (e.key === 'Escape') cancel(); }, options);
  }, true);
  return {
    get enabled() { return enabled; },
    toggle() {
      enabled = !enabled;
      root.classList.toggle('branch-mode', enabled);
    },
  };
}
