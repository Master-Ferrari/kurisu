const VALID_PRESETS = new Set(['actual', 'contain', 'cover']);

export function createViewerZoomState(initial = null) {
  if (initial && typeof initial === 'object') {
    return {
      loop: Boolean(initial.loop),
      fit: initial.fit !== false,
      scale: Number.isFinite(Number(initial.scale)) && Number(initial.scale) > 0 ? Number(initial.scale) : 1,
      panX: Number.isFinite(Number(initial.panX)) ? Number(initial.panX) : 0,
      panY: Number.isFinite(Number(initial.panY)) ? Number(initial.panY) : 0,
      natW: Number.isFinite(Number(initial.natW)) ? Number(initial.natW) : 0,
      natH: Number.isFinite(Number(initial.natH)) ? Number(initial.natH) : 0,
      vw: Number.isFinite(Number(initial.vw)) ? Number(initial.vw) : 0,
      vh: Number.isFinite(Number(initial.vh)) ? Number(initial.vh) : 0,
      percent: Number.isFinite(Number(initial.percent)) ? Number(initial.percent) : null,
      nextPreset: VALID_PRESETS.has(initial.nextPreset) ? initial.nextPreset : 'actual',
    };
  }
  return {
    loop: false,
    fit: true,
    scale: 1,
    panX: 0,
    panY: 0,
    natW: 0,
    natH: 0,
    vw: 0,
    vh: 0,
    percent: null,
    nextPreset: 'actual',
  };
}

export function computeFitScale(vw, vh, natW, natH) {
  if (!(vw > 0 && vh > 0 && natW > 0 && natH > 0)) return 1;
  return Math.min(vw / natW, vh / natH);
}

export function computeCoverScale(vw, vh, natW, natH) {
  if (!(vw > 0 && vh > 0 && natW > 0 && natH > 0)) return 1;
  return Math.max(vw / natW, vh / natH);
}

export function zoomBounds(fitScale) {
  const f = Number.isFinite(fitScale) && fitScale > 0 ? fitScale : 1;
  return {
    minScale: Math.max(0.01, Math.min(0.1, f * 0.25)),
    maxScale: Math.max(16, f * 16, 1),
  };
}

export function cycleViewerZoomPreset(vs) {
  if (!vs || typeof vs !== 'object') return null;
  const target = VALID_PRESETS.has(vs.nextPreset) ? vs.nextPreset : 'actual';
  const hasDims = vs.vw > 0 && vs.vh > 0 && vs.natW > 0 && vs.natH > 0;
  const fitScale = hasDims ? computeFitScale(vs.vw, vs.vh, vs.natW, vs.natH) : 1;
  const coverScale = hasDims ? computeCoverScale(vs.vw, vs.vh, vs.natW, vs.natH) : 1;
  let nextScale = 1;
  let following = 'contain';
  if (target === 'actual') {
    nextScale = 1;
    following = 'contain';
  } else if (target === 'contain') {
    nextScale = fitScale;
    following = 'cover';
  } else {
    nextScale = coverScale;
    following = 'actual';
  }
  const { minScale, maxScale } = zoomBounds(fitScale);
  const clampedScale = Math.max(minScale, Math.min(Math.max(maxScale, coverScale), nextScale));
  vs.fit = false;
  vs.scale = clampedScale;
  vs.panX = 0;
  vs.panY = 0;
  vs.percent = Math.max(1, Math.round(clampedScale * 100));
  vs.nextPreset = following;
  return { applied: target, scale: vs.scale, percent: vs.percent, nextPreset: vs.nextPreset };
}

export function clampZoomScale(scale, fitScale) {
  const { minScale, maxScale } = zoomBounds(fitScale);
  const s = Number.isFinite(scale) && scale > 0 ? scale : fitScale || 1;
  return Math.max(minScale, Math.min(maxScale, s));
}

export function clampPan(panX, panY, vw, vh, natW, natH, scale) {
  const rw = natW * scale;
  const rh = natH * scale;
  const maxPanX = Math.max(0, (rw - vw) / 2);
  const maxPanY = Math.max(0, (rh - vh) / 2);
  return {
    panX: Math.max(-maxPanX, Math.min(maxPanX, Number.isFinite(panX) ? panX : 0)) || 0,
    panY: Math.max(-maxPanY, Math.min(maxPanY, Number.isFinite(panY) ? panY : 0)) || 0,
    rw,
    rh,
    canPan: rw > vw + 1 || rh > vh + 1,
  };
}

export function computeZoomStep({ vw, vh, natW, natH, state, nextScaleRaw, anchorX, anchorY }) {
  const fitScale = computeFitScale(vw, vh, natW, natH);
  const prevScale = state.fit ? fitScale : (Number(state.scale) || fitScale);
  const nextScale = clampZoomScale(nextScaleRaw, fitScale);
  const k = nextScale / prevScale;
  const ax = anchorX - vw / 2;
  const ay = anchorY - vh / 2;
  const rawPanX = ax - (ax - (state.panX || 0)) * k;
  const rawPanY = ay - (ay - (state.panY || 0)) * k;
  const clamped = clampPan(rawPanX, rawPanY, vw, vh, natW, natH, nextScale);
  return {
    fit: false,
    scale: nextScale,
    panX: clamped.panX,
    panY: clamped.panY,
    percent: Math.max(1, Math.round(nextScale * 100)),
  };
}

export function computePinchStep({ vw, vh, natW, natH, pinch, d1, midX, midY, rectLeft, rectTop }) {
  const fitScale = computeFitScale(vw, vh, natW, natH);
  const ratio = d1 / Math.max(1, pinch.d0);
  const nextScale = clampZoomScale(pinch.scale0 * ratio, fitScale);
  const k = nextScale / Math.max(0.0001, pinch.scale0);
  const ax = (pinch.midX - rectLeft) - vw / 2;
  const ay = (pinch.midY - rectTop) - vh / 2;
  const rawPanX = ax - (ax - pinch.panX0) * k + (midX - pinch.midX);
  const rawPanY = ay - (ay - pinch.panY0) * k + (midY - pinch.midY);
  const clamped = clampPan(rawPanX, rawPanY, vw, vh, natW, natH, nextScale);
  return {
    fit: false,
    scale: nextScale,
    panX: clamped.panX,
    panY: clamped.panY,
    percent: Math.max(1, Math.round(nextScale * 100)),
  };
}

export function createZoomMediaEntry(layer, item) {
  const mediaTag = item.type === 'video' ? 'video' : 'img';
  const el = document.createElement('div');
  el.className = 'fm-media-viewport';
  el.dataset.fmId = item.id;
  const mediaEl = document.createElement(mediaTag);
  if (mediaTag === 'img') {
    mediaEl.draggable = false;
    mediaEl.decoding = 'async';
  } else {
    mediaEl.playsInline = true;
  }
  el.append(mediaEl);
  layer.append(el);

  const entry = {
    el,
    mediaEl,
    mediaTag,
    item,
    isZoomMedia: true,
    vw: 1,
    vh: 1,
    pointers: new Map(),
    pan: null,
    pinch: null,
    dragging: false,
    suppressClickUntil: 0,
    srcLoaded: false,
  };

  const getState = () => {
    if (!entry.item.viewerState) entry.item.viewerState = createViewerZoomState();
    return entry.item.viewerState;
  };

  const getNaturalSize = () => {
    if (!entry.srcLoaded) return { natW: 0, natH: 0 };
    const natW = mediaTag === 'video' ? (mediaEl.videoWidth || 0) : (mediaEl.naturalWidth || 0);
    const natH = mediaTag === 'video' ? (mediaEl.videoHeight || 0) : (mediaEl.naturalHeight || 0);
    return { natW, natH };
  };

  const isOnVideoControls = (e) => {
    if (mediaTag !== 'video' || !mediaEl.controls) return false;
    const r = mediaEl.getBoundingClientRect();
    return e.clientY >= r.bottom - 52 && e.clientY <= r.bottom + 4 && e.clientX >= r.left && e.clientX <= r.right;
  };

  const applyTransform = ({ notify = false, deferNotify = false } = {}) => {
    const vs = getState();
    const vw = Math.max(1, entry.vw);
    const vh = Math.max(1, entry.vh);
    vs.vw = vw;
    vs.vh = vh;
    const { natW, natH } = getNaturalSize();
    if (natW > 0 && natH > 0) {
      vs.natW = natW;
      vs.natH = natH;
      const fitScale = computeFitScale(vw, vh, natW, natH);
      const coverScale = computeCoverScale(vw, vh, natW, natH);
      if (vs.fit) {
        vs.scale = fitScale;
        vs.panX = 0;
        vs.panY = 0;
      } else {
        const { minScale, maxScale } = zoomBounds(fitScale);
        vs.scale = Math.max(minScale, Math.min(Math.max(maxScale, coverScale), Number(vs.scale) || fitScale));
      }
      const clamped = clampPan(vs.panX, vs.panY, vw, vh, natW, natH, vs.scale);
      vs.panX = clamped.panX;
      vs.panY = clamped.panY;
      const tx = (vw - clamped.rw) / 2 + vs.panX;
      const ty = (vh - clamped.rh) / 2 + vs.panY;
      mediaEl.style.width = clamped.rw + 'px';
      mediaEl.style.height = clamped.rh + 'px';
      mediaEl.style.objectFit = 'fill';
      mediaEl.style.transform = `translate3d(${tx}px, ${ty}px, 0)`;
      el.style.cursor = entry.dragging ? 'grabbing' : clamped.canPan ? 'grab' : 'default';
      const nextPct = Math.max(1, Math.round(vs.scale * 100));
      if (vs.percent !== nextPct) {
        vs.percent = nextPct;
        if (notify) {
          if (deferNotify) {
            queueMicrotask(() => entry.item.onZoomChange?.(nextPct, vs));
          } else {
            entry.item.onZoomChange?.(nextPct, vs);
          }
        }
      }
    } else {
      mediaEl.style.width = vw + 'px';
      mediaEl.style.height = vh + 'px';
      mediaEl.style.objectFit = 'contain';
      mediaEl.style.transform = 'translate3d(0px, 0px, 0)';
      el.style.cursor = 'default';
    }
  };

  const zoomAround = (nextScaleRaw, anchorX, anchorY) => {
    const vs = getState();
    const { natW: liveW, natH: liveH } = getNaturalSize();
    const natW = vs.natW || liveW;
    const natH = vs.natH || liveH;
    if (!natW || !natH) return;
    const step = computeZoomStep({
      vw: Math.max(1, entry.vw),
      vh: Math.max(1, entry.vh),
      natW,
      natH,
      state: vs,
      nextScaleRaw,
      anchorX,
      anchorY,
    });
    vs.fit = step.fit;
    vs.scale = step.scale;
    vs.panX = step.panX;
    vs.panY = step.panY;
    vs.nextPreset = 'actual';
    applyTransform({ notify: true });
  };

  entry.applyTransform = applyTransform;

  mediaEl.addEventListener(mediaTag === 'video' ? 'loadedmetadata' : 'load', () => {
    entry.srcLoaded = true;
    applyTransform({ notify: true });
  });

  el.addEventListener('wheel', (e) => {
    e.preventDefault();
    e.stopPropagation();
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY;
    const sensitivity = e.ctrlKey ? 0.01 : 0.0018;
    const factor = Math.max(0.5, Math.min(2.0, Math.exp(-dy * sensitivity)));
    const vs = getState();
    const { natW: liveW, natH: liveH } = getNaturalSize();
    const natW = vs.natW || liveW;
    const natH = vs.natH || liveH;
    if (!natW || !natH) return;
    const fitScale = computeFitScale(Math.max(1, entry.vw), Math.max(1, entry.vh), natW, natH);
    const curScale = vs.fit ? fitScale : (Number(vs.scale) || fitScale);
    const r = el.getBoundingClientRect();
    zoomAround(curScale * factor, e.clientX - r.left, e.clientY - r.top);
  }, { passive: false });

  el.addEventListener('pointerdown', (e) => {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.pointerType !== 'touch' && entry.pointers.size === 0 && isOnVideoControls(e)) return;
    entry.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (entry.pointers.size === 1) {
      const vs = getState();
      entry.pan = {
        pointerId: e.pointerId,
        startX: e.clientX,
        startY: e.clientY,
        startPanX: vs.panX || 0,
        startPanY: vs.panY || 0,
        moved: false,
      };
      entry.pinch = null;
    } else if (entry.pointers.size === 2) {
      e.preventDefault();
      const pts = [...entry.pointers.values()];
      const d0 = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      const vs = getState();
      const { natW: liveW, natH: liveH } = getNaturalSize();
      const natW = vs.natW || liveW;
      const natH = vs.natH || liveH;
      const fitScale = computeFitScale(Math.max(1, entry.vw), Math.max(1, entry.vh), natW, natH);
      entry.pinch = {
        d0: Math.max(1, d0),
        midX,
        midY,
        scale0: vs.fit ? fitScale : (Number(vs.scale) || fitScale),
        panX0: vs.panX || 0,
        panY0: vs.panY || 0,
      };
      entry.pan = null;
      entry.dragging = true;
      for (const pid of entry.pointers.keys()) {
        try { el.setPointerCapture(pid); } catch {}
      }
    }
  });

  el.addEventListener('pointermove', (e) => {
    if (!entry.pointers.has(e.pointerId)) return;
    entry.pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (entry.pointers.size === 2 && entry.pinch) {
      e.preventDefault();
      const pts = [...entry.pointers.values()];
      const d1 = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      const midX = (pts[0].x + pts[1].x) / 2;
      const midY = (pts[0].y + pts[1].y) / 2;
      const vs = getState();
      const { natW: liveW, natH: liveH } = getNaturalSize();
      const natW = vs.natW || liveW;
      const natH = vs.natH || liveH;
      if (natW && natH) {
        const r = el.getBoundingClientRect();
        const step = computePinchStep({
          vw: Math.max(1, entry.vw),
          vh: Math.max(1, entry.vh),
          natW,
          natH,
          pinch: entry.pinch,
          d1,
          midX,
          midY,
          rectLeft: r.left,
          rectTop: r.top,
        });
        vs.fit = step.fit;
        vs.scale = step.scale;
        vs.panX = step.panX;
        vs.panY = step.panY;
        vs.nextPreset = 'actual';
        entry.suppressClickUntil = Date.now() + 260;
        applyTransform({ notify: true });
      }
    } else if (entry.pointers.size === 1 && entry.pan && entry.pan.pointerId === e.pointerId) {
      const dx = e.clientX - entry.pan.startX;
      const dy = e.clientY - entry.pan.startY;
      const vs = getState();
      const rw = (vs.natW || 0) * (vs.scale || 1);
      const rh = (vs.natH || 0) * (vs.scale || 1);
      const canPan = rw > entry.vw + 1 || rh > entry.vh + 1;
      const thresh = e.pointerType === 'touch' ? 6 : 4;
      if (!entry.pan.moved && canPan && Math.hypot(dx, dy) >= thresh) {
        entry.pan.moved = true;
        entry.dragging = true;
        try { el.setPointerCapture(e.pointerId); } catch {}
      }
      if (entry.pan.moved) {
        e.preventDefault();
        vs.panX = entry.pan.startPanX + dx;
        vs.panY = entry.pan.startPanY + dy;
        entry.suppressClickUntil = Date.now() + 260;
        applyTransform({ notify: false });
      }
    }
  });

  const endPointer = (e) => {
    entry.pointers.delete(e.pointerId);
    try {
      if (el.hasPointerCapture?.(e.pointerId)) el.releasePointerCapture(e.pointerId);
    } catch {}
    if (entry.pointers.size < 2) entry.pinch = null;
    if (entry.pointers.size === 1) {
      const [[remId, remPt]] = entry.pointers.entries();
      const vs = getState();
      entry.pan = {
        pointerId: remId,
        startX: remPt.x,
        startY: remPt.y,
        startPanX: vs.panX || 0,
        startPanY: vs.panY || 0,
        moved: true,
      };
    } else if (entry.pointers.size === 0) {
      entry.pan = null;
      entry.dragging = false;
      applyTransform({ notify: false });
    }
  };

  el.addEventListener('pointerup', endPointer);
  el.addEventListener('pointercancel', endPointer);
  el.addEventListener('click', (e) => {
    if (Date.now() < entry.suppressClickUntil) {
      e.preventDefault();
      e.stopPropagation();
    }
  }, true);

  el.addEventListener('dblclick', (e) => {
    if (isOnVideoControls(e)) return;
    const vs = getState();
    const { natW: liveW, natH: liveH } = getNaturalSize();
    const natW = vs.natW || liveW;
    const natH = vs.natH || liveH;
    if (!natW || !natH) return;
    e.preventDefault();
    if (!vs.fit) {
      vs.fit = true;
      vs.panX = 0;
      vs.panY = 0;
      vs.nextPreset = 'actual';
      applyTransform({ notify: true });
    } else {
      const fitScale = computeFitScale(Math.max(1, entry.vw), Math.max(1, entry.vh), natW, natH);
      const target = Math.abs(fitScale - 1) > 0.05 ? 1 : 2;
      const r = el.getBoundingClientRect();
      zoomAround(target, e.clientX - r.left, e.clientY - r.top);
    }
  });

  return entry;
}

export function updateZoomMediaEntry(entry, item, { cellWidth, cellHeight, background }) {
  entry.item = item;
  const { el, mediaEl, mediaTag } = entry;
  const vw = Math.max(1, (item.width ?? 1) * cellWidth);
  const vh = Math.max(1, (item.height ?? 1) * cellHeight);
  entry.vw = vw;
  entry.vh = vh;
  Object.assign(el.style, {
    left: item.x * cellWidth + 'px',
    top: item.y * cellHeight + 'px',
    width: vw + 'px',
    height: vh + 'px',
    background: item.bg || background,
  });
  el.setAttribute('aria-label', item.label ?? item.id);
  if (mediaTag === 'img') {
    mediaEl.alt = item.label ?? '';
    mediaEl.style.imageRendering = item.pixelated ? 'pixelated' : 'auto';
    if (mediaEl.getAttribute('src') !== item.src) {
      entry.pointers.clear();
      entry.pan = null;
      entry.pinch = null;
      entry.dragging = false;
      entry.srcLoaded = false;
      mediaEl.src = item.src;
    } else if (mediaEl.complete && mediaEl.naturalWidth > 0) {
      entry.srcLoaded = true;
    }
  } else {
    mediaEl.loop = Boolean(item.loop);
    mediaEl.controls = Boolean(item.controls);
    mediaEl.muted = item.muted !== false;
    mediaEl.preload = item.preload || 'auto';
    if (mediaEl.getAttribute('src') !== item.src) {
      entry.pointers.clear();
      entry.pan = null;
      entry.pinch = null;
      entry.dragging = false;
      entry.srcLoaded = false;
      mediaEl.src = item.src;
    } else if (mediaEl.readyState >= 1 && mediaEl.videoWidth > 0) {
      entry.srcLoaded = true;
    }
  }
  entry.applyTransform({ notify: true, deferNotify: true });
}
