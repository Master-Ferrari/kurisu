export const MIN_WINDOW_WIDTH = 420;
const MIN_DOCKED_WIDTH = 620;
const MIN_PANE_ROWS = 20;
const MIN_SIDEBAR_COLS = 21;
export const SIDEBAR_COLLAPSE_COL = 15;
export const SIDEBAR_EXPAND_COL = 16;

export function resolveSidebarDrag({ colX, collapsed, currentCols, computeDockedWidth }) {
  if (colX < SIDEBAR_COLLAPSE_COL) {
    return { collapsed: true, sidebarCols: currentCols };
  }
  if (collapsed && colX < SIDEBAR_EXPAND_COL) {
    return { collapsed: true, sidebarCols: currentCols };
  }
  const next = computeDockedWidth(colX);
  if (!next) {
    return { collapsed: true, sidebarCols: currentCols };
  }
  return { collapsed: false, sidebarCols: next };
}

function minPaneCols(cellWidth) {
  // One cell at the edge opens the collapsed sidebar.
  return Math.max(30, Math.floor(MIN_WINDOW_WIDTH / cellWidth) - 1);
}

function clampSplit(offset, space, minSize) {
  const minimum = Math.min(minSize, Math.floor(space / 2));
  return Math.max(minimum, Math.min(space - minimum, Math.round(offset)));
}

function splitCells(cells, target, axis, side, id) {
  return cells.map((old, i) =>
    (target === null || target === old) && (axis === 'x' ? i % 2 : Math.floor(i / 2)) === side ? id : old);
}

// Four logical cells. Repeated IDs form a single rectangular pane.
export class PaneLayout {
  constructor() {
    this.minCols = 30;
    this.focusCell = 0;
    this.columns = 2;
    this.rows = 2;
    this.cells = [1, 1, 1, 1];
    this.active = 1;
    this.nextId = 2;
    this.ratio = { x: 0.5, y: 0.5 };
    this.lastAxis = 'x';
  }

  get ids() { return [...new Set(this.cells)]; }

  serialize() {
    return {
      cells: [...this.cells],
      active: this.active,
      focusCell: this.focusCell,
      ratio: {
        x: Math.round(this.ratio.x * 10000) / 10000,
        y: Math.round(this.ratio.y * 10000) / 10000,
      },
      lastAxis: this.lastAxis,
    };
  }

  restore(raw) {
    if (!raw || typeof raw !== 'object' || !Array.isArray(raw.cells) || raw.cells.length !== 4) return false;
    const cells = raw.cells.map(Number);
    if (cells.some(id => !Number.isInteger(id) || id < 1)) return false;
    const ids = [...new Set(cells)];
    for (const id of ids) {
      const count = cells.filter(n => n === id).length;
      const b = this.bounds(id, cells);
      if ((b.endX - b.x) * (b.endY - b.y) !== count) return false;
    }
    const clampRatio = (v) => (Number.isFinite(v) ? Math.max(0.1, Math.min(0.9, v)) : 0.5);
    this.cells = cells;
    this.active = ids.includes(Number(raw.active)) ? Number(raw.active) : cells[0];
    const fc = Number(raw.focusCell);
    this.focusCell = Number.isInteger(fc) && fc >= 0 && fc < 4 && cells[fc] === this.active
      ? fc
      : cells.indexOf(this.active);
    this.ratio = {
      x: clampRatio(Number(raw.ratio?.x)),
      y: clampRatio(Number(raw.ratio?.y)),
    };
    this.lastAxis = raw.lastAxis === 'y' ? 'y' : 'x';
    this.nextId = Math.max(...ids) + 1;
    return true;
  }

  sidebarWidth(cols, viewportWidth, cellWidth, preferred) {
    const minCols = minPaneCols(cellWidth);
    const split = this.cells[0] !== this.cells[1] || this.cells[2] !== this.cells[3];
    const extra = split ? minCols + 1 : 0;
    // Two eight-cell creation buttons, a gap, inner padding, and the panel borders need 21 columns.
    const minSidebar = MIN_SIDEBAR_COLS;
    const spare = Math.min(cols - 1 - minCols - extra - minSidebar,
      Math.floor((viewportWidth - MIN_DOCKED_WIDTH) / cellWidth) - extra);
    if (spare < 0) return 0;
    return Math.max(minSidebar, Math.min(62, Math.floor(cols * 0.46),
      minSidebar + spare, Math.round(preferred)));
  }

  fitArea(width, height, cellWidth) {
    this.minCols = minPaneCols(cellWidth);
    this.columns = width >= this.minCols * 2 + 1 ? 2 : 1;
    this.rows = height >= MIN_PANE_ROWS * 2 + 1 ? 2 : 1;
    // A spanning pane can be focused from either half. Keep that half in view.
    const i = this.focusCell;
    this.focusCell = [i, i ^ 1, i ^ 2, i ^ 3].find(index => this.cells[index] === this.active);
  }

  get visibleCells() {
    const mask = (this.columns === 2 ? 1 : 0) | (this.rows === 2 ? 2 : 0);
    return this.cells.map((_, i) => this.cells[(i & mask) | (this.focusCell & ~mask)]);
  }

  bounds(id, grid = this.cells) {
    const cells = [0, 1, 2, 3].filter(i => grid[i] === id);
    const xs = cells.map(i => i % 2);
    const ys = cells.map(i => Math.floor(i / 2));
    return { x: Math.min(...xs), y: Math.min(...ys), endX: Math.max(...xs) + 1, endY: Math.max(...ys) + 1 };
  }

  choices() {
    const ids = [...new Set(this.visibleCells)];
    if (ids.length >= this.columns * this.rows || this.ids.length === 4) return [];
    const choices = [];
    for (const axis of ['x', 'y']) {
      if ((axis === 'x' ? this.columns : this.rows) === 1) continue;
      const full = ids.filter(id => {
        const b = this.bounds(id);
        return axis === 'x' ? b.endX - b.x === 2 : b.endY - b.y === 2;
      });
      const targets = this.ids.length === 2 && full.length === 2 ? [null, ...full] : full;
      for (const target of targets) {
        for (const side of [0, 1]) choices.push({ axis, side, target });
      }
    }
    return choices;
  }

  add({ target, axis, side }) {
    if (!this.choices().some(c => c.target === target && c.axis === axis && c.side === side)) return;
    const id = this.nextId++;
    this.cells = splitCells(this.cells, target, axis, side, id);
    this.lastAxis = axis;
    return id;
  }

  nextChoice() {
    const choices = this.choices();
    if (!choices.length) return null;
    // Prefer side-by-side (x) over stacked (y), splitting the active pane first,
    // and placing the new pane on side 1 (right / bottom).
    const score = (c) =>
      (c.axis === 'x' ? 8 : 0) +
      (c.target === this.active ? 4 : c.target !== null ? 2 : 0) +
      (c.side === 1 ? 1 : 0);
    return choices.reduce((best, c) => (score(c) > score(best) ? c : best), choices[0]);
  }

  cellsWithout(id) {
    if (this.ids.length === 1 || !this.ids.includes(id)) return;
    const old = this.cells;
    const b = this.bounds(id);
    const axis = b.endX - b.x === 2 ? 'y' : b.endY - b.y === 2 ? 'x' : this.lastAxis;
    // Grow a rectangular neighbour, or both halves across a removed spanning pane.
    for (const flip of [axis === 'x' ? 1 : 2, axis === 'x' ? 2 : 1]) {
      const next = old.map((v, i) => v === id ? old[i ^ flip] : v);
      if (next.includes(id) || new Set(next).size !== this.ids.length - 1) continue;
      if (next.some(v => next.filter(n => v === n).length === 3)) continue;
      return next;
    }
  }

  remove(id) {
    const next = this.cellsWithout(id);
    if (!next) return;
    if (this.active === id) this.active = next[this.cells.indexOf(id)];
    this.cells = next;
  }

  moves(source) {
    const visible = [...new Set(this.visibleCells)];
    if (!visible.includes(source) || this.ids.length < 2) return [];
    const moves = [];
    const seen = new Set([this.cells.join(',')]);
    const offer = (cells, target, axis, side) => {
      const key = cells.join(',');
      if (seen.has(key)) return;
      seen.add(key);
      moves.push({ cells, target, axis, side });
    };
    for (const id of visible) {
      if (id !== source) offer(this.cells.map(n => n === id ? source : n === source ? id : n), id);
    }
    if (this.ids.length === 4) return moves;
    const remaining = this.cellsWithout(source);
    const others = [...new Set(remaining)];
    // An outer edge makes the moved pane span the row or column. Preserve the
    // reading order of the remaining panes when they must turn through 90 degrees.
    for (const axis of ['x', 'y']) {
      const across = axis === 'x';
      if ((across ? this.columns : this.rows) < 2 ||
          (others.length === 2 && (across ? this.rows : this.columns) < 2)) continue;
      for (const side of [0, 1]) {
        const base = remaining.map((_, i) => others[(across ? i >> 1 : i % 2) % others.length]);
        offer(splitCells(base, null, axis, side, source), null, axis, side);
      }
    }
    // A local edge divides just its neighbouring pane.
    if (others.length === 2 && this.columns === 2 && this.rows === 2) {
      for (const id of others) {
        const b = this.bounds(id, remaining);
        const axis = b.endX - b.x === 2 ? 'x' : 'y';
        for (const side of [0, 1]) offer(splitCells(remaining, id, axis, side, source), id, axis, side);
      }
    }
    return moves;
  }

  movePane(source, destination) {
    const move = this.moves(source).find(m => m.target === destination.target &&
      m.axis === destination.axis && m.side === destination.side && m.cells.every((id, i) => id === destination.cells[i]));
    if (!move) return false;
    this.cells = move.cells;
    if (move.axis) this.lastAxis = move.axis;
    return true;
  }

  swapAcrossDivider(axis) {
    // The low bit selects the column, the next bit selects the row.
    // A pane spanning the divider has the same ID on both sides.
    const flip = axis === 'x' ? 1 : 2;
    this.cells = this.cells.map((_, i) => this.cells[i ^ flip]);
    this.focusCell ^= flip;
  }

  moveDivider(axis, coordinate, grid) {
    const space = (axis === 'x' ? grid.width : grid.height) - 1;
    if (space >= 2) this.ratio[axis] = clampSplit(coordinate - grid[axis], space, axis === 'x' ? this.minCols : MIN_PANE_ROWS) / space;
  }

  geometry(rect, editing) {
    const choices = editing ? this.choices() : [];
    const controls = [];
    const inset = (r, opts) => {
      const result = { ...r };
      const spans = {};
      for (const axis of ['x', 'y']) {
        const count = opts.filter(c => c.axis === axis).length;
        if (!count) continue;
        const size = axis === 'x' ? 'width' : 'height';
        spans[axis] = r[size] - count * 3 >= 3 ? 3 : r[size] - count >= 2 ? 1 : 0;
      }
      for (const c of opts) {
        const pos = c.axis;
        const size = pos === 'x' ? 'width' : 'height';
        const span = spans[pos];
        if (!span) continue;
        const strip = { ...result, [size]: span };
        if (c.side) strip[pos] += result[size] - span;
        else result[pos] += span;
        result[size] -= span;
        controls.push({ ...c, ...strip });
      }
      return result;
    };
    const grid = inset(rect, choices.filter(c => c.target === null));
    const cells = this.visibleCells;
    const top = cells[0] !== cells[1];
    const bottom = cells[2] !== cells[3];
    const left = cells[0] !== cells[2];
    const right = cells[1] !== cells[3];
    const rowGap = (left || right) && grid.height > 2 ? 1 : 0;
    const colSpace = grid.width - 1;
    const rowSpace = grid.height - rowGap;
    const col = clampSplit(colSpace * this.ratio.x, colSpace, this.minCols);
    const row = clampSplit(rowSpace * this.ratio.y, rowSpace, MIN_PANE_ROWS);
    const panes = [...new Set(cells)].map(id => {
      const b = this.bounds(id, cells);
      const x = b.x ? col + 1 : 0;
      const y = b.y ? row + rowGap : 0;
      const area = { x: grid.x + x, y: grid.y + y, width: (b.endX === 1 ? col : grid.width) - x,
        height: (b.endY === 1 ? row : grid.height) - y };
      return { id, ...inset(area, choices.filter(c => c.target === id)) };
    });
    const dividers = [];
    if (top || bottom) {
      const start = top ? 0 : row + rowGap;
      const span = (bottom ? grid.height : row) - start;
      const insetY = span > 2 ? 1 : 0;
      dividers.push({ axis: 'x', x: grid.x + col, y: grid.y + start + insetY, height: span - 2 * insetY });
    }
    if (rowGap) {
      const start = left ? 0 : col + 1;
      const span = (right ? grid.width : col) - start;
      const insetX = span > 2 ? 1 : 0;
      dividers.push({ axis: 'y', x: grid.x + start + insetX, y: grid.y + row, width: span - 2 * insetX });
    }
    return { panes, controls, dividers, grid };
  }
}
