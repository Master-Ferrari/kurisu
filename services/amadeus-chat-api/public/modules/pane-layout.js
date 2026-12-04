// Four logical cells. Repeated IDs form a single rectangular pane.
export class PaneLayout {
  constructor() {
    this.cells = [1, 1, 1, 1];
    this.active = 1;
    this.nextId = 2;
    this.ratio = 0.5;
    this.lastAxis = 'x';
  }

  get ids() { return [...new Set(this.cells)]; }

  bounds(id) {
    const cells = [0, 1, 2, 3].filter(i => this.cells[i] === id);
    const xs = cells.map(i => i % 2);
    const ys = cells.map(i => Math.floor(i / 2));
    return { x: Math.min(...xs), y: Math.min(...ys), endX: Math.max(...xs) + 1, endY: Math.max(...ys) + 1 };
  }

  choices() {
    const ids = this.ids;
    const choices = [];
    for (const axis of ['x', 'y']) {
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
    const width = grid.width - 1;
    const min = Math.max(1, Math.min(16, Math.floor(width / 3)));
    const mid = Math.max(min, Math.min(width - min, Math.round(width * this.ratio)));
    const half = Math.floor(grid.height / 2);
    const panes = this.ids.map(id => {
      const b = this.bounds(id);
      const x = b.x ? mid + 1 : 0;
      const y = b.y ? half : 0;
      const area = { x: grid.x + x, y: grid.y + y, width: (b.endX === 1 ? mid : grid.width) - x,
        height: (b.endY === 1 ? half : grid.height) - y };
      return { id, ...inset(area, choices.filter(c => c.target === id)) };
    });
    const top = this.cells[0] !== this.cells[1];
    const bottom = this.cells[2] !== this.cells[3];
    const divider = top || bottom ? { x: grid.x + mid, y: grid.y + (top ? 0 : half),
      height: top && bottom ? grid.height : top ? half : grid.height - half } : null;
    return { panes, controls, divider, grid };
  }
}
