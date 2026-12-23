import {
  hasCustomWebLinkOpener,
  isUnsafeUriScheme,
  openExternalAppLink,
  openWebLink,
  openWebLinkExternal,
  parseExternalAppUrl,
} from './web-links.js';
import { formatAttachmentName } from './composer-attachments.js';
import { formatQuoteButtonText, parseQuoteLabel } from './message-quotes.js';
import { fitText, textWidth, wrapWords } from '../framemono/index.js';
import { PALETTE } from './constants.js';
import {
  getOrRenderMermaid,
  isMermaidCodeShown,
  setMermaidFontMetrics as setMermaidFontMetricsBase,
  toggleMermaidCodeShown,
} from './mermaid-renderer.js?v=3.0.6';
import {
  findClosingLatexParen,
  isMathCodeFence,
  latexToUnicode,
  matchInlineDollarMath,
  replaceInlineLatexToUnicode,
} from './latex.js?v=1.0.0';
import {
  computeMathImageCells,
  getOrRenderMath,
  isMathCodeShown,
  setMathFontMetrics,
  toggleMathCodeShown,
} from './math-renderer.js?v=1.0.1';

export function setMermaidFontMetrics(fontSize, fontFamily, cellWidth = 0, cellHeight = 0) {
  setMermaidFontMetricsBase(fontSize, fontFamily);
  setMathFontMetrics(fontSize, fontFamily, cellWidth, cellHeight);
}

export { setMathFontMetrics };

export const SHORT_BUBBLE_FRAME_W = 18;
export const SHORT_BUBBLE_BTN_GAP = 4;
export const SHORT_BUBBLE_BTN_TAIL = 3;

let mdUiHandlers = { onRedraw: null, onPreviewImage: null };
const carouselSlideIndex = new Map();
const markdownBlockRenderers = new Map();
const markdownBlockLangIndex = new Map();
let markdownBlockRenderersVersion = 0;

function rebuildMarkdownBlockLangIndex() {
  markdownBlockLangIndex.clear();
  for (const entry of markdownBlockRenderers.values()) {
    for (const lang of entry.langs) {
      markdownBlockLangIndex.set(lang, entry);
    }
  }
}

export function registerMarkdownBlockRenderer({ id, langs, dynamic = true, render } = {}) {
  const cleanId = String(id || '').trim();
  if (!cleanId) throw new TypeError('registerMarkdownBlockRenderer: id is required');
  if (typeof render !== 'function') throw new TypeError('registerMarkdownBlockRenderer: render must be a function');
  const rawLangs = Array.isArray(langs) ? langs : [langs];
  const langSet = new Set();
  for (const raw of rawLangs) {
    const clean = String(raw || '').trim().toLowerCase();
    if (!clean || clean === 'carousel') continue;
    langSet.add(clean);
  }
  if (!langSet.size) throw new TypeError('registerMarkdownBlockRenderer: at least one language is required');
  markdownBlockRenderers.set(cleanId, {
    id: cleanId,
    langs: langSet,
    dynamic: Boolean(dynamic),
    render,
  });
  rebuildMarkdownBlockLangIndex();
  markdownBlockRenderersVersion++;
  return () => unregisterMarkdownBlockRenderer(cleanId);
}

export function unregisterMarkdownBlockRenderer(id) {
  const cleanId = String(id || '').trim();
  if (!cleanId || !markdownBlockRenderers.has(cleanId)) return false;
  markdownBlockRenderers.delete(cleanId);
  rebuildMarkdownBlockLangIndex();
  markdownBlockRenderersVersion++;
  return true;
}

export function getMarkdownBlockRenderer(lang) {
  const clean = String(lang || '').trim().toLowerCase();
  if (!clean) return null;
  return markdownBlockLangIndex.get(clean) || null;
}

export function hasMarkdownBlockRenderer(lang) {
  return Boolean(getMarkdownBlockRenderer(lang));
}

export function getMarkdownBlockRenderersVersion() {
  return markdownBlockRenderersVersion;
}

export function setMarkdownUiHandlers({ onRedraw = null, onPreviewImage = null, getChatTitle = null } = {}) {
  mdUiHandlers = { onRedraw, onPreviewImage, getChatTitle };
}

const PARSE_BLOCKS_CACHE = new Map();
const PARSE_BLOCKS_CACHE_MAX = 500;
const PLAIN_INLINE_MD_RE =
  /[\\*_`~[$]|:\/\/|\b(?:localhost(?:[:/]|$)|www\.|(?:mailto|tel|magnet|spotify|ms-settings):)|\b\d{1,3}(?:\.\d{1,3}){3}:\d+/i;
export const CHAT_REF_RE = /^amadeus:\/\/(chat|legacy|self)\/([a-z0-9_-]+)(?:\/([1-9]\d*))?$/i;
const SPECIAL_SCHEME_RE =
  /^(?:mailto:[^\s<>"'`@]+@[^\s<>"'`]+|tel:\+?[0-9][0-9().-]{2,}|magnet:\?[^\s<>"'`]+|spotify:[a-z]+:[a-z0-9]+|ms-settings:[a-z0-9_-]+)/i;

export function parseChatRefUri(url) {
  const m = String(url || '').trim().match(CHAT_REF_RE);
  if (!m) return null;
  const kind = m[1].toLowerCase();
  const id = m[2];
  const msgNum = m[3] ? Number(m[3]) : null;
  return {
    kind,
    id,
    chatRef: `amadeus://${kind}/${id}`,
    msgNum: Number.isSafeInteger(msgNum) && msgNum > 0 ? msgNum : null,
  };
}

export function chatRefLabel(url) {
  const parsed = parseChatRefUri(url);
  if (!parsed) return null;
  const fallback = parsed.kind === 'self' ? 'самочат' : 'диалог';
  const title = mdUiHandlers.getChatTitle?.(parsed.chatRef)?.trim() || fallback;
  return parsed.msgNum ? `(${title} #${parsed.msgNum})` : `(${title})`;
}

export function fileRefLabel(url, maxWidth = 32) {
  const raw = String(url || '').trim();
  if (!/^file:\/\/\//i.test(raw)) return null;
  let clean = raw
    .replace(/^file:\/\/\/(?=[A-Za-z]:)/i, '')
    .replace(/^file:\/\//i, '')
    .replace(/[#?].*$/, '');
  try {
    clean = decodeURIComponent(clean);
  } catch {}
  const base = clean.replace(/[\\/]+$/, '').split(/[\\/]/).pop() || '';
  if (!base) return null;
  return maxWidth > 0 ? formatAttachmentName(base, maxWidth) : base;
}

function countChar(str, ch) {
  let n = 0;
  for (let k = 0; k < str.length; k++) if (str[k] === ch) n++;
  return n;
}

function trimBareLinkCandidate(raw) {
  let s = String(raw || '');
  while (s.length > 0) {
    const last = s[s.length - 1];
    if (/[.,;:!?»'"`]/.test(last)) {
      s = s.slice(0, -1);
      continue;
    }
    if (last === ')' && countChar(s, ')') > countChar(s, '(')) {
      s = s.slice(0, -1);
      continue;
    }
    if (last === ']' && countChar(s, ']') > countChar(s, '[')) {
      s = s.slice(0, -1);
      continue;
    }
    if (last === '}' && countChar(s, '}') > countChar(s, '{')) {
      s = s.slice(0, -1);
      continue;
    }
    break;
  }
  return s;
}

function isValidIpv4Port(s) {
  const m = String(s || '').match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3}):(\d{1,5})(?:\/|$)/);
  if (!m) return false;
  for (let k = 1; k <= 4; k++) {
    if (Number(m[k]) > 255) return false;
  }
  const port = Number(m[5]);
  return port >= 1 && port <= 65535;
}

export function findClosingLinkBracket(s, startIdx) {
  let depth = 0;
  for (let k = startIdx; k < s.length; k++) {
    const ch = s[k];
    if (ch === '\n') return -1;
    if (ch === '\\' && k + 1 < s.length) {
      k++;
      continue;
    }
    if (ch === '[') depth++;
    else if (ch === ']') {
      if (depth === 0) return k;
      depth--;
    }
  }
  return -1;
}

export function findClosingLinkParen(s, openIdx) {
  let depth = 0;
  for (let k = openIdx; k < s.length; k++) {
    const ch = s[k];
    if (ch === '\n') return -1;
    if (ch === '\\' && k + 1 < s.length) {
      k++;
      continue;
    }
    if (ch === '(') depth++;
    else if (ch === ')') {
      if (depth === 0) return k;
      depth--;
    }
  }
  return -1;
}

export function normalizeMarkdownLinkUrl(rawUrl) {
  const raw = String(rawUrl || '').trim();
  if (!raw || /[\x00-\x1f\x7f]/.test(raw)) return '';
  if (CHAT_REF_RE.test(raw)) return raw;
  if (/^(?:file:\/\/\/|explorer:\/\/|conversation:\/\/)/i.test(raw)) return raw;
  if (/^https?:\/\/\S+$/i.test(raw)) {
    try {
      const u = new URL(raw);
      if ((u.protocol === 'http:' || u.protocol === 'https:') && u.hostname) return raw;
    } catch {}
    return '';
  }
  if (/^sandbox:(?:\/\/)?\/[^\n<>"'`]+$/i.test(raw)) {
    return `file://${raw.replace(/^sandbox:(?:\/\/)?/i, '')}`;
  }
  if (/^\/[^\n<>"'`]+$/.test(raw)) {
    return `file://${raw}`;
  }
  if (/^[A-Za-z]:[\\/][^\n<>"'`]+$/.test(raw)) {
    return `explorer://${raw}`;
  }
  if (/^localhost(?::\d{1,5}(?:\/[^\s<>"'`]*)?|\/[^\s<>"'`]+)$/i.test(raw)) {
    const portM = raw.match(/^localhost:(\d+)/i);
    if (!portM || (Number(portM[1]) >= 1 && Number(portM[1]) <= 65535)) {
      return `http://${raw}`;
    }
    return '';
  }
  if (isValidIpv4Port(raw)) return `http://${raw}`;
  if (/^\[[0-9a-f:]+\]:\d{1,5}(?:\/[^\s<>"'`]*)?$/i.test(raw)) {
    try {
      const u = new URL(`http://${raw}`);
      if (u.hostname && u.port) return `http://${raw}`;
    } catch {}
    return '';
  }
  if (/^www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d{1,5})?(?:\/[^\s<>"'`]*)?$/i.test(raw)) {
    try {
      const u = new URL(`https://${raw}`);
      if (u.hostname && u.hostname.includes('.')) return `https://${raw}`;
    } catch {}
    return '';
  }
  const schemeM = raw.match(/^([a-z][a-z0-9+.-]{1,31}):\/\/\S+$/i);
  if (schemeM) {
    if (isUnsafeUriScheme(schemeM[1])) return '';
    return parseExternalAppUrl(raw) ? raw : '';
  }
  if (SPECIAL_SCHEME_RE.test(raw)) {
    return parseExternalAppUrl(raw) ? raw : '';
  }
  return '';
}

export function matchBareLink(s, i) {
  const ch = s[i];
  if (!ch) return null;
  if (i > 0 && !/[\s([{"'«,:;—–-]/.test(s[i - 1])) return null;
  const rest = s.slice(i);

  // IPv6 literal with port: [::1]:5173/path
  if (ch === '[') {
    const mIp6 = rest.match(/^\[[0-9a-f:]+\]:\d{1,5}(?:\/[^\s<>"'`]*)?/i);
    if (!mIp6) return null;
    const candidate = trimBareLinkCandidate(mIp6[0]);
    try {
      const u = new URL(`http://${candidate}`);
      if (u.hostname && u.port) return { raw: candidate, url: `http://${candidate}`, label: candidate };
    } catch {}
    return null;
  }

  // IPv4 with port: 127.0.0.1:8080/api
  if (ch >= '0' && ch <= '9') {
    const mIp4 = rest.match(/^(?:\d{1,3}\.){3}\d{1,3}:\d{1,5}(?:\/[^\s<>"'`]*)?/);
    if (!mIp4) return null;
    const candidate = trimBareLinkCandidate(mIp4[0]);
    if (isValidIpv4Port(candidate)) {
      return { raw: candidate, url: `http://${candidate}`, label: candidate };
    }
    return null;
  }

  if (!/[a-z]/i.test(ch)) return null;

  // Fast check for scheme://
  const protoEnd = rest.indexOf('://');
  if (protoEnd >= 2 && protoEnd <= 32) {
    const mChat = rest.match(/^amadeus:\/\/(?:chat|legacy|self)\/[a-z0-9_-]+(?:\/[1-9]\d*)?/i);
    if (mChat) {
      return { raw: mChat[0], url: mChat[0], label: mChat[0] };
    }
    const mScheme = rest.match(/^([a-z][a-z0-9+.-]{1,31}):\/\/[^\s<>"'`]+/i);
    if (mScheme) {
      const scheme = mScheme[1].toLowerCase();
      if (isUnsafeUriScheme(scheme)) return null;
      const candidate = trimBareLinkCandidate(mScheme[0]);
      const afterProto = candidate.slice(scheme.length + 3);
      if (!afterProto) return null;
      if (scheme === 'http' || scheme === 'https') {
        try {
          const u = new URL(candidate);
          if (!u.hostname) return null;
        } catch {
          return null;
        }
        return { raw: candidate, url: candidate, label: candidate };
      }
      if (scheme === 'file') {
        if (!/^file:\/\/\/.+/i.test(candidate)) return null;
        return { raw: candidate, url: candidate, label: candidate };
      }
      if (scheme === 'conversation' || scheme === 'explorer') {
        return { raw: candidate, url: candidate, label: candidate };
      }
      if (parseExternalAppUrl(candidate)) {
        return { raw: candidate, url: candidate, label: candidate };
      }
      return null;
    }
  }

  // Special non-slash URI schemes (mailto:, tel:, magnet:, spotify:, ms-settings:)
  if (/[mts]/i.test(ch)) {
    const mSpecial = rest.match(SPECIAL_SCHEME_RE);
    if (mSpecial) {
      const candidate = trimBareLinkCandidate(mSpecial[0]);
      if (candidate && parseExternalAppUrl(candidate)) {
        return { raw: candidate, url: candidate, label: candidate };
      }
    }
  }

  // Bare localhost with port or path: localhost:3000, localhost/api
  if (ch === 'l' || ch === 'L') {
    const mLocal = rest.match(/^localhost(?::\d{1,5}(?:\/[^\s<>"'`]*)?|\/[^\s<>"'`]+)/i);
    if (mLocal) {
      const candidate = trimBareLinkCandidate(mLocal[0]);
      if (/^localhost(?::\d{1,5}(?:\/.*)?|\/.+)$/i.test(candidate)) {
        const portM = candidate.match(/^localhost:(\d+)/i);
        if (!portM || (Number(portM[1]) >= 1 && Number(portM[1]) <= 65535)) {
          return { raw: candidate, url: `http://${candidate}`, label: candidate };
        }
      }
    }
  }

  // Bare www. domains: www.example.com/path
  if (ch === 'w' || ch === 'W') {
    const mWww = rest.match(/^www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+(?::\d{1,5})?(?:\/[^\s<>"'`]*)?/i);
    if (mWww) {
      const candidate = trimBareLinkCandidate(mWww[0]);
      try {
        const u = new URL(`https://${candidate}`);
        if (u.hostname && u.hostname.includes('.')) {
          return { raw: candidate, url: `https://${candidate}`, label: candidate };
        }
      } catch {}
    }
  }

  return null;
}

export function stripOuterLinkParens(rawLabel) {
  const clean = String(rawLabel ?? '').trim();
  if (clean.startsWith('(') && clean.endsWith(')') && clean.length >= 2) {
    let depth = 0;
    let matchedOuter = true;
    for (let k = 0; k < clean.length; k++) {
      if (clean[k] === '(') depth++;
      else if (clean[k] === ')') depth--;
      if (depth === 0 && k < clean.length - 1) {
        matchedOuter = false;
        break;
      }
    }
    if (matchedOuter && depth === 0) return clean.slice(1, -1).trim();
  }
  return clean;
}

export function webRefLabel(rawLabel) {
  let s = String(rawLabel ?? '').trim();
  if (!s) return '';
  s = s.replace(/^https?:\/\//i, '');
  s = s.replace(/^www\./i, '');
  if (/^[^/?#]+\/$/.test(s)) s = s.slice(0, -1);
  return s || String(rawLabel ?? '').trim();
}

export function formatLinkButtonText(rawLabel) {
  const clean = String(rawLabel ?? '').trim();
  const inner = stripOuterLinkParens(clean);
  return `(${inner || clean})`;
}

function hexColorDistance(a, b) {
  const parse = (hex) => {
    const m = String(hex || '').trim().match(/^#([0-9a-f]{6})$/i);
    if (!m) return null;
    const n = parseInt(m[1], 16);
    return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
  };
  const ca = parse(a);
  const cb = parse(b);
  if (!ca || !cb) return a === b ? 0 : 255;
  return Math.hypot(ca[0] - cb[0], ca[1] - cb[1], ca[2] - cb[2]);
}

export function resolveInlineLinkColor(baseColor = PALETTE.foreground) {
  const base = baseColor || PALETTE.foreground;
  if (PALETTE.light && hexColorDistance(PALETTE.light, base) >= 48) return PALETTE.light;
  return PALETTE.muted;
}

export function parseInlineMarkdown(raw, baseStyle = {}, linksOut = null) {
  const s = String(raw || '');
  if (!s) return [];
  if (!PLAIN_INLINE_MD_RE.test(s)) {
    return [{ ...baseStyle, text: s }];
  }
  const runs = [];
  let buf = '';
  const flush = () => {
    if (buf) {
      runs.push({ ...baseStyle, text: buf });
      buf = '';
    }
  };
  const pushLink = (url, label, style = baseStyle) => {
    flush();
    const chatLabel = chatRefLabel(url);
    const quoteText = chatLabel !== null ? parseQuoteLabel(label) : null;
    const isWeb = /^https?:\/\//i.test(url);
    const bareFileLabel = chatLabel === null && label === url ? fileRefLabel(url) : null;
    const strippedLabel = stripOuterLinkParens(label);
    const webLabel = isWeb && /^(?:https?:\/\/|www\.)/i.test(strippedLabel) ? webRefLabel(strippedLabel) : null;
    const rawLabel = quoteText
      ? `«${quoteText}»`
      : chatLabel !== null
        ? chatLabel
        : bareFileLabel || webLabel || strippedLabel || String(url || '').trim();
    const text = quoteText
      ? formatQuoteButtonText(quoteText)
      : chatLabel ?? formatLinkButtonText(rawLabel);
    const linkStyle = chatLabel === null || quoteText
      ? { color: resolveInlineLinkColor(style?.color), underline: false, buttonGroup: Symbol() }
      : { color: PALETTE.muted, underline: false, buttonGroup: Symbol() };
    runs.push({ ...style, ...linkStyle, text, href: url, linkLabel: rawLabel });
    if (isWeb && hasCustomWebLinkOpener()) {
      runs.push({
        ...style,
        color: linkStyle.color,
        underline: false,
        buttonGroup: Symbol(),
        text: '(↗)',
        href: url,
        linkLabel: rawLabel,
        externalWebLink: true,
      });
    }
    if (Array.isArray(linksOut)) linksOut.push({ label: rawLabel, url });
  };
  let i = 0;
  while (i < s.length) {
    // Inline LaTeX: \(...\)
    if (s.startsWith('\\(', i)) {
      const end = findClosingLatexParen(s, i + 2);
      if (end > i + 2) {
        const rendered = latexToUnicode(s.slice(i + 2, end));
        if (rendered) {
          flush();
          runs.push({ ...baseStyle, color: PALETTE.codeInk, italic: false, text: rendered });
          i = end + 2;
          continue;
        }
      }
    }
    // Escaped markdown char \* \_ \` \~ \[ \\ \$
    if (s[i] === '\\' && i + 1 < s.length && '*_`~[]\\$'.includes(s[i + 1])) {
      buf += s[i + 1];
      i += 2;
      continue;
    }
    // Inline code: `code`
    if (s[i] === '`') {
      const end = s.indexOf('`', i + 1);
      if (end > i + 1) {
        const code = s.slice(i + 1, end);
        const style = { ...baseStyle, color: PALETTE.codeInk, italic: false };
        if (CHAT_REF_RE.test(code) || /^file:\/\/\/(?:repo|files)\//i.test(code)) {
          pushLink(code, code, style);
        } else {
          flush();
          runs.push({ ...style, text: code });
        }
        i = end + 1;
        continue;
      }
    }
    // Inline LaTeX: $...$ or inline $$...$$
    if (s[i] === '$') {
      const mMath = matchInlineDollarMath(s, i);
      if (mMath) {
        const rendered = latexToUnicode(mMath.tex);
        if (rendered) {
          flush();
          runs.push({ ...baseStyle, color: PALETTE.codeInk, italic: false, text: rendered });
          i = mMath.nextIndex;
          continue;
        }
      }
    }
    // Markdown link: [label](url)
    if (s[i] === '[') {
      const closeBr = findClosingLinkBracket(s, i + 1);
      if (closeBr > i + 1 && s[closeBr + 1] === '(') {
        const closePar = findClosingLinkParen(s, closeBr + 2);
        if (closePar > closeBr + 2) {
          const label = s.slice(i + 1, closeBr);
          const rawUrl = s.slice(closeBr + 2, closePar).trim();
          const url = normalizeMarkdownLinkUrl(rawUrl);
          if (url) {
            pushLink(url, label);
            i = closePar + 1;
            continue;
          }
        }
      }
    }
    // Bare links in message text (web URLs, localhost/IP, app schemes, chat refs, file/attachment refs).
    if (s[i] === '[' || /[a-z0-9]/i.test(s[i])) {
      const bare = matchBareLink(s, i);
      if (bare) {
        pushLink(bare.url, bare.label);
        i += bare.raw.length;
        continue;
      }
    }
    // Bold + italic: ***text***
    if (s.startsWith('***', i)) {
      const end = s.indexOf('***', i + 3);
      if (end > i + 3) {
        flush();
        runs.push(...parseInlineMarkdown(s.slice(i + 3, end), { ...baseStyle, bold: true, italic: true }, linksOut));
        i = end + 3;
        continue;
      }
    }
    // Bold: **text**
    if (s.startsWith('**', i)) {
      const end = s.indexOf('**', i + 2);
      if (end > i + 2) {
        flush();
        runs.push(...parseInlineMarkdown(s.slice(i + 2, end), { ...baseStyle, bold: true }, linksOut));
        i = end + 2;
        continue;
      }
    }
    // Underline: __text__ (word boundary only, preserves snake_case and ___ rules)
    if (
      s.startsWith('__', i) &&
      (i === 0 || /[\s([{"'«]/.test(s[i - 1])) &&
      s[i + 2] &&
      s[i + 2] !== ' ' &&
      s[i + 2] !== '_'
    ) {
      let searchFrom = i + 2;
      let end = -1;
      while (searchFrom < s.length) {
        const cand = s.indexOf('__', searchFrom);
        if (cand < 0) break;
        if (
          cand > i + 2 &&
          s[cand - 1] !== ' ' &&
          s[cand - 1] !== '_' &&
          s[cand - 1] !== '\\' &&
          (!s[cand + 2] || /[\s.,;:!?)\]}"'»]/.test(s[cand + 2]))
        ) {
          end = cand;
          break;
        }
        searchFrom = cand + 2;
      }
      if (end > i + 2) {
        flush();
        runs.push(...parseInlineMarkdown(s.slice(i + 2, end), { ...baseStyle, underline: true }, linksOut));
        i = end + 2;
        continue;
      }
    }
    // Strikethrough: ~~text~~
    if (s.startsWith('~~', i)) {
      const end = s.indexOf('~~', i + 2);
      if (end > i + 2) {
        flush();
        runs.push(...parseInlineMarkdown(s.slice(i + 2, end), { ...baseStyle, strike: true, color: PALETTE.muted }, linksOut));
        i = end + 2;
        continue;
      }
    }
    // Italic: *text* (not followed by space)
    if (s[i] === '*' && s[i + 1] && s[i + 1] !== ' ' && s[i + 1] !== '*') {
      const end = s.indexOf('*', i + 1);
      if (end > i + 1 && s[end - 1] !== ' ') {
        flush();
        runs.push(...parseInlineMarkdown(s.slice(i + 1, end), { ...baseStyle, italic: true }, linksOut));
        i = end + 1;
        continue;
      }
    }
    // Italic: _text_ (word boundary only, preserves snake_case)
    if (s[i] === '_' && (i === 0 || /[\s([{"'«]/.test(s[i - 1])) && s[i + 1] && s[i + 1] !== ' ' && s[i + 1] !== '_') {
      const end = s.indexOf('_', i + 1);
      if (end > i + 1 && s[end - 1] !== ' ' && (!s[end + 1] || /[\s.,;:!?)\]}"'»]/.test(s[end + 1]))) {
        flush();
        runs.push(...parseInlineMarkdown(s.slice(i + 1, end), { ...baseStyle, italic: true }, linksOut));
        i = end + 1;
        continue;
      }
    }
    buf += s[i];
    i++;
  }
  flush();
  return runs;
}

export function wrapRichRuns(runs, maxWidth) {
  const width = Math.max(4, maxWidth);
  const lines = [];
  let curLine = [];
  let curW = 0;

  const pushLine = () => {
    lines.push(curLine.length ? curLine : [{ text: ' ' }]);
    curLine = [];
    curW = 0;
  };
  const appendRun = (style, text, knownWidth = -1) => {
    if (!text) return;
    const prev = curLine[curLine.length - 1];
    if (
      prev &&
      prev.color === style.color &&
      prev.bg === style.bg &&
      prev.href === style.href &&
      prev.buttonGroup === style.buttonGroup &&
      Boolean(prev.externalWebLink) === Boolean(style.externalWebLink) &&
      Boolean(prev.bold) === Boolean(style.bold) &&
      Boolean(prev.italic) === Boolean(style.italic) &&
      Boolean(prev.strike) === Boolean(style.strike) &&
      Boolean(prev.underline) === Boolean(style.underline)
    ) {
      prev.text += text;
    } else {
      curLine.push({ ...style, text });
    }
    curW += knownWidth >= 0 ? knownWidth : textWidth(text);
  };

  for (let rIdx = 0; rIdx < runs.length; rIdx++) {
    const run = runs[rIdx];
    if (!run || !run.text) continue;
    const { text: raw, ...style } = run;
    const str = String(raw).indexOf('\t') >= 0 ? String(raw).replace(/\t/g, '    ') : String(raw);
    const totalW = textWidth(str);
    const nextRun = runs[rIdx + 1];
    const nextExtW = nextRun?.externalWebLink && nextRun.text ? textWidth(String(nextRun.text)) : 0;
    if (nextExtW > 0 && curW > 0 && curW + totalW <= width && curW + totalW + nextExtW > width && totalW + nextExtW <= width) {
      pushLine();
    }
    if (curW + totalW <= width) {
      appendRun(style, str, totalW);
      continue;
    }
    const tokens = str.split(/( +)/);
    for (const tok of tokens) {
      if (!tok) continue;
      const tw = textWidth(tok);
      if (curW + tw <= width) {
        appendRun(style, tok, tw);
      } else if (tok.charCodeAt(0) === 32 && tok.trim().length === 0) {
        if (curW > 0) pushLine();
      } else if (tw <= width) {
        if (curW > 0) pushLine();
        appendRun(style, tok, tw);
      } else {
        if (curW > 0) pushLine();
        let chunk = '';
        let cw = 0;
        for (const ch of [...tok]) {
          const gw = textWidth(ch);
          if (cw + gw > width && chunk) {
            appendRun(style, chunk, cw);
            pushLine();
            chunk = '';
            cw = 0;
          }
          chunk += ch;
          cw += gw;
        }
        if (chunk) appendRun(style, chunk, cw);
      }
    }
  }
  if (curLine.length || !lines.length) lines.push(curLine.length ? curLine : [{ text: ' ' }]);
  return lines;
}

export function stripInlineMdPlain(s) {
  return replaceInlineLatexToUnicode(String(s || ''))
    .replace(/\[([^\]]+)\]\((?:https?:\/\/|file:\/\/\/|explorer:\/\/|conversation:\/\/|amadeus:\/\/(?:chat|legacy)\/|\/|[A-Za-z]:[\\/])[^)]+\)/gi, '$1')
    .replace(/\*\*\*([^*]+)\*\*\*/g, '$1')
    .replace(/\*\*([^*]+)\*\*/g, '$1')
    .replace(/~~([^~]+)~~/g, '$1')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/(^|[\s([{"'«])\*([^*\s][^*]*?)\*/g, '$1$2')
    .replace(/(^|[\s([{"'«])__([^_\s](?:(?:(?!__).)*?[^_\s])?)__(?=$|[\s.,;:!?)\]}"'»])/g, '$1$2')
    .replace(/(^|[\s([{"'«])_([^_\s](?:[^_]*?[^_\s])?)_(?=$|[\s.,;:!?)\]}"'»])/g, '$1$2')
    .trim();
}

export function isTableSepLine(line) {
  const t = line.trim();
  return t.includes('|') && /^\|?\s*:?-{2,}:?\s*(?:\|\s*:?-{2,}:?\s*)+\|?$/.test(t);
}

export function splitTableRow(line) {
  let t = line.trim();
  if (t.startsWith('|')) t = t.slice(1);
  if (t.endsWith('|')) t = t.slice(0, -1);
  return t.split('|').map((c) => c.trim());
}

export function parseMessageBlocks(raw, { allowUnclosedFence = false } = {}) {
  const rawStr = String(raw || '');
  if (!allowUnclosedFence) {
    const cached = PARSE_BLOCKS_CACHE.get(rawStr);
    if (cached) {
      PARSE_BLOCKS_CACHE.delete(rawStr);
      PARSE_BLOCKS_CACHE.set(rawStr, cached);
      return cached;
    }
  }
  const text = rawStr.indexOf('\r') >= 0 ? rawStr.replace(/\r\n/g, '\n').replace(/\r/g, '\n') : rawStr;
  const parts = [];
  const pushTextChunk = (chunk) => {
    const lines = chunk.split('\n');
    let i = 0;
    while (i < lines.length) {
      const line = lines[i];
      // Standalone Markdown image: ![alt](src)
      const imgM = line.match(/^\s*!\[([^\]]*)\]\(([^)\n]+)\)\s*$/);
      if (imgM) {
        parts.push({ kind: 'image', alt: imgM[1].trim(), src: imgM[2].trim() });
        i++;
        continue;
      }
      // Display LaTeX math block: single-line $$...$$ or multi-line $$ ... $$
      const mathSingleDollarM = line.match(/^\s*\$\$(.+)\$\$\s*$/);
      if (mathSingleDollarM && mathSingleDollarM[1].trim() && !mathSingleDollarM[1].includes('$$')) {
        parts.push({ kind: 'math', content: mathSingleDollarM[1].trim() });
        i++;
        continue;
      }
      const mathOpenDollarM = line.match(/^\s*\$\$(.*)$/);
      if (mathOpenDollarM && !mathOpenDollarM[1].includes('$$')) {
        let endIdx = -1;
        let closePrefix = '';
        for (let j = i + 1; j < lines.length; j++) {
          const cm = lines[j].match(/^(.*?)\$\$\s*$/);
          if (cm) {
            endIdx = j;
            closePrefix = cm[1];
            break;
          }
        }
        if (endIdx >= 0) {
          const bodyLines = [];
          if (mathOpenDollarM[1].trim()) bodyLines.push(mathOpenDollarM[1].trim());
          for (let j = i + 1; j < endIdx; j++) bodyLines.push(lines[j]);
          if (closePrefix.trim()) bodyLines.push(closePrefix.trimEnd());
          const content = bodyLines.join('\n').trim();
          if (content) {
            parts.push({ kind: 'math', content });
            i = endIdx + 1;
            continue;
          }
        } else if (allowUnclosedFence) {
          const bodyLines = [];
          if (mathOpenDollarM[1].trim()) bodyLines.push(mathOpenDollarM[1].trim());
          for (let j = i + 1; j < lines.length; j++) bodyLines.push(lines[j]);
          parts.push({ kind: 'math', content: bodyLines.join('\n').trim(), unclosed: true });
          i = lines.length;
          continue;
        }
      }
      // Display LaTeX math block: single-line \[...\] or multi-line \[ ... \]
      const mathSingleBrM = line.match(/^\s*\\\[(.+)\\\]\s*$/);
      if (mathSingleBrM && mathSingleBrM[1].trim() && !mathSingleBrM[1].includes('\\]')) {
        parts.push({ kind: 'math', content: mathSingleBrM[1].trim() });
        i++;
        continue;
      }
      const mathOpenBrM = line.match(/^\s*\\\[(.*)$/);
      if (mathOpenBrM && !mathOpenBrM[1].includes('\\]')) {
        let endIdx = -1;
        let closePrefix = '';
        for (let j = i + 1; j < lines.length; j++) {
          const cm = lines[j].match(/^(.*?)\\\]\s*$/);
          if (cm) {
            endIdx = j;
            closePrefix = cm[1];
            break;
          }
        }
        if (endIdx >= 0) {
          const bodyLines = [];
          if (mathOpenBrM[1].trim()) bodyLines.push(mathOpenBrM[1].trim());
          for (let j = i + 1; j < endIdx; j++) bodyLines.push(lines[j]);
          if (closePrefix.trim()) bodyLines.push(closePrefix.trimEnd());
          const content = bodyLines.join('\n').trim();
          if (content) {
            parts.push({ kind: 'math', content });
            i = endIdx + 1;
            continue;
          }
        } else if (allowUnclosedFence) {
          const bodyLines = [];
          if (mathOpenBrM[1].trim()) bodyLines.push(mathOpenBrM[1].trim());
          for (let j = i + 1; j < lines.length; j++) bodyLines.push(lines[j]);
          parts.push({ kind: 'math', content: bodyLines.join('\n').trim(), unclosed: true });
          i = lines.length;
          continue;
        }
      }
      // Markdown table detection
      if (line.includes('|') && i + 1 < lines.length && isTableSepLine(lines[i + 1])) {
        const headers = splitTableRow(line);
        const rows = [];
        i += 2;
        while (i < lines.length && lines[i].includes('|') && lines[i].trim() !== '') {
          rows.push(splitTableRow(lines[i]));
          i++;
        }
        parts.push({ kind: 'table', headers, rows });
        continue;
      }
      // Horizontal rule
      if (/^\s*(?:---+|\*\*\*+|___+)\s*$/.test(line)) {
        parts.push({ kind: 'hr' });
        i++;
        continue;
      }
      // Heading
      const hm = line.match(/^\s*(#{1,4})\s+(.+)$/);
      if (hm) {
        parts.push({ kind: 'heading', level: hm[1].length, text: hm[2].trim() });
        i++;
        continue;
      }
      // Blockquote or GitHub-style Alert (> [!NOTE], [!TIP], [!IMPORTANT], [!WARNING], [!CAUTION])
      if (/^\s*>\s?/.test(line)) {
        const qLines = [];
        while (i < lines.length && /^\s*>\s?/.test(lines[i])) {
          qLines.push(lines[i].replace(/^\s*>\s?/, ''));
          i++;
        }
        const alertM = qLines[0]?.match(/^\[!(NOTE|TIP|IMPORTANT|WARNING|CAUTION)\]\s*(.*)$/i);
        if (alertM) {
          const bodyLines = [];
          if (alertM[2] && alertM[2].trim()) bodyLines.push(alertM[2].trim());
          bodyLines.push(...qLines.slice(1));
          parts.push({
            kind: 'alert',
            alertType: alertM[1].toUpperCase(),
            lines: bodyLines.length ? bodyLines : [''],
          });
        } else {
          parts.push({ kind: 'quote', lines: qLines });
        }
        continue;
      }
      // Checklist / bullet / numbered list item
      const chkM = line.match(/^(\s*)[-*+]\s+\[([ xX✓])\]\s+(.*)$/);
      if (chkM) {
        parts.push({
          kind: 'list',
          indent: Math.min(8, Math.floor(chkM[1].length / 2) * 2),
          bullet: chkM[2] === ' ' ? '☐ ' : '☑ ',
          bulletColor: chkM[2] === ' ' ? 'muted' : 'green',
          text: chkM[3],
        });
        i++;
        continue;
      }
      const ulM = line.match(/^(\s*)[-*+]\s+(.*)$/);
      if (ulM) {
        parts.push({
          kind: 'list',
          indent: Math.min(8, Math.floor(ulM[1].length / 2) * 2),
          bullet: '• ',
          bulletColor: 'light',
          text: ulM[2],
        });
        i++;
        continue;
      }
      const olM = line.match(/^(\s*)(\d+\.)\s+(.*)$/);
      if (olM) {
        parts.push({
          kind: 'list',
          indent: Math.min(8, Math.floor(olM[1].length / 2) * 2),
          bullet: olM[2] + ' ',
          bulletColor: 'light',
          text: olM[3],
        });
        i++;
        continue;
      }
      // Blank line or plain paragraph line
      parts.push({ kind: 'line', text: line });
      i++;
    }
  };

  // Unified fence scanner supporting 3+ backticks (handles nested ```code``` inside ````carousel```` and ```mermaid```)
  const srcLines = text.split('\n');
  const textBuf = [];
  const flushTextBuf = () => {
    if (!textBuf.length) return;
    pushTextChunk(textBuf.join('\n'));
    textBuf.length = 0;
  };

  let idx = 0;
  while (idx < srcLines.length) {
    const openM = srcLines[idx].match(/^\s*(`{3,})([a-zA-Z0-9_+-]*)(?:[ \t]+([^\r\n`]*?))?\s*$/);
    if (!openM) {
      textBuf.push(srcLines[idx]);
      idx++;
      continue;
    }
    const tickLen = openM[1].length;
    const lang = (openM[2] || '').trim();
    const info = (openM[3] || '').trim();
    const closeRe = new RegExp(`^\\s*\`{${tickLen},}\\s*$`);
    let endIdx = -1;
    for (let j = idx + 1; j < srcLines.length; j++) {
      if (closeRe.test(srcLines[j])) {
        endIdx = j;
        break;
      }
    }
    const lowLang = lang.toLowerCase();
    if (endIdx < 0) {
      if (allowUnclosedFence && lowLang && lowLang !== 'carousel') {
        flushTextBuf();
        const body = srcLines.slice(idx + 1).join('\n');
        if (lowLang === 'mermaid') {
          parts.push({ kind: 'mermaid', content: body.replace(/\n$/, ''), unclosed: true });
        } else if (isMathCodeFence(lowLang, body)) {
          parts.push({ kind: 'math', content: body.replace(/\n$/, ''), unclosed: true });
        } else {
          parts.push({
            kind: 'code',
            lang,
            ...(info ? { info } : {}),
            content: body.replace(/\n$/, ''),
            unclosed: true,
          });
        }
        break;
      }
      // Unclosed fence — keep as plain text lines in finished messages
      textBuf.push(srcLines[idx]);
      idx++;
      continue;
    }
    flushTextBuf();
    const body = srcLines.slice(idx + 1, endIdx).join('\n');
    if (lowLang === 'carousel') {
      const rawSlides = body
        .split(/^\s*<!--\s*slide\s*-->\s*$/im)
        .map((s) => s.trim())
        .filter((s, si, arr) => s.length > 0 || arr.length === 1);
      const parsedSlides = rawSlides.map((slideRaw) => {
        const sbRaw = parseMessageBlocks(slideRaw);
        let s0 = 0;
        let s1 = sbRaw.length;
        while (s1 - s0 > 1 && sbRaw[s0].kind === 'line' && !sbRaw[s0].text.trim()) s0++;
        while (s1 - s0 > 1 && sbRaw[s1 - 1].kind === 'line' && !sbRaw[s1 - 1].text.trim()) s1--;
        return s0 === 0 && s1 === sbRaw.length ? sbRaw : sbRaw.slice(s0, s1);
      });
      parts.push({ kind: 'carousel', slides: parsedSlides.length ? parsedSlides : [[{ kind: 'line', text: '' }]] });
    } else if (lowLang === 'mermaid') {
      parts.push({ kind: 'mermaid', content: body.replace(/\n$/, '') });
    } else if (isMathCodeFence(lowLang, body)) {
      parts.push({ kind: 'math', content: body.replace(/\n$/, '') });
    } else {
      parts.push({
        kind: 'code',
        lang: lang || 'code',
        ...(info ? { info } : {}),
        content: body.replace(/\n$/, ''),
      });
    }
    idx = endIdx + 1;
  }
  flushTextBuf();
  if (!parts.length) parts.push({ kind: 'line', text: '' });
  if (!allowUnclosedFence) {
    if (PARSE_BLOCKS_CACHE.size >= PARSE_BLOCKS_CACHE_MAX) {
      const oldestKey = PARSE_BLOCKS_CACHE.keys().next().value;
      PARSE_BLOCKS_CACHE.delete(oldestKey);
    }
    PARSE_BLOCKS_CACHE.set(rawStr, parts);
  }
  return parts;
}

export function extractExplorerLinks(rawText, ws, pcMount = null) {
  if (!rawText || typeof rawText !== 'string') return [];
  const links = [];
  const seen = new Set();
  const add = (label, rawPath) => {
    const clean = String(rawPath || '').trim().replace(/[.,;:!?)'"`]+$/, '');
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    links.push({ label: label || clean, path: clean });
  };

  // 1. Explicit markdown explorer links: [label](explorer://path)
  const mdRe = /\[([^\]]+)\]\(explorer:\/\/([^)\s]+(?:\s+[^)\s]+)*)\)/gi;
  let m;
  while ((m = mdRe.exec(rawText)) !== null) {
    let target = m[2];
    try { target = decodeURIComponent(target); } catch {}
    add(m[1].trim(), target);
  }

  // 2. Bare explorer:// links
  const bareRe = /\bexplorer:\/\/([^\s`"'<>)\]]+)/gi;
  while ((m = bareRe.exec(rawText)) !== null) {
    let target = m[1];
    try { target = decodeURIComponent(target); } catch {}
    add(target, target);
  }

  // 3. When PC workspace is bound (or mounted), auto-detect matching Windows/local paths in Kurisu's reply
  const pcRoot = (ws?.mode === 'pc' ? ws.localPath : '') || pcMount?.localPath || '';
  const pcName = (ws?.mode === 'pc' ? ws.name : '') || pcMount?.name || '';
  if (pcRoot || pcName) {
    const rootLower = pcRoot.replace(/\//g, '\\').toLowerCase().replace(/\\+$/, '');
    const winRe = /([A-Za-z]:\\[^\n\r`"'<>|?*]+)/g;
    while ((m = winRe.exec(rawText)) !== null) {
      const candidate = m[1].trim().replace(/[.,;:!?)'"`]+$/, '');
      const candLower = candidate.replace(/\//g, '\\').toLowerCase();
      if (!rootLower || candLower === rootLower || candLower.startsWith(rootLower + '\\')) {
        const shortLbl = rootLower && candLower.startsWith(rootLower + '\\')
          ? (pcName ? pcName + '\\' : '') + candidate.slice(rootLower.length + 1)
          : candidate;
        add(shortLbl, candidate);
      }
    }
    if (pcName) {
      const escapedName = pcName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const relRe = new RegExp('`(' + escapedName + '[\\\\/][^`\\n\\r]+)`', 'gi');
      while ((m = relRe.exec(rawText)) !== null) {
        add(m[1], m[1]);
      }
    }
  }
  return links.slice(0, 6);
}

export function alertStyleFor(alertType) {
  const t = String(alertType || 'NOTE').toUpperCase();
  if (t === 'TIP') return { label: '✦ совет', color: PALETTE.green };
  if (t === 'IMPORTANT') return { label: '◈ важно', color: PALETTE.light };
  if (t === 'WARNING') return { label: '▲ внимание', color: PALETTE.amber };
  if (t === 'CAUTION') return { label: '✕ осторожно', color: PALETTE.negative };
  return { label: 'ℹ заметка', color: PALETTE.light };
}

export function highlightRunsForSearch(runs, searchHighlight, rowY) {
  if (!searchHighlight?.needleLower || !Array.isArray(runs) || !runs.length) return runs;
  const needle = searchHighlight.needleLower;
  const nLen = needle.length;
  const out = [];
  for (const run of runs) {
    const txt = String(run?.text || '');
    if (!txt) continue;
    const low = txt.toLowerCase();
    let pos = 0;
    let idx = low.indexOf(needle, pos);
    if (idx < 0) {
      out.push(run);
      continue;
    }
    while (idx >= 0) {
      if (idx > pos) out.push({ ...run, text: txt.slice(pos, idx) });
      const matchNum = searchHighlight.counter.n++;
      searchHighlight.matchRows.push(rowY);
      const isFocused = matchNum === searchHighlight.activeIndex;
      out.push({
        ...run,
        text: txt.slice(idx, idx + nLen),
        color: PALETTE.background,
        bg: isFocused ? PALETTE.light : PALETTE.amber,
        bold: isFocused || Boolean(run.bold),
      });
      pos = idx + nLen;
      idx = low.indexOf(needle, pos);
    }
    if (pos < txt.length) out.push({ ...run, text: txt.slice(pos) });
  }
  return out;
}

export function renderMarkdownBlocksToItems(
  blocks,
  {
    idPrefix,
    startY = 0,
    bodyX = 3,
    bodyW = 60,
    railColor = null,
    baseTextColor = PALETTE.foreground,
    onCollectLink = null,
    onOpenLink = null,
    copiedCodeKey = null,
    onCopyCode = null,
    searchHighlight = null,
    isStreaming = false,
    messageFiles = null,
    onRedraw = null,
    onPreviewImage = null,
  } = {}
) {
  const triggerRedraw = onRedraw || mdUiHandlers.onRedraw;
  const triggerPreview = onPreviewImage || mdUiHandlers.onPreviewImage;
  const items = [];
  let y = startY;
  let linkHitSeq = 0;
  const pushRail = (id) => {
    if (railColor) items.push({ id, type: 'text', x: 1, y, width: 2, text: '│ ', color: railColor });
  };
  const resolveImageSrc = (rawSrc) => {
    const s = String(rawSrc || '').trim();
    if (!s) return '';
    if (/^(?:https?:\/\/|\/app\/api\/media\/|data:image\/)/i.test(s)) return s;
    const clean = s.replace(/^file:\/\//i, '').replace(/#.*$/, '');
    const base = clean.split('/').pop()?.toLowerCase() || '';
    if (base && Array.isArray(messageFiles)) {
      const hit = messageFiles.find((f) => f && f.url && f.name && f.name.toLowerCase() === base);
      if (hit?.url) return hit.url;
    }
    return '';
  };
  const collectLink = (lnk) => {
    if (onCollectLink) onCollectLink(lnk);
  };
  const activateLink = (url, label) => {
    if (onOpenLink) {
      onOpenLink(url, label);
    } else if (/^https?:\/\//i.test(url)) {
      openWebLink(url);
    } else if (parseExternalAppUrl(url)) {
      openExternalAppLink(url);
    }
  };
  const emitInlineLinkHits = (rowY, startX, runs, maxW) => {
    let col = startX;
    const limitX = startX + maxW;
    for (const run of runs || []) {
      if (!run || !run.text) continue;
      const rw = textWidth(String(run.text));
      if (run.href && rw > 0 && col < limitX) {
        const hitW = Math.min(rw, limitX - col);
        const targetUrl = run.href;
        const targetLabel = run.linkLabel || run.text;
        const isExternal = Boolean(run.externalWebLink);
        items.push({
          id: `${idPrefix}-${isExternal ? 'iext' : 'ilnk'}-${linkHitSeq++}`,
          type: 'button',
          ...(run.buttonGroup
            ? { buttonGroup: run.buttonGroup, color: run.color, bg: run.bg, ...(run.bold ? { bold: true } : {}) }
            : { hitOnly: true }),
          x: col,
          y: rowY,
          width: Math.max(1, hitW),
          fullHitWidth: true,
          text: String(run.text),
          label: isExternal
            ? `открыть в системном браузере · ${targetLabel}`
            : `открыть ссылку ${targetLabel}`,
          onActivate: () => (isExternal ? openWebLinkExternal(targetUrl) : activateLink(targetUrl, targetLabel)),
        });
      }
      col += rw;
      if (col >= limitX) break;
    }
  };

  for (let bIdx = 0; bIdx < blocks.length; bIdx++) {
    const b = blocks[bIdx];
    if (b.kind === 'code') {
      const renderStandardCodeBlock = (destItems, startRowY) => {
        let curY = startRowY;
        const codeW = Math.max(16, bodyW - 1);
        const codeLines = [];
        for (const rawLine of b.content.split('\n')) codeLines.push(...wrapWords(rawLine, codeW - 2));
        const copyKey = `${idPrefix}-${bIdx}`;
        const copyTxt = copiedCodeKey === copyKey ? '[скопировано]' : '[копировать]';
        const copyW = textWidth(copyTxt);
        const label = b.info ? `${b.lang} · ${b.info}` : b.lang;
        const codeHead = fitText(`╭─ ${label} `, Math.max(4, codeW - copyW - 1), true);
        const codeTopW = Math.min(codeW, Math.max(SHORT_BUBBLE_FRAME_W, textWidth(codeHead) + SHORT_BUBBLE_BTN_GAP + copyW));
        const codeRule = Math.max(1, codeTopW - textWidth(codeHead) - copyW);
        const codeHeadW = Math.max(1, codeTopW - copyW);
        const codeTailW = Math.min(SHORT_BUBBLE_BTN_TAIL, Math.max(0, codeW - (codeHeadW + copyW)));
        const codeBotW = Math.max(2, Math.min(codeW, SHORT_BUBBLE_FRAME_W));

        if (railColor) destItems.push({ id: `${idPrefix}-cr-${bIdx}-top`, type: 'text', x: 1, y: curY, width: 2, text: '│ ', color: railColor });
        destItems.push(
          { id: `${idPrefix}-ch-${bIdx}`, type: 'text', x: bodyX, y: curY, width: codeHeadW, text: codeHead + '─'.repeat(codeRule), color: PALETTE.dim },
          {
            id: `${idPrefix}-cp-${bIdx}`,
            type: 'button',
            x: bodyX + codeHeadW,
            y: curY,
            text: copyTxt,
            color: PALETTE.dim,
            onActivate: () => {
              if (onCopyCode) onCopyCode(copyKey, b.content);
              else navigator.clipboard?.writeText(b.content).catch(() => {});
            },
          }
        );
        if (codeTailW > 0) {
          destItems.push({
            id: `${idPrefix}-ct-${bIdx}`,
            type: 'text',
            frameChrome: true,
            x: bodyX + codeHeadW + copyW,
            y: curY,
            width: codeTailW,
            text: '─'.repeat(codeTailW),
            color: PALETTE.dim,
          });
        }
        curY++;

        codeLines.forEach((cl, li) => {
          if (railColor) destItems.push({ id: `${idPrefix}-cl-${bIdx}-${li}`, type: 'text', x: 1, y: curY, width: 2, text: '│ ', color: railColor });
          const codeRuns = [
            { text: '│ ', decoration: true, color: PALETTE.dim },
            ...highlightRunsForSearch([{ text: cl, color: PALETTE.codeInk }], searchHighlight, curY),
          ];
          destItems.push({ id: `${idPrefix}-cc-${bIdx}-${li}`, type: 'rich', x: bodyX, y: curY, width: codeW, runs: codeRuns });
          curY++;
        });

        if (railColor) destItems.push({ id: `${idPrefix}-cb-r-${bIdx}`, type: 'text', x: 1, y: curY, width: 2, text: '│ ', color: railColor });
        destItems.push({ id: `${idPrefix}-cb-${bIdx}`, type: 'text', x: bodyX, y: curY, width: codeBotW, text: '╰' + '─'.repeat(Math.max(1, codeBotW - 1)), color: PALETTE.dim });
        curY++;
        return curY;
      };

      const customRenderer = getMarkdownBlockRenderer(b.lang);
      if (customRenderer) {
        let customRes = null;
        try {
          customRes = customRenderer.render({
            block: b,
            blockIndex: bIdx,
            lang: b.lang,
            info: b.info || '',
            content: b.content,
            unclosed: Boolean(b.unclosed),
            idPrefix,
            y,
            bodyX,
            bodyW,
            railColor,
            baseTextColor,
            isStreaming: Boolean(isStreaming),
            copiedCodeKey,
            onCopyCode,
            searchHighlight,
            messageFiles,
            onRedraw: triggerRedraw,
            onPreviewImage: triggerPreview,
            pushRail: (id, rowY = y) => {
              if (railColor) items.push({ id, type: 'text', x: 1, y: rowY, width: 2, text: '│ ', color: railColor });
            },
            renderCodeBlock: (startRowY = y) => {
              const outItems = [];
              const endY = renderStandardCodeBlock(outItems, startRowY);
              return { items: outItems, endY };
            },
          });
        } catch (err) {
          console.error(`[amadeus markdown:${customRenderer.id}] render error:`, err);
        }
        if (customRes && Array.isArray(customRes.items) && Number.isFinite(customRes.endY)) {
          items.push(...customRes.items);
          y = Math.max(y, customRes.endY);
          continue;
        }
      }
      y = renderStandardCodeBlock(items, y);
    } else if (b.kind === 'mermaid') {
      const boxW = Math.max(20, bodyW - 1);
      const mmdKey = `${idPrefix}-mmd-${bIdx}`;
      const showCode = isMermaidCodeShown(mmdKey);
      const mmdRes = !isStreaming ? getOrRenderMermaid(b.content, triggerRedraw) : { status: 'streaming' };
      const copyTxt = copiedCodeKey === mmdKey ? '[скопировано]' : '[копировать]';
      const toggleTxt = showCode ? '[диаграмма]' : '[код]';
      const zoomTxt = mmdRes.status === 'ready' ? '[увеличить]' : '';
      const btns = [toggleTxt, ...(zoomTxt ? [zoomTxt] : []), copyTxt];
      const btnsTotalW = btns.reduce((acc, s, i) => acc + textWidth(s) + (i > 0 ? 1 : 0), 0);
      const headLbl = fitText('╭─ mermaid ', Math.max(4, boxW - btnsTotalW - 1), true);
      const topW = Math.min(boxW, Math.max(SHORT_BUBBLE_FRAME_W, textWidth(headLbl) + SHORT_BUBBLE_BTN_GAP + btnsTotalW));
      const ruleW = Math.max(1, topW - textWidth(headLbl) - btnsTotalW);
      const headAreaW = Math.max(1, topW - btnsTotalW);
      const tailW = Math.min(SHORT_BUBBLE_BTN_TAIL, Math.max(0, boxW - (headAreaW + btnsTotalW)));
      const botW = Math.max(2, Math.min(boxW, SHORT_BUBBLE_FRAME_W));

      pushRail(`${idPrefix}-mr-${bIdx}-top`);
      items.push({
        id: `${idPrefix}-mh-${bIdx}`,
        type: 'text',
        x: bodyX,
        y,
        width: headAreaW,
        text: headLbl + '─'.repeat(ruleW),
        color: PALETTE.dim,
      });
      let bx = bodyX + headAreaW;
      items.push({
        id: `${idPrefix}-mtog-${bIdx}`,
        type: 'button',
        x: bx,
        y,
        text: toggleTxt,
        color: PALETTE.dim,
        onActivate: () => {
          toggleMermaidCodeShown(mmdKey);
          triggerRedraw?.();
        },
      });
      bx += textWidth(toggleTxt) + 1;
      if (zoomTxt) {
        items.push({
          id: `${idPrefix}-mzm-${bIdx}`,
          type: 'button',
          x: bx,
          y,
          text: zoomTxt,
          color: PALETTE.dim,
          onActivate: () => {
            triggerPreview?.({
              name: 'diagram.svg',
              kind: 'image',
              url: mmdRes.dataUrl,
              downloadUrl: mmdRes.dataUrl,
            });
          },
        });
        bx += textWidth(zoomTxt) + 1;
      }
      items.push({
        id: `${idPrefix}-mcp-${bIdx}`,
        type: 'button',
        x: bx,
        y,
        text: copyTxt,
        color: PALETTE.dim,
        onActivate: () => {
          if (onCopyCode) onCopyCode(mmdKey, b.content);
          else navigator.clipboard?.writeText(b.content).catch(() => {});
        },
      });
      if (tailW > 0) {
        items.push({
          id: `${idPrefix}-mt-${bIdx}`,
          type: 'text',
          frameChrome: true,
          x: bodyX + headAreaW + btnsTotalW,
          y,
          width: tailW,
          text: '─'.repeat(tailW),
          color: PALETTE.dim,
        });
      }
      y++;

      if (!showCode && mmdRes.status === 'ready' && mmdRes.dataUrl) {
        const imgW = Math.max(14, boxW - 3);
        const aspect = (mmdRes.height || 360) / Math.max(1, mmdRes.width || 640);
        // Approximate cell aspect (cellWidth ~ 0.55 * cellHeight)
        const imgH = Math.max(7, Math.min(20, Math.round(aspect * imgW * 0.56) + 1));
        for (let ri = 0; ri < imgH; ri++) {
          pushRail(`${idPrefix}-mir-${bIdx}-${ri}`);
          items.push({
            id: `${idPrefix}-mil-${bIdx}-${ri}`,
            type: 'text',
            x: bodyX,
            y: y + ri,
            width: 2,
            text: '│ ',
            color: PALETTE.dim,
          });
        }
        items.push({
          id: `${idPrefix}-mimg-${bIdx}`,
          type: 'image',
          x: bodyX + 2,
          y,
          width: imgW,
          height: imgH,
          src: mmdRes.dataUrl,
          fit: 'contain',
          label: 'mermaid диаграмма',
          onActivate: () => {
            triggerPreview?.({
              name: 'diagram.svg',
              kind: 'image',
              url: mmdRes.dataUrl,
              downloadUrl: mmdRes.dataUrl,
            });
          },
        });
        y += imgH;
      } else {
        if (!showCode && (mmdRes.status === 'loading' || mmdRes.status === 'streaming')) {
          pushRail(`${idPrefix}-mld-r-${bIdx}`);
          items.push({
            id: `${idPrefix}-mld-${bIdx}`,
            type: 'rich',
            x: bodyX,
            y,
            width: boxW,
            runs: [
              { text: '│ ', decoration: true, color: PALETTE.dim },
              {
                text: mmdRes.status === 'streaming' ? '◐ ожидание завершения диаграммы…' : '◐ рендер диаграммы mermaid…',
                color: PALETTE.amber,
              },
            ],
          });
          y++;
        } else {
          if (!showCode && mmdRes.status === 'error') {
            pushRail(`${idPrefix}-merr-r-${bIdx}`);
            items.push({
              id: `${idPrefix}-merr-${bIdx}`,
              type: 'rich',
              x: bodyX,
              y,
              width: boxW,
              runs: [
                { text: '│ ', decoration: true, color: PALETTE.dim },
                { text: fitText(`✕ mermaid: ${mmdRes.error || 'ошибка синтаксиса'}`, Math.max(8, boxW - 2), true), color: PALETTE.negative },
              ],
            });
            y++;
          }
          const codeLines = [];
          for (const rawLine of b.content.split('\n')) codeLines.push(...wrapWords(rawLine, Math.max(8, boxW - 2)));
          codeLines.forEach((cl, li) => {
            pushRail(`${idPrefix}-mcl-${bIdx}-${li}`);
            items.push({
              id: `${idPrefix}-mcc-${bIdx}-${li}`,
              type: 'rich',
              x: bodyX,
              y,
              width: boxW,
              runs: [
                { text: '│ ', decoration: true, color: PALETTE.dim },
                ...highlightRunsForSearch([{ text: cl, color: PALETTE.codeInk }], searchHighlight, y),
              ],
            });
            y++;
          });
        }
      }

      pushRail(`${idPrefix}-mb-r-${bIdx}`);
      items.push({
        id: `${idPrefix}-mb-${bIdx}`,
        type: 'text',
        x: bodyX,
        y,
        width: botW,
        text: '╰' + '─'.repeat(Math.max(1, botW - 1)),
        color: PALETTE.dim,
      });
      y++;
    } else if (b.kind === 'math') {
      const boxW = Math.max(20, bodyW - 1);
      const mathKey = `${idPrefix}-math-${bIdx}`;
      const showCode = isMathCodeShown(mathKey);
      const mathRes = !b.unclosed ? getOrRenderMath(b.content, triggerRedraw) : { status: 'streaming' };
      const copyTxt = copiedCodeKey === mathKey ? '[скопировано]' : '[копировать]';
      const toggleTxt = showCode ? '[формула]' : '[код]';
      const zoomTxt = mathRes.status === 'ready' ? '[увеличить]' : '';
      const btns = [toggleTxt, ...(zoomTxt ? [zoomTxt] : []), copyTxt];
      const btnsTotalW = btns.reduce((acc, s, i) => acc + textWidth(s) + (i > 0 ? 1 : 0), 0);
      const headLbl = fitText('╭─ latex ', Math.max(4, boxW - btnsTotalW - 1), true);
      const topW = Math.min(boxW, Math.max(SHORT_BUBBLE_FRAME_W, textWidth(headLbl) + SHORT_BUBBLE_BTN_GAP + btnsTotalW));
      const ruleW = Math.max(1, topW - textWidth(headLbl) - btnsTotalW);
      const headAreaW = Math.max(1, topW - btnsTotalW);
      const tailW = Math.min(SHORT_BUBBLE_BTN_TAIL, Math.max(0, boxW - (headAreaW + btnsTotalW)));
      const botW = Math.max(2, Math.min(boxW, SHORT_BUBBLE_FRAME_W));

      pushRail(`${idPrefix}-txr-${bIdx}-top`);
      items.push({
        id: `${idPrefix}-txh-${bIdx}`,
        type: 'text',
        frameChrome: true,
        x: bodyX,
        y,
        width: headAreaW,
        text: headLbl + '─'.repeat(ruleW),
        color: PALETTE.dim,
      });
      let bx = bodyX + headAreaW;
      items.push({
        id: `${idPrefix}-txtog-${bIdx}`,
        type: 'button',
        frameChrome: true,
        x: bx,
        y,
        text: toggleTxt,
        color: PALETTE.dim,
        onActivate: () => {
          toggleMathCodeShown(mathKey);
          triggerRedraw?.();
        },
      });
      bx += textWidth(toggleTxt) + 1;
      if (zoomTxt) {
        items.push({
          id: `${idPrefix}-txzm-${bIdx}`,
          type: 'button',
          frameChrome: true,
          x: bx,
          y,
          text: zoomTxt,
          color: PALETTE.dim,
          onActivate: () => {
            triggerPreview?.({
              name: 'formula.svg',
              kind: 'image',
              url: mathRes.dataUrl,
              downloadUrl: mathRes.dataUrl,
            });
          },
        });
        bx += textWidth(zoomTxt) + 1;
      }
      items.push({
        id: `${idPrefix}-txcp-${bIdx}`,
        type: 'button',
        frameChrome: true,
        x: bx,
        y,
        text: copyTxt,
        color: PALETTE.dim,
        onActivate: () => {
          if (onCopyCode) onCopyCode(mathKey, b.content);
          else navigator.clipboard?.writeText(b.content).catch(() => {});
        },
      });
      if (tailW > 0) {
        items.push({
          id: `${idPrefix}-txt-${bIdx}`,
          type: 'text',
          frameChrome: true,
          x: bodyX + headAreaW + btnsTotalW,
          y,
          width: tailW,
          text: '─'.repeat(tailW),
          color: PALETTE.dim,
        });
      }
      y++;

      if (!showCode && mathRes.status === 'ready' && mathRes.dataUrl) {
        const maxImgW = Math.max(10, boxW - 3);
        const { imgW, imgH } = computeMathImageCells(mathRes.width, mathRes.height, maxImgW);
        for (let ri = 0; ri < imgH; ri++) {
          if (railColor) {
            items.push({ id: `${idPrefix}-txir-${bIdx}-${ri}`, type: 'text', x: 1, y: y + ri, width: 2, text: '│ ', color: railColor });
          }
          items.push({
            id: `${idPrefix}-txil-${bIdx}-${ri}`,
            type: 'text',
            innerRail: true,
            x: bodyX,
            y: y + ri,
            width: 2,
            text: '│ ',
            color: PALETTE.dim,
          });
        }
        items.push({
          id: `${idPrefix}-tximg-${bIdx}`,
          type: 'image',
          x: bodyX + 2,
          y,
          width: imgW,
          height: imgH,
          src: mathRes.dataUrl,
          fit: 'contain',
          label: 'latex формула',
          onActivate: () => {
            triggerPreview?.({
              name: 'formula.svg',
              kind: 'image',
              url: mathRes.dataUrl,
              downloadUrl: mathRes.dataUrl,
            });
          },
        });
        y += imgH;
      } else {
        if (!showCode && (mathRes.status === 'loading' || mathRes.status === 'streaming')) {
          pushRail(`${idPrefix}-txld-r-${bIdx}`);
          items.push({
            id: `${idPrefix}-txld-${bIdx}`,
            type: 'rich',
            x: bodyX,
            y,
            width: boxW,
            runs: [
              { text: '│ ', decoration: true, color: PALETTE.dim },
              {
                text: mathRes.status === 'streaming' ? '◐ ожидание завершения формулы…' : '◐ рендер формулы…',
                color: PALETTE.amber,
              },
            ],
          });
          y++;
        } else {
          if (!showCode && mathRes.status === 'error') {
            pushRail(`${idPrefix}-txerr-r-${bIdx}`);
            items.push({
              id: `${idPrefix}-txerr-${bIdx}`,
              type: 'rich',
              x: bodyX,
              y,
              width: boxW,
              runs: [
                { text: '│ ', decoration: true, color: PALETTE.dim },
                { text: fitText(`✕ latex: ${mathRes.error || 'ошибка синтаксиса'}`, Math.max(8, boxW - 2), true), color: PALETTE.negative },
              ],
            });
            y++;
          }
          const codeLines = [];
          for (const rawLine of b.content.split('\n')) codeLines.push(...wrapWords(rawLine, Math.max(8, boxW - 2)));
          codeLines.forEach((cl, li) => {
            pushRail(`${idPrefix}-txcl-${bIdx}-${li}`);
            items.push({
              id: `${idPrefix}-txcc-${bIdx}-${li}`,
              type: 'rich',
              x: bodyX,
              y,
              width: boxW,
              runs: [
                { text: '│ ', decoration: true, color: PALETTE.dim },
                ...highlightRunsForSearch([{ text: cl, color: PALETTE.codeInk }], searchHighlight, y),
              ],
            });
            y++;
          });
        }
      }

      pushRail(`${idPrefix}-txb-r-${bIdx}`);
      items.push({
        id: `${idPrefix}-txb-${bIdx}`,
        type: 'text',
        frameChrome: true,
        x: bodyX,
        y,
        width: botW,
        text: '╰' + '─'.repeat(Math.max(1, botW - 1)),
        color: PALETTE.dim,
      });
      y++;
    } else if (b.kind === 'carousel') {
      const boxW = Math.max(22, bodyW - 1);
      const slides = Array.isArray(b.slides) && b.slides.length ? b.slides : [[{ kind: 'line', text: '' }]];
      const total = slides.length;
      const carKey = `${idPrefix}-car-${bIdx}`;
      const rawCur = Number(carouselSlideIndex.get(carKey) || 0);
      const curIdx = Math.max(0, Math.min(total - 1, rawCur));
      const prevTxt = '[‹]';
      const nextTxt = '[›]';
      const navW = total > 1 ? textWidth(prevTxt) + 1 + textWidth(nextTxt) : 0;
      const dotsStr = total > 1 && total <= 10 ? ' ' + slides.map((_, si) => (si === curIdx ? '●' : '○')).join('') + ' ' : ' ';
      const titleBase = `╭─ карусель · ${curIdx + 1}/${total}${dotsStr}`;
      const headText = fitText(titleBase, Math.max(8, boxW - navW - 1), true);
      const topW = Math.min(boxW, Math.max(SHORT_BUBBLE_FRAME_W, textWidth(headText) + (navW ? SHORT_BUBBLE_BTN_GAP : 1) + navW));
      const ruleW = Math.max(1, topW - textWidth(headText) - navW);
      const headAreaW = Math.max(1, topW - navW);
      const tailW = total > 1 ? Math.min(SHORT_BUBBLE_BTN_TAIL, Math.max(0, boxW - (headAreaW + navW))) : 0;
      const botW = Math.max(2, Math.min(boxW, SHORT_BUBBLE_FRAME_W));

      pushRail(`${idPrefix}-carr-${bIdx}-top`);
      items.push({
        id: `${idPrefix}-carh-${bIdx}`,
        type: 'text',
        x: bodyX,
        y,
        width: headAreaW,
        text: headText + '─'.repeat(ruleW),
        color: PALETTE.dim,
      });
      if (total > 1) {
        const navX = bodyX + headAreaW;
        items.push(
          {
            id: `${idPrefix}-carprev-${bIdx}`,
            type: 'button',
            x: navX,
            y,
            text: prevTxt,
            color: PALETTE.dim,
            label: 'предыдущий слайд',
            onActivate: () => {
              carouselSlideIndex.set(carKey, (curIdx - 1 + total) % total);
              triggerRedraw?.();
            },
          },
          {
            id: `${idPrefix}-carnext-${bIdx}`,
            type: 'button',
            x: navX + textWidth(prevTxt) + 1,
            y,
            text: nextTxt,
            color: PALETTE.dim,
            label: 'следующий слайд',
            onActivate: () => {
              carouselSlideIndex.set(carKey, (curIdx + 1) % total);
              triggerRedraw?.();
            },
          }
        );
        if (tailW > 0) {
          items.push({
            id: `${idPrefix}-cart-${bIdx}`,
            type: 'text',
            frameChrome: true,
            x: navX + navW,
            y,
            width: tailW,
            text: '─'.repeat(tailW),
            color: PALETTE.dim,
          });
        }
      }
      y++;

      const slideStartY = y;
      const innerBodyX = bodyX + 2;
      const innerBodyW = Math.max(12, boxW - 3);
      const slideRendered = renderMarkdownBlocksToItems(slides[curIdx], {
        idPrefix: `${idPrefix}-car${bIdx}s${curIdx}`,
        startY: y,
        bodyX: innerBodyX,
        bodyW: innerBodyW,
        railColor: null,
        baseTextColor,
        onCollectLink,
        onOpenLink,
        copiedCodeKey,
        onCopyCode,
        searchHighlight,
        isStreaming,
        messageFiles,
        onRedraw: triggerRedraw,
        onPreviewImage: triggerPreview,
      });
      const slideEndY = Math.max(slideStartY + 1, slideRendered.endY);
      for (let ry = slideStartY; ry < slideEndY; ry++) {
        if (railColor) {
          items.push({ id: `${idPrefix}-carrr-${bIdx}-${ry}`, type: 'text', x: 1, y: ry, width: 2, text: '│ ', color: railColor });
        }
        items.push({
          id: `${idPrefix}-carbg-${bIdx}-${ry}`,
          type: 'text',
          x: bodyX,
          y: ry,
          width: 2,
          text: '│ ',
          color: PALETTE.dim,
        });
      }
      items.push(...slideRendered.items);
      y = slideEndY;

      pushRail(`${idPrefix}-carb-r-${bIdx}`);
      items.push({
        id: `${idPrefix}-carb-${bIdx}`,
        type: 'text',
        x: bodyX,
        y,
        width: botW,
        text: '╰' + '─'.repeat(Math.max(1, botW - 1)),
        color: PALETTE.dim,
      });
      y++;
    } else if (b.kind === 'image') {
      const resolvedUrl = resolveImageSrc(b.src);
      if (resolvedUrl) {
        const imgW = Math.max(16, Math.min(bodyW - 2, 44));
        const imgH = 10;
        for (let ri = 0; ri < imgH; ri++) {
          if (railColor) items.push({ id: `${idPrefix}-imgr-${bIdx}-${ri}`, type: 'text', x: 1, y: y + ri, width: 2, text: '│ ', color: railColor });
        }
        items.push({
          id: `${idPrefix}-img-${bIdx}`,
          type: 'image',
          x: bodyX,
          y,
          width: imgW,
          height: imgH,
          src: resolvedUrl,
          fit: 'contain',
          label: b.alt || 'изображение',
          onActivate: () => {
            triggerPreview?.({
              name: b.alt || 'image.png',
              kind: 'image',
              url: resolvedUrl,
              downloadUrl: resolvedUrl,
            });
          },
        });
        y += imgH;
        if (b.alt) {
          pushRail(`${idPrefix}-imgc-r-${bIdx}`);
          items.push({
            id: `${idPrefix}-imgc-${bIdx}`,
            type: 'text',
            x: bodyX,
            y,
            width: bodyW,
            text: fitText(b.alt, bodyW, true),
            color: PALETTE.dim,
          });
          y++;
        }
      } else {
        pushRail(`${idPrefix}-imgf-r-${bIdx}`);
        items.push({
          id: `${idPrefix}-imgf-${bIdx}`,
          type: 'text',
          x: bodyX,
          y,
          width: bodyW,
          text: fitText(`⊞ ${b.alt || b.src || 'изображение'}`, bodyW, true),
          color: PALETTE.muted,
        });
        y++;
      }
    } else if (b.kind === 'hr') {
      pushRail(`${idPrefix}-hr-r-${bIdx}`);
      items.push({ id: `${idPrefix}-hr-${bIdx}`, type: 'text', x: bodyX, y, width: bodyW, text: '─'.repeat(Math.max(4, Math.min(bodyW, 44))), color: PALETTE.dim });
      y++;
    } else if (b.kind === 'heading') {
      const tmpLinks = [];
      const runs = parseInlineMarkdown(b.text, { color: PALETTE.light, bold: true }, tmpLinks);
      tmpLinks.forEach(collectLink);
      const wrapped = wrapRichRuns(runs, bodyW);
      wrapped.forEach((rLine, li) => {
        const finalRuns = highlightRunsForSearch(rLine, searchHighlight, y);
        pushRail(`${idPrefix}-h-r-${bIdx}-${li}`);
        items.push({ id: `${idPrefix}-hd-${bIdx}-${li}`, type: 'rich', x: bodyX, y, width: bodyW, runs: finalRuns });
        emitInlineLinkHits(y, bodyX, finalRuns, bodyW);
        y++;
      });
    } else if (b.kind === 'alert') {
      const st = alertStyleFor(b.alertType);
      const alertW = Math.min(bodyW, Math.max(10, bodyW - 1));
      const aW = Math.max(8, alertW - 2);
      const labelText = fitText(st.label, Math.max(1, alertW - 5), true);
      const headW = 3 + textWidth(labelText);
      const alertTopW = Math.min(alertW, Math.max(SHORT_BUBBLE_FRAME_W, headW + 2));
      const ruleW = Math.max(0, alertTopW - headW);
      const alertBotW = Math.max(2, Math.min(alertW, SHORT_BUBBLE_FRAME_W));
      pushRail(`${idPrefix}-al-rh-${bIdx}`);
      items.push({
        id: `${idPrefix}-al-h-${bIdx}`,
        type: 'rich',
        x: bodyX,
        y,
        width: headW,
        runs: [
          { text: '╭─ ', decoration: true, color: st.color },
          { text: labelText, color: st.color, bold: true },
        ],
      });
      if (ruleW > 0) {
        items.push({
          id: `${idPrefix}-al-hr-${bIdx}`,
          type: 'rich',
          x: bodyX + headW,
          y,
          width: ruleW,
          runs: [{ text: ruleW > 1 ? ' ' + '─'.repeat(ruleW - 1) : '─', decoration: true, color: st.color }],
        });
      }
      y++;
      b.lines.forEach((al, ai) => {
        const tmpLinks = [];
        const runs = parseInlineMarkdown(al, { color: baseTextColor }, tmpLinks);
        tmpLinks.forEach(collectLink);
        const wrapped = wrapRichRuns(runs, aW);
        wrapped.forEach((rLine, li) => {
          const finalRuns = [{ text: '│ ', decoration: true, color: st.color }, ...highlightRunsForSearch(rLine, searchHighlight, y)];
          pushRail(`${idPrefix}-al-r-${bIdx}-${ai}-${li}`);
          items.push({
            id: `${idPrefix}-al-${bIdx}-${ai}-${li}`,
            type: 'rich',
            x: bodyX,
            y,
            width: bodyW,
            runs: finalRuns,
          });
          emitInlineLinkHits(y, bodyX, finalRuns, bodyW);
          y++;
        });
      });
      pushRail(`${idPrefix}-al-rb-${bIdx}`);
      items.push({
        id: `${idPrefix}-al-b-${bIdx}`,
        type: 'rich',
        x: bodyX,
        y,
        width: alertBotW,
        runs: [{ text: '╰' + '─'.repeat(Math.max(1, alertBotW - 1)), decoration: true, color: st.color }],
      });
      y++;
    } else if (b.kind === 'quote') {
      const qW = Math.max(8, bodyW - 2);
      b.lines.forEach((ql, qi) => {
        const tmpLinks = [];
        const runs = parseInlineMarkdown(ql, { color: PALETTE.muted, italic: true }, tmpLinks);
        tmpLinks.forEach(collectLink);
        const wrapped = wrapRichRuns(runs, qW);
        wrapped.forEach((rLine, li) => {
          const finalRuns = [{ text: '│ ', decoration: true, color: PALETTE.dim }, ...highlightRunsForSearch(rLine, searchHighlight, y)];
          pushRail(`${idPrefix}-q-r-${bIdx}-${qi}-${li}`);
          items.push({
            id: `${idPrefix}-q-${bIdx}-${qi}-${li}`,
            type: 'rich',
            x: bodyX,
            y,
            width: bodyW,
            runs: finalRuns,
          });
          emitInlineLinkHits(y, bodyX, finalRuns, bodyW);
          y++;
        });
      });
    } else if (b.kind === 'list') {
      const pad = ' '.repeat(b.indent || 0);
      const bCol = b.bulletColor === 'green' ? PALETTE.green : b.bulletColor === 'muted' ? PALETTE.muted : PALETTE.light;
      const prefixW = (b.indent || 0) + textWidth(b.bullet);
      const itemW = Math.max(8, bodyW - prefixW);
      const tmpLinks = [];
      const runs = parseInlineMarkdown(b.text, { color: baseTextColor }, tmpLinks);
      tmpLinks.forEach(collectLink);
      const wrapped = wrapRichRuns(runs, itemW);
      wrapped.forEach((rLine, li) => {
        const leadRuns =
          li === 0
            ? [
                ...(pad ? [{ text: pad, color: baseTextColor }] : []),
                { text: b.bullet, color: bCol, bold: b.bulletColor === 'light' },
              ]
            : [{ text: ' '.repeat(prefixW), color: baseTextColor }];
        const finalRuns = [...leadRuns, ...highlightRunsForSearch(rLine, searchHighlight, y)];
        pushRail(`${idPrefix}-l-r-${bIdx}-${li}`);
        items.push({ id: `${idPrefix}-l-${bIdx}-${li}`, type: 'rich', x: bodyX, y, width: bodyW, runs: finalRuns });
        emitInlineLinkHits(y, bodyX, finalRuns, bodyW);
        y++;
      });
    } else if (b.kind === 'table') {
      const colCount = Math.max(b.headers.length, ...b.rows.map((r) => r.length), 1);
      const rawHeaders = Array.from({ length: colCount }, (_, ci) => String(b.headers[ci] || ''));
      const rawRows = b.rows.map((r) => Array.from({ length: colCount }, (_, ci) => String(r[ci] || '')));
      const tableBg = undefined;
      const tableBorderColor = PALETTE.dim;
      const hdrStyle = { color: PALETTE.light, bold: true, bg: tableBg };
      const cellStyle = { color: baseTextColor, bg: tableBg };
      const runsWidth = (runs) => runs.reduce((acc, r) => acc + textWidth(r?.text || ''), 0);
      const parseTableCells = (cells, baseStyle) =>
        cells.map((rawCell) => {
          const tmpLinks = [];
          const runs = parseInlineMarkdown(rawCell, baseStyle, tmpLinks);
          tmpLinks.forEach(collectLink);
          return runs;
        });
      const parsedHeader = parseTableCells(rawHeaders, hdrStyle);
      const parsedRows = rawRows.map((row) => parseTableCells(row, cellStyle));
      const widths = Array.from({ length: colCount }, (_, ci) =>
        Math.max(4, runsWidth(parsedHeader[ci]), ...parsedRows.map((r) => runsWidth(r[ci])))
      );
      const overhead = 1 + colCount * 3;
      const maxCellsTotal = Math.max(colCount * 4, bodyW - overhead);
      let sumW = widths.reduce((a, v) => a + v, 0);
      while (sumW > maxCellsTotal) {
        let maxI = 0;
        for (let ci = 1; ci < colCount; ci++) if (widths[ci] > widths[maxI]) maxI = ci;
        if (widths[maxI] <= 4) break;
        widths[maxI]--;
        sumW--;
      }
      const topBorder = '╭' + widths.map((w) => '─'.repeat(w + 2)).join('┬') + '╮';
      const midBorder = '├' + widths.map((w) => '─'.repeat(w + 2)).join('┼') + '┤';
      const botBorder = '╰' + widths.map((w) => '─'.repeat(w + 2)).join('┴') + '╯';
      const tableW = Math.min(bodyW, textWidth(topBorder));

      const wrapParsedCells = (parsedCols) => parsedCols.map((runs, ci) => wrapRichRuns(runs, widths[ci]));
      const emitWrappedRow = (wrappedCols, baseStyle, rowPrefix) => {
        const rowH = Math.max(1, ...wrappedCols.map((lines) => lines.length));
        for (let li = 0; li < rowH; li++) {
          const lineRuns = [{ text: '│', color: tableBorderColor, bg: tableBg }];
          wrappedCols.forEach((lines, ci) => {
            const cellRuns = lines[li] || [];
            const usedW = runsWidth(cellRuns);
            const padR = Math.max(0, widths[ci] - usedW);
            lineRuns.push({ text: ' ', color: baseStyle.color, bg: tableBg });
            if (cellRuns.length) lineRuns.push(...highlightRunsForSearch(cellRuns, searchHighlight, y));
            lineRuns.push({ text: ' '.repeat(padR + 1), color: baseStyle.color, bg: tableBg });
            lineRuns.push({ text: '│', color: tableBorderColor, bg: tableBg });
          });
          pushRail(`${rowPrefix}-r-${li}`);
          items.push({ id: `${rowPrefix}-${li}`, type: 'rich', x: bodyX, y, width: tableW, bg: tableBg, runs: lineRuns });
          emitInlineLinkHits(y, bodyX, lineRuns, tableW);
          y++;
        }
      };

      const wrappedHeader = wrapParsedCells(parsedHeader);
      const wrappedRows = parsedRows.map((row) => wrapParsedCells(row));
      const rowSepColor = PALETTE.line;
      const rowSepAlpha = PALETTE.scheme === 'light' ? 0.85 : 0.9;
      const rowSepRuns = [{ text: '│', color: tableBorderColor, bg: tableBg }];
      widths.forEach((w) => {
        rowSepRuns.push({ text: '┄'.repeat(w + 2), color: rowSepColor, alpha: rowSepAlpha, bg: tableBg });
        rowSepRuns.push({ text: '│', color: tableBorderColor, bg: tableBg });
      });

      pushRail(`${idPrefix}-tb-rt-${bIdx}`);
      items.push({ id: `${idPrefix}-tb-t-${bIdx}`, type: 'text', x: bodyX, y, width: tableW, text: topBorder, color: tableBorderColor, bg: tableBg });
      y++;
      emitWrappedRow(wrappedHeader, hdrStyle, `${idPrefix}-tb-h-${bIdx}`);
      pushRail(`${idPrefix}-tb-rm-${bIdx}`);
      items.push({ id: `${idPrefix}-tb-m-${bIdx}`, type: 'text', x: bodyX, y, width: tableW, text: midBorder, color: tableBorderColor, bg: tableBg });
      y++;
      wrappedRows.forEach((wr, ri) => {
        emitWrappedRow(wr, cellStyle, `${idPrefix}-tb-row-${bIdx}-${ri}`);
        if (ri < wrappedRows.length - 1) {
          pushRail(`${idPrefix}-tb-sr-${bIdx}-${ri}`);
          items.push({ id: `${idPrefix}-tb-s-${bIdx}-${ri}`, type: 'rich', x: bodyX, y, width: tableW, bg: tableBg, runs: rowSepRuns });
          y++;
        }
      });
      pushRail(`${idPrefix}-tb-rb-${bIdx}`);
      items.push({ id: `${idPrefix}-tb-b-${bIdx}`, type: 'text', x: bodyX, y, width: tableW, text: botBorder, color: tableBorderColor, bg: tableBg });
      y++;
    } else {
      const lineText = b.text ?? b.content ?? '';
      if (!lineText.trim()) {
        pushRail(`${idPrefix}-bl-${bIdx}`);
        y++;
        continue;
      }
      const tmpLinks = [];
      const runs = parseInlineMarkdown(lineText, { color: baseTextColor }, tmpLinks);
      tmpLinks.forEach(collectLink);
      const wrapped = wrapRichRuns(runs, bodyW);
      wrapped.forEach((rLine, li) => {
        const finalRuns = highlightRunsForSearch(rLine, searchHighlight, y);
        pushRail(`${idPrefix}-t-${bIdx}-${li}`);
        items.push({ id: `${idPrefix}-b-${bIdx}-${li}`, type: 'rich', x: bodyX, y, width: bodyW, runs: finalRuns });
        emitInlineLinkHits(y, bodyX, finalRuns, bodyW);
        y++;
      });
    }
  }
  return { items, endY: y };
}
