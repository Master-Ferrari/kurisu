import { FrameMono } from '../framemono/index.js';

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
    const { pointer, preview } = gesture;
    gesture = null;
    if (preview) {
      suppressClick = true;
      preview.dispose();
      root.classList.remove('pane-dragging');
      if (root.hasPointerCapture(pointer)) root.releasePointerCapture(pointer);
    }
  }

  function zonesFor(source) {
    const geometry = workspace();
    return geometry ? paneDropZones(moves(source), geometry) : [];
  }

  function paintPreview(g) {
    const { grid, panes } = g.geometry;
    const colors = frame.palette;
    const items = [];
    for (const pane of panes) {
      if (pane.id !== g.source) {
        const view = frame.nodes.get('pane-' + pane.id).view;
        const box = view.items.find(item => item.type === 'box' && item.x === 0 && item.y === 0);
        items.push({ ...box, id: 'vacant-' + pane.id, x: pane.x - grid.x, y: pane.y - grid.y,
          title: '', dividers: [], bg: colors.background });
      }
      const interior = { x: pane.x + 1, y: pane.y + 1, width: pane.width - 2, height: pane.height - 2 };
      g.zones.forEach((zone, index) => {
        const area = intersect(zone, interior);
        if (area.width <= 0 || area.height <= 0) return;
        const hot = index === g.hover;
        const color = hot ? colors.positive : zone.move.axis ? colors.muted : colors.line;
        const bg = hot ? colors.hoverBg : zone.move.target === null ? colors.surface : colors.background;
        const text = '░'.repeat(area.width);
        for (let row = 0; row < area.height; row++) {
          items.push({ id: `shade-${pane.id}-${index}-${row}`, type: 'text',
            x: area.x - grid.x, y: area.y - grid.y + row, width: area.width, text, color, bg });
        }
      });
    }
    g.preview.render(items);
  }

  function start(g) {
    g.zones = zonesFor(g.source);
    if (!g.zones.length) { cancel(); return; }
    g.signature = JSON.stringify([frame.cellWidth, frame.cellHeight, g.zones]);
    frame.closeMenus();
    frame.nodes.get('pane-' + g.source)?.view?.releaseHold();
    g.geometry = workspace();
    const { grid } = g.geometry;
    const { cellWidth, cellHeight, fontSize, fontFamily, boxGap, palette } = frame;
    const preview = new FrameMono({ columns: grid.width, rows: grid.height, cellWidth, cellHeight,
      fontSize, fontFamily, boxGap, palette: { ...palette, background: 'transparent' } });
    preview.element.classList.add('pane-drop-layer');
    preview.element.inert = true;
    preview.element.setAttribute('aria-hidden', 'true');
    preview.element.style.left = grid.x * cellWidth + 'px';
    preview.element.style.top = grid.y * cellHeight + 'px';
    g.preview = preview.mount(frame.layer);
    paintPreview(g);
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
    if (!g.preview) {
      if (Math.hypot(event.clientX - g.x, event.clientY - g.y) < (event.pointerType === 'mouse' ? 5 : 8)) return;
      start(g);
      if (!g.preview) return;
    }
    const cell = frame.cellAt(event);
    const index = g.zones.findIndex(z => contains(z, cell));
    if (index !== g.hover) {
      g.hover = index;
      paintPreview(g);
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
    if (gesture.preview) track(event);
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
      if (gesture?.preview &&
          JSON.stringify([frame.cellWidth, frame.cellHeight, zonesFor(gesture.source)]) !== gesture.signature) cancel();
    },
  };
}
