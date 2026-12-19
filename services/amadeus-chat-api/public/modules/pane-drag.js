import { FrameMono } from '../framemono/index.js';

function contains(rect, p) {
  return p.x >= rect.x && p.y >= rect.y && p.x < rect.x + rect.width && p.y < rect.y + rect.height;
}

function intersect(a, b) {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  return { x, y, width: Math.min(a.x + a.width, b.x + b.width) - x,
    height: Math.min(a.y + a.height, b.y + b.height) - y };
}

export function paneDropGeometry(moves, geometry) {
  const zones = [];
  const panes = [];
  // Reserve workspace strips first, then local strips. The remaining rectangles
  // position the live pane frames as well as the targets for swapping them.
  function reserveEdges(rect, edges) {
    const centre = { ...rect };
    for (const move of edges) {
      const pos = move.axis, size = pos === 'x' ? 'width' : 'height';
      const span = Math.min(pos === 'x' ? 6 : 3, Math.max(1, Math.floor(rect[size] / 5)), centre[size] - 1);
      if (span <= 0) continue;
      const strip = { ...centre, [size]: span };
      if (move.side) strip[pos] += centre[size] - span;
      else centre[pos] += span;
      centre[size] -= span;
      zones.push({ ...strip, move });
    }
    return centre;
  }
  const inner = reserveEdges(geometry.grid, moves.filter(m => m.target === null));
  for (const pane of geometry.panes) {
    const area = intersect(inner, pane);
    if (area.width <= 0 || area.height <= 0) continue;
    const centre = reserveEdges(area, moves.filter(m => m.axis && m.target === pane.id));
    panes.push({ id: pane.id, ...centre });
    const swap = moves.find(m => !m.axis && m.target === pane.id);
    if (swap) zones.push({ ...centre, move: swap });
  }
  return { grid: geometry.grid, panes, zones };
}

export function installPaneDrag(frame, {
  workspace,
  moves,
  commit,
  redraw,
  onHeaderContextMenu,
  canHeaderMiddleClick,
  onHeaderMiddleClick,
}) {
  const root = frame.element;
  let gesture = null;
  let suppressClick = false;
  let middlePress = null;
  let suppressAuxClick = false;

  function headerAt(event, point) {
    const geometry = workspace();
    if (!geometry || !root.contains(event.target) || event.target.closest?.('.fm-menu, .fm-overlay-box, .fm-overlay-scrim')) return;
    const cell = frame.cellAt(point);
    return geometry.panes.find(p => contains(p, cell) && cell.y < p.y + 3);
  }

  function clearGesture() {
    if (!gesture) return false;
    const { pointer, preview } = gesture;
    gesture = null;
    if (preview) {
      suppressClick = true;
      preview.dispose();
      root.classList.remove('pane-dragging');
      if (root.hasPointerCapture(pointer)) root.releasePointerCapture(pointer);
    }
    return Boolean(preview);
  }

  function cancel() {
    if (clearGesture()) redraw();
  }

  function signature(plan) {
    return JSON.stringify([frame.cellWidth, frame.cellHeight, plan]);
  }

  function paintPreview(g) {
    const { grid, zones } = g.plan;
    const colors = frame.palette;
    const items = [];
    zones.forEach((zone, index) => {
      const hot = index === g.hover;
      const edge = Boolean(zone.move.axis);
      const x = zone.x - grid.x, y = zone.y - grid.y;
      const color = hot ? (colors.amber ?? colors.light ?? colors.positive) : colors.line;
      const bg = colors.background;
      const id = edge ? 'edge-' + index : 'vacant-' + zone.move.target;
      const { width, height } = zone;
      if (width === 1 || height === 1) {
        const text = width === 1 ? '│' : '─'.repeat(width);
        for (let row = 0; row < height; row++) {
          items.push({ id: id + '-' + row, type: 'text', x, y: y + row, width, text, color, bg });
        }
        return;
      }
      const hasInterior = width > 2 && height > 2;
      items.push({ id, type: 'box', x, y, width, height, color: hasInterior ? colors.line : color, bg });
      if (!hasInterior) return;
      const text = '░'.repeat(width - 2);
      for (let row = 1; row < height - 1; row++) {
        items.push({ id: `shade-${index}-${row}`, type: 'text', x: x + 1, y: y + row, width: width - 2, text, color, bg });
      }
    });
    g.preview.render(items);
  }

  function start(g) {
    const geometry = workspace();
    if (!geometry) { cancel(); return; }
    g.plan = paneDropGeometry(moves(g.source), geometry);
    if (!g.plan.zones.length) { cancel(); return; }
    g.signature = signature(g.plan);
    frame.closeMenus();
    frame.nodes.get('pane-' + g.source)?.view?.releaseHold();
    const { grid } = g.plan;
    const { cellWidth, cellHeight, fontSize, fontFamily, boxGap, palette } = frame;
    const preview = new FrameMono({ columns: grid.width, rows: grid.height, cellWidth, cellHeight,
      fontSize, fontFamily, boxGap, palette: { ...palette, background: 'transparent' } });
    preview.element.classList.add('pane-drop-layer');
    preview.element.inert = true;
    preview.element.setAttribute('aria-hidden', 'true');
    preview.element.style.left = grid.x * cellWidth + 'px';
    preview.element.style.top = grid.y * cellHeight + 'px';
    g.preview = preview.mount(frame.layer);
    root.classList.add('pane-dragging');
    root.setPointerCapture(g.pointer);
    redraw();
    if (gesture === g) paintPreview(g);
  }

  function track(event) {
    const g = gesture;
    if (!g || event.pointerId !== g.pointer) return;
    if (event.type === 'pointermove' && event.pointerType === 'mouse' && !event.buttons) {
      cancel();
      return;
    }
    if (!g.preview) {
      if (Math.hypot(event.clientX - g.x, event.clientY - g.y) < (event.pointerType === 'mouse' ? 5 : 8)) return;
      start(g);
      if (gesture !== g || !g.preview) return;
    }
    const cell = frame.cellAt(event);
    const index = g.plan.zones.findIndex(z => contains(z, cell));
    if (index !== g.hover) {
      g.hover = index;
      paintPreview(g);
    }
    event.preventDefault();
  }

  root.addEventListener('mousedown', e => {
    if (e.button !== 1 || gesture || !canHeaderMiddleClick) return;
    const pane = headerAt(e, e);
    if (pane && canHeaderMiddleClick(pane.id)) e.preventDefault();
  }, true);
  window.addEventListener('pointerdown', event => {
    if (!event.isPrimary) { cancel(); middlePress = null; return; }
    cancel();
    suppressClick = false;
    suppressAuxClick = false;
    if (event.button === 1) {
      middlePress = null;
      if (canHeaderMiddleClick) {
        const pane = headerAt(event, event);
        if (pane && canHeaderMiddleClick(pane.id)) {
          middlePress = { id: pane.id, pointer: event.pointerId };
          event.preventDefault();
        }
      }
      return;
    }
    middlePress = null;
    if (event.button !== 0) return;
    const pane = headerAt(event, event);
    if (!pane || !moves(pane.id).length) return;
    gesture = { source: pane.id, pointer: event.pointerId, x: event.clientX, y: event.clientY, hover: -1 };
    if (event.pointerType === 'mouse') event.preventDefault();
  }, true);
  window.addEventListener('pointermove', track, { capture: true, passive: false });
  window.addEventListener('pointerup', event => {
    if (event.button === 1 && middlePress && event.pointerId === middlePress.pointer) {
      const pressId = middlePress.id;
      middlePress = null;
      const pane = headerAt(event, event);
      if (pane && pane.id === pressId && onHeaderMiddleClick?.(pane.id, event)) {
        suppressAuxClick = true;
        event.preventDefault();
        event.stopPropagation();
      }
      return;
    }
    if (!gesture || event.pointerId !== gesture.pointer) return;
    if (gesture.preview) track(event);
    const { source, plan, hover } = gesture;
    if (clearGesture()) {
      const target = plan.zones[hover];
      if (target) commit(source, target.move);
      redraw();
    }
  }, true);
  window.addEventListener('auxclick', e => {
    if (e.button !== 1) return;
    if (suppressAuxClick) {
      suppressAuxClick = false;
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (!canHeaderMiddleClick) return;
    const pane = headerAt(e, e);
    if (pane && canHeaderMiddleClick(pane.id)) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);
  window.addEventListener('pointercancel', e => {
    if (e.pointerId === middlePress?.pointer) middlePress = null;
    if (e.pointerId === gesture?.pointer) cancel();
  }, true);
  window.addEventListener('blur', () => {
    middlePress = null;
    suppressAuxClick = false;
    cancel();
  });
  window.addEventListener('keydown', e => {
    if (e.key === 'Escape') {
      middlePress = null;
      if (gesture) {
        e.preventDefault();
        e.stopImmediatePropagation();
        cancel();
      }
    }
  }, true);
  window.addEventListener('click', e => {
    if (suppressClick && (e.detail || e.pointerType)) {
      suppressClick = false;
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
  root.addEventListener('selectstart', e => { if (gesture) e.preventDefault(); });
  root.addEventListener('contextmenu', e => {
    if (gesture) {
      e.preventDefault();
      return;
    }
    if (e.pointerType === 'touch' || !onHeaderContextMenu) return;
    const pane = headerAt(e, e);
    if (pane && onHeaderContextMenu(pane.id, e)) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  return {
    ownsTouch(event) {
      const pane = headerAt(event, event.touches[0]);
      return Boolean(pane && moves(pane.id).length);
    },
    panePositions(geometry) {
      if (gesture?.preview) {
        if (workspace() && signature(paneDropGeometry(moves(gesture.source), geometry)) === gesture.signature) {
          return gesture.plan.panes;
        }
        clearGesture();
      }
      return geometry.panes;
    },
    afterRender() {
      if (gesture?.preview && !workspace()) clearGesture();
      else gesture?.preview?.setBoxGap(frame.boxGap);
    },
  };
}
