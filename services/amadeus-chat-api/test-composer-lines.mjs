import assert from 'node:assert/strict';
import test from 'node:test';
import { classifyTextareaEnterKey } from './public/framemono/index.js';
import { insertTextAtSelection, moveComposerLines, resolveComposerSubmitAction } from './public/modules/composer-lines.js';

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

test('classifyTextareaEnterKey: Shift+Enter always inserts newline, Ctrl/Cmd+Enter triggers submit-now', () => {
  // Desktop (enterNewline = false)
  assert.equal(classifyTextareaEnterKey({ key: 'Enter' }, false), 'submit');
  assert.equal(classifyTextareaEnterKey({ key: 'Enter', shiftKey: true }, false), 'newline');
  assert.equal(classifyTextareaEnterKey({ key: 'Enter', ctrlKey: true }, false), 'submit-now');
  assert.equal(classifyTextareaEnterKey({ key: 'Enter', metaKey: true }, false), 'submit-now');
  assert.equal(classifyTextareaEnterKey({ key: 'Enter', ctrlKey: true, shiftKey: true }, false), 'newline');
  assert.equal(classifyTextareaEnterKey({ key: 'Enter', altKey: true }, false), 'ignore');
  assert.equal(classifyTextareaEnterKey({ key: 'Enter', isComposing: true }, false), 'ignore');
  assert.equal(classifyTextareaEnterKey({ key: 'a' }, false), 'ignore');

  // Mobile (enterNewline = true)
  assert.equal(classifyTextareaEnterKey({ key: 'Enter' }, true), 'newline');
  assert.equal(classifyTextareaEnterKey({ key: 'Enter', shiftKey: true }, true), 'newline');
  assert.equal(classifyTextareaEnterKey({ key: 'Enter', ctrlKey: true }, true), 'submit-now');
  assert.equal(classifyTextareaEnterKey({ key: 'Enter', metaKey: true }, true), 'submit-now');
});

test('resolveComposerSubmitAction maps Ctrl+Enter to send-now while streaming and keeps Enter as enqueue', () => {
  // Idle chat
  assert.equal(resolveComposerSubmitAction({ hasText: true, streaming: false, sendNow: false }), 'send');
  assert.equal(resolveComposerSubmitAction({ hasText: true, streaming: false, sendNow: true }), 'send');
  assert.equal(resolveComposerSubmitAction({ hasText: false, streaming: false, sendNow: true }), 'none');

  // Streaming chat: Enter enqueues, Ctrl+Enter sends now
  assert.equal(resolveComposerSubmitAction({ hasText: true, streaming: true, sendNow: false }), 'enqueue');
  assert.equal(resolveComposerSubmitAction({ hasText: true, streaming: true, sendNow: true }), 'send-now');
  assert.equal(resolveComposerSubmitAction({ hasReadyAttachment: true, streaming: true, sendNow: true }), 'send-now');
  assert.equal(resolveComposerSubmitAction({ hasUploadingAttachment: true, streaming: true, sendNow: true }), 'send-now');
  assert.equal(resolveComposerSubmitAction({ hasText: false, hasQueued: true, streaming: true, sendNow: true }), 'send-now');
  assert.equal(resolveComposerSubmitAction({ hasText: false, hasQueued: true, streaming: true, sendNow: false }), 'none');
  assert.equal(resolveComposerSubmitAction({ hasText: false, hasQueued: false, streaming: true, sendNow: true }), 'none');

  // Console & other views
  assert.equal(resolveComposerSubmitAction({ rightView: 'console', consoleReady: true, hasConsoleText: true, sendNow: true }), 'console');
  assert.equal(resolveComposerSubmitAction({ rightView: 'console', consoleReady: false, hasConsoleText: true, sendNow: true }), 'none');
  assert.equal(resolveComposerSubmitAction({ rightView: 'plugins', hasText: true, sendNow: true }), 'none');
});

test('insertTextAtSelection inserts at caret or replaces selection like Ctrl+V', () => {
  const makeEl = (value, start, end, useExec = false) => {
    const events = [];
    const el = {
      value,
      selectionStart: start,
      selectionEnd: end,
      focused: false,
      focus() {
        this.focused = true;
      },
      setSelectionRange(a, b) {
        this.selectionStart = a;
        this.selectionEnd = b;
      },
      setRangeText(text, from, to, mode) {
        this.value = this.value.slice(0, from) + text + this.value.slice(to);
        if (mode === 'end') {
          this.selectionStart = from + text.length;
          this.selectionEnd = from + text.length;
        }
      },
      dispatchEvent(ev) {
        events.push(ev.type);
      },
      ownerDocument: useExec
        ? {
            execCommand(cmd, _, text) {
              if (cmd !== 'insertText') return false;
              const from = el.selectionStart;
              const to = el.selectionEnd;
              el.value = el.value.slice(0, from) + text + el.value.slice(to);
              el.selectionStart = from + text.length;
              el.selectionEnd = from + text.length;
              return true;
            },
          }
        : {},
    };
    return { el, events };
  };

  // Caret insertion (fallback setRangeText)
  const a = makeEl('смотри  тут', 7, 7, false);
  assert.equal(insertTextAtSelection(a.el, 'file:///repo/uploads/a.png'), true);
  assert.equal(a.el.value, 'смотри file:///repo/uploads/a.png тут');
  assert.equal(a.el.selectionStart, 33);
  assert.equal(a.el.selectionEnd, 33);
  assert.equal(a.el.focused, true);
  assert.deepEqual(a.events, ['input']);

  // Selection replacement (native execCommand)
  const b = makeEl('сравни OLD и NEW', 7, 10, true);
  assert.equal(insertTextAtSelection(b.el, 'file:///repo/uploads/image%20%285%29.png'), true);
  assert.equal(b.el.value, 'сравни file:///repo/uploads/image%20%285%29.png и NEW');
  assert.equal(b.el.selectionStart, 47);
  assert.equal(b.el.selectionEnd, 47);
});
