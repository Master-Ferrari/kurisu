function sameEntry(a, b) {
  return a?.view === b?.view && a?.key === b?.key;
}

// History belongs to the pane. The empty starting view has no entry.
export class PaneHistory {
  back = [];
  forward = [];
  current = null;

  visit(view, key = null) {
    const entry = view === 'chat' && !key ? null : { view, key };
    if (sameEntry(this.current, entry)) return;
    this.setCurrent(entry, this.back);
    this.forward.length = 0;
  }

  move(direction) {
    const backward = direction === 'back';
    const source = backward ? this.back : this.forward;
    if (!source.length) return null;
    this.setCurrent(source.pop(), backward ? this.forward : this.back);
    return this.current;
  }

  setCurrent(entry, trail) {
    if (this.current) trail.push(this.current);
    this.current = entry;
    if (entry && sameEntry(trail.at(-1), entry)) trail.pop();
  }

  forgetChat(key) {
    if (this.current?.key === key) this.current = null;
    for (const stack of [this.back, this.forward]) {
      let previous = this.current;
      for (let i = stack.length - 1; i >= 0; i--) {
        const entry = stack[i];
        if (entry.key === key || sameEntry(previous, entry)) {
          stack.splice(i, 1);
        } else {
          previous = entry;
        }
      }
    }
  }
}
