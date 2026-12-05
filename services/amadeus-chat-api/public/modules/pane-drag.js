function contains(rect, p) {
  return p.x >= rect.x && p.y >= rect.y && p.x < rect.x + rect.width && p.y < rect.y + rect.height;
}

function intersect(a, b) {
  const x = Math.max(a.x, b.x), y = Math.max(a.y, b.y);
  return { x, y, width: Math.min(a.x + a.width, b.x + b.width) - x,
    height: Math.min(a.y + a.height, b.y + b.height) - y };
}

export function paneDropZones(moves, geometry) {
  const zones = [];
  // Outer strips get the workspace edges. Local strips sit inside them, leaving
  // the centre of each other pane for a swap. Each visible pixel has one meaning.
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
    const swap = moves.find(m => !m.axis && m.target === pane.id);
    if (swap) zones.push({ ...centre, move: swap });
  }
  return zones;
}

export function installPaneDrag(frame, { workspace, moves, commit }) {
  const root = frame.element;
  let gesture = null;
  let suppressClick = false;

  function headerAt(event, point) {
    const geometry = workspace();
    if (!geometry || !root.contains(event.target) || event.target.closest?.('.fm-menu, .fm-overlay-box, .fm-overlay-scrim')) return;
    const cell = frame.cellAt(point);
    return geometry.panes.find(p => contains(p, cell) && cell.y < p.y + 3);
  }

  function cancel() {
    if (!gesture) return;
    const { pointer, layer } = gesture;
    gesture = null;
    if (layer) {
      suppressClick = true;
      layer.remove();
      root.classList.remove('pane-dragging');
      if (root.hasPointerCapture(pointer)) root.releasePointerCapture(pointer);
    }
  }

  function zonesFor(source) {
    const geometry = workspace();
    return geometry ? paneDropZones(moves(source), geometry) : [];
  }

  function start(g) {
    g.zones = zonesFor(g.source);
    if (!g.zones.length) { cancel(); return; }
    g.signature = JSON.stringify([frame.cellWidth, frame.cellHeight, g.zones]);
    frame.closeMenus();
    frame.nodes.get('pane-' + g.source)?.view?.releaseHold();
    const layer = document.createElement('div');
    layer.className = 'pane-drop-layer';
    layer.setAttribute('aria-hidden', 'true');
    for (const zone of g.zones) {
      const el = document.createElement('div');
      el.className = zone.move.axis ? 'pane-drop-zone pane-drop-edge' : 'pane-drop-zone';
      Object.assign(el.style, { left: zone.x * frame.cellWidth + 'px', top: zone.y * frame.cellHeight + 'px',
        width: zone.width * frame.cellWidth + 'px', height: zone.height * frame.cellHeight + 'px' });
      layer.append(el);
    }
    g.layer = layer;
    frame.layer.append(layer);
    root.classList.add('pane-dragging');
    root.setPointerCapture(g.pointer);
  }

  function track(event) {
    const g = gesture;
    if (!g || event.pointerId !== g.pointer) return;
    if (event.type === 'pointermove' && event.pointerType === 'mouse' && !event.buttons) {
      cancel();
      return;
    }
    if (!g.layer) {
      if (Math.hypot(event.clientX - g.x, event.clientY - g.y) < (event.pointerType === 'mouse' ? 5 : 8)) return;
      start(g);
      if (!g.layer) return;
    }
    const cell = frame.cellAt(event);
    const index = g.zones.findIndex(z => contains(z, cell));
    if (index !== g.hover) {
      g.layer.children[g.hover]?.classList.remove('is-over');
      g.layer.children[index]?.classList.add('is-over');
      g.hover = index;
    }
    event.preventDefault();
  }

  window.addEventListener('pointerdown', event => {
    if (!event.isPrimary) { cancel(); return; }
    cancel();
    suppressClick = false;
    if (event.button !== 0) return;
    const pane = headerAt(event, event);
    if (!pane || !moves(pane.id).length) return;
    gesture = { source: pane.id, pointer: event.pointerId, x: event.clientX, y: event.clientY, hover: -1 };
    if (event.pointerType === 'mouse') event.preventDefault();
  }, true);
  window.addEventListener('pointermove', track, { capture: true, passive: false });
  window.addEventListener('pointerup', event => {
    if (!gesture || event.pointerId !== gesture.pointer) return;
    if (gesture.layer) track(event);
    const { source, zones, hover } = gesture;
    cancel();
    if (zones?.[hover]) commit(source, zones[hover].move);
  }, true);
  window.addEventListener('pointercancel', e => { if (e.pointerId === gesture?.pointer) cancel(); }, true);
  window.addEventListener('blur', cancel);
  window.addEventListener('keydown', e => {
    if (gesture && e.key === 'Escape') {
      e.preventDefault();
      e.stopImmediatePropagation();
      cancel();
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
  root.addEventListener('contextmenu', e => { if (gesture) e.preventDefault(); });

  return {
    ownsTouch(event) {
      const pane = headerAt(event, event.touches[0]);
      return Boolean(pane && moves(pane.id).length);
    },
    afterRender() {
      if (gesture?.layer &&
          JSON.stringify([frame.cellWidth, frame.cellHeight, zonesFor(gesture.source)]) !== gesture.signature) cancel();
    },
  };
}
