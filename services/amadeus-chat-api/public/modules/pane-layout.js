function clampSplit(offset, space, axis) {
  const minimum = Math.min(axis === 'x' ? 16 : 5, Math.floor(space / 3)) || 1;
  return Math.max(minimum, Math.min(space - minimum, Math.round(offset)));
}

// Four logical cells. Repeated IDs form a single rectangular pane.
export class PaneLayout {
  constructor() {
    this.columns = 2;
    this.rows = 2;
    this.cells = [1, 1, 1, 1];
    this.active = 1;
    this.nextId = 2;
    this.ratio = { x: 0.5, y: 0.5 };
    this.lastAxis = 'x';
  }

  get ids() { return [...new Set(this.cells)]; }

  get maxPanes() { return this.columns * this.rows; }

  fitArea(width, height) {
    const columns = width < 30 ? 1 : 2;
    const rows = height < 20 ? 1 : 2;
    if (columns === this.columns && rows === this.rows) return [];
    this.columns = columns;
    this.rows = rows;
    const ids = this.ids;
    // IDs increase in creation order. Retire the newest inactive panes first.
    const excess = Math.max(0, ids.length - this.maxPanes);
    const removed = ids.filter(id => id !== this.active).sort((a, b) => b - a).slice(0, excess);
    for (const id of removed) this.remove(id);
    const [first, second] = this.ids;
    if (second !== undefined && this.maxPanes === 2) {
      this.cells = columns === 1 ? [first, first, second, second] : [first, second, first, second];
      this.lastAxis = columns === 1 ? 'y' : 'x';
    }
    return removed;
  }

  bounds(id) {
    const cells = [0, 1, 2, 3].filter(i => this.cells[i] === id);
    const xs = cells.map(i => i % 2);
    const ys = cells.map(i => Math.floor(i / 2));
    return { x: Math.min(...xs), y: Math.min(...ys), endX: Math.max(...xs) + 1, endY: Math.max(...ys) + 1 };
  }

  choices() {
    const ids = this.ids;
    if (ids.length >= this.maxPanes) return [];
    const choices = [];
    for (const axis of ['x', 'y']) {
      if ((axis === 'x' ? this.columns : this.rows) === 1) continue;
      const full = ids.filter(id => {
        const b = this.bounds(id);
        return axis === 'x' ? b.endX - b.x === 2 : b.endY - b.y === 2;
      });
      const targets = ids.length === 2 && full.length === 2 ? [null, ...full] : full;
      for (const target of targets) {
        for (const side of [0, 1]) choices.push({ axis, side, target });
      }
    }
    return choices;
  }

  add({ target, axis, side }) {
    if (!this.choices().some(c => c.target === target && c.axis === axis && c.side === side)) return;
    const id = this.nextId++;
    this.cells = this.cells.map((old, i) =>
      (target === null || target === old) && (axis === 'x' ? i % 2 : Math.floor(i / 2)) === side ? id : old);
    this.lastAxis = axis;
    return id;
  }

  remove(id) {
    if (this.ids.length === 1 || !this.ids.includes(id)) return;
    const old = this.cells;
    const b = this.bounds(id);
    const axis = b.endX - b.x === 2 ? 'y' : b.endY - b.y === 2 ? 'x' : this.lastAxis;
    // Grow a rectangular neighbour, or both halves across a removed spanning pane.
    for (const flip of [axis === 'x' ? 1 : 2, axis === 'x' ? 2 : 1]) {
      const next = old.map((v, i) => v === id ? old[i ^ flip] : v);
      if (next.includes(id) || new Set(next).size !== this.ids.length - 1) continue;
      if (next.some(v => next.filter(n => v === n).length === 3)) continue;
      this.cells = next;
      if (this.active === id) this.active = next[old.indexOf(id)];
      return;
    }
  }

  moveDivider(axis, coordinate, grid) {
    const space = (axis === 'x' ? grid.width : grid.height) - 1;
    if (space >= 2) this.ratio[axis] = clampSplit(coordinate - grid[axis], space, axis) / space;
  }

  geometry(rect, editing) {
    const choices = editing ? this.choices() : [];
    const controls = [];
    const inset = (r, opts) => {
      const result = { ...r };
      for (const c of opts) {
        const vertical = c.axis === 'x';
        const pos = vertical ? 'x' : 'y';
        const size = vertical ? 'width' : 'height';
        if (r[size] < 4) continue;
        controls.push({ ...c, ...r, [pos]: r[pos] + (c.side ? r[size] - 1 : 0), [size]: 1 });
        result[pos] += c.side ? 0 : 1;
        result[size]--;
      }
      return result;
    };
    const grid = inset(rect, choices.filter(c => c.target === null));
    const top = this.cells[0] !== this.cells[1];
    const bottom = this.cells[2] !== this.cells[3];
    const left = this.cells[0] !== this.cells[2];
    const right = this.cells[1] !== this.cells[3];
    const rowGap = (left || right) && grid.height > 2 ? 1 : 0;
    const colSpace = grid.width - 1;
    const rowSpace = grid.height - rowGap;
    const col = clampSplit(colSpace * this.ratio.x, colSpace, 'x');
    const row = clampSplit(rowSpace * this.ratio.y, rowSpace, 'y');
    const panes = this.ids.map(id => {
      const b = this.bounds(id);
      const x = b.x ? col + 1 : 0;
      const y = b.y ? row + rowGap : 0;
      const area = { x: grid.x + x, y: grid.y + y, width: (b.endX === 1 ? col : grid.width) - x,
        height: (b.endY === 1 ? row : grid.height) - y };
      return { id, ...inset(area, choices.filter(c => c.target === id)) };
    });
    const dividers = [];
    if (top || bottom) {
      const start = top ? 0 : row + rowGap;
      dividers.push({ axis: 'x', x: grid.x + col, y: grid.y + start, height: (bottom ? grid.height : row) - start });
    }
    if (rowGap) {
      const start = left ? 0 : col + 1;
      dividers.push({ axis: 'y', x: grid.x + start, y: grid.y + row, width: (right ? grid.width : col) - start });
    }
    return { panes, controls, dividers, grid };
  }
}
