import { fitText, textWidth } from '../framemono/grid.js';

export const QUOTE_HIGHLIGHT_MS = 1500;
export const QUOTE_MAX_SNIPPET_CHARS = 400;
export const QUOTE_BUTTON_MAX_LABEL_WIDTH = 24;

export function unescapeQuoteLabel(raw = '') {
  return String(raw || '').replace(/\\([\[\]\\])/g, '$1');
}

export function sanitizeQuoteSnippet(rawText = '', maxLen = QUOTE_MAX_SNIPPET_CHARS) {
  let clean = String(rawText || '')
    .replace(/\r\n?/g, '\n')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  clean = clean.replace(/[«»]/g, '"');
  if (Number.isFinite(maxLen) && maxLen > 4 && clean.length > maxLen) {
    clean = clean.slice(0, maxLen - 1).trimEnd() + '…';
  }
  return clean.replace(/([\\\[\]])/g, '\\$1');
}

export function parseQuoteLabel(rawLabel = '') {
  let s = String(rawLabel || '').trim();
  if (s.startsWith('(') && s.endsWith(')') && s.length >= 4) {
    const inner = s.slice(1, -1).trim();
    if (inner.startsWith('«') && inner.endsWith('»')) s = inner;
  }
  if (!s.startsWith('«') || !s.endsWith('»') || s.length < 3) return null;
  const body = unescapeQuoteLabel(s.slice(1, -1)).trim();
  return body || null;
}

export function buildMessageQuoteRef({ chatRef = '', msgNum = 0, text = '' } = {}) {
  const base = String(chatRef || '').trim().replace(/\/+$/, '');
  const num = Math.floor(Number(msgNum) || 0);
  if (!base || num < 1) return '';
  const snippet = sanitizeQuoteSnippet(text);
  if (!snippet) return '';
  return `[«${snippet}»](${base}/${num})`;
}

export function formatQuoteButtonText(quoteText = '', maxWidth = QUOTE_BUTTON_MAX_LABEL_WIDTH) {
  const clean = String(quoteText || '').replace(/\s+/g, ' ').trim();
  if (!clean) return '(«…»)';
  const limit = Math.max(8, Math.floor(Number(maxWidth) || QUOTE_BUTTON_MAX_LABEL_WIDTH));
  const inner = textWidth(clean) <= limit ? clean : fitText(clean, limit, true);
  return `(«${inner}»)`;
}

export function resolveQuoteActionColor(palette = null) {
  if (!palette) return undefined;
  const pos = palette.positive ?? palette.light;
  const fg = palette.foreground;
  if (pos && fg && String(pos).toLowerCase() === String(fg).toLowerCase()) {
    return palette.muted ?? palette.dim ?? pos;
  }
  return pos ?? palette.muted;
}

export function resolveQuoteButtonPlacement({
  afterVoiceX,
  afterMicX,
  rightLimitX,
  hasMic = false,
  measure = textWidth,
} = {}) {
  const fullText = '[tab: цитата]';
  const shortText = '[цитата]';
  const fullW = measure(fullText);
  const shortW = measure(shortText);
  const limit = Number(rightLimitX) || 0;
  const minWithMic = hasMic ? Number(afterMicX) || 0 : Number(afterVoiceX) || 0;
  const minNoMic = Number(afterVoiceX) || 0;

  if (limit - minWithMic >= fullW) {
    return { text: fullText, width: fullW, x: limit - fullW, hideMic: false };
  }
  if (limit - minNoMic >= fullW) {
    return { text: fullText, width: fullW, x: limit - fullW, hideMic: true };
  }
  if (limit - minNoMic >= shortW) {
    return { text: shortText, width: shortW, x: limit - shortW, hideMic: true };
  }
  return null;
}

function normalizeForMatch(raw = '') {
  return String(raw || '')
    .replace(/[«»]/g, '"')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

function findNormalizedSpan(normHaystack, rawNeedle) {
  let needle = normalizeForMatch(rawNeedle);
  if (!needle || !normHaystack) return null;
  if (needle.endsWith('…') && needle.length > 4) {
    needle = needle.slice(0, -1).trimEnd();
  }
  if (!needle) return null;

  const exact = normHaystack.indexOf(needle);
  if (exact >= 0) return [exact, exact + needle.length];

  // Fallback for selections that included inline link parentheses or minor punctuation differences:
  // try matching a long prefix anchor and extending to a matching suffix anchor when possible.
  const words = needle.split(' ').filter(Boolean);
  if (words.length >= 2) {
    const headLen = Math.min(needle.length, 32);
    for (let len = headLen; len >= 8; len -= 4) {
      const head = needle.slice(0, len).trimEnd();
      if (head.length < 6) break;
      const start = normHaystack.indexOf(head);
      if (start < 0) continue;
      const tailCand = needle.length > head.length + 6 ? needle.slice(-Math.min(20, Math.floor(needle.length / 2))).trimStart() : '';
      if (tailCand.length >= 4) {
        const searchEnd = Math.min(normHaystack.length, start + Math.max(needle.length + 40, Math.round(needle.length * 1.4)));
        const tailIdx = normHaystack.indexOf(tailCand, start + head.length);
        if (tailIdx >= 0 && tailIdx + tailCand.length <= searchEnd) {
          return [start, tailIdx + tailCand.length];
        }
      }
      return [start, Math.min(normHaystack.length, start + needle.length)];
    }
  }
  return null;
}

/**
 * Highlight the exact quoted zone inside a message's rendered FrameMono items
 * (spanning wrapped lines and inline rich runs) without mutating cached run objects.
 */
export function highlightQuoteInMessageItems(items, fromIdx, endIdx, quoteText, highlightBg) {
  if (!Array.isArray(items) || !quoteText || !highlightBg) {
    return { matched: false, firstRow: -1 };
  }
  const cleanQuote = parseQuoteLabel(quoteText) ?? unescapeQuoteLabel(quoteText);
  if (!String(cleanQuote || '').trim()) return { matched: false, firstRow: -1 };

  const chars = [];
  let prevRowY = null;

  for (let i = Math.max(0, fromIdx); i < Math.min(items.length, endIdx); i++) {
    const it = items[i];
    if (!it || it.hitOnly || it.frameChrome || it.innerRail) continue;
    if (it.type === 'rich' && Array.isArray(it.runs)) {
      let rowHasVisible = false;
      for (let rIdx = 0; rIdx < it.runs.length; rIdx++) {
        const run = it.runs[rIdx];
        if (!run || run.decoration || !run.text) continue;
        const txt = String(run.text);
        if (!rowHasVisible) {
          if (prevRowY !== null && it.y !== prevRowY && chars.length > 0 && chars[chars.length - 1].ch !== ' ') {
            chars.push({ itemIdx: -1, runIdx: -1, charIdx: -1, y: it.y, ch: ' ' });
          }
          prevRowY = it.y;
          rowHasVisible = true;
        }
        for (let cIdx = 0; cIdx < txt.length; cIdx++) {
          chars.push({ itemIdx: i, runIdx: rIdx, charIdx: cIdx, y: it.y, ch: txt[cIdx] });
        }
      }
    }
  }

  if (!chars.length) return { matched: false, firstRow: -1 };

  let norm = '';
  const normToChar = [];
  let inSpace = true;
  for (let idx = 0; idx < chars.length; idx++) {
    const rawCh = chars[idx].ch;
    if (/\s/.test(rawCh)) {
      if (!inSpace) {
        norm += ' ';
        normToChar.push(idx);
        inSpace = true;
      }
    } else {
      const mapped = rawCh === '«' || rawCh === '»' ? '"' : rawCh.toLowerCase();
      norm += mapped;
      normToChar.push(idx);
      inSpace = false;
    }
  }
  if (norm.endsWith(' ')) {
    norm = norm.slice(0, -1);
    normToChar.pop();
  }

  const span = findNormalizedSpan(norm, cleanQuote);
  if (!span) return { matched: false, firstRow: -1 };

  const [nStart, nEnd] = span;
  const charStart = normToChar[nStart];
  const charEnd = normToChar[Math.min(normToChar.length - 1, Math.max(nStart, nEnd - 1))];
  if (charStart === undefined || charEnd === undefined) return { matched: false, firstRow: -1 };

  const perItemRuns = new Map();
  let firstRow = Infinity;
  for (let k = charStart; k <= charEnd; k++) {
    const c = chars[k];
    if (!c || c.itemIdx < 0) continue;
    if (c.y < firstRow) firstRow = c.y;
    let runMap = perItemRuns.get(c.itemIdx);
    if (!runMap) {
      runMap = new Map();
      perItemRuns.set(c.itemIdx, runMap);
    }
    const prev = runMap.get(c.runIdx);
    if (!prev) {
      runMap.set(c.runIdx, { start: c.charIdx, end: c.charIdx + 1 });
    } else {
      if (c.charIdx < prev.start) prev.start = c.charIdx;
      if (c.charIdx + 1 > prev.end) prev.end = c.charIdx + 1;
    }
  }

  if (!perItemRuns.size) return { matched: false, firstRow: -1 };

  for (const [itemIdx, runMap] of perItemRuns.entries()) {
    const item = items[itemIdx];
    const nextRuns = [];
    for (let rIdx = 0; rIdx < item.runs.length; rIdx++) {
      const run = item.runs[rIdx];
      const range = runMap.get(rIdx);
      if (!range || !run?.text) {
        nextRuns.push(run);
        continue;
      }
      const txt = String(run.text);
      const a = Math.max(0, Math.min(range.start, txt.length));
      const b = Math.max(a, Math.min(range.end, txt.length));
      if (a > 0) nextRuns.push({ ...run, text: txt.slice(0, a) });
      if (b > a) nextRuns.push({ ...run, text: txt.slice(a, b), bg: highlightBg });
      if (b < txt.length) nextRuns.push({ ...run, text: txt.slice(b) });
    }
    items[itemIdx] = { ...item, runs: nextRuns };
  }

  return { matched: true, firstRow: Number.isFinite(firstRow) ? firstRow : -1 };
}
