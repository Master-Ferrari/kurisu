const FRAME_ITEM_ID_RE = /-(?:ch|cp|cb|mh|mtog|mzm|mcp|mb|carh|carprev|carnext|carb)-/;
const INNER_RAIL_ID_RE = /-(?:carbg|mil)-/;
const STEPS_DIVIDER_ID_RE = /^mst-d[lf]-/;

/**
 * Extract selectable message content spans for a message bubble while excluding
 * its outer ASCII frame (header, side rails, footer) and inner frame chrome
 * (code/mermaid/carousel borders, quote/alert/code decoration rails, steps crossbar).
 */
export function buildMessageSelectionRegion({
  id,
  items,
  firstBodyItem,
  endBodyItem = items.length,
  headerY,
  bodyStartY,
  footerY,
  footerEndY,
  alignRight = false,
  railX = 1,
  msgIdx = -1,
  msgNum = 0,
  entryId = '',
  measure = (s) => [...String(s ?? '')].length,
}) {
  const rowBounds = new Map();
  const dividerRows = new Set();
  const frameRows = new Set();

  for (let i = firstBodyItem; i < endBodyItem; i++) {
    const it = items[i];
    if (!it || it.hitOnly) continue;
    if (typeof it.id === 'string' && STEPS_DIVIDER_ID_RE.test(it.id)) {
      dividerRows.add(it.y);
      frameRows.add(it.y);
    }
  }

  const addSpan = (y, startX, endX) => {
    if (endX <= startX) return;
    const prev = rowBounds.get(y);
    if (!prev) {
      rowBounds.set(y, { y, startX, endX });
    } else {
      if (startX < prev.startX) prev.startX = startX;
      if (endX > prev.endX) prev.endX = endX;
    }
  };

  for (let i = firstBodyItem; i < endBodyItem; i++) {
    const it = items[i];
    if (!it || it.hitOnly) continue;
    if (it.y < bodyStartY || it.y >= footerY) continue;
    if (dividerRows.has(it.y)) continue;
    if (it.type === 'image' || it.type === 'video' || it.type === 'audio' || it.type === 'iframe' || it.type === 'console' || it.type === 'selectionRegion' || it.type === 'selectableText') continue;
    if (!alignRight && it.type === 'text' && it.x === railX && it.text === '│ ') continue;
    if (alignRight && it.type === 'text' && it.x === railX - 1 && it.text === ' │') continue;
    if (it.innerRail || (it.type === 'text' && it.text === '│ ' && typeof it.id === 'string' && INNER_RAIL_ID_RE.test(it.id))) continue;
    if (it.frameChrome || (typeof it.id === 'string' && FRAME_ITEM_ID_RE.test(it.id))) {
      frameRows.add(it.y);
      continue;
    }

    if (it.type === 'rich' && Array.isArray(it.runs)) {
      const inset = it.runs[0]?.decoration ? measure(it.runs[0].text) : 0;
      const raw = (inset ? it.runs.slice(1) : it.runs).map((r) => r?.text ?? '').join('');
      const trimmed = raw.trimEnd();
      if (!trimmed.length) continue;
      const startX = it.x + inset;
      const maxSpan = it.width !== undefined ? Math.max(0, it.width - inset) : measure(trimmed);
      addSpan(it.y, startX, startX + Math.min(measure(trimmed), maxSpan));
    } else if (it.type === 'text' || it.type === 'button' || it.type === 'link' || it.type === 'menu') {
      const raw = String(it.text ?? '');
      const trimmed = raw.trimEnd();
      if (!trimmed.length) continue;
      const startX = it.x;
      const maxSpan = it.width !== undefined ? it.width : measure(trimmed);
      addSpan(it.y, startX, startX + Math.min(measure(trimmed), maxSpan));
    }
  }

  const rows = [...rowBounds.values()].sort((a, b) => a.y - b.y);
  return {
    id,
    type: 'selectionRegion',
    x: 0,
    y: bodyStartY,
    height: Math.max(1, footerY - bodyStartY),
    headerY,
    footerY,
    footerEndY,
    alignRight: Boolean(alignRight),
    railX,
    msgIdx,
    msgNum,
    entryId,
    rows,
    frameRows: [...frameRows].sort((a, b) => a - b),
  };
}

/**
 * Ensure a selectionRegion item has cached lookup structures for O(1) per-row lookups.
 */
export function ensureRegionRowMap(region) {
  if (!region.rowMap) {
    const map = new Map();
    for (const row of region.rows ?? []) {
      map.set(row.y, row);
    }
    region.rowMap = map;
  }
  if (!region.frameRowSet) {
    region.frameRowSet = new Set(region.frameRows ?? []);
  }
  return region.rowMap;
}

/**
 * Build per-row classification plans for visible rows [startRow, endRow).
 */
export function buildSelectionRowPlans(regions, startRow, endRow) {
  const plans = new Map();
  if (!Array.isArray(regions) || !regions.length) return plans;
  for (const region of regions) {
    const rStart = Math.min(region.headerY ?? region.y, region.y);
    const rEnd = Math.max(region.footerEndY ?? region.footerY ?? region.y + (region.height ?? 1), region.y + (region.height ?? 1));
    if (rEnd <= startRow || rStart >= endRow) continue;
    const rowMap = ensureRegionRowMap(region);
    if (region.headerY >= startRow && region.headerY < endRow) {
      plans.set(region.headerY, { kind: 'borderRow' });
    }
    const y0 = Math.max(startRow, region.y);
    const y1 = Math.min(endRow, region.footerY ?? region.y + (region.height ?? 1));
    for (let y = y0; y < y1; y++) {
      const spec = rowMap.get(y);
      if (spec && spec.endX > spec.startX) {
        plans.set(y, {
          kind: 'textRow',
          startX: spec.startX,
          endX: spec.endX,
          alignRight: Boolean(region.alignRight),
          railX: region.railX,
        });
      } else {
        plans.set(y, { kind: 'borderRow' });
      }
    }
    const f0 = Math.max(startRow, region.footerY ?? y1);
    const f1 = Math.min(endRow, region.footerEndY ?? f0);
    for (let y = f0; y < f1; y++) {
      plans.set(y, { kind: 'borderRow' });
    }
  }
  return plans;
}

/**
 * Split a single grid row into contiguous runs of 'text' | 'border' | 'pad',
 * trimming useless trailing spaces after the last visible glyph.
 */
export function classifyRowSegments(rowCells, rowPlan) {
  if (!rowCells || !rowCells.length) return [];
  let lastNonSpace = -1;
  for (let x = rowCells.length - 1; x >= 0; x--) {
    const c = rowCells[x];
    if (!c) continue;
    if (c.continuation) {
      lastNonSpace = x;
      break;
    }
    if ((c.glyph ?? ' ') !== ' ') {
      lastNonSpace = x;
      break;
    }
  }
  if (lastNonSpace < 0) return [];

  let firstNonSpace = 0;
  while (firstNonSpace <= lastNonSpace) {
    const c = rowCells[firstNonSpace];
    if (c && (c.continuation || (c.glyph ?? ' ') !== ' ')) break;
    firstNonSpace++;
  }

  const segments = [];
  let curKind = null;
  let curCells = null;

  for (let x = 0; x <= lastNonSpace; x++) {
    const cell = rowCells[x];
    if (cell?.continuation) continue;
    const glyph = cell?.glyph ?? ' ';
    const width = cell?.width ?? 1;

    let kind;
    if (!rowPlan) {
      kind = 'text';
    } else if (rowPlan.kind === 'borderRow') {
      kind = x < firstNonSpace ? 'pad' : 'border';
    } else {
      // textRow
      if (x >= rowPlan.startX && x < rowPlan.endX) {
        kind = 'text';
      } else if (rowPlan.alignRight) {
        kind = x >= rowPlan.railX - 1 ? 'border' : 'pad';
      } else if (x < rowPlan.startX) {
        kind = x < firstNonSpace ? 'pad' : 'border';
      } else {
        kind = glyph === ' ' ? 'pad' : 'border';
      }
    }

    if (kind !== curKind) {
      curKind = kind;
      curCells = [];
      segments.push({ kind, cells: curCells });
    }
    curCells.push({ glyph, width, hasCell: Boolean(cell) });
  }

  return segments;
}

/**
 * Decide whether a pointerdown at (x, y) begins inside a message's borderless text zone.
 * Returns the matching region, or null if starting on an ASCII border or outside messages.
 */
export function findSelectionStartRegion(regions, x, y, hasGlyphAt = null) {
  if (!Array.isArray(regions) || !regions.length) return null;
  for (const r of regions) {
    const bodyEnd = r.footerY ?? r.y + (r.height ?? 1);
    if (y < r.y || y >= bodyEnd) continue;
    if (r.alignRight) {
      if (x >= r.railX) return null;
    } else {
      if (x <= r.railX) return null;
    }
    const rowMap = ensureRegionRowMap(r);
    if (r.frameRowSet.has(y)) return null;
    const spec = rowMap.get(y);
    if (!spec) {
      // Allow starting in empty body space of a blank line, but not on frame chrome.
      if (typeof hasGlyphAt === 'function' && hasGlyphAt(x, y)) return null;
      return r;
    }
    if (!r.alignRight && x < spec.startX - 1) return null;
    return r;
  }
  return null;
}

/**
 * Decide whether a drag pointer at (x, y) remains inside the starting message's
 * borderless text zone. Stepping onto the header, footer, rail, or another message
 * returns false so borders become selectable too.
 */
export function isPointInSelectionDragZone(region, x, y) {
  if (!region) return false;
  const bodyEnd = region.footerY ?? region.y + (region.height ?? 1);
  if (y < region.y || y >= bodyEnd) return false;
  if (region.alignRight) {
    return x < region.railX;
  }
  return x > region.railX;
}
