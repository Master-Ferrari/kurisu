import assert from 'node:assert/strict';
import test from 'node:test';
import { moveComposerLines } from './public/modules/composer-lines.js';

function move(value, start, end, up) {
  const input = {
    value, selectionStart: start, selectionEnd: end, selectionDirection: 'backward',
    ownerDocument: {},
    setSelectionRange(a, b, direction) {
      this.selectionStart = a;
      this.selectionEnd = Math.min(b, this.value.length);
      this.selectionDirection = direction;
    },
    setRangeText(text, from, to) {
      this.value = this.value.slice(0, from) + text + this.value.slice(to);
    },
    dispatchEvent(event) {
      assert.equal(event.type, 'input');
      this.draft = this.value;
    },
  };
  moveComposerLines(input, up);
  assert.equal(input.draft, value === input.value ? undefined : input.value);
  assert.equal(input.selectionDirection, 'backward');
  return [input.value, input.selectionStart, input.selectionEnd];
}

test('move lines with the caret, including leading and trailing blank lines', () => {
  assert.deepEqual(move('abc\nde', 5, 5, true), ['de\nabc', 1, 1]);
  assert.deepEqual(move('a\nbb\nccc', 1, 1, false), ['bb\na\nccc', 4, 4]);
  assert.deepEqual(move('\nb', 1, 1, true), ['b\n', 0, 0]);
  assert.deepEqual(move('a\n\nb', 2, 2, false), ['a\nb\n', 4, 4]);
});

test('move a selected block without including a line starting at the selection end', () => {
  assert.deepEqual(move('a\nbb\nccc', 0, 4, false), ['ccc\na\nbb', 4, 8]);
  assert.deepEqual(move('a\nbb\nccc', 2, 5, true), ['bb\na\nccc', 0, 3]);
});

test('leave the draft untouched at the boundaries', () => {
  assert.deepEqual(move('a\nb', 0, 0, true), ['a\nb', 0, 0]);
  assert.deepEqual(move('a\nb', 2, 2, false), ['a\nb', 2, 2]);
});
