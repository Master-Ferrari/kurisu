import assert from 'node:assert/strict';
import test from 'node:test';
import { setMarkdownUiHandlers } from './public/modules/markdown.js?v=3.0.12';
import {
  RichUndoHistory,
  applyRichEdit,
  composerDisplayText,
  countUnits,
  findWordBoundaryUnit,
  hasComposerTokens,
  inspectUnitPosition,
  parseComposerSegments,
  rawToUnit,
  selectionTouchesOrContainsToken,
  sliceRawByUnits,
  splitDisplaySegmentsAtUnit,
  stepUnit,
  unitToDisplay,
  unitToRaw,
} from './public/modules/composer-tokens.js';
import { insertTextAtSelection, moveComposerLines } from './public/modules/composer-lines.js';

test('parseComposerSegments renders quotes, chat refs, files, markdown links and bare links as button tokens', (t) => {
  t.after(() => setMarkdownUiHandlers({}));
  setMarkdownUiHandlers({
    getChatTitle: (uri) => (uri === 'amadeus://chat/abc' ? 'курису' : ''),
  });

  const raw =
    'смотри [«важная фраза»](amadeus://chat/abc/12) и amadeus://chat/abc/5 и file:///repo/uploads/photo.png и [доки](https://example.com/docs) и https://www.amadeus.dev/test';
  const segs = parseComposerSegments(raw);
  const tokens = segs.filter((s) => s.kind === 'token');

  assert.equal(tokens.length, 5);
  assert.deepEqual(
    tokens.map((t) => [t.tokenType, t.display, t.colorKind]),
    [
      ['quote', '(«важная фраза»)', 'link'],
      ['chat', '(курису #5)', 'muted'],
      ['file', '(photo.png)', 'link'],
      ['link', '(доки)', 'link'],
      ['link', '(amadeus.dev/test)', 'link'],
    ]
  );

  // Round-trip raw string matches verbatim
  assert.equal(segs.map((s) => s.raw).join(''), raw);
  assert.equal(
    composerDisplayText(raw),
    'смотри («важная фраза») и (курису #5) и (photo.png) и (доки) и (amadeus.dev/test)'
  );
});

test('parseComposerSegments respects code fences, plain inline code, and backticked chat/file refs', (t) => {
  t.after(() => setMarkdownUiHandlers({}));
  setMarkdownUiHandlers({ getChatTitle: () => 'чат' });

  const raw = [
    'вне кода https://a.test',
    '```js',
    'const url = "https://inside-fence.test";',
    '```',
    'инлайн `https://plain-code.test` и `amadeus://chat/x/3` и `file:///repo/app.js`',
  ].join('\n');

  const segs = parseComposerSegments(raw);
  const tokens = segs.filter((s) => s.kind === 'token');
  assert.deepEqual(
    tokens.map((t) => [t.tokenType, t.display, t.raw]),
    [
      ['link', '(a.test)', 'https://a.test'],
      ['chat', '(чат #3)', '`amadeus://chat/x/3`'],
      ['file', '(app.js)', '`file:///repo/app.js`'],
    ]
  );
});

test('parseComposerSegments keeps bare link as plain text while typingCaret touches it, then tokenizes on delimiter', () => {
  const typing = 'смотри https://example.com';
  // Caret at end of bare URL while typing -> stays plain text
  const segsTyping = parseComposerSegments(typing, { typingCaret: typing.length });
  assert.equal(hasComposerTokens(segsTyping), false);

  // Caret inside bare URL while fixing a typo -> stays plain text
  const segsEditing = parseComposerSegments(typing, { typingCaret: 12 });
  assert.equal(hasComposerTokens(segsEditing), false);

  // User typed a trailing space -> caret is past the bare URL -> becomes a button immediately
  const withSpace = typing + ' ';
  const segsDone = parseComposerSegments(withSpace, { typingCaret: withSpace.length });
  const tokens = segsDone.filter((s) => s.kind === 'token');
  assert.equal(tokens.length, 1);
  assert.equal(tokens[0].display, '(example.com)');

  // Closed markdown link [label](url) becomes a button immediately even when caret is right at its end
  const md = 'тут [сайт](https://example.com)';
  const segsMd = parseComposerSegments(md, { typingCaret: md.length });
  const mdTokens = segsMd.filter((s) => s.kind === 'token');
  assert.equal(mdTokens.length, 1);
  assert.equal(mdTokens[0].display, '(сайт)');
});

test('atomic unit coordinates treat each token as a single character for navigation, selection and deletion', (t) => {
  t.after(() => setMarkdownUiHandlers({}));
  setMarkdownUiHandlers({ getChatTitle: () => 'тест' });
  const quote = '[«привет мир»](amadeus://chat/abc/7)';
  const raw = `да ${quote} ок`;
  const segs = parseComposerSegments(raw);

  // Units: "да " (3) + token (1) + " ок" (3) = 7 units total
  assert.equal(countUnits(segs), 7);
  assert.equal(unitToRaw(segs, 0), 0);
  assert.equal(unitToRaw(segs, 3), 3);
  assert.equal(unitToRaw(segs, 4), 3 + quote.length);
  assert.equal(unitToRaw(segs, 7), raw.length);

  // Snapping a raw offset inside the token maps to token boundaries
  assert.equal(rawToUnit(segs, 3 + 5, 'start'), 3);
  assert.equal(rawToUnit(segs, 3 + 5, 'end'), 4);

  // Display offsets map accurately across the token
  assert.equal(unitToDisplay(segs, 3), 3);
  assert.equal(unitToDisplay(segs, 4), 3 + '(«привет мир»)'.length);

  // Stepping right from before token jumps over entire token in 1 step
  assert.equal(stepUnit(segs, 3, 1), 4);
  // Stepping left from after token jumps over entire token in 1 step
  assert.equal(stepUnit(segs, 4, -1), 3);

  // Inspecting adjacency detects token before/after caret
  assert.equal(inspectUnitPosition(segs, 3).next.seg.kind, 'token');
  assert.equal(inspectUnitPosition(segs, 4).prev.seg.kind, 'token');

  // Backspace from unit 4 deletes the entire quote token in 1 step
  const afterBs = applyRichEdit({ raw, segments: segs, startUnit: 3, endUnit: 4, insertText: '' });
  assert.equal(afterBs.raw, 'да  ок');
  assert.equal(afterBs.caretUnit, 3);
  assert.equal(hasComposerTokens(afterBs.segments), false);

  // Copy slice across the token yields original raw markdown
  assert.equal(sliceRawByUnits(raw, segs, 2, 5), ` ${quote} `);
  assert.equal(selectionTouchesOrContainsToken(segs, 3, 4), true);
  assert.equal(selectionTouchesOrContainsToken(segs, 0, 2), false);
});

test('word navigation and word deletion treat button tokens as single atomic words', () => {
  const link = 'file:///repo/uploads/pic.png';
  const raw = `фото ${link} готово`;
  const segs = parseComposerSegments(raw);
  // Units: "фото " (5) + token (1, unit 5..6) + " готово" (7, unit 6..13) = 13
  assert.equal(countUnits(segs), 13);

  // Ctrl+ArrowRight from start: "фото" (4), then token (6), then "готово" (13)
  assert.equal(findWordBoundaryUnit(segs, 0, 1), 4);
  assert.equal(findWordBoundaryUnit(segs, 4, 1), 6);
  assert.equal(findWordBoundaryUnit(segs, 6, 1), 13);

  // Ctrl+ArrowLeft from end: before "готово" (7), then before token (5), then start (0)
  assert.equal(findWordBoundaryUnit(segs, 13, -1), 7);
  assert.equal(findWordBoundaryUnit(segs, 7, -1), 5);
  assert.equal(findWordBoundaryUnit(segs, 5, -1), 0);
});

test('splitDisplaySegmentsAtUnit splits cleanly around tokens for inline quote action alignment', () => {
  const quote = '[«цитата»](amadeus://chat/x/1)';
  const raw = `начало ${quote} конец`;
  const segs = parseComposerSegments(raw);

  // Split right after the token (unit 8)
  const split = splitDisplaySegmentsAtUnit(segs, 8);
  assert.equal(split.before.map((s) => s.display).join(''), 'начало («цитата»)');
  assert.equal(split.after.map((s) => s.display).join(''), ' конец');
  assert.equal(split.before[1].kind, 'token');
});

test('RichUndoHistory coalesces plain typing and steps cleanly across undo/redo', () => {
  const hist = new RichUndoHistory({ raw: '', selStart: 0, selEnd: 0, direction: 'forward', typingCaret: null });
  hist.push({ raw: 'a', selStart: 1, selEnd: 1, direction: 'forward', typingCaret: 1 }, { coalesceKey: 'type', now: 100 });
  hist.push({ raw: 'ab', selStart: 2, selEnd: 2, direction: 'forward', typingCaret: 2 }, { coalesceKey: 'type', now: 200 });
  hist.push({ raw: 'ab https://x.test', selStart: 17, selEnd: 17, direction: 'forward', typingCaret: null }, { coalesceKey: '', now: 300 });

  const u1 = hist.undo();
  assert.equal(u1.raw, 'ab');
  const u2 = hist.undo();
  assert.equal(u2.raw, '');
  assert.equal(hist.undo(), null);

  const r1 = hist.redo();
  assert.equal(r1.raw, 'ab');
  const r2 = hist.redo();
  assert.equal(r2.raw, 'ab https://x.test');
  assert.equal(hist.redo(), null);
});

test('quote buttons stay compact and http/https link buttons strip protocol and www.', (t) => {
  t.after(() => setMarkdownUiHandlers({}));
  setMarkdownUiHandlers({ getChatTitle: () => 'чат' });

  const longQuote = '[«очень длинный фрагмент текста из сообщения который должен аккуратно сократиться в кнопке»](amadeus://chat/abc/9)';
  const segs = parseComposerSegments(
    `${longQuote} https://www.youtube.com/watch?v=1 http://www.example.com/ [https://www.site.org/doc](https://www.site.org/doc)`
  );
  const tokens = segs.filter((s) => s.kind === 'token');
  assert.equal(tokens.length, 4);
  assert.equal(tokens[0].display.startsWith('(«'), true);
  assert.equal(tokens[0].display.endsWith('…»)'), true);
  assert.equal(tokens[0].display.length <= 28, true);
  assert.equal(tokens[1].display, '(youtube.com/watch?v=1)');
  assert.equal(tokens[2].display, '(example.com)');
  assert.equal(tokens[3].display, '(site.org/doc)');
});

test('composer-lines helpers integrate with rich composer insertRichText and setRangeText', () => {
  const inserted = [];
  const events = [];
  const richEl = {
    value: 'строка 1 [«q»](amadeus://chat/a/1)\nстрока 2',
    selectionStart: 0,
    selectionEnd: 0,
    selectionDirection: 'forward',
    ownerDocument: {},
    focus() {},
    insertRichText(text) {
      inserted.push(text);
      this.value = this.value.slice(0, this.selectionStart) + text + this.value.slice(this.selectionEnd);
      this.selectionStart += text.length;
      this.selectionEnd = this.selectionStart;
      this.dispatchEvent({ type: 'input' });
      return true;
    },
    setSelectionRange(a, b, dir = 'forward') {
      this.selectionStart = a;
      this.selectionEnd = b;
      this.selectionDirection = dir;
    },
    setRangeText(text, from, to) {
      this.value = this.value.slice(0, from) + text + this.value.slice(to);
    },
    dispatchEvent(ev) {
      events.push(ev.type);
    },
  };

  assert.equal(insertTextAtSelection(richEl, 'file:///repo/a.png'), true);
  assert.deepEqual(inserted, ['file:///repo/a.png']);
  assert.equal(richEl.value.startsWith('file:///repo/a.pngстрока 1'), true);

  // Move line 1 (with file token + quote token) down below line 2
  moveComposerLines(richEl, false);
  assert.equal(richEl.value, 'строка 2\nfile:///repo/a.pngстрока 1 [«q»](amadeus://chat/a/1)');
  assert.deepEqual(events, ['input', 'input']);
});
