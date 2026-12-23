import {
  CHAT_REF_RE,
  chatRefLabel,
  fileRefLabel,
  findClosingLinkBracket,
  findClosingLinkParen,
  formatLinkButtonText,
  matchBareLink,
  normalizeMarkdownLinkUrl,
  stripOuterLinkParens,
  webRefLabel,
} from './markdown.js?v=3.0.12';
import { formatQuoteButtonText, parseQuoteLabel } from './message-quotes.js';

const CODE_FENCE_RE = /^[ \t]{0,3}(`{3,}|~{3,})/;
const WORD_CHAR_RE = /[\p{L}\p{N}_]/u;
const SPACE_CHAR_RE = /[ \t]/;

function buildComposerToken({ raw, url, label, start, end, isImage = false }) {
  const chatLabel = isImage ? null : chatRefLabel(url);
  const quoteText = chatLabel !== null ? parseQuoteLabel(label) : null;
  const isWeb = /^https?:\/\//i.test(url);
  const bareFileLabel = !isImage && chatLabel === null && label === url ? fileRefLabel(url) : null;
  const strippedLabel = stripOuterLinkParens(label);
  const webLabel = !isImage && isWeb && /^(?:https?:\/\/|www\.)/i.test(strippedLabel) ? webRefLabel(strippedLabel) : null;
  const cleanLabel = isImage
    ? strippedLabel || fileRefLabel(url) || 'изображение'
    : quoteText
      ? `«${quoteText}»`
      : chatLabel !== null
        ? chatLabel
        : bareFileLabel || webLabel || strippedLabel || String(url || '').trim();
  const display = quoteText
    ? formatQuoteButtonText(quoteText)
    : chatLabel ?? formatLinkButtonText(cleanLabel);
  const tokenType = quoteText
    ? 'quote'
    : chatLabel !== null
      ? 'chat'
      : /^(?:file:\/\/\/|explorer:\/\/)/i.test(url)
        ? 'file'
        : 'link';
  const colorKind = chatLabel === null || quoteText ? 'link' : 'muted';
  return {
    kind: 'token',
    tokenType,
    raw,
    display,
    href: url,
    label: cleanLabel,
    colorKind,
    start,
    end,
  };
}

/**
 * Compute byte/character ranges covered by fenced code blocks (``` or ~~~)
 * so links inside fenced code blocks stay plain text just like in markdown.js.
 */
function findCodeFenceRanges(raw) {
  const ranges = [];
  let i = 0;
  let openChar = '';
  let openLen = 0;
  let fenceStart = -1;
  while (i <= raw.length) {
    const nl = raw.indexOf('\n', i);
    const lineEnd = nl < 0 ? raw.length : nl;
    const line = raw.slice(i, lineEnd);
    const m = line.match(CODE_FENCE_RE);
    if (!openChar) {
      if (m) {
        openChar = m[1][0];
        openLen = m[1].length;
        fenceStart = i;
      }
    } else if (m && m[1][0] === openChar && m[1].length >= openLen && line.slice(m[0].length).trim() === '') {
      ranges.push([fenceStart, nl < 0 ? raw.length : nl + 1]);
      openChar = '';
      openLen = 0;
      fenceStart = -1;
    }
    if (nl < 0) break;
    i = nl + 1;
  }
  if (openChar && fenceStart >= 0) {
    ranges.push([fenceStart, raw.length]);
  }
  return ranges;
}

/**
 * Parse raw composer text into alternating plain-text and atomic button-token segments.
 * When `typingCaret` (a raw string offset) is provided, bare links currently touching the
 * caret remain plain text so the user can finish typing or editing a URL without interruption.
 */
export function parseComposerSegments(raw, { typingCaret = null } = {}) {
  const s = String(raw ?? '');
  if (!s) return [];
  const hasCaret = typeof typingCaret === 'number' && Number.isFinite(typingCaret);
  const fenceRanges = s.includes('```') || s.includes('~~~') ? findCodeFenceRanges(s) : [];
  let fenceIdx = 0;

  const segments = [];
  let textStart = 0;
  const flushText = (endIdx) => {
    if (endIdx > textStart) {
      const chunk = s.slice(textStart, endIdx);
      const prev = segments[segments.length - 1];
      if (prev && prev.kind === 'text' && prev.end === textStart) {
        prev.raw += chunk;
        prev.display += chunk;
        prev.end = endIdx;
      } else {
        segments.push({
          kind: 'text',
          raw: chunk,
          display: chunk,
          start: textStart,
          end: endIdx,
        });
      }
    }
  };

  let i = 0;
  while (i < s.length) {
    while (fenceIdx < fenceRanges.length && i >= fenceRanges[fenceIdx][1]) fenceIdx++;
    if (fenceIdx < fenceRanges.length && i >= fenceRanges[fenceIdx][0]) {
      i = fenceRanges[fenceIdx][1];
      continue;
    }

    const ch = s[i];

    // Escaped markdown char
    if (ch === '\\' && i + 1 < s.length && '*_`~[]\\$!'.includes(s[i + 1])) {
      i += 2;
      continue;
    }

    // Inline code: `...` (only chat/file refs become tokens, matching markdown.js)
    if (ch === '`') {
      const end = s.indexOf('`', i + 1);
      const nl = s.indexOf('\n', i + 1);
      if (end > i + 1 && (nl < 0 || end < nl)) {
        const code = s.slice(i + 1, end);
        if (CHAT_REF_RE.test(code) || /^file:\/\/\/(?:repo|files)\//i.test(code)) {
          flushText(i);
          segments.push(
            buildComposerToken({
              raw: s.slice(i, end + 1),
              url: code,
              label: code,
              start: i,
              end: end + 1,
            })
          );
          i = end + 1;
          textStart = i;
          continue;
        }
        i = end + 1;
        continue;
      }
    }

    // Markdown image: ![alt](url)
    if (ch === '!' && s[i + 1] === '[') {
      const closeBr = findClosingLinkBracket(s, i + 2);
      if (closeBr >= i + 2 && s[closeBr + 1] === '(') {
        const closePar = findClosingLinkParen(s, closeBr + 2);
        if (closePar > closeBr + 2) {
          const alt = s.slice(i + 2, closeBr);
          const rawUrl = s.slice(closeBr + 2, closePar).trim();
          const url = normalizeMarkdownLinkUrl(rawUrl);
          if (url) {
            flushText(i);
            segments.push(
              buildComposerToken({
                raw: s.slice(i, closePar + 1),
                url,
                label: alt,
                start: i,
                end: closePar + 1,
                isImage: true,
              })
            );
            i = closePar + 1;
            textStart = i;
            continue;
          }
        }
      }
    }

    // Markdown link or quote: [label](url)
    if (ch === '[') {
      const closeBr = findClosingLinkBracket(s, i + 1);
      if (closeBr > i + 1 && s[closeBr + 1] === '(') {
        const closePar = findClosingLinkParen(s, closeBr + 2);
        if (closePar > closeBr + 2) {
          const label = s.slice(i + 1, closeBr);
          const rawUrl = s.slice(closeBr + 2, closePar).trim();
          const url = normalizeMarkdownLinkUrl(rawUrl);
          if (url) {
            flushText(i);
            segments.push(
              buildComposerToken({
                raw: s.slice(i, closePar + 1),
                url,
                label,
                start: i,
                end: closePar + 1,
              })
            );
            i = closePar + 1;
            textStart = i;
            continue;
          }
        }
      }
    }

    // Bare link (web URL, localhost/IP, app scheme, chat ref, file/attachment ref)
    if (ch === '[' || (ch >= '0' && ch <= '9') || (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z')) {
      const bare = matchBareLink(s, i);
      if (bare) {
        const end = i + bare.raw.length;
        if (hasCaret && i <= typingCaret && typingCaret <= end) {
          // Keep as plain text while the caret is actively touching this bare link.
          i = end;
          continue;
        }
        flushText(i);
        segments.push(
          buildComposerToken({
            raw: bare.raw,
            url: bare.url,
            label: bare.label,
            start: i,
            end,
          })
        );
        i = end;
        textStart = i;
        continue;
      }
    }

    i++;
  }

  flushText(s.length);
  return segments;
}

export function composerDisplayText(raw, opts) {
  const s = String(raw ?? '');
  if (!s) return '';
  const segs = parseComposerSegments(s, opts);
  let out = '';
  for (let i = 0; i < segs.length; i++) out += segs[i].display;
  return out;
}

export function hasComposerTokens(segments) {
  for (let i = 0; i < segments.length; i++) {
    if (segments[i].kind === 'token') return true;
  }
  return false;
}

export function countUnits(segments) {
  let total = 0;
  for (let i = 0; i < segments.length; i++) {
    total += segments[i].kind === 'token' ? 1 : segments[i].raw.length;
  }
  return total;
}

export function unitToRaw(segments, unitPos) {
  const target = Math.max(0, Math.floor(Number(unitPos) || 0));
  let u = 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.kind === 'token') {
      if (target <= u) return seg.start;
      if (target === u + 1) return seg.end;
      u += 1;
    } else {
      const len = seg.raw.length;
      if (target <= u + len) return seg.start + (target - u);
      u += len;
    }
  }
  return segments.length ? segments[segments.length - 1].end : 0;
}

export function rawToUnit(segments, rawPos, bias = 'nearest') {
  const target = Math.max(0, Math.floor(Number(rawPos) || 0));
  let u = 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.kind === 'token') {
      if (target <= seg.start) return u;
      if (target < seg.end) {
        if (bias === 'start') return u;
        if (bias === 'end') return u + 1;
        return target - seg.start < seg.end - target ? u : u + 1;
      }
      u += 1;
    } else {
      if (target <= seg.start) return u;
      if (target <= seg.end) return u + (target - seg.start);
      u += seg.raw.length;
    }
  }
  return u;
}

export function unitToDisplay(segments, unitPos) {
  const target = Math.max(0, Math.floor(Number(unitPos) || 0));
  let u = 0;
  let d = 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.kind === 'token') {
      if (target <= u) return d;
      if (target === u + 1) return d + seg.display.length;
      u += 1;
      d += seg.display.length;
    } else {
      const len = seg.raw.length;
      if (target <= u + len) return d + (target - u);
      u += len;
      d += len;
    }
  }
  return d;
}

export function inspectUnitPosition(segments, unitPos) {
  const total = countUnits(segments);
  const pos = Math.max(0, Math.min(total, Math.floor(Number(unitPos) || 0)));
  let u = 0;
  let prev = null;
  let next = null;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const len = seg.kind === 'token' ? 1 : seg.raw.length;
    const endU = u + len;
    if (pos === u && !next) {
      next = { seg, segIndex: i, unitStart: u, unitEnd: endU, charOffset: 0 };
    }
    if (pos === endU) {
      prev = { seg, segIndex: i, unitStart: u, unitEnd: endU, charOffset: len };
    } else if (pos > u && pos < endU) {
      prev = { seg, segIndex: i, unitStart: u, unitEnd: endU, charOffset: pos - u };
      next = { seg, segIndex: i, unitStart: u, unitEnd: endU, charOffset: pos - u };
      break;
    }
    u = endU;
  }
  return { pos, total, prev, next };
}

/**
 * Step one atomic visual unit left (-1) or right (+1), treating each token
 * and each UTF-16 surrogate pair as a single character.
 */
export function stepUnit(segments, unitPos, dir) {
  const total = countUnits(segments);
  const pos = Math.max(0, Math.min(total, Math.floor(Number(unitPos) || 0)));
  if (dir < 0) {
    if (pos <= 0) return 0;
    const { prev } = inspectUnitPosition(segments, pos);
    if (!prev || prev.seg.kind === 'token') return pos - 1;
    const idx = prev.charOffset - 1;
    const str = prev.seg.raw;
    if (idx > 0) {
      const lo = str.charCodeAt(idx);
      const hi = str.charCodeAt(idx - 1);
      if (lo >= 0xdc00 && lo <= 0xdfff && hi >= 0xd800 && hi <= 0xdbff) {
        return pos - 2;
      }
    }
    return pos - 1;
  }
  if (dir > 0) {
    if (pos >= total) return total;
    const { next } = inspectUnitPosition(segments, pos);
    if (!next || next.seg.kind === 'token') return pos + 1;
    const idx = next.charOffset;
    const str = next.seg.raw;
    if (idx + 1 < str.length) {
      const hi = str.charCodeAt(idx);
      const lo = str.charCodeAt(idx + 1);
      if (hi >= 0xd800 && hi <= 0xdbff && lo >= 0xdc00 && lo <= 0xdfff) {
        return pos + 2;
      }
    }
    return pos + 1;
  }
  return pos;
}

function unitKindAt(segments, uIdx) {
  let u = 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.kind === 'token') {
      if (uIdx === u) return 'token';
      u += 1;
    } else {
      const len = seg.raw.length;
      if (uIdx < u + len) {
        const ch = seg.raw[uIdx - u];
        if (ch === '\n') return 'newline';
        if (SPACE_CHAR_RE.test(ch)) return 'space';
        if (WORD_CHAR_RE.test(ch)) return 'word';
        return 'punct';
      }
      u += len;
    }
  }
  return 'eof';
}

/**
 * Find next word boundary in unit coordinates for Ctrl+Arrow / Ctrl+Backspace / Ctrl+Delete.
 * Every button token behaves as a single atomic word.
 */
export function findWordBoundaryUnit(segments, unitPos, dir) {
  const total = countUnits(segments);
  let pos = Math.max(0, Math.min(total, Math.floor(Number(unitPos) || 0)));
  if (dir < 0) {
    if (pos <= 0) return 0;
    if (unitKindAt(segments, pos - 1) === 'newline') return pos - 1;
    while (pos > 0 && unitKindAt(segments, pos - 1) === 'space') pos--;
    if (pos <= 0) return 0;
    const k = unitKindAt(segments, pos - 1);
    if (k === 'token' || k === 'newline') return pos - 1;
    while (pos > 0 && unitKindAt(segments, pos - 1) === k) pos--;
    return pos;
  }
  if (dir > 0) {
    if (pos >= total) return total;
    if (unitKindAt(segments, pos) === 'newline') return pos + 1;
    while (pos < total && unitKindAt(segments, pos) === 'space') pos++;
    if (pos >= total) return total;
    const k = unitKindAt(segments, pos);
    if (k === 'token' || k === 'newline') return pos + 1;
    while (pos < total && unitKindAt(segments, pos) === k) pos++;
    return pos;
  }
  return pos;
}

export function selectionTouchesOrContainsToken(segments, startUnit, endUnit) {
  const lo = Math.min(startUnit, endUnit);
  const hi = Math.max(startUnit, endUnit);
  let u = 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.kind === 'token') {
      if (lo === hi) {
        if (lo === u || lo === u + 1) return true;
      } else if (lo < u + 1 && hi > u) {
        return true;
      }
      u += 1;
    } else {
      u += seg.raw.length;
    }
  }
  return false;
}

export function applyRichEdit({
  raw = '',
  segments = null,
  startUnit = 0,
  endUnit = 0,
  insertText = '',
  useTypingGuard = false,
} = {}) {
  const curRaw = String(raw ?? '');
  const curSegs = Array.isArray(segments) ? segments : parseComposerSegments(curRaw);
  const lo = Math.min(startUnit, endUnit);
  const hi = Math.max(startUnit, endUnit);
  const rawFrom = unitToRaw(curSegs, lo);
  const rawTo = unitToRaw(curSegs, hi);
  const ins = String(insertText ?? '');
  const nextRaw = curRaw.slice(0, rawFrom) + ins + curRaw.slice(rawTo);
  const caretRaw = rawFrom + ins.length;
  const typingCaret = useTypingGuard ? caretRaw : null;
  const nextSegments = parseComposerSegments(nextRaw, { typingCaret });
  const caretUnit = rawToUnit(nextSegments, caretRaw, 'end');
  return {
    raw: nextRaw,
    segments: nextSegments,
    caretRaw,
    caretUnit,
    typingCaret,
  };
}

export function sliceRawByUnits(raw, segments, startUnit, endUnit) {
  const lo = Math.min(startUnit, endUnit);
  const hi = Math.max(startUnit, endUnit);
  if (lo === hi) return '';
  return String(raw ?? '').slice(unitToRaw(segments, lo), unitToRaw(segments, hi));
}

export function splitDisplaySegmentsAtUnit(segments, unitPos) {
  const pos = Math.max(0, Math.min(countUnits(segments), Math.floor(Number(unitPos) || 0)));
  const before = [];
  const after = [];
  let u = 0;
  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    if (seg.kind === 'token') {
      if (u < pos) before.push(seg);
      else after.push(seg);
      u += 1;
    } else {
      const len = seg.raw.length;
      const endU = u + len;
      if (endU <= pos) {
        before.push(seg);
      } else if (u >= pos) {
        after.push(seg);
      } else {
        const cut = pos - u;
        if (cut > 0) {
          const left = seg.raw.slice(0, cut);
          before.push({ kind: 'text', raw: left, display: left, start: seg.start, end: seg.start + cut });
        }
        if (cut < len) {
          const right = seg.raw.slice(cut);
          after.push({ kind: 'text', raw: right, display: right, start: seg.start + cut, end: seg.end });
        }
      }
      u = endU;
    }
  }
  return { before, after };
}

export class RichUndoHistory {
  constructor(initial = { raw: '', selStart: 0, selEnd: 0, direction: 'forward', typingCaret: null }, limit = 120) {
    this.limit = Math.max(10, limit);
    this.reset(initial);
  }

  reset(state = { raw: '', selStart: 0, selEnd: 0, direction: 'forward', typingCaret: null }) {
    this.entries = [{ ...state }];
    this.index = 0;
    this.lastPushAt = 0;
    this.lastCoalesceKey = '';
  }

  current() {
    return this.entries[this.index] || null;
  }

  push(state, { coalesceKey = '', now = Date.now() } = {}) {
    const cur = this.current();
    if (cur && cur.raw === state.raw) {
      cur.selStart = state.selStart;
      cur.selEnd = state.selEnd;
      cur.direction = state.direction;
      cur.typingCaret = state.typingCaret ?? null;
      return;
    }
    if (coalesceKey && this.lastCoalesceKey === coalesceKey && now - this.lastPushAt < 800 && this.index > 0) {
      this.entries[this.index] = { ...state };
      this.lastPushAt = now;
      return;
    }
    if (this.index < this.entries.length - 1) {
      this.entries.length = this.index + 1;
    }
    this.entries.push({ ...state });
    if (this.entries.length > this.limit) {
      this.entries.shift();
    }
    this.index = this.entries.length - 1;
    this.lastPushAt = now;
    this.lastCoalesceKey = coalesceKey;
  }

  undo() {
    if (this.index <= 0) return null;
    this.index--;
    this.lastCoalesceKey = '';
    return { ...this.entries[this.index] };
  }

  redo() {
    if (this.index >= this.entries.length - 1) return null;
    this.index++;
    this.lastCoalesceKey = '';
    return { ...this.entries[this.index] };
  }
}

function tokenElementsEqual(prev, next) {
  if (prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    const a = prev[i];
    const b = next[i];
    if (
      a.kind !== b.kind ||
      a.raw !== b.raw ||
      a.display !== b.display ||
      a.colorKind !== b.colorKind ||
      a.tokenType !== b.tokenType ||
      a.href !== b.href
    ) {
      return false;
    }
  }
  return true;
}

function isTokenEl(node) {
  return Boolean(node && node.nodeType === 1 && node.dataset && node.dataset.fmRaw !== undefined);
}

function isSentinelBr(node) {
  return Boolean(node && node.nodeType === 1 && node.tagName === 'BR' && node.dataset?.fmSentinel === '1');
}

function findAncestorToken(rootEl, node) {
  let cur = node;
  while (cur && cur !== rootEl) {
    if (isTokenEl(cur)) return cur;
    cur = cur.parentNode;
  }
  return null;
}

function serializeRichDom(rootEl) {
  let out = '';
  const walk = (parent) => {
    const kids = parent.childNodes;
    for (let i = 0; i < kids.length; i++) {
      const node = kids[i];
      if (node.nodeType === 3) {
        out += node.data;
      } else if (node.nodeType === 1) {
        if (isTokenEl(node)) {
          out += node.dataset.fmRaw;
        } else if (node.tagName === 'BR') {
          if (!isSentinelBr(node)) out += '\n';
        } else {
          const isBlock = node.tagName === 'DIV' || node.tagName === 'P';
          if (isBlock && out.length > 0 && !out.endsWith('\n')) out += '\n';
          walk(node);
        }
      }
    }
  };
  walk(rootEl);
  return out;
}

function clickSideOfToken(tokenEl, clientX, clientY) {
  const rects = typeof tokenEl.getClientRects === 'function' ? Array.from(tokenEl.getClientRects()) : [];
  let best = null;
  let bestDist = Infinity;
  for (const r of rects) {
    if (!r || (r.width <= 0 && r.height <= 0)) continue;
    const dx = clientX < r.left ? r.left - clientX : clientX > r.right ? clientX - r.right : 0;
    const dy = clientY < r.top ? r.top - clientY : clientY > r.bottom ? clientY - r.bottom : 0;
    const d = dx + dy * 4;
    if (d < bestDist) {
      bestDist = d;
      best = r;
    }
  }
  if (!best && typeof tokenEl.getBoundingClientRect === 'function') {
    best = tokenEl.getBoundingClientRect();
  }
  if (!best || best.width <= 0) return 1;
  return clientX < best.left + best.width / 2 ? 0 : 1;
}

function isMacPlatform() {
  if (typeof navigator === 'undefined') return false;
  return /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent || '');
}

/**
 * Mounts an atomic-token rich text editor onto a contenteditable <div> element
 * while exposing a textarea-compatible surface (`value`, `selectionStart`,
 * `selectionEnd`, `selectionDirection`, `setSelectionRange`, `setRangeText`,
 * `disabled`, `readOnly`, `placeholder`, `insertRichText`).
 */
export function createRichComposerController(
  el,
  {
    getItem = () => null,
    getPalette = () => null,
    onValueChanged = null,
    onSelectionSynced = null,
    onTokenActivate = null,
  } = {}
) {
  let raw = '';
  let segments = [];
  let typingCaret = null;
  let disabled = false;
  let readOnly = false;
  let placeholder = '';
  let composing = false;
  let suppressSelectionSync = false;
  let lastAnchorUnit = 0;
  let lastFocusUnit = 0;
  let pendingTokenClick = null;
  let ctrlHeld = false;
  const history = new RichUndoHistory();

  el.contentEditable = 'true';
  el.setAttribute('role', 'textbox');
  el.setAttribute('aria-multiline', 'true');
  el.spellcheck = false;
  el.setAttribute('autocorrect', 'off');
  el.setAttribute('autocapitalize', 'sentences');
  el.classList.add('fm-rich-textarea', 'fm-is-empty');

  const resolveColors = () => {
    const p = getPalette() || {};
    const fg = p.foreground || '#eee2ee';
    const light = p.light || p.positive || '#ffb4d1';
    const muted = p.muted || p.dim || '#9b83ad';
    const hover = p.amber || light;
    let linkColor = light;
    const parseHex = (hex) => {
      const m = String(hex || '').trim().match(/^#([0-9a-f]{6})$/i);
      if (!m) return null;
      const n = parseInt(m[1], 16);
      return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
    };
    const c1 = parseHex(light);
    const c2 = parseHex(fg);
    if (c1 && c2 && Math.hypot(c1[0] - c2[0], c1[1] - c2[1], c1[2] - c2[2]) < 48) {
      linkColor = muted;
    }
    return { linkColor, mutedColor: muted, hoverColor: hover };
  };

  const syncPaletteVars = () => {
    const { linkColor, mutedColor, hoverColor } = resolveColors();
    el.style.setProperty('--fm-token-link', linkColor);
    el.style.setProperty('--fm-token-muted', mutedColor);
    el.style.setProperty('--fm-token-hover', hoverColor);
  };

  const syncEmptyClass = () => {
    el.classList.toggle('fm-is-empty', raw.length === 0 && !composing);
  };

  const buildTokenSpan = (seg) => {
    const span = document.createElement('span');
    span.className = 'fm-composer-token' + (seg.colorKind === 'muted' ? ' fm-composer-token--muted' : '');
    span.contentEditable = 'false';
    span.dataset.fmRaw = seg.raw;
    span.dataset.fmType = seg.tokenType;
    span.dataset.fmHref = seg.href;
    span.dataset.fmLabel = seg.label;
    span.textContent = seg.display;
    return span;
  };

  const renderDom = () => {
    syncPaletteVars();
    const frag = document.createDocumentFragment();
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      if (seg.kind === 'token') {
        frag.append(buildTokenSpan(seg));
      } else {
        frag.append(document.createTextNode(seg.raw));
      }
    }
    if (raw.endsWith('\n')) {
      const br = document.createElement('br');
      br.className = 'fm-ce-sentinel';
      br.dataset.fmSentinel = '1';
      frag.append(br);
    }
    el.replaceChildren(frag);
    syncEmptyClass();
  };

  const isDomCanonical = () => {
    const kids = el.childNodes;
    const expectSentinel = raw.endsWith('\n') ? 1 : 0;
    if (kids.length !== segments.length + expectSentinel) return false;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const node = kids[i];
      if (seg.kind === 'token') {
        if (!isTokenEl(node) || node.dataset.fmRaw !== seg.raw || node.textContent !== seg.display) return false;
      } else if (node.nodeType !== 3 || node.data !== seg.raw) {
        return false;
      }
    }
    if (expectSentinel && !isSentinelBr(kids[segments.length])) return false;
    return true;
  };

  const unitToDomPoint = (unitPos) => {
    const total = countUnits(segments);
    const target = Math.max(0, Math.min(total, Math.floor(Number(unitPos) || 0)));
    const kids = el.childNodes;
    if (!segments.length || !kids.length) return [el, 0];
    let u = 0;
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const node = kids[i];
      if (!node) break;
      if (seg.kind === 'token') {
        if (target === u) {
          const prev = i > 0 ? kids[i - 1] : null;
          if (prev && prev.nodeType === 3) return [prev, prev.data.length];
          return [el, i];
        }
        if (target === u + 1) {
          const next = i + 1 < segments.length ? kids[i + 1] : null;
          if (next && next.nodeType === 3) return [next, 0];
          return [el, i + 1];
        }
        u += 1;
      } else {
        const len = seg.raw.length;
        if (target <= u + len && node.nodeType === 3) {
          return [node, Math.max(0, Math.min(node.data.length, target - u))];
        }
        u += len;
      }
    }
    const lastSegIdx = segments.length - 1;
    const lastNode = kids[lastSegIdx];
    if (lastNode && lastNode.nodeType === 3) return [lastNode, lastNode.data.length];
    return [el, Math.min(segments.length, kids.length)];
  };

  const domPointToUnit = (node, offset) => {
    if (!node) return 0;
    const kids = el.childNodes;
    const unitsBeforeChild = (childIdx) => {
      let u = 0;
      const lim = Math.min(childIdx, kids.length);
      for (let i = 0; i < lim; i++) {
        const n = kids[i];
        if (n.nodeType === 3) u += n.data.length;
        else if (isTokenEl(n)) u += 1;
        else if (n.nodeType === 1 && n.tagName === 'BR' && !isSentinelBr(n)) u += 1;
      }
      return u;
    };

    if (node === el) {
      return Math.min(countUnits(segments), unitsBeforeChild(offset));
    }

    const tok = findAncestorToken(el, node);
    if (tok) {
      const idx = Array.prototype.indexOf.call(kids, tok);
      if (idx < 0) return 0;
      const base = unitsBeforeChild(idx);
      return offset === 0 ? base : base + 1;
    }

    // Walk up to direct child of el
    let top = node;
    while (top && top.parentNode !== el) top = top.parentNode;
    if (!top) return 0;
    const childIdx = Array.prototype.indexOf.call(kids, top);
    if (childIdx < 0) return 0;
    const base = unitsBeforeChild(childIdx);
    if (node.nodeType === 3 && top === node) {
      return base + Math.max(0, Math.min(node.data.length, offset));
    }
    if (isSentinelBr(top)) return countUnits(segments);
    return base;
  };

  const domPointToRaw = (node, offset) => {
    if (!node) return 0;
    let rawPos = 0;
    let found = false;
    const walk = (parent) => {
      if (found) return;
      if (parent === node) {
        const kids = parent.childNodes;
        const lim = Math.min(offset, kids.length);
        for (let i = 0; i < lim; i++) addSubtree(kids[i]);
        found = true;
        return;
      }
      const kids = parent.childNodes;
      for (let i = 0; i < kids.length; i++) {
        if (found) return;
        const child = kids[i];
        if (child === node) {
          if (child.nodeType === 3) {
            rawPos += Math.max(0, Math.min(child.data.length, offset));
          } else if (isTokenEl(child)) {
            if (offset > 0) rawPos += child.dataset.fmRaw.length;
          } else if (child.nodeType === 1) {
            const subKids = child.childNodes;
            const lim = Math.min(offset, subKids.length);
            for (let k = 0; k < lim; k++) addSubtree(subKids[k]);
          }
          found = true;
          return;
        }
        if (child.nodeType === 1 && isTokenEl(child)) {
          if (child.contains(node)) {
            if (offset > 0) rawPos += child.dataset.fmRaw.length;
            found = true;
            return;
          }
          rawPos += child.dataset.fmRaw.length;
        } else if (child.nodeType === 3) {
          rawPos += child.data.length;
        } else if (child.nodeType === 1 && child.tagName === 'BR') {
          if (!isSentinelBr(child)) rawPos += 1;
        } else if (child.nodeType === 1) {
          const isBlock = child.tagName === 'DIV' || child.tagName === 'P';
          if (isBlock && rawPos > 0) rawPos += 1;
          if (child.contains(node)) {
            walk(child);
            return;
          }
          addSubtree(child);
        }
      }
    };
    const addSubtree = (n) => {
      if (n.nodeType === 3) {
        rawPos += n.data.length;
      } else if (n.nodeType === 1) {
        if (isTokenEl(n)) rawPos += n.dataset.fmRaw.length;
        else if (n.tagName === 'BR') {
          if (!isSentinelBr(n)) rawPos += 1;
        } else {
          const isBlock = n.tagName === 'DIV' || n.tagName === 'P';
          if (isBlock && rawPos > 0) rawPos += 1;
          for (let j = 0; j < n.childNodes.length; j++) addSubtree(n.childNodes[j]);
        }
      }
    };
    walk(el);
    return rawPos;
  };

  const applyDomSelectionUnits = (anchorU, focusU = anchorU) => {
    const total = countUnits(segments);
    lastAnchorUnit = Math.max(0, Math.min(total, Math.floor(Number(anchorU) || 0)));
    lastFocusUnit = Math.max(0, Math.min(total, Math.floor(Number(focusU) || 0)));
    if (document.activeElement !== el) return;
    const sel = window.getSelection?.();
    if (!sel) return;
    const [aNode, aOff] = unitToDomPoint(lastAnchorUnit);
    const [fNode, fOff] = unitToDomPoint(lastFocusUnit);
    suppressSelectionSync = true;
    try {
      if (typeof sel.setBaseAndExtent === 'function') {
        sel.setBaseAndExtent(aNode, aOff, fNode, fOff);
      } else {
        const range = document.createRange();
        if (lastAnchorUnit <= lastFocusUnit) {
          range.setStart(aNode, aOff);
          range.setEnd(fNode, fOff);
        } else {
          range.setStart(fNode, fOff);
          range.setEnd(aNode, aOff);
        }
        sel.removeAllRanges();
        sel.addRange(range);
      }
    } catch {
      // Ignore transient disconnected range errors
    } finally {
      suppressSelectionSync = false;
    }
    scrollCaretIntoView();
    onSelectionSynced?.();
  };

  const scrollCaretIntoView = () => {
    if (document.activeElement !== el || el.clientHeight <= 0) return;
    const sel = window.getSelection?.();
    if (!sel || sel.rangeCount === 0) return;
    const elRect = el.getBoundingClientRect();
    if (elRect.height <= 0) return;
    try {
      const range = sel.getRangeAt(0).cloneRange();
      range.collapse(false);
      let rect = range.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0 && rect.top === 0)) {
        // Caret at end of trailing newline or empty node: scroll to bottom if at end.
        if (lastFocusUnit >= countUnits(segments)) {
          el.scrollTop = Math.max(0, el.scrollHeight - el.clientHeight);
        }
        return;
      }
      if (rect.bottom > elRect.bottom - 1) {
        el.scrollTop += Math.ceil(rect.bottom - elRect.bottom);
      } else if (rect.top < elRect.top + 1) {
        el.scrollTop = Math.max(0, el.scrollTop - Math.ceil(elRect.top - rect.top));
      }
    } catch {
      // Ignore layout measurement errors
    }
  };

  const readCurrentSelectionUnits = () => {
    const sel = window.getSelection?.();
    if (document.activeElement === el && sel && sel.rangeCount > 0 && el.contains(sel.anchorNode) && el.contains(sel.focusNode)) {
      const a = domPointToUnit(sel.anchorNode, sel.anchorOffset);
      const f = domPointToUnit(sel.focusNode, sel.focusOffset);
      lastAnchorUnit = a;
      lastFocusUnit = f;
    }
    return {
      anchor: lastAnchorUnit,
      focus: lastFocusUnit,
      start: Math.min(lastAnchorUnit, lastFocusUnit),
      end: Math.max(lastAnchorUnit, lastFocusUnit),
      direction: lastFocusUnit < lastAnchorUnit ? 'backward' : 'forward',
    };
  };

  const emitInput = (inputType = 'insertText', data = null) => {
    onValueChanged?.(raw);
    try {
      const ev = typeof InputEvent === 'function'
        ? new InputEvent('input', { bubbles: true, inputType, data })
        : new Event('input', { bubbles: true });
      el.dispatchEvent(ev);
    } catch {
      el.dispatchEvent(new Event('input', { bubbles: true }));
    }
  };

  const commitState = (nextRaw, nextSegments, anchorU, focusU, {
    nextTypingCaret = null,
    pushHistory = true,
    coalesceKey = '',
    fireInput = true,
    inputType = 'insertText',
    data = null,
  } = {}) => {
    const prevRaw = raw;
    raw = nextRaw;
    segments = nextSegments;
    typingCaret = nextTypingCaret;
    if (pushHistory) {
      const rawStart = unitToRaw(segments, Math.min(anchorU, focusU));
      const rawEnd = unitToRaw(segments, Math.max(anchorU, focusU));
      history.push(
        {
          raw,
          selStart: rawStart,
          selEnd: rawEnd,
          direction: focusU < anchorU ? 'backward' : 'forward',
          typingCaret,
        },
        { coalesceKey }
      );
    }
    renderDom();
    applyDomSelectionUnits(anchorU, focusU);
    if (fireInput && raw !== prevRaw) {
      emitInput(inputType, data);
    } else if (fireInput) {
      onSelectionSynced?.();
    }
  };

  const finalizePendingBareLinksIfNeeded = (newFocusUnit, newAnchorUnit = newFocusUnit) => {
    if (typingCaret === null) return false;
    const focusRaw = unitToRaw(segments, newFocusUnit);
    const nextSegments = parseComposerSegments(raw, { typingCaret: focusRaw });
    if (tokenElementsEqual(segments, nextSegments)) {
      typingCaret = focusRaw;
      return false;
    }
    const anchorRaw = unitToRaw(segments, newAnchorUnit);
    const mappedAnchor = rawToUnit(nextSegments, anchorRaw, 'nearest');
    const mappedFocus = rawToUnit(nextSegments, focusRaw, 'nearest');
    segments = nextSegments;
    typingCaret = focusRaw;
    renderDom();
    applyDomSelectionUnits(mappedAnchor, mappedFocus);
    onSelectionSynced?.();
    return true;
  };

  const syncFromNativeDomMutation = (inputType = 'insertText', data = null) => {
    const sel = window.getSelection?.();
    const hadSel = Boolean(sel && sel.rangeCount > 0 && el.contains(sel.focusNode));
    const caretRaw = hadSel ? domPointToRaw(sel.focusNode, sel.focusOffset) : raw.length;
    const anchorRaw = hadSel ? domPointToRaw(sel.anchorNode, sel.anchorOffset) : caretRaw;
    const nextRaw = serializeRichDom(el);
    const isDelete = String(inputType || '').startsWith('delete');
    const nextTypingCaret = nextRaw.length > 0 ? caretRaw : null;
    const nextSegments = parseComposerSegments(nextRaw, { typingCaret: nextTypingCaret });

    const prevTokenCount = segments.filter((s) => s.kind === 'token').length;
    const nextTokenCount = nextSegments.filter((s) => s.kind === 'token').length;
    const tokenCreated = nextTokenCount !== prevTokenCount;
    const canFastPath =
      !tokenCreated &&
      nextSegments.length === segments.length &&
      nextRaw.endsWith('\n') === raw.endsWith('\n') &&
      (() => {
        const kids = el.childNodes;
        const expectSentinel = nextRaw.endsWith('\n') ? 1 : 0;
        if (kids.length !== nextSegments.length + expectSentinel) return false;
        for (let i = 0; i < nextSegments.length; i++) {
          const seg = nextSegments[i];
          const node = kids[i];
          if (seg.kind === 'token') {
            if (!isTokenEl(node) || node.dataset.fmRaw !== seg.raw || node.textContent !== seg.display) return false;
          } else if (node.nodeType !== 3 || node.data !== seg.raw) {
            return false;
          }
        }
        return !expectSentinel || isSentinelBr(kids[nextSegments.length]);
      })();

    // Snapshot pre-tokenization raw if a bare link just crystallized on space/delimiter
    if (tokenCreated && nextRaw !== raw) {
      history.push({
        raw,
        selStart: unitToRaw(segments, lastAnchorUnit),
        selEnd: unitToRaw(segments, lastFocusUnit),
        direction: lastFocusUnit < lastAnchorUnit ? 'backward' : 'forward',
        typingCaret,
      });
    }

    const prevRaw = raw;
    raw = nextRaw;
    segments = nextSegments;
    typingCaret = nextTypingCaret;

    const anchorU = rawToUnit(segments, anchorRaw, 'nearest');
    const focusU = rawToUnit(segments, caretRaw, 'end');
    lastAnchorUnit = anchorU;
    lastFocusUnit = focusU;

    const isSinglePlain = !tokenCreated && !isDelete && data && data.length === 1 && !/\s/.test(data);
    history.push(
      {
        raw,
        selStart: Math.min(anchorRaw, caretRaw),
        selEnd: Math.max(anchorRaw, caretRaw),
        direction: caretRaw < anchorRaw ? 'backward' : 'forward',
        typingCaret,
      },
      { coalesceKey: isSinglePlain ? 'type' : isDelete && !tokenCreated ? 'del' : '' }
    );

    if (!canFastPath) {
      renderDom();
      applyDomSelectionUnits(anchorU, focusU);
    } else {
      syncEmptyClass();
      scrollCaretIntoView();
      onSelectionSynced?.();
    }
    if (raw !== prevRaw) {
      onValueChanged?.(raw);
    }
  };

  // --- Public API methods ---
  const setValueProgrammatic = (nextVal, { resetHistory = false, finalizeTokens = true } = {}) => {
    const clean = String(nextVal ?? '').replace(/\r\n?/g, '\n');
    const nextSegs = parseComposerSegments(clean, { typingCaret: finalizeTokens ? null : typingCaret });
    const changed = clean !== raw || !tokenElementsEqual(segments, nextSegs) || !isDomCanonical();
    raw = clean;
    segments = nextSegs;
    if (finalizeTokens) typingCaret = null;
    const total = countUnits(segments);
    if (resetHistory) {
      lastAnchorUnit = total;
      lastFocusUnit = total;
      history.reset({ raw, selStart: raw.length, selEnd: raw.length, direction: 'forward', typingCaret: null });
    } else {
      lastAnchorUnit = Math.min(lastAnchorUnit, total);
      lastFocusUnit = Math.min(lastFocusUnit, total);
    }
    if (changed) {
      renderDom();
      if (document.activeElement === el) {
        applyDomSelectionUnits(lastAnchorUnit, lastFocusUnit);
      }
    } else {
      syncPaletteVars();
      syncEmptyClass();
    }
  };

  const refreshTokens = () => {
    syncPaletteVars();
    if (composing) return;
    const nextSegs = parseComposerSegments(raw, { typingCaret });
    if (!tokenElementsEqual(segments, nextSegs)) {
      const sel = readCurrentSelectionUnits();
      const aRaw = unitToRaw(segments, sel.anchor);
      const fRaw = unitToRaw(segments, sel.focus);
      segments = nextSegs;
      renderDom();
      const nextA = rawToUnit(segments, aRaw, 'nearest');
      const nextF = rawToUnit(segments, fRaw, 'nearest');
      lastAnchorUnit = nextA;
      lastFocusUnit = nextF;
      if (document.activeElement === el) {
        applyDomSelectionUnits(nextA, nextF);
      }
      onSelectionSynced?.();
    }
  };

  const setSelectionRangeRaw = (start, end, direction = 'forward') => {
    const s = Math.max(0, Math.min(raw.length, Math.floor(Number(start) || 0)));
    const e = Math.max(s, Math.min(raw.length, Math.floor(Number(end ?? s) || 0)));
    const uStart = rawToUnit(segments, s, 'start');
    const uEnd = rawToUnit(segments, e, 'end');
    const anchor = direction === 'backward' ? uEnd : uStart;
    const focus = direction === 'backward' ? uStart : uEnd;
    applyDomSelectionUnits(anchor, focus);
  };

  const setRangeTextRaw = (replacement, start = null, end = null, selectMode = 'preserve') => {
    const curSel = readCurrentSelectionUnits();
    const rawFrom = start === null || start === undefined
      ? unitToRaw(segments, curSel.start)
      : Math.max(0, Math.min(raw.length, Math.floor(Number(start) || 0)));
    const rawTo = end === null || end === undefined
      ? unitToRaw(segments, curSel.end)
      : Math.max(rawFrom, Math.min(raw.length, Math.floor(Number(end) || 0)));
    const ins = String(replacement ?? '').replace(/\r\n?/g, '\n');
    const nextRaw = raw.slice(0, rawFrom) + ins + raw.slice(rawTo);
    const nextSegments = parseComposerSegments(nextRaw, { typingCaret: null });
    let nextStartRaw = rawFrom;
    let nextEndRaw = rawFrom + ins.length;
    if (selectMode === 'end') {
      nextStartRaw = nextEndRaw;
    } else if (selectMode === 'start') {
      nextEndRaw = nextStartRaw;
    } else if (selectMode === 'preserve') {
      const oldS = unitToRaw(segments, curSel.start);
      const oldE = unitToRaw(segments, curSel.end);
      const delta = ins.length - (rawTo - rawFrom);
      nextStartRaw = oldS > rawTo ? oldS + delta : Math.min(oldS, rawFrom + ins.length);
      nextEndRaw = oldE > rawTo ? oldE + delta : Math.min(oldE, rawFrom + ins.length);
    }
    const uStart = rawToUnit(nextSegments, nextStartRaw, 'start');
    const uEnd = rawToUnit(nextSegments, nextEndRaw, 'end');
    commitState(nextRaw, nextSegments, uStart, uEnd, {
      nextTypingCaret: null,
      pushHistory: true,
      fireInput: false,
    });
  };

  const insertRichText = (text, { fireInput = true } = {}) => {
    if (disabled || readOnly) return false;
    const ins = String(text ?? '').replace(/\r\n?/g, '\n');
    if (!ins) return false;
    const sel = readCurrentSelectionUnits();
    const res = applyRichEdit({
      raw,
      segments,
      startUnit: sel.start,
      endUnit: sel.end,
      insertText: ins,
      useTypingGuard: false,
    });
    commitState(res.raw, res.segments, res.caretUnit, res.caretUnit, {
      nextTypingCaret: null,
      pushHistory: true,
      fireInput,
      inputType: 'insertFromPaste',
      data: ins,
    });
    return true;
  };

  const insertNewline = () => {
    if (disabled || readOnly) return false;
    const sel = readCurrentSelectionUnits();
    const res = applyRichEdit({
      raw,
      segments,
      startUnit: sel.start,
      endUnit: sel.end,
      insertText: '\n',
      useTypingGuard: false,
    });
    commitState(res.raw, res.segments, res.caretUnit, res.caretUnit, {
      nextTypingCaret: null,
      pushHistory: true,
      fireInput: true,
      inputType: 'insertLineBreak',
      data: '\n',
    });
    return true;
  };

  const applyHistorySnapshot = (snap) => {
    if (!snap) return false;
    const nextSegments = parseComposerSegments(snap.raw, { typingCaret: snap.typingCaret ?? null });
    const uStart = rawToUnit(nextSegments, snap.selStart, 'start');
    const uEnd = rawToUnit(nextSegments, snap.selEnd, 'end');
    const anchor = snap.direction === 'backward' ? uEnd : uStart;
    const focus = snap.direction === 'backward' ? uStart : uEnd;
    commitState(snap.raw, nextSegments, anchor, focus, {
      nextTypingCaret: snap.typingCaret ?? null,
      pushHistory: false,
      fireInput: true,
      inputType: 'historyUndo',
    });
    return true;
  };

  const undo = () => applyHistorySnapshot(history.undo());
  const redo = () => applyHistorySnapshot(history.redo());

  // --- Event Handlers ---
  const onCompositionStart = () => {
    composing = true;
    syncEmptyClass();
  };

  const onCompositionEnd = () => {
    composing = false;
    syncFromNativeDomMutation('insertCompositionText', null);
    emitInput('insertCompositionText', null);
  };

  const onBeforeInput = (e) => {
    if (disabled || readOnly) {
      e.preventDefault();
      return;
    }
    if (composing || e.isComposing) return;
    const t = e.inputType || '';

    if (t === 'historyUndo') {
      e.preventDefault();
      undo();
      return;
    }
    if (t === 'historyRedo') {
      e.preventDefault();
      redo();
      return;
    }

    const sel = readCurrentSelectionUnits();

    if (t === 'insertParagraph' || t === 'insertLineBreak') {
      e.preventDefault();
      const res = applyRichEdit({
        raw,
        segments,
        startUnit: sel.start,
        endUnit: sel.end,
        insertText: '\n',
        useTypingGuard: false,
      });
      commitState(res.raw, res.segments, res.caretUnit, res.caretUnit, {
        nextTypingCaret: null,
        pushHistory: true,
        fireInput: true,
        inputType: 'insertLineBreak',
        data: '\n',
      });
      return;
    }

    if (t === 'deleteContentBackward' || t === 'deleteWordBackward' || t === 'deleteSoftLineBackward' || t === 'deleteHardLineBackward') {
      let fromU = sel.start;
      const toU = sel.end;
      if (fromU === toU) {
        if (fromU <= 0) {
          e.preventDefault();
          return;
        }
        if (t === 'deleteWordBackward') {
          fromU = findWordBoundaryUnit(segments, fromU, -1);
        } else if (t === 'deleteSoftLineBackward' || t === 'deleteHardLineBackward') {
          const lineBreak = raw.slice(0, unitToRaw(segments, fromU)).lastIndexOf('\n');
          fromU = rawToUnit(segments, lineBreak + 1, 'start');
        } else {
          fromU = stepUnit(segments, fromU, -1);
        }
      }
      if (selectionTouchesOrContainsToken(segments, fromU, toU) || fromU !== sel.start || sel.start !== sel.end) {
        const info = inspectUnitPosition(segments, sel.start);
        const deletingToken = sel.start !== sel.end
          ? selectionTouchesOrContainsToken(segments, fromU, toU)
          : Boolean(info.prev?.seg.kind === 'token') || selectionTouchesOrContainsToken(segments, fromU, toU);
        if (deletingToken) {
          e.preventDefault();
          const res = applyRichEdit({
            raw,
            segments,
            startUnit: fromU,
            endUnit: toU,
            insertText: '',
            useTypingGuard: true,
          });
          commitState(res.raw, res.segments, res.caretUnit, res.caretUnit, {
            nextTypingCaret: res.typingCaret,
            pushHistory: true,
            fireInput: true,
            inputType: t,
          });
          return;
        }
      }
      return;
    }

    if (t === 'deleteContentForward' || t === 'deleteWordForward' || t === 'deleteSoftLineForward' || t === 'deleteHardLineForward') {
      const fromU = sel.start;
      let toU = sel.end;
      if (fromU === toU) {
        const total = countUnits(segments);
        if (toU >= total) {
          e.preventDefault();
          return;
        }
        if (t === 'deleteWordForward') {
          toU = findWordBoundaryUnit(segments, toU, 1);
        } else if (t === 'deleteSoftLineForward' || t === 'deleteHardLineForward') {
          const nl = raw.indexOf('\n', unitToRaw(segments, toU));
          toU = nl < 0 ? total : rawToUnit(segments, nl, 'start');
        } else {
          toU = stepUnit(segments, toU, 1);
        }
      }
      if (selectionTouchesOrContainsToken(segments, fromU, toU)) {
        e.preventDefault();
        const res = applyRichEdit({
          raw,
          segments,
          startUnit: fromU,
          endUnit: toU,
          insertText: '',
          useTypingGuard: true,
        });
        commitState(res.raw, res.segments, res.caretUnit, res.caretUnit, {
          nextTypingCaret: res.typingCaret,
          pushHistory: true,
          fireInput: true,
          inputType: t,
        });
        return;
      }
      return;
    }

    if (t === 'insertText' && typeof e.data === 'string') {
      const touchesToken = selectionTouchesOrContainsToken(segments, sel.start, sel.end);
      const closesMd = e.data === ')' || e.data === '`';
      if (touchesToken || closesMd || sel.start !== sel.end) {
        e.preventDefault();
        const res = applyRichEdit({
          raw,
          segments,
          startUnit: sel.start,
          endUnit: sel.end,
          insertText: e.data,
          useTypingGuard: true,
        });
        const tokenChanged = res.segments.filter((s) => s.kind === 'token').length !== segments.filter((s) => s.kind === 'token').length;
        commitState(res.raw, res.segments, res.caretUnit, res.caretUnit, {
          nextTypingCaret: res.typingCaret,
          pushHistory: true,
          coalesceKey: !tokenChanged && e.data.length === 1 && !/\s/.test(e.data) ? 'type' : '',
          fireInput: true,
          inputType: 'insertText',
          data: e.data,
        });
      }
      return;
    }

    if (t === 'insertFromDrop') {
      const txt = e.dataTransfer?.getData?.('text/plain') || e.data || '';
      if (txt) {
        e.preventDefault();
        insertRichText(txt, { fireInput: true });
      }
    }
  };

  const onNativeInput = (e) => {
    if (composing || e.isComposing) return;
    // Our own synthetic InputEvents already updated raw & segments.
    if (!e.isTrusted) return;
    syncFromNativeDomMutation(e.inputType || 'insertText', e.data ?? null);
  };

  const onKeyDown = (e) => {
    if (e.key === 'Control' || e.key === 'Meta') {
      ctrlHeld = true;
      el.classList.add('fm-ctrl-held');
    }
    if (composing || e.isComposing) return;

    const mod = e.ctrlKey || e.metaKey;
    const mac = isMacPlatform();
    const wordMod = mac ? e.altKey : e.ctrlKey;

    // Undo / Redo
    if (mod && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }
      if (!mac && k === 'y' && !e.shiftKey) {
        e.preventDefault();
        redo();
        return;
      }
    }

    // Atomic navigation across tokens: ArrowLeft / ArrowRight (+ Shift, + wordMod)
    if ((e.key === 'ArrowLeft' || e.key === 'ArrowRight') && !(mac ? e.ctrlKey : e.altKey) && !(mac ? false : e.metaKey)) {
      const dir = e.key === 'ArrowLeft' ? -1 : 1;
      const sel = readCurrentSelectionUnits();
      const total = countUnits(segments);

      if (wordMod) {
        const nextFocus = findWordBoundaryUnit(segments, sel.focus, dir);
        const crossesToken = selectionTouchesOrContainsToken(segments, Math.min(sel.focus, nextFocus), Math.max(sel.focus, nextFocus));
        if (crossesToken || hasComposerTokens(segments)) {
          e.preventDefault();
          const nextAnchor = e.shiftKey ? sel.anchor : nextFocus;
          if (!finalizePendingBareLinksIfNeeded(nextFocus, nextAnchor)) {
            applyDomSelectionUnits(nextAnchor, nextFocus);
          }
          return;
        }
      } else if (e.shiftKey) {
        const nextFocus = stepUnit(segments, sel.focus, dir);
        const info = inspectUnitPosition(segments, sel.focus);
        const adjacentToken = dir < 0 ? info.prev?.seg.kind === 'token' : info.next?.seg.kind === 'token';
        if (adjacentToken) {
          e.preventDefault();
          if (!finalizePendingBareLinksIfNeeded(nextFocus, sel.anchor)) {
            applyDomSelectionUnits(sel.anchor, nextFocus);
          }
          return;
        }
      } else {
        if (sel.start !== sel.end) {
          if (selectionTouchesOrContainsToken(segments, sel.start, sel.end)) {
            e.preventDefault();
            const target = dir < 0 ? sel.start : sel.end;
            if (!finalizePendingBareLinksIfNeeded(target, target)) {
              applyDomSelectionUnits(target, target);
            }
            return;
          }
        } else {
          const info = inspectUnitPosition(segments, sel.focus);
          const adjacentToken = dir < 0 ? info.prev?.seg.kind === 'token' : info.next?.seg.kind === 'token';
          if (adjacentToken) {
            e.preventDefault();
            const target = Math.max(0, Math.min(total, sel.focus + dir));
            if (!finalizePendingBareLinksIfNeeded(target, target)) {
              applyDomSelectionUnits(target, target);
            }
            return;
          }
        }
      }
      // Even on plain-text arrow step, check after browser moves caret if we left a pending bare URL.
      queueMicrotask(() => {
        if (document.activeElement !== el) return;
        const after = readCurrentSelectionUnits();
        finalizePendingBareLinksIfNeeded(after.focus, after.anchor);
      });
      return;
    }

    // Backspace / Delete fallback for browsers where beforeinput might not fire or skips token
    if ((e.key === 'Backspace' || e.key === 'Delete') && !disabled && !readOnly) {
      const sel = readCurrentSelectionUnits();
      let fromU = sel.start;
      let toU = sel.end;
      if (fromU === toU) {
        if (e.key === 'Backspace') {
          if (fromU <= 0) {
            e.preventDefault();
            return;
          }
          fromU = wordMod ? findWordBoundaryUnit(segments, fromU, -1) : stepUnit(segments, fromU, -1);
        } else {
          if (toU >= countUnits(segments)) {
            e.preventDefault();
            return;
          }
          toU = wordMod ? findWordBoundaryUnit(segments, toU, 1) : stepUnit(segments, toU, 1);
        }
      }
      if (selectionTouchesOrContainsToken(segments, fromU, toU)) {
        e.preventDefault();
        const res = applyRichEdit({
          raw,
          segments,
          startUnit: fromU,
          endUnit: toU,
          insertText: '',
          useTypingGuard: true,
        });
        commitState(res.raw, res.segments, res.caretUnit, res.caretUnit, {
          nextTypingCaret: res.typingCaret,
          pushHistory: true,
          fireInput: true,
          inputType: e.key === 'Backspace' ? 'deleteContentBackward' : 'deleteContentForward',
        });
      }
    }
  };

  const onCopy = (e) => {
    const sel = readCurrentSelectionUnits();
    if (sel.start === sel.end) return;
    const text = sliceRawByUnits(raw, segments, sel.start, sel.end);
    if (e.clipboardData) {
      e.preventDefault();
      e.clipboardData.setData('text/plain', text);
    }
  };

  const onCut = (e) => {
    const sel = readCurrentSelectionUnits();
    if (sel.start === sel.end) return;
    const text = sliceRawByUnits(raw, segments, sel.start, sel.end);
    if (e.clipboardData) {
      e.preventDefault();
      e.clipboardData.setData('text/plain', text);
    }
    if (disabled || readOnly) return;
    const res = applyRichEdit({
      raw,
      segments,
      startUnit: sel.start,
      endUnit: sel.end,
      insertText: '',
      useTypingGuard: false,
    });
    commitState(res.raw, res.segments, res.caretUnit, res.caretUnit, {
      nextTypingCaret: null,
      pushHistory: true,
      fireInput: true,
      inputType: 'deleteByCut',
    });
  };

  const onPaste = (e) => {
    if (disabled || readOnly) return;
    const cd = e.clipboardData;
    if (!cd) return;
    // Let window paste handler process image/file attachments untouched.
    if (cd.files && cd.files.length > 0) return;
    if (cd.items) {
      for (const it of cd.items) {
        if (it.kind === 'file') return;
      }
    }
    const text = cd.getData('text/plain');
    if (typeof text !== 'string') return;
    e.preventDefault();
    if (!text) return;
    insertRichText(text, { fireInput: true });
  };

  const tokenUnitIndex = (tokenEl) => {
    const kids = el.childNodes;
    let u = 0;
    for (let i = 0; i < kids.length; i++) {
      const n = kids[i];
      if (n === tokenEl) return u;
      if (n.nodeType === 3) u += n.data.length;
      else if (isTokenEl(n)) u += 1;
    }
    return -1;
  };

  const onMouseDown = (e) => {
    pendingTokenClick = null;
    if (disabled) return;
    const tok = findAncestorToken(el, e.target);
    if (!tok) return;
    if (e.button !== 0) return;

    const u = tokenUnitIndex(tok);
    if (u < 0) return;

    if (e.ctrlKey || e.metaKey) {
      e.preventDefault();
      e.stopPropagation();
      const seg = segments.find((s) => s.kind === 'token' && s.raw === tok.dataset.fmRaw && s.href === tok.dataset.fmHref) || {
        kind: 'token',
        tokenType: tok.dataset.fmType || 'link',
        raw: tok.dataset.fmRaw || '',
        display: tok.textContent || '',
        href: tok.dataset.fmHref || '',
        label: tok.dataset.fmLabel || '',
      };
      onTokenActivate?.(seg, e);
      return;
    }

    if (e.detail >= 2) {
      e.preventDefault();
      el.focus({ preventScroll: true });
      applyDomSelectionUnits(u, u + 1);
      return;
    }

    const side = clickSideOfToken(tok, e.clientX, e.clientY);
    if (e.shiftKey) {
      e.preventDefault();
      const sel = readCurrentSelectionUnits();
      el.focus({ preventScroll: true });
      applyDomSelectionUnits(sel.anchor, u + side);
      return;
    }

    pendingTokenClick = { unit: u, side, clientX: e.clientX, clientY: e.clientY };
  };

  const onClick = (e) => {
    const pending = pendingTokenClick;
    pendingTokenClick = null;
    if (!pending || disabled) return;
    const moved = Math.hypot(e.clientX - pending.clientX, e.clientY - pending.clientY);
    if (moved > 5) return;
    const sel = window.getSelection?.();
    if (sel && !sel.isCollapsed && el.contains(sel.anchorNode) && el.contains(sel.focusNode)) {
      const a = domPointToUnit(sel.anchorNode, sel.anchorOffset);
      const f = domPointToUnit(sel.focusNode, sel.focusOffset);
      if (Math.abs(f - a) > 1) return;
    }
    el.focus({ preventScroll: true });
    applyDomSelectionUnits(pending.unit + pending.side, pending.unit + pending.side);
  };

  const onDocumentSelectionChange = () => {
    if (suppressSelectionSync || composing) return;
    const sel = window.getSelection?.();
    if (!sel || sel.rangeCount === 0) return;
    if (!el.contains(sel.anchorNode) || !el.contains(sel.focusNode)) return;

    const aTok = findAncestorToken(el, sel.anchorNode);
    const fTok = findAncestorToken(el, sel.focusNode);

    if (aTok || fTok) {
      let aUnit = domPointToUnit(sel.anchorNode, sel.anchorOffset);
      let fUnit = domPointToUnit(sel.focusNode, sel.focusOffset);
      if (fTok) {
        const fu = tokenUnitIndex(fTok);
        if (fu >= 0) {
          if (sel.isCollapsed) {
            fUnit = sel.focusOffset === 0 ? fu : fu + 1;
            aUnit = fUnit;
          } else {
            // Dragging into/across a token selects the entire token atomically.
            fUnit = aUnit <= fu ? fu + 1 : fu;
          }
        }
      }
      if (aTok && !sel.isCollapsed) {
        const au = tokenUnitIndex(aTok);
        if (au >= 0) {
          aUnit = fUnit > au ? au : au + 1;
        }
      }
      applyDomSelectionUnits(aUnit, fUnit);
      return;
    }

    const aUnit = domPointToUnit(sel.anchorNode, sel.anchorOffset);
    const fUnit = domPointToUnit(sel.focusNode, sel.focusOffset);
    lastAnchorUnit = aUnit;
    lastFocusUnit = fUnit;
    if (!finalizePendingBareLinksIfNeeded(fUnit, aUnit)) {
      onSelectionSynced?.();
    }
  };

  const onBlur = () => {
    if (ctrlHeld) {
      ctrlHeld = false;
      el.classList.remove('fm-ctrl-held');
    }
    if (typingCaret !== null) {
      const nextSegs = parseComposerSegments(raw, { typingCaret: null });
      typingCaret = null;
      if (!tokenElementsEqual(segments, nextSegs)) {
        const aRaw = unitToRaw(segments, lastAnchorUnit);
        const fRaw = unitToRaw(segments, lastFocusUnit);
        segments = nextSegs;
        lastAnchorUnit = rawToUnit(segments, aRaw, 'nearest');
        lastFocusUnit = rawToUnit(segments, fRaw, 'nearest');
        renderDom();
      }
    }
  };

  const onWindowKeyUpOrBlur = (e) => {
    if (!ctrlHeld) return;
    if (e.type === 'blur' || e.key === 'Control' || e.key === 'Meta') {
      ctrlHeld = false;
      el.classList.remove('fm-ctrl-held');
    }
  };

  const onPointerMove = (e) => {
    const nextCtrl = Boolean(e.ctrlKey || e.metaKey);
    if (nextCtrl !== ctrlHeld) {
      ctrlHeld = nextCtrl;
      el.classList.toggle('fm-ctrl-held', ctrlHeld);
    }
  };

  el.addEventListener('compositionstart', onCompositionStart);
  el.addEventListener('compositionend', onCompositionEnd);
  el.addEventListener('beforeinput', onBeforeInput);
  el.addEventListener('input', onNativeInput);
  el.addEventListener('keydown', onKeyDown);
  el.addEventListener('copy', onCopy);
  el.addEventListener('cut', onCut);
  el.addEventListener('paste', onPaste);
  el.addEventListener('mousedown', onMouseDown);
  el.addEventListener('click', onClick);
  el.addEventListener('blur', onBlur);
  el.addEventListener('pointermove', onPointerMove, { passive: true });
  document.addEventListener('selectionchange', onDocumentSelectionChange);
  window.addEventListener('keyup', onWindowKeyUpOrBlur);
  window.addEventListener('blur', onWindowKeyUpOrBlur);

  // Define textarea-compatible properties directly on `el` so existing callers
  // (`app.js`, `composer-lines.js`, `FrameMono`, `enableRightClickPaste`) work seamlessly.
  Object.defineProperties(el, {
    value: {
      configurable: true,
      get() {
        return raw;
      },
      set(v) {
        const item = getItem();
        setValueProgrammatic(v, { resetHistory: Boolean(item?.forceClear), finalizeTokens: true });
      },
    },
    selectionStart: {
      configurable: true,
      get() {
        const sel = readCurrentSelectionUnits();
        return unitToRaw(segments, sel.start);
      },
    },
    selectionEnd: {
      configurable: true,
      get() {
        const sel = readCurrentSelectionUnits();
        return unitToRaw(segments, sel.end);
      },
    },
    selectionDirection: {
      configurable: true,
      get() {
        return readCurrentSelectionUnits().direction;
      },
    },
    disabled: {
      configurable: true,
      get() {
        return disabled;
      },
      set(v) {
        const next = Boolean(v);
        if (next === disabled) return;
        disabled = next;
        el.contentEditable = disabled || readOnly ? 'false' : 'true';
        el.classList.toggle('is-disabled', disabled);
        if (disabled) {
          el.setAttribute('aria-disabled', 'true');
          el.tabIndex = -1;
        } else {
          el.removeAttribute('aria-disabled');
          el.tabIndex = 0;
        }
      },
    },
    readOnly: {
      configurable: true,
      get() {
        return readOnly;
      },
      set(v) {
        const next = Boolean(v);
        if (next === readOnly) return;
        readOnly = next;
        el.contentEditable = disabled || readOnly ? 'false' : 'true';
        if (readOnly) el.setAttribute('aria-readonly', 'true');
        else el.removeAttribute('aria-readonly');
      },
    },
    placeholder: {
      configurable: true,
      get() {
        return placeholder;
      },
      set(v) {
        const next = String(v ?? '');
        if (next === placeholder) return;
        placeholder = next;
        if (placeholder) el.dataset.placeholder = placeholder;
        else delete el.dataset.placeholder;
      },
    },
  });

  el.setSelectionRange = setSelectionRangeRaw;
  el.setRangeText = setRangeTextRaw;
  el.insertRichText = insertRichText;
  el.tabIndex = 0;
  syncPaletteVars();

  return {
    getRaw: () => raw,
    getSegments: () => segments,
    getDisplayText: () => segments.map((s) => s.display).join(''),
    getCaretUnits: () => readCurrentSelectionUnits(),
    getDisplayPartsAtCaret: () => {
      const sel = readCurrentSelectionUnits();
      const disp = segments.map((s) => s.display).join('');
      const caretDisp = unitToDisplay(segments, sel.end);
      return {
        collapsed: sel.start === sel.end,
        before: disp.slice(0, caretDisp),
        after: disp.slice(caretDisp),
      };
    },
    getSegmentsSplitAtCaret: () => {
      const sel = readCurrentSelectionUnits();
      return splitDisplaySegmentsAtUnit(segments, sel.end);
    },
    setValue: setValueProgrammatic,
    refreshTokens,
    insertRichText,
    insertNewline,
    undo,
    redo,
    isComposing: () => composing,
    dispose() {
      el.removeEventListener('compositionstart', onCompositionStart);
      el.removeEventListener('compositionend', onCompositionEnd);
      el.removeEventListener('beforeinput', onBeforeInput);
      el.removeEventListener('input', onNativeInput);
      el.removeEventListener('keydown', onKeyDown);
      el.removeEventListener('copy', onCopy);
      el.removeEventListener('cut', onCut);
      el.removeEventListener('paste', onPaste);
      el.removeEventListener('mousedown', onMouseDown);
      el.removeEventListener('click', onClick);
      el.removeEventListener('blur', onBlur);
      el.removeEventListener('pointermove', onPointerMove);
      document.removeEventListener('selectionchange', onDocumentSelectionChange);
      window.removeEventListener('keyup', onWindowKeyUpOrBlur);
      window.removeEventListener('blur', onWindowKeyUpOrBlur);
    },
  };
}
