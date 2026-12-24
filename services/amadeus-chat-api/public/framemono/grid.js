const segmenter = new Intl.Segmenter(undefined, { granularity: 'grapheme' });
const MARK_RE = /^[\p{Mark}\u200d\ufe0f]+$/u;
const PICTO_RE = /\p{Extended_Pictographic}/u;

export const STATUS_GLYPHS = new Set(['☆̸', '☆', '★', '○̸', '○', '●', '◦', '∙']);

// Fast-path check for strings containing ONLY guaranteed 1-cell BMP characters
// (ASCII, Latin, Cyrillic excluding combining marks 0x0483-0x0489, common punctuation, box drawing).
function isSimpleSingleCell(s) {
  for (let i = 0; i < s.length; i++) {
    const cp = s.charCodeAt(i);
    if (cp >= 0x20 && cp <= 0x024f) continue;
    if ((cp >= 0x0400 && cp <= 0x0482) || (cp >= 0x048a && cp <= 0x04ff)) continue;
    if (cp >= 0x2010 && cp <= 0x2027) continue;
    if (cp >= 0x2500 && cp <= 0x259f) continue;
    return false;
  }
  return true;
}

export const glyphs = (text) => {
  const s = String(text);
  if (isSimpleSingleCell(s)) {
    const out = new Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s[i];
    return out;
  }
  const out = [];
  for (const seg of segmenter.segment(s)) out.push(seg.segment);
  return out;
};

// UI delimiters & box-drawing glyphs occupy one cell even when Unicode classifies them as wide.
const singleCellBrackets = new Set([
  ...'(){}<>«»‹›⟨⟩⟪⟫〈〉《》❨❩❪❫❬❭❮❯❰❱❲❳❴❵⦅⦆⦃⦄⦗⦘⦋⦌┌┐└┘╭╮╰╯╔╗╚╝├┤┬┴┼╠╣┣┫│┃┆║→←↑↓↗▸▾▴◂▹◃▲▼◆◇◈■□︵︶⊞≡⌘‖↻⌕❐⛶●○◐•♪⑂✎✦×−─━═☐☑✓✕🔒🔓［］【】〖〗〔〕⟦⟧「」『』⌈⌉⌊⌋',
]);

export function widthOf(glyph) {
  if (glyph.length === 1) {
    const cp = glyph.charCodeAt(0);
    if (
      (cp >= 0x20 && cp <= 0x024f) ||
      (cp >= 0x0400 && cp <= 0x0482) ||
      (cp >= 0x048a && cp <= 0x04ff) ||
      (cp >= 0x2500 && cp <= 0x259f)
    ) {
      return 1;
    }
  }
  if (singleCellBrackets.has(glyph) || STATUS_GLYPHS.has(glyph)) return 1;
  const cp = glyph.codePointAt(0);
  if (MARK_RE.test(glyph)) return 0;
  if (
    PICTO_RE.test(glyph) ||
    (cp >= 0x1100 &&
      (cp <= 0x115f ||
        (cp >= 0x2e80 && cp <= 0xa4cf) ||
        (cp >= 0xac00 && cp <= 0xd7a3) ||
        (cp >= 0xf900 && cp <= 0xfaff) ||
        (cp >= 0xfe10 && cp <= 0xfe6f) ||
        (cp >= 0xff01 && cp <= 0xff60) ||
        (cp >= 0xffe0 && cp <= 0xffe6) ||
        (cp >= 0x20000 && cp <= 0x3ffff)))
  ) {
    return 2;
  }
  return 1;
}

export const textWidth = (text) => {
  const s = String(text);
  if (!s.length) return 0;
  if (isSimpleSingleCell(s)) return s.length;
  let total = 0;
  for (const seg of segmenter.segment(s)) total += widthOf(seg.segment);
  return total;
};

export function fitText(text, width, ellipsis = false) {
  if (width <= 0) return '';
  const s = String(text).replace(/[\r\n\t]/g, ' ');
  if (isSimpleSingleCell(s)) {
    if (s.length <= width) return s;
    if (ellipsis) return s.slice(0, Math.max(0, width - 1)) + '…';
    return s.slice(0, width);
  }
  const chars = glyphs(s);
  let total = 0;
  for (let i = 0; i < chars.length; i++) total += widthOf(chars[i]);
  const truncate = ellipsis && total > width;
  let out = '',
    used = 0,
    limit = width - Number(truncate);
  for (let i = 0; i < chars.length; i++) {
    const g = chars[i];
    const w = widthOf(g);
    if (used + w > limit) break;
    out += g;
    used += w;
  }
  return out + (truncate ? '…' : '');
}

export function fitButtonText(text, width, ellipsis = false) {
  if (width <= 0) return '';
  const s = String(text).replace(/[\r\n\t]/g, ' ');
  if (textWidth(s) <= width) return s;
  const open = s[0];
  const close = open === '(' ? ')' : open === '[' ? ']' : '';
  if (close && s.length >= 2 && s[s.length - 1] === close) {
    if (width >= 3) return open + fitText(s.slice(1, -1), width - 2, ellipsis) + close;
    if (width === 2) return open + close;
  }
  return fitText(s, width, ellipsis);
}

export function wrapText(text, width) {
  if (!Number.isInteger(width) || width < 1) throw new RangeError('width must be positive');
  const lines = [];
  for (const paragraph of String(text).split('\n')) {
    const clean = paragraph.replace(/\t/g, '    ');
    if (isSimpleSingleCell(clean)) {
      if (!clean.length) {
        lines.push('');
      } else {
        for (let i = 0; i < clean.length; i += width) lines.push(clean.slice(i, i + width));
      }
      continue;
    }
    let line = '',
      used = 0;
    for (const g of glyphs(clean)) {
      const w = widthOf(g);
      if (used + w > width && line) {
        lines.push(line);
        line = '';
        used = 0;
      }
      if (w <= width) {
        line += g;
        used += w;
      }
    }
    lines.push(line);
  }
  return lines;
}

export function wrapWords(text, width) {
  if (!Number.isInteger(width) || width < 1) throw new RangeError('width must be positive');
  const lines = [];
  for (const rawPara of String(text).split('\n')) {
    const para = rawPara.replace(/\t/g, '    ');
    if (!para) {
      lines.push('');
      continue;
    }
    if (isSimpleSingleCell(para) && para.length <= width) {
      lines.push(para);
      continue;
    }
    const tokens = para.split(/( +)/);
    let line = '',
      used = 0;
    for (let ti = 0; ti < tokens.length; ti++) {
      const tok = tokens[ti];
      if (!tok) continue;
      const tw = textWidth(tok);
      if (used + tw <= width) {
        line += tok;
        used += tw;
      } else if (tok.charCodeAt(0) === 32 && tok.trim().length === 0) {
        if (line) {
          lines.push(line);
          line = '';
          used = 0;
        }
      } else if (tw <= width) {
        if (line) lines.push(line.trimEnd());
        line = tok;
        used = tw;
      } else {
        if (line) {
          lines.push(line.trimEnd());
          line = '';
          used = 0;
        }
        for (const g of glyphs(tok)) {
          const gw = widthOf(g);
          if (used + gw > width && line) {
            lines.push(line);
            line = '';
            used = 0;
          }
          if (gw <= width) {
            line += g;
            used += gw;
          }
        }
      }
    }
    lines.push(line);
  }
  return lines;
}

export const MAX_GRID_COLUMNS = 4000;
export const MAX_GRID_ROWS = 250000;

export class Grid {
  constructor(columns, rows) {
    if (
      !Number.isInteger(columns) || columns <= 0 || columns > MAX_GRID_COLUMNS ||
      !Number.isInteger(rows) || rows <= 0 || rows > MAX_GRID_ROWS
    ) {
      throw new RangeError(`grid dimensions must be integers in 1..${MAX_GRID_COLUMNS} x 1..${MAX_GRID_ROWS}`);
    }
    this.columns = columns;
    this.rows = rows;
    this.cells = new Array(this.rows).fill(null);
  }

  ensureRow(y) {
    let row = this.cells[y];
    if (!row) {
      row = new Array(this.columns).fill(null);
      this.cells[y] = row;
    }
    return row;
  }

  clear() {
    if (this.rows > 512) {
      this.cells.fill(null);
    } else {
      for (let r = 0; r < this.rows; r++) {
        if (this.cells[r]) this.cells[r].fill(null);
      }
    }
    return this;
  }

  clearRange(y0, y1) {
    const start = Math.max(0, y0);
    const end = Math.min(this.rows, y1);
    if (this.rows > 512) {
      for (let r = start; r < end; r++) {
        this.cells[r] = null;
      }
    } else {
      for (let r = start; r < end; r++) {
        if (this.cells[r]) this.cells[r].fill(null);
      }
    }
    return this;
  }

  erase(x, y) {
    const row = this.cells[y];
    if (!row || x < 0 || x >= this.columns) return;
    if (row[x]?.continuation && x > 0) row[x - 1] = null;
    if (row[x]?.width === 2 && x + 1 < this.columns) row[x + 1] = null;
    row[x] = null;
  }

  fillBg(x, y, width, height, bg) {
    if (!bg) return this;
    const x0 = Math.max(0, x),
      y0 = Math.max(0, y);
    const x1 = Math.min(this.columns, x + width),
      y1 = Math.min(this.rows, y + height);
    if (x0 >= x1 || y0 >= y1) return this;
    for (let r = y0; r < y1; r++) {
      const row = this.ensureRow(r);
      for (let c = x0; c < x1; c++) {
        const cur = row[c];
        if (cur) cur.bg = bg;
        else row[c] = { glyph: ' ', width: 1, bg };
      }
    }
    return this;
  }

  write(x, y, text, style = {}) {
    if (!Number.isInteger(x) || !Number.isInteger(y)) throw new TypeError('coordinates must be integers');
    const s = String(text);
    if (!s.length) return this;
    if (isSimpleSingleCell(s)) {
      if (y < 0 || y >= this.rows) return this;
      const cols = this.columns;
      if (x >= cols || x + s.length <= 0) return this;
      const row = this.ensureRow(y);
      const hasBg = style.bg !== undefined;
      for (let i = 0; i < s.length; i++, x++) {
        if (x < 0) continue;
        if (x >= cols) break;
        const prev = row[x];
        let prevBg;
        if (prev) {
          prevBg = prev.bg;
          if (prev.continuation && x > 0) row[x - 1] = null;
          if (prev.width === 2 && x + 1 < cols) row[x + 1] = null;
        }
        const nextBg = hasBg ? style.bg : prevBg;
        row[x] = { glyph: s[i], width: 1, ...style, bg: nextBg };
      }
      return this;
    }
    for (const g of glyphs(s)) {
      if (g === '\n') {
        y++;
        x = 0;
        continue;
      }
      const w = widthOf(g);
      if (!w) continue;
      if (y >= 0 && y < this.rows && x >= 0 && x + w <= this.columns) {
        const row = this.ensureRow(y);
        const prevBg = row[x]?.bg;
        this.erase(x, y);
        if (w === 2) this.erase(x + 1, y);
        const nextBg = style.bg !== undefined ? style.bg : prevBg;
        row[x] = { glyph: g, width: w, ...style, ...(nextBg ? { bg: nextBg } : { bg: undefined }) };
        if (w === 2) row[x + 1] = { continuation: true };
      }
      x += w;
    }
    return this;
  }

  toString() {
    return this.cells
      .map((row) =>
        row
          ? row
              .map((c) => (c?.continuation ? '' : c?.glyph ?? ' '))
              .join('')
              .trimEnd()
          : ''
      )
      .join('\n');
  }
}
