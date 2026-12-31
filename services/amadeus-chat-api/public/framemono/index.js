import { hasPtMonoGlyph } from './font-coverage.js';
import { createZoomMediaEntry, updateZoomMediaEntry } from './zoom-media.js';
import { Grid, glyphs, widthOf, textWidth, fitText, fitButtonText, wrapText, wrapWords, STATUS_GLYPHS } from './grid.js';
import {
  buildMessageSelectionRegion,
  buildSelectionRowPlans,
  classifyRowSegments,
  findSelectionStartRegion,
  isPointInSelectionDragZone,
} from './selection.js';
export { Grid, glyphs, widthOf, textWidth, fitText, fitButtonText, wrapText, wrapWords, buildMessageSelectionRegion };

export function buttonText(text, held = false, bracket = false) {
  text = String(text);
  const enclosed = (text.startsWith('[') && text.endsWith(']')) || (text.startsWith('(') && text.endsWith(')'));
  const label = enclosed ? text.slice(1, -1) : text;
  return enclosed || bracket ? '(' + label + ')' : text;
}

export function classifyTextareaEnterKey(e, enterNewline = false) {
  if (!e || e.key !== 'Enter' || e.isComposing || e.altKey) return 'ignore';
  if (e.shiftKey) return 'newline';
  if (e.ctrlKey || e.metaKey) return 'submit-now';
  return enterNewline ? 'newline' : 'submit';
}

export function buildInlineCaretActionSegments({
  value = '',
  selStart = null,
  selEnd = null,
  text = '',
  shortText = '',
  maxWidthCells = 0,
  measure = textWidth,
} = {}) {
  const raw = String(value ?? '');
  const hasStart = typeof selStart === 'number' && Number.isFinite(selStart);
  const hasEnd = typeof selEnd === 'number' && Number.isFinite(selEnd);
  const caret = hasEnd && hasStart
    ? Math.max(0, Math.min(raw.length, Math.max(selStart, selEnd)))
    : hasStart
      ? Math.max(0, Math.min(raw.length, selStart))
      : hasEnd
        ? Math.max(0, Math.min(raw.length, selEnd))
        : raw.length;
  const fullLabel = String(text ?? '');
  const altLabel = String(shortText ?? '');
  const label =
    maxWidthCells > 0 && altLabel && measure(fullLabel) > maxWidthCells
      ? altLabel
      : fullLabel;
  const before = raw.slice(0, caret);
  const after = raw.slice(caret);
  const padBefore = before.length > 0 && !/\s$/.test(before) ? ' ' : '';
  const padAfter = after.length > 0 && !/^\s/.test(after) ? ' ' : '';
  return {
    caret,
    before,
    padBefore,
    label,
    padAfter,
    after,
    hidePlaceholder: raw.length === 0,
    reflowText: after.length > 0,
  };
}

const ACTIVE_MENU_VIEWS = new Set();

function menuBranch(menu, index) {
  if (menu.openUp && index === 0) return menu.openLeft ? '╮' : '╭';
  if (!menu.openUp && index === menu.options.length - 1) return menu.openLeft ? '╯' : '╰';
  return menu.openLeft ? '┤' : '├';
}

function menuOptionLabel(menu, option, held = false) {
  const text = fitButtonText(buttonText(option.text, held, true), menu.listW - 2, true);
  const x = menu.openLeft ? menu.branchX - 1 - textWidth(text) : menu.branchX + 2;
  return { text, x };
}

const BOX_GLYPHS = new Set([
  '─', '━', '│', '┃', '┆', '┄',
  '┌', '┐', '└', '┘',
  '╭', '╮', '╯', '╰',
  '├', '┤', '┬', '┴', '┼',
  '═', '║',
  '−', '□', '❐', '⛶', '×', '↗', '↻', '⌕', '‖', '▸', '▾', '▴', '▼', '■', '🔒', '🔓',
]);

const INPUT_GLYPHS = ['░', ...STATUS_GLYPHS, ...[...BOX_GLYPHS].filter(g => g >= '─' && g <= '╿')];
// Match the crossed star as one cell before its plain-star prefix.
const INPUT_GLYPH_RE = new RegExp(INPUT_GLYPHS.slice().sort((a, b) => b.length - a.length).join('|'), 'gu');

// Give grid symbols one native caret stop of the same width as a space, even
// when the selected font lacks a corner and the browser would fall back.
const inputSymbolFaces = new Map();
function inputSymbolFace(spaceWidth, fontSize) {
  // JetBrains Mono has all these glyphs and a 0.6em advance.
  const percent = (100 * spaceWidth / (0.6 * fontSize)).toFixed(3);
  let face = inputSymbolFaces.get(percent);
  if (!face) {
    const name = 'FrameMonoCells' + percent.replace('.', '_');
    const source = new URL('./fonts/JetBrainsMono-Regular.woff2', import.meta.url);
    const unicodeRange = INPUT_GLYPHS.map(g => 'U+' + g.codePointAt(0).toString(16)).join(',');
    face = new FontFace(name, 'url("' + source.href + '")', { sizeAdjust: percent + '%', unicodeRange });
    document.fonts.add(face);
    inputSymbolFaces.set(percent, face);
  }
  return face;
}

function cellGaps(cw, ch, gapLevel) {
  const lvl = Math.max(0, Math.min(4, Number(gapLevel) || 0));
  const frac = lvl / 4;
  const gx = lvl > 0 ? Math.min(cw * 0.24, Math.max(0.35 * lvl, cw * 0.16 * frac)) : 0;
  const gy = lvl > 0 ? Math.min(ch * 0.24, Math.max(0.5 * lvl, ch * 0.16 * frac)) : 0;
  return { gx, gy };
}

function drawBoxGlyph(c, g, px, py, cw, ch, color, alpha, gapLevel, bold = false) {
  const isHeavy = g === '┃' || g === '━';
  const baseLw = isHeavy
    ? Math.max(2, Math.round(cw / 4.2))
    : Math.max(1, Math.round(cw / 8.5));
  const lw = bold
    ? Math.max(baseLw + 1, Math.round(baseLw * 1.65))
    : baseLw;
  const half = lw % 2 === 1 ? 0.5 : 0;
  const cx = px + Math.floor(cw / 2) + half;
  const cy = py + Math.floor(ch / 2) + half;
  const { gx, gy } = cellGaps(cw, ch, gapLevel);
  const x0 = px + gx;
  const x1 = px + cw - gx;
  const y0 = py + gy;
  const y1 = py + ch - gy;
  const r = Math.max(1, Math.min(x1 - cx, cx - x0, y1 - cy, cy - y0));

  const prevFill = c.fillStyle;
  const prevCap = c.lineCap;
  const prevJoin = c.lineJoin;
  c.globalAlpha = alpha;
  c.strokeStyle = color;
  c.lineWidth = lw;
  c.lineCap = 'butt';
  c.lineJoin = 'miter';
  c.beginPath();
  let filled = false;

  switch (g) {
    case '─':
    case '━':
      c.moveTo(x0, cy);
      c.lineTo(x1, cy);
      break;
    case '│':
    case '┃':
      c.moveTo(cx, y0);
      c.lineTo(cx, y1);
      break;
    case '┄': {
      const segment = cw * 0.3;
      for (let i = 0; i < 2; i++) {
        const mid = px + cw * (0.25 + i * 0.5);
        c.moveTo(mid - segment / 2, cy);
        c.lineTo(mid + segment / 2, cy);
      }
      break;
    }
    case '┆': {
      const span = Math.max(3, ch);
      const seg = Math.max(1.5, span / 5);
      for (let i = 0; i < 3; i++) {
        const sy = py + i * (span / 3) + (span / 3 - seg) * 0.5;
        c.moveTo(cx, sy);
        c.lineTo(cx, Math.min(py + ch, sy + seg));
      }
      break;
    }
    case '┌':
      c.moveTo(x1, cy);
      c.lineTo(cx, cy);
      c.lineTo(cx, y1);
      break;
    case '┐':
      c.moveTo(x0, cy);
      c.lineTo(cx, cy);
      c.lineTo(cx, y1);
      break;
    case '└':
      c.moveTo(cx, y0);
      c.lineTo(cx, cy);
      c.lineTo(x1, cy);
      break;
    case '┘':
      c.moveTo(cx, y0);
      c.lineTo(cx, cy);
      c.lineTo(x0, cy);
      break;
    case '╭':
      c.moveTo(x1, cy);
      c.arcTo(cx, cy, cx, y1, r);
      c.lineTo(cx, y1);
      break;
    case '╮':
      c.moveTo(x0, cy);
      c.arcTo(cx, cy, cx, y1, r);
      c.lineTo(cx, y1);
      break;
    case '╰':
      c.moveTo(cx, y0);
      c.arcTo(cx, cy, x1, cy, r);
      c.lineTo(x1, cy);
      break;
    case '╯':
      c.moveTo(cx, y0);
      c.arcTo(cx, cy, x0, cy, r);
      c.lineTo(x0, cy);
      break;
    case '├':
      c.moveTo(cx, y0);
      c.lineTo(cx, y1);
      c.moveTo(cx, cy);
      c.lineTo(x1, cy);
      break;
    case '┤':
      c.moveTo(cx, y0);
      c.lineTo(cx, y1);
      c.moveTo(x0, cy);
      c.lineTo(cx, cy);
      break;
    case '┬':
      c.moveTo(x0, cy);
      c.lineTo(x1, cy);
      c.moveTo(cx, cy);
      c.lineTo(cx, y1);
      break;
    case '┴':
      c.moveTo(x0, cy);
      c.lineTo(x1, cy);
      c.moveTo(cx, y0);
      c.lineTo(cx, cy);
      break;
    case '┼':
      c.moveTo(x0, cy);
      c.lineTo(x1, cy);
      c.moveTo(cx, y0);
      c.lineTo(cx, y1);
      break;
    case '═': {
      const off = Math.max(1.5, Math.round(ch * 0.14));
      c.moveTo(x0, cy - off);
      c.lineTo(x1, cy - off);
      c.moveTo(x0, cy + off);
      c.lineTo(x1, cy + off);
      break;
    }
    case '║': {
      const off = Math.max(1.5, Math.round(cw * 0.18));
      c.moveTo(cx - off, y0);
      c.lineTo(cx - off, y1);
      c.moveTo(cx + off, y0);
      c.lineTo(cx + off, y1);
      break;
    }
    case '−': {
      const halfW = Math.max(2, Math.floor(cw * 0.34));
      c.moveTo(cx - halfW, cy);
      c.lineTo(cx + halfW, cy);
      break;
    }
    case '□': {
      const side = Math.max(4, Math.min(cw - 2, Math.round(ch * 0.44)));
      const rx = Math.round(cx - side / 2) + half;
      const ry = Math.round(cy - side / 2) + half;
      c.rect(rx, ry, side, side);
      break;
    }
    case '❐': {
      const side = Math.max(4, Math.min(cw - 3, Math.round(ch * 0.38)));
      const off = Math.max(2, Math.round(side * 0.28));
      const fx = Math.round(cx - side / 2 - off * 0.4) + half;
      const fy = Math.round(cy - side / 2 + off * 0.4) + half;
      const bx = fx + off;
      const by = fy - off;
      c.rect(fx, fy, side, side);
      c.moveTo(bx, fy);
      c.lineTo(bx, by);
      c.lineTo(bx + side, by);
      c.lineTo(bx + side, by + side);
      c.lineTo(fx + side, by + side);
      break;
    }
    case '⛶': {
      const hw = Math.max(2.5, Math.min(cw * 0.38, ch * 0.25));
      const arm = Math.max(1.8, hw * 0.56);
      const lx = Math.round(cx - hw) + half;
      const rx = Math.round(cx + hw) + half;
      const ty = Math.round(cy - hw) + half;
      const by = Math.round(cy + hw) + half;
      c.moveTo(lx, ty + arm); c.lineTo(lx, ty); c.lineTo(lx + arm, ty);
      c.moveTo(rx - arm, ty); c.lineTo(rx, ty); c.lineTo(rx, ty + arm);
      c.moveTo(rx, by - arm); c.lineTo(rx, by); c.lineTo(rx - arm, by);
      c.moveTo(lx + arm, by); c.lineTo(lx, by); c.lineTo(lx, by - arm);
      break;
    }
    case '×': {
      const d = Math.max(2.5, Math.min(cw * 0.34, ch * 0.22));
      c.moveTo(cx - d, cy - d);
      c.lineTo(cx + d, cy + d);
      c.moveTo(cx + d, cy - d);
      c.lineTo(cx - d, cy + d);
      break;
    }
    case '↗': {
      const d = Math.max(2.5, Math.min(cw * 0.34, ch * 0.22));
      const ah = Math.max(2.2, d * 0.82);
      const xStart = cx - d;
      const yStart = cy + d;
      const xTip = cx + d;
      const yTip = cy - d;
      c.lineCap = 'round';
      c.lineJoin = 'round';
      c.moveTo(xStart, yStart);
      c.lineTo(xTip, yTip);
      c.moveTo(xTip - ah, yTip);
      c.lineTo(xTip, yTip);
      c.lineTo(xTip, yTip + ah);
      break;
    }
    case '↻': {
      const d = Math.max(2.6, Math.min(cw * 0.36, ch * 0.24));
      const startAngle = Math.PI * 0.2;
      const endAngle = Math.PI * 1.75;
      const ax = cx + d * Math.cos(endAngle);
      const ay = cy + d * Math.sin(endAngle);
      const ah = Math.max(2.4, d * 0.65);
      c.lineCap = 'round';
      c.lineJoin = 'round';
      c.arc(cx, cy, d, startAngle, endAngle, false);
      c.moveTo(ax - ah, ay);
      c.lineTo(ax, ay);
      c.lineTo(ax, ay - ah);
      break;
    }
    case '⌕': {
      const d = Math.max(2.5, Math.min(cw * 0.36, ch * 0.24));
      const lr = Math.max(1.8, d * 0.72);
      const lx = cx - d * 0.26;
      const ly = cy - d * 0.26;
      c.lineCap = 'round';
      c.arc(lx, ly, lr, 0, Math.PI * 2);
      c.moveTo(lx + lr * Math.SQRT1_2, ly + lr * Math.SQRT1_2);
      c.lineTo(cx + d * 0.95, cy + d * 0.95);
      break;
    }
    case '‖': {
      const d = Math.max(2.5, Math.min(cw * 0.34, ch * 0.24));
      const sep = Math.max(1.5, Math.round(cw * 0.19));
      c.moveTo(cx - sep, cy - d * 0.95);
      c.lineTo(cx - sep, cy + d * 0.95);
      c.moveTo(cx + sep, cy - d * 0.95);
      c.lineTo(cx + sep, cy + d * 0.95);
      break;
    }
    case '▸': {
      const d = Math.max(2.5, Math.min(cw * 0.34, ch * 0.22)) * (bold ? 1.16 : 1);
      c.fillStyle = color;
      c.moveTo(cx - d * 0.72, cy - d * 0.95);
      c.lineTo(cx + d * 0.88, cy);
      c.lineTo(cx - d * 0.72, cy + d * 0.95);
      c.closePath();
      c.fill();
      if (bold) {
        c.lineJoin = 'round';
        c.lineWidth = Math.max(0.75, cw * 0.08);
        c.stroke();
      }
      filled = true;
      break;
    }
    case '▾': {
      const d = Math.max(2.5, Math.min(cw * 0.34, ch * 0.22)) * (bold ? 1.16 : 1);
      c.fillStyle = color;
      c.moveTo(cx - d * 0.95, cy - d * 0.65);
      c.lineTo(cx + d * 0.95, cy - d * 0.65);
      c.lineTo(cx, cy + d * 0.85);
      c.closePath();
      c.fill();
      if (bold) {
        c.lineJoin = 'round';
        c.lineWidth = Math.max(0.75, cw * 0.08);
        c.stroke();
      }
      filled = true;
      break;
    }
    case '▴': {
      const d = Math.max(2.5, Math.min(cw * 0.34, ch * 0.22)) * (bold ? 1.16 : 1);
      c.fillStyle = color;
      c.moveTo(cx - d * 0.95, cy + d * 0.65);
      c.lineTo(cx + d * 0.95, cy + d * 0.65);
      c.lineTo(cx, cy - d * 0.85);
      c.closePath();
      c.fill();
      if (bold) {
        c.lineJoin = 'round';
        c.lineWidth = Math.max(0.75, cw * 0.08);
        c.stroke();
      }
      filled = true;
      break;
    }
    case '▼': {
      // Seamless stem-connected downward arrow joining ┬ / ┼ above into the border below.
      const hw = Math.max(2.6, Math.min(cw * 0.34, ch * 0.21)) * (bold ? 1.15 : 1);
      const headH = Math.max(3.5, Math.min(ch * 0.44, hw * 1.6));
      const tipY = y1;
      const baseY = Math.max(cy - 1, tipY - headH);
      c.moveTo(cx, y0);
      c.lineTo(cx, baseY + 0.5);
      c.stroke();
      c.beginPath();
      c.fillStyle = color;
      c.moveTo(cx - hw, baseY);
      c.lineTo(cx + hw, baseY);
      c.lineTo(cx, tipY);
      c.closePath();
      c.fill();
      filled = true;
      break;
    }
    case '■': {
      const baseSide = Math.max(4, Math.min(cw - 3, Math.round(ch * 0.34)));
      const side = bold ? Math.min(cw - 1, baseSide + Math.max(1, Math.round(cw * 0.14))) : baseSide;
      c.fillStyle = color;
      c.fillRect(Math.round(cx - side / 2), Math.round(cy - side / 2), side, side);
      filled = true;
      break;
    }
    case '🔒':
    case '🔓': {
      const parity = (cw - (lw & 1)) & 1;
      const snapWidth = (target, minW, maxW) => {
        let w = Math.max(minW, Math.min(maxW, Math.round(target)));
        if ((w & 1) !== parity) {
          const up = w + 1;
          const dn = w - 1;
          if (up <= maxW && (dn < minW || Math.abs(up - target) <= Math.abs(dn - target))) w = up;
          else if (dn >= minW) w = dn;
        }
        return w;
      };
      const maxBw = Math.max(4, cw - lw);
      const bw = snapWidth(maxBw, 4, maxBw);
      const minSw = Math.max(2, lw + 1);
      const maxSw = Math.max(minSw, bw - 2 * Math.max(1, lw));
      const sw = snapWidth(bw * 0.58, minSw, maxSw);
      const sr = sw * 0.5;
      const bh = Math.max(cw >= 8 ? 5 : 4, Math.round(bw * 0.76));
      const stem = Math.max(1, Math.round(bh * 0.24));

      // Center stroke-length mass vertically on cell midpoint (py + ch * 0.5)
      const wBody = 2 * (bw + bh) + Math.max(1, bh * 0.35);
      const wStems = 2 * stem;
      const wArc = Math.PI * sr;
      const delta =
        (wBody * (bh * 0.5) - wStems * (stem * 0.5) - wArc * (stem + (2 * sr) / Math.PI)) /
        (wBody + wStems + wArc);
      const by = py + Math.round(ch * 0.5 - delta - half) + half;
      const bx = px + (cw - bw) * 0.5;
      const sx0 = px + (cw - sw) * 0.5;
      const sx1 = sx0 + sw;
      const scx = px + cw * 0.5;
      const scy = by - stem;
      const rad = Math.max(1.2, Math.min(2.6, bw * 0.22, bw * 0.5, bh * 0.5));

      // Soft rounded lock body
      c.moveTo(bx + rad, by);
      c.lineTo(bx + bw - rad, by);
      c.arcTo(bx + bw, by, bx + bw, by + rad, rad);
      c.lineTo(bx + bw, by + bh - rad);
      c.arcTo(bx + bw, by + bh, bx + bw - rad, by + bh, rad);
      c.lineTo(bx + rad, by + bh);
      c.arcTo(bx, by + bh, bx, by + bh - rad, rad);
      c.lineTo(bx, by + rad);
      c.arcTo(bx, by, bx + rad, by, rad);
      c.closePath();

      // Shackle
      if (g === '🔒') {
        c.moveTo(sx0, by);
        c.lineTo(sx0, scy);
        c.arc(scx, scy, sr, Math.PI, Math.PI * 2, false);
        c.lineTo(sx1, by);
        c.stroke();
      } else {
        c.stroke();
        const lift = Math.max(1, Math.round(lw * 0.8));
        const uy = scy - lift;
        c.lineCap = 'round';
        c.beginPath();
        c.moveTo(sx0, by);
        c.lineTo(sx0, uy);
        c.arc(scx, uy, sr, Math.PI, Math.PI * 1.72, false);
        c.stroke();
      }

      // Keyhole: crisp vertical slot centered inside body
      const innerH = bh - lw;
      const keyLw = bold && innerH < 4 ? Math.max(1, lw - 0.5) : lw;
      const kcx = px + cw * 0.5;
      const kcy = by + bh * 0.5;
      if (innerH >= 4) {
        const kh = Math.max(1.5, innerH * 0.4);
        const kx = lw === 1 && (cw & 1) === 1 ? px + Math.round(cw * 0.5 - half) + half : kcx;
        c.lineCap = 'round';
        c.lineWidth = keyLw;
        c.beginPath();
        c.moveTo(kx, kcy - kh * 0.5);
        c.lineTo(kx, kcy + kh * 0.5);
        c.stroke();
      } else {
        const kx = px + Math.round(cw * 0.5 - half) + half;
        const ky = Math.round(kcy - half) + half;
        c.fillStyle = color;
        c.fillRect(kx - keyLw * 0.5, ky - keyLw * 0.5, keyLw, keyLw);
      }
      filled = true;
      break;
    }
  }
  if (!filled) c.stroke();
  c.fillStyle = prevFill;
  c.lineCap = prevCap;
  c.lineJoin = prevJoin;
}

// Alternate tips and inner corners of an upright five-pointed star.
const starPoints = Array.from({ length: 10 }, (_, i) => {
  const angle = (i - 2.5) * Math.PI / 5;
  const radius = i % 2 ? 0.44 : 1;
  return [radius * Math.cos(angle), radius * Math.sin(angle)];
});

function drawStatusGlyph(c, glyph, px, py, cw, ch, color, bold = false) {
  const cx = px + cw / 2;
  const cy = py + ch / 2;
  const size = Math.min(cw, ch);
  const dot = glyph === '○' || glyph === '●' || glyph === '○̸';
  const smallDot = glyph === '◦' || glyph === '∙';
  const lineWidth = bold
    ? Math.max(1.5, size * 0.155)
    : Math.max(0.75, size * 0.085);
  c.fillStyle = color;
  c.strokeStyle = color;
  c.lineWidth = lineWidth;
  c.lineJoin = 'round';
  c.beginPath();
  if (smallDot) {
    if (glyph === '∙') {
      const r = Math.max(1.1, size * (bold ? 0.145 : 0.125));
      c.arc(cx, cy, r, 0, Math.PI * 2);
      c.fill();
      return;
    }
    const ringLw = bold ? Math.max(0.95, size * 0.095) : Math.max(0.65, size * 0.065);
    const r = Math.max(1.1, size * (bold ? 0.135 : 0.115));
    c.lineWidth = ringLw;
    c.arc(cx, cy, r, 0, Math.PI * 2);
    c.stroke();
    return;
  }
  if (dot) {
    const rFrac = bold ? 0.35 : 0.33;
    c.arc(cx, cy, size * rFrac, 0, Math.PI * 2);
  } else {
    // The two side tips are 18 degrees above the horizontal.
    const radius = Math.min((cw - lineWidth) / (2 * Math.cos(Math.PI / 10)), (ch - lineWidth) / 2);
    for (const [i, [x, y]] of starPoints.entries()) {
      if (i === 0) c.moveTo(cx + radius * x, cy + radius * y);
      else c.lineTo(cx + radius * x, cy + radius * y);
    }
    c.closePath();
  }
  if (glyph === '●' || glyph === '★' || glyph === '∙') c.fill();
  if (glyph === '☆̸' || glyph === '○̸') {
    // Clip the outline above the rising slash, leaving one stroke width of air.
    // Below the slash the outline continues into it, even on a transparent canvas.
    const mask = new Path2D();
    mask.rect(px, py, cw, ch);
    const slashWidth = (bold ? 1.15 : 1.3) * lineWidth;
    const cut = (lineWidth + slashWidth / 2) * Math.SQRT2;
    mask.moveTo(cx - size, cy + size);
    mask.lineTo(cx + size, cy - size);
    mask.lineTo(cx + size, cy - size - cut);
    mask.lineTo(cx - size, cy + size - cut);
    mask.closePath();
    c.save();
    c.clip(mask, 'evenodd');
    c.stroke();
    c.restore();

    const reach = (size - lineWidth) / 2;
    c.lineWidth = slashWidth;
    c.beginPath();
    c.moveTo(cx - reach, cy + reach);
    c.lineTo(cx + reach, cy - reach);
  }
  c.stroke();
}

function drawBrailleGlyph(c, cp, px, py, cw, ch, color, alpha, bold = false) {
  const mask = cp - 0x2800;
  if (!mask) return;
  const rows = mask & 0xc0 ? 4 : 3;
  const baseR = Math.max(0.85, Math.min(cw * 0.145, ch * 0.088));
  const stepX = Math.max(baseR * 2.5, cw * 0.42);
  const stepY = Math.max(baseR * 2.5, rows === 4 ? ch * 0.19 : ch * 0.22);
  const r = bold ? Math.min(baseR * 1.28, stepX * 0.43, stepY * 0.43) : baseR;
  const x0 = px + cw * 0.5 - stepX * 0.5;
  const y0 = py + ch * 0.5 - stepY * ((rows - 1) * 0.5);
  c.globalAlpha = alpha;
  c.fillStyle = color;
  c.beginPath();
  const bits = [0x01, 0x02, 0x04, 0x40, 0x08, 0x10, 0x20, 0x80];
  for (let col = 0; col < 2; col++) {
    const cx = x0 + col * stepX;
    for (let row = 0; row < rows; row++) {
      if (mask & bits[col * 4 + row]) {
        const cy = y0 + row * stepY;
        c.moveTo(cx + r, cy);
        c.arc(cx, cy, r, 0, Math.PI * 2);
      }
    }
  }
  c.fill();
}

function boxGlyphSvg(g, cw, ch, gapLevel) {
  const isHeavy = g === '┃' || g === '━';
  const lw = isHeavy
    ? Math.max(2, Math.round(cw / 4.2))
    : Math.max(1, Math.round(cw / 8.5));
  const half = lw % 2 === 1 ? 0.5 : 0;
  const cx = Math.floor(cw / 2) + half;
  const cy = Math.floor(ch / 2) + half;
  const { gx, gy } = cellGaps(cw, ch, gapLevel);
  const x0 = gx;
  const x1 = cw - gx;
  const y0 = gy;
  const y1 = ch - gy;
  const r = Math.max(1, Math.min(x1 - cx, cx - x0, y1 - cy, cy - y0));

  let d = '';
  if (g === '│' || g === '┃') {
    d = `M${cx},${y0} L${cx},${y1}`;
  } else if (g === '├') {
    d = `M${cx},${y0} L${cx},${y1} M${cx},${cy} L${x1},${cy}`;
  } else if (g === '┤') {
    d = `M${cx},${y0} L${cx},${y1} M${cx},${cy} L${x0},${cy}`;
  } else if (g === '╮') {
    d = `M${x0},${cy} L${cx - r},${cy} A${r},${r} 0 0 1 ${cx},${cy + r} L${cx},${y1}`;
  } else if (g === '╯') {
    d = `M${cx},${y0} L${cx},${cy - r} A${r},${r} 0 0 1 ${cx - r},${cy} L${x0},${cy}`;
  } else if (g === '╭') {
    d = `M${x1},${cy} L${cx + r},${cy} A${r},${r} 0 0 0 ${cx},${cy + r} L${cx},${y1}`;
  } else if (g === '╰') {
    d = `M${cx},${y0} L${cx},${cy - r} A${r},${r} 0 0 0 ${cx + r},${cy} L${x1},${cy}`;
  }

  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('width', String(cw));
  svg.setAttribute('height', String(ch));
  svg.setAttribute('viewBox', `0 0 ${cw} ${ch}`);
  svg.setAttribute('aria-hidden', 'true');
  svg.style.display = 'block';
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', 'none');
  path.setAttribute('stroke', 'currentColor');
  path.setAttribute('stroke-width', String(lw));
  path.setAttribute('stroke-linecap', 'butt');
  path.setAttribute('stroke-linejoin', 'miter');
  svg.append(path);
  return svg;
}

export const BUTTON_SURFACES = {
  modal: 'foreground',
  content: 'foreground',
  composer: 'muted',
  sheet: 'foreground',
  footer: 'muted',
  header: 'muted',
  sidebar: 'muted',
  dim: 'dim',
};

export function resolveButtonSurfaceColor(surface, palette) {
  if (!surface || !palette) return undefined;
  const key = BUTTON_SURFACES[surface] ?? surface;
  if (palette[key]) return palette[key];
  return typeof surface === 'string' && (surface.startsWith('#') || surface.startsWith('rgb')) ? surface : undefined;
}

export function intentHoverColor(intent, palette) {
  if (intent === 'danger') return palette.negative;
  if (intent === 'success') return palette.green ?? palette.light ?? palette.positive;
  return palette.amber ?? palette.light ?? palette.positive;
}

export function withButtonSurface(surface, items) {
  for (const item of items) {
    if (!item) continue;
    if (['button', 'link', 'menu', 'scroll', 'pane', 'overlay'].includes(item.type)) {
      if (!item.buttonSurface) item.buttonSurface = surface;
    }
  }
  return items;
}

const defaults = {
  background: '#130e20',
  foreground: '#e9dce8',
  muted: '#9b83ad',
  dim: '#6e5882',
  line: '#412c56',
  light: '#ffb4d1',
  negative: '#ff7096',
  green: '#8ee0a8', amber: '#ffd18c',
  surface: undefined,
  overlayBg: undefined,
  hoverBg: undefined,
  placeholder: '#866e98',
  selectionBg: '#9f4b8688',
  scrim: 'rgba(12,8,22,0.72)',
  scheme: 'dark',
};

function enableRightClickPaste(el) {
  let suppressMenu = false;
  let nativeMenuNext = false;
  el.addEventListener('pointerdown', async (event) => {
    suppressMenu = false;
    if (!event.isTrusted || event.pointerType !== 'mouse' || event.button !== 2 ||
        el.disabled || el.readOnly || el.selectionStart === null) return;
    if (nativeMenuNext) {
      nativeMenuNext = false;
      return;
    }
    const runtime = window.runtime;
    if (!runtime?.ClipboardGetText && !navigator.clipboard?.readText) return;
    suppressMenu = true;
    event.preventDefault();
    const { value, selectionStart: start, selectionEnd: end } = el;
    el.focus({ preventScroll: true });
    el.setSelectionRange(start, end, el.selectionDirection);
    let text;
    try {
      text = runtime?.ClipboardGetText ? await runtime.ClipboardGetText() : await navigator.clipboard.readText();
    } catch {
      nativeMenuNext = true;
      if (el === document.activeElement && typeof el.setCustomValidity === 'function') {
        el.setCustomValidity('нет доступа к буферу обмена. используйте обычную вставку или нажмите ПКМ ещё раз.');
        el.reportValidity();
        el.setCustomValidity('');
      }
      return;
    }
    if (!text || el !== document.activeElement || el.disabled || el.readOnly ||
        el.value !== value || el.selectionStart !== start || el.selectionEnd !== end) return;
    text = text.replace(/\r\n?/g, '\n');
    if (el.tagName === 'INPUT') text = text.replace(/\n/g, '');
    if (typeof el.maxLength === 'number' && el.maxLength >= 0) text = text.slice(0, Math.max(0, el.maxLength - value.length + end - start));
    if (!text) return;
    if (typeof el.insertRichText === 'function') {
      el.insertRichText(text, { fireInput: true });
      return;
    }
    // The browser's editing command preserves undo and sends the normal input event.
    if (!document.execCommand('insertText', false, text)) {
      el.setRangeText(text, start, end, 'end');
      el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertFromPaste', data: text }));
    }
  });
  el.addEventListener('contextmenu', (event) => {
    if (suppressMenu && event.button === 2) event.preventDefault();
    suppressMenu = false;
  });
}

// At zero gap a run shares one clip so slashes tile across cell boundaries.
function drawShadeRun(c, x, y, columns, cw, ch, color, gapLevel) {
  const { gx, gy } = cellGaps(cw, ch, gapLevel);
  c.save();
  c.beginPath();
  if (gx || gy) {
    for (let i = 0; i < columns; i++) c.rect(x + i * cw + gx, y + gy, cw - 2 * gx, ch - 2 * gy);
  } else {
    c.rect(x, y, columns * cw, ch);
  }
  c.clip();
  c.strokeStyle = color;
  c.lineWidth = 1;
  c.lineCap = 'butt';
  c.beginPath();
  const overhang = cw / ch;
  for (let i = 0; i <= columns; i++) {
    const top = x + (i + 0.5) * cw;
    c.moveTo(top + overhang, y - 1);
    c.lineTo(top - cw - overhang, y + ch + 1);
  }
  c.stroke();
  c.restore();
}

let globalTouchSuppressInstalled = false;
let suppressGlobalClickUntil = 0;
let suppressGlobalContextUntil = 0;

function ensureGlobalTouchSuppress() {
  if (globalTouchSuppressInstalled || typeof window === 'undefined') return;
  globalTouchSuppressInstalled = true;
  window.addEventListener('pointerdown', () => {
    suppressGlobalClickUntil = 0;
  }, true);
  window.addEventListener('click', (e) => {
    if (Date.now() < suppressGlobalClickUntil && e.isTrusted) {
      suppressGlobalClickUntil = 0;
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
  window.addEventListener('contextmenu', (e) => {
    if (Date.now() < suppressGlobalContextUntil) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  }, true);
}

const FM_PERF_COUNTERS = new Map();

function fmPerfEntry(id, geometryVersion = 0) {
  let rec = FM_PERF_COUNTERS.get(id);
  if (!rec) {
    rec = {
      id,
      geometryVersion,
      renders: 0,
      skippedRenders: 0,
      layoutCalls: 0,
      paintCalls: 0,
      dirtyRowPaints: 0,
      patchCalls: 0,
      patchSkips: 0,
    };
    FM_PERF_COUNTERS.set(id, rec);
  } else {
    rec.geometryVersion = geometryVersion;
  }
  return rec;
}

function fmRunsEqual(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const ra = a[i];
    const rb = b[i];
    if (ra === rb) continue;
    if (!ra || !rb) return false;
    if (
      ra.text !== rb.text ||
      ra.color !== rb.color ||
      ra.bg !== rb.bg ||
      ra.alpha !== rb.alpha ||
      Boolean(ra.bold) !== Boolean(rb.bold) ||
      Boolean(ra.italic) !== Boolean(rb.italic) ||
      Boolean(ra.strike) !== Boolean(rb.strike) ||
      Boolean(ra.underline) !== Boolean(rb.underline) ||
      Boolean(ra.decoration) !== Boolean(rb.decoration)
    ) {
      return false;
    }
  }
  return true;
}

function fmFlatArrayEqual(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function fmArtLinesEqual(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const la = a[i];
    const lb = b[i];
    if (la === lb) continue;
    if (typeof la === 'string' || typeof lb === 'string') return false;
    if (!la || !lb || la.text !== lb.text || la.color !== lb.color || la.alpha !== lb.alpha) return false;
  }
  return true;
}

function fmMenuOptionsEqual(a, b) {
  if (a === b) return true;
  if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    const oa = a[i];
    const ob = b[i];
    if (oa === ob) continue;
    if (!oa || !ob || oa.text !== ob.text || Boolean(oa.disabled) !== Boolean(ob.disabled) || oa.intent !== ob.intent) {
      return false;
    }
  }
  return true;
}

function fmSelectionRegionEqual(a, b) {
  if (a.headerY !== b.headerY || a.footerY !== b.footerY || a.footerEndY !== b.footerEndY ||
      Boolean(a.alignRight) !== Boolean(b.alignRight) || a.railX !== b.railX ||
      a.msgNum !== b.msgNum || a.entryId !== b.entryId) {
    return false;
  }
  if (!fmFlatArrayEqual(a.frameRows, b.frameRows)) return false;
  if (a.rows === b.rows) return true;
  if (!Array.isArray(a.rows) || !Array.isArray(b.rows) || a.rows.length !== b.rows.length) return false;
  for (let i = 0; i < a.rows.length; i++) {
    const ra = a.rows[i];
    const rb = b.rows[i];
    if (ra === rb) continue;
    if (!ra || !rb || ra.y !== rb.y || ra.startX !== rb.startX || ra.endX !== rb.endX) return false;
  }
  return true;
}

function fmInlineActionEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    a.key === b.key &&
    a.text === b.text &&
    a.shortText === b.shortText &&
    a.label === b.label &&
    a.color === b.color &&
    a.hoverColor === b.hoverColor &&
    a.intent === b.intent &&
    Boolean(a.keepSelection) === Boolean(b.keepSelection)
  );
}

function fmItemVisuallyEqual(a, b) {
  if (a === b) return true;
  if (!a || !b) return false;
  if (
    a.id !== b.id ||
    a.type !== b.type ||
    a.x !== b.x ||
    a.y !== b.y ||
    a.width !== b.width ||
    a.height !== b.height ||
    a.text !== b.text ||
    a.color !== b.color ||
    a.bg !== b.bg ||
    a.alpha !== b.alpha ||
    Boolean(a.bold) !== Boolean(b.bold) ||
    Boolean(a.disabled) !== Boolean(b.disabled) ||
    a.title !== b.title ||
    a.titleColor !== b.titleColor ||
    a.hoverColor !== b.hoverColor ||
    a.borderColor !== b.borderColor ||
    a.placeholder !== b.placeholder ||
    a.placeholderColor !== b.placeholderColor ||
    a.value !== b.value ||
    a.heldText !== b.heldText ||
    a.inputType !== b.inputType ||
    Boolean(a.sharp) !== Boolean(b.sharp) ||
    Boolean(a.framed) !== Boolean(b.framed) ||
    a.fill !== b.fill ||
    a.char !== b.char ||
    a.axis !== b.axis ||
    Boolean(a.hoverOnly) !== Boolean(b.hoverOnly) ||
    Boolean(a.hitOnly) !== Boolean(b.hitOnly) ||
    a.marquee !== b.marquee ||
    a.marqueeWidth !== b.marqueeWidth ||
    a.ellipsis !== b.ellipsis ||
    Boolean(a.wrap) !== Boolean(b.wrap) ||
    Boolean(a.compact) !== Boolean(b.compact) ||
    a.buttonSurface !== b.buttonSurface ||
    a.buttonColor !== b.buttonColor ||
    a.buttonGroup !== b.buttonGroup ||
    a.hoverGroup !== b.hoverGroup ||
    a.intent !== b.intent ||
    a.underline !== b.underline ||
    a.nativeText !== b.nativeText ||
    a.inkBg !== b.inkBg ||
    a.inkHalo !== b.inkHalo ||
    a.textBg !== b.textBg ||
    Boolean(a.hidden) !== Boolean(b.hidden) ||
    Boolean(a.inactive) !== Boolean(b.inactive) ||
    Boolean(a.locked) !== Boolean(b.locked) ||
    a.src !== b.src ||
    a.contentRows !== b.contentRows ||
    a.contentCols !== b.contentCols ||
    a.railPosition !== b.railPosition ||
    a.background !== b.background
  ) {
    return false;
  }
  if (a.type === 'rich') return fmRunsEqual(a.runs, b.runs);
  if (a.type === 'box') return fmFlatArrayEqual(a.dividers, b.dividers);
  if (a.type === 'art') return fmArtLinesEqual(a.lines, b.lines);
  if (a.type === 'menu') return fmMenuOptionsEqual(a.options, b.options);
  if (a.type === 'selectionRegion') return fmSelectionRegionEqual(a, b);
  if (a.type === 'selectableText') return fmFlatArrayEqual(a.lines, b.lines);
  if (a.type === 'textarea') return Boolean(a.richTokens) === Boolean(b.richTokens) && fmInlineActionEqual(a.inlineAction, b.inlineAction);
  return true;
}

function fmItemsVisuallyEqual(prev, next) {
  if (!Array.isArray(prev) || !Array.isArray(next) || prev.length !== next.length) return false;
  for (let i = 0; i < prev.length; i++) {
    if (!fmItemVisuallyEqual(prev[i], next[i])) return false;
  }
  return true;
}

/** Fixed-cell canvas surface; all coordinates and widths are integer cells. */
export class FrameMono {
  static getPerfCounters() {
    const out = {};
    for (const [id, rec] of FM_PERF_COUNTERS) {
      out[id] = { ...rec };
    }
    return out;
  }

  static resetPerfCounters() {
    for (const rec of FM_PERF_COUNTERS.values()) {
      rec.renders = 0;
      rec.skippedRenders = 0;
      rec.layoutCalls = 0;
      rec.paintCalls = 0;
      rec.dirtyRowPaints = 0;
      rec.patchCalls = 0;
      rec.patchSkips = 0;
    }
  }

  constructor({
    columns = 76,
    rows = 34,
    cellWidth = 8,
    cellHeight = 14,
    fontSize = 12,
    fontFamily = '"PT Mono", monospace',
    boxGap = 2,
    palette = {},
    label = 'text interface',
    perfId = '',
    onBeforeCells = null,
    isBeforeCellsActive = null,
    scrollHost = null,
    scrollAxis = 'y',
    viewportRows = rows,
    viewportCols = columns,
    buttonSurface = null,
    buttonColor = null,
  } = {}) {
    this.grid = new Grid(columns, rows);
    for (const value of [cellWidth, cellHeight, fontSize]) {
      if (!Number.isFinite(value) || value <= 0) throw new RangeError('invalid font metrics');
    }
    Object.assign(this, {
      columns,
      rows,
      cellWidth,
      cellHeight,
      fontSize,
      fontFamily,
      boxGap: Math.max(0, Math.min(4, Number.isFinite(Number(boxGap)) ? Math.round(Number(boxGap)) : 2)),
      onBeforeCells,
      isBeforeCellsActive,
      scrollHost,
      scrollAxis,
      viewportRows,
      viewportCols,
      buttonSurface,
      buttonColor,
    });
    this._perfId = String(perfId || label || 'root');
    this._geometryVersion = 0;
    this._visualDirty = true;
    this._lastRenderGeomVer = -1;
    this._lastVisualSig = '';
    this._itemIndexById = new Map();
    this.palette = { ...defaults, ...palette };
    this.items = [];
    this.nodes = new Map();
    this.focused = null;
    this._focusFromPointer = false;
    this._pointerFocusing = false;
    this.hovered = null;
    this.hoveredGroup = null;
    this.scale = 1;
    this.disposed = false;
    this.inputUnderlines = [];
    this.overlayScrim = null;
    this._overlayActive = false;
    this._prevFocusBeforeOverlay = null;
    this._overlayInertNodes = new Set();
    this._laidOutStart = 0;
    this._laidOutEnd = 0;
    this._writtenStart = 0;
    this._writtenEnd = 0;
    this._selStartRow = 0;
    this._selEndRow = 0;
    this._selSig = '';
    this.selectionRegions = [];
    this._pointerDown = false;
    this._clickAction = null;
    this._selDrag = null;
    this._selAnchorRegion = null;
    this._selSyncDeferred = false;

    this.element = document.createElement('div');
    this.element.className = 'fm';
    this.element.setAttribute('role', 'group');
    this.element.setAttribute('aria-label', label);
    this.canvas = document.createElement('canvas');
    this.canvas.setAttribute('aria-hidden', 'true');
    this.layer = document.createElement('div');
    this.layer.className = 'fm-layer';

    const styleHref = new URL('./style.css', import.meta.url).href;
    let existingStyle = document.querySelector(`link[href="${styleHref}"]`);
    if (!existingStyle) {
      const style = document.createElement('link');
      style.rel = 'stylesheet';
      style.href = styleHref;
      this.styleReady = new Promise((resolve) => {
        style.onload = resolve;
        style.onerror = resolve;
      });
      document.head.append(style);
    } else {
      this.styleReady = Promise.resolve();
    }

    this.selection = document.createElement('pre');
    this.selection.className = 'fm-select';
    this.selection.setAttribute('aria-hidden', 'true');
    this.selectionText = document.createTextNode('');
    this.selection.append(this.selectionText);
    this.element.append(this.canvas, this.layer, this.selection);
    this.context = this.canvas.getContext('2d');
    this.applyFontVars();
    this.applyPaletteVars();

    this.pressed = null;
    this.middlePressId = null;
    this.touchHold = null;
    this.touchHoldTimer = null;
    this.touchMarquee = null;
    this.touchMarqueeTimer = null;
    this._suppressNextClick = 0;
    this._suppressNextContextMenu = 0;
    ensureGlobalTouchSuppress();
    this.cancelTouchHold = () => {
      clearTimeout(this.touchHoldTimer);
      this.touchHoldTimer = null;
      this.touchHold = null;
      this.selection.style.userSelect = '';
      this.selection.style.webkitUserSelect = '';
      this.selection.style.webkitTouchCallout = '';
    };
    this.cancelTouchMarquee = () => {
      clearTimeout(this.touchMarqueeTimer);
      this.touchMarqueeTimer = null;
      if (this.touchMarquee?.active) {
        this.setMarqueeTarget(null);
      }
      this.touchMarquee = null;
      this.selection.style.userSelect = '';
      this.selection.style.webkitUserSelect = '';
    };
    if (this.scrollHost) {
      this.onHostScroll = () => {
        if (this.touchHold) this.cancelTouchHold();
        if (this.touchMarquee) this.cancelTouchMarquee();
      };
      this.scrollHost.addEventListener('scroll', this.onHostScroll, { passive: true });
    }
    this.element.addEventListener('mousedown', (e) => {
      if (!this.isSurfaceTarget(e.target)) return;
      // Keep single, double, and triple clicks on actions from selecting text.
      if (e.button === 0 && !e.shiftKey) {
        const { x, y } = this.cellAt(e);
        if (this.isActionHit(this.hitAt(x, y))) e.preventDefault();
        return;
      }
      if (e.button !== 1) return;
      const { x, y } = this.cellAt(e);
      const hit = this.hitAt(x, y);
      if (hit && !hit.disabled && hit.onSecondaryActivate) {
        e.preventDefault();
      }
    });
    this.element.addEventListener('pointerdown', (e) => {
      if (!this.isSurfaceTarget(e.target)) return;
      this._clickAction = null;
      if (e.button === 1) {
        const { x, y } = this.cellAt(e);
        const hit = this.hitAt(x, y);
        if (hit && !hit.disabled && hit.onSecondaryActivate) {
          this._pointerDown = true;
          this.middlePressId = hit.id;
          this.pressed = { id: hit.id };
          this.paint();
        } else {
          this.middlePressId = null;
        }
        return;
      }
      if (e.button !== 0) return;
      const { x, y } = this.cellAt(e);
      const hit = this.hitAt(x, y);
      const isAction = !e.shiftKey && this.isActionHit(hit);
      if (isAction) {
        this._pointerDown = true;
        this._clickAction = hit.menuIndex !== undefined
          ? { menuIndex: hit.menuIndex }
          : { id: hit.id, buttonGroup: hit.buttonGroup ?? null };
        this.pressed = hit.menuIndex !== undefined ? { menuIndex: hit.menuIndex } : { id: hit.id };
        this.paint();
      }
      if (!isAction && e.pointerType !== 'touch' && !this.hasTextRegions) {
        if (this._selSyncTimer) {
          clearTimeout(this._selSyncTimer);
          this._selSyncTimer = null;
          this.syncSelection();
        }
        this._pointerDown = true;
        if (!this.selectionRegions.length) {
          this._selDrag = null;
          this._selAnchorRegion = null;
          this.setSelectionTextOnly(false);
        } else if (e.shiftKey && this._selAnchorRegion && this.hasActiveSelection()) {
          this._selDrag = { region: this._selAnchorRegion };
          this.setSelectionTextOnly(isPointInSelectionDragZone(this._selAnchorRegion, x, y));
        } else {
          const region = this.selectionRegionForStart(x, y);
          this._selAnchorRegion = region;
          this._selDrag = { region };
          this.setSelectionTextOnly(Boolean(region));
        }
      } else if (!isAction) {
        this._pointerDown = true;
        this._selDrag = null;
        this._selAnchorRegion = null;
        this.setSelectionTextOnly(false);
      }
      if (e.pointerType === 'touch' || e.pointerType === 'pen') {
        this.cancelTouchHold();
        this.cancelTouchMarquee();
        if (hit && !hit.disabled && hit.onSecondaryActivate) {
          this.selection.style.userSelect = 'none';
          this.selection.style.webkitUserSelect = 'none';
          this.selection.style.webkitTouchCallout = 'none';
          const th = { id: hit.id, pointerId: e.pointerId, clientX: e.clientX, clientY: e.clientY, fired: false };
          this.touchHold = th;
          this.touchHoldTimer = setTimeout(() => {
            if (this.disposed || this.touchHold !== th) return;
            th.fired = true;
            const until = Date.now() + 700;
            this._suppressNextClick = until;
            this._suppressNextContextMenu = until;
            suppressGlobalClickUntil = until;
            suppressGlobalContextUntil = until;
            try { window.getSelection()?.removeAllRanges(); } catch {}
            if (this.pressed) {
              this.pressed = null;
              this.paint();
            }
            const current = this.items.find((i) => i.id === th.id);
            this.cancelTouchHold();
            if (current && !current.disabled) current.onSecondaryActivate?.(e);
          }, 420);
        } else {
          const mHit = this.marqueeAt(x, y);
          if (mHit) {
            this.selection.style.userSelect = 'none';
            this.selection.style.webkitUserSelect = 'none';
            const tm = { clientX: e.clientX, clientY: e.clientY, item: mHit, active: false };
            this.touchMarquee = tm;
            this.touchMarqueeTimer = setTimeout(() => {
              if (this.disposed || this.touchMarquee !== tm) return;
              tm.active = true;
              this._suppressNextClick = Date.now() + 600;
              try { window.getSelection()?.removeAllRanges(); } catch {}
              if (this.pressed) this.pressed = null;
              this.setMarqueeTarget(tm.item, true);
            }, 260);
          }
        }
      }
    });
    this.element.addEventListener('pointerup', (e) => {
      if (!this.isSurfaceTarget(e.target)) return;
      if (e.button !== 1 || !this.middlePressId) return;
      const pressId = this.middlePressId;
      this.middlePressId = null;
      const { x, y } = this.cellAt(e);
      const hit = this.hitAt(x, y);
      if (hit && !hit.disabled && hit.onSecondaryActivate && hit.id === pressId) {
        e.preventDefault();
        e.stopPropagation();
        hit.onSecondaryActivate(e);
      }
    });
    this.element.addEventListener('auxclick', (e) => {
      if (!this.isSurfaceTarget(e.target)) return;
      if (e.button !== 1) return;
      const { x, y } = this.cellAt(e);
      const hit = this.hitAt(x, y);
      if (hit && !hit.disabled && hit.onSecondaryActivate) {
        e.preventDefault();
        e.stopPropagation();
      }
    });
    this.element.addEventListener('contextmenu', (e) => {
      if (!this.isSurfaceTarget(e.target)) return;
      if (this.touchMarquee || this.touchHold || Date.now() < this._suppressNextContextMenu) {
        e.preventDefault();
        return;
      }
      const { x, y } = this.cellAt(e);
      const hit = this.hitAt(x, y);
      const handler = hit && !hit.disabled ? (hit.onContextMenu || hit.onSecondaryActivate) : null;
      if (handler) {
        e.preventDefault();
        e.stopPropagation();
        if (e.pointerType !== 'touch') handler(e);
      }
    });
    this.releaseHold = (e) => {
      this._pointerDown = false;
      if (e?.type !== 'pointerup') this._clickAction = null;
      this.middlePressId = null;
      if (this._selDrag || this._selSyncDeferred) {
        this._selDrag = null;
        if (this._selSyncDeferred) {
          this._selSyncDeferred = false;
          this.scheduleSyncSelection();
        }
      }
      if (this.touchHold) {
        if (this.touchHold.fired) {
          const until = Date.now() + 700;
          this._suppressNextClick = until;
          this._suppressNextContextMenu = until;
        }
        this.cancelTouchHold();
      }
      if (this.touchMarquee) {
        if (this.touchMarquee.active) this._suppressNextClick = Date.now() + 500;
        this.cancelTouchMarquee();
      }
      if (e?.type === 'blur') this.clearHover();
      if (this.pressed) {
        this.pressed = null;
        this.paint();
      }
    };
    window.addEventListener('pointerup', this.releaseHold);
    window.addEventListener('pointercancel', this.releaseHold);
    window.addEventListener('blur', this.releaseHold);
    this.onWindowPointerMove = (e) => {
      if (!this._selDrag || e.pointerType === 'touch') return;
      if ((e.buttons & 1) === 0) {
        this._pointerDown = false;
        this._selDrag = null;
        if (this._selSyncDeferred) {
          this._selSyncDeferred = false;
          this.scheduleSyncSelection();
        }
        return;
      }
      const { region } = this._selDrag;
      if (!region) {
        this.setSelectionTextOnly(false);
        return;
      }
      const { x, y } = this.cellAt(e);
      this.setSelectionTextOnly(isPointInSelectionDragZone(region, x, y));
    };
    window.addEventListener('pointermove', this.onWindowPointerMove);
    this.onWindowKeyDown = (e) => {
      if (!this.selectionRegions.length) return;
      if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'a' || e.key === 'A')) {
        const tag = document.activeElement?.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || document.activeElement?.isContentEditable) return;
        this.setSelectionTextOnly(false);
        this._selAnchorRegion = null;
      }
    };
    window.addEventListener('keydown', this.onWindowKeyDown);
    this.onSelectionChange = () => {
      if (!this._selDrag && this._selAnchorRegion && !this.hasActiveSelection()) {
        this._selAnchorRegion = null;
      }
    };
    document.addEventListener('selectionchange', this.onSelectionChange);
    this.onSelectionCopy = (e) => {
      if (!this.selection.classList.contains('fm-text-only')) return;
      const sel = window.getSelection();
      if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return;
      const range = sel.getRangeAt(0);
      if (!this.selection.contains(range.commonAncestorContainer)) return;
      const cleaned = this.extractCleanSelectionText(range);
      if (cleaned !== null && e.clipboardData) {
        e.clipboardData.setData('text/plain', cleaned);
        e.preventDefault();
      }
    };
    this.selection.addEventListener('copy', this.onSelectionCopy);
    this.releaseKey = (e) => {
      if (e.key === ' ' || e.key === 'Enter') this.releaseHold();
    };
    window.addEventListener('keyup', this.releaseKey);

    this.element.addEventListener('pointermove', (e) => {
      if (!this.isSurfaceTarget(e.target)) {
        this.clearHover();
        return;
      }
      if (e.pointerType === 'touch' || e.pointerType === 'pen') {
        if (this.touchHold && e.pointerId === this.touchHold.pointerId) {
          const dist = Math.hypot(e.clientX - this.touchHold.clientX, e.clientY - this.touchHold.clientY);
          if (dist > 10) this.cancelTouchHold();
        }
        if (this.touchMarquee) {
          const dist = Math.hypot(e.clientX - this.touchMarquee.clientX, e.clientY - this.touchMarquee.clientY);
          if ((!this.touchMarquee.active && dist > 10) || (this.touchMarquee.active && dist > 32)) {
            this.cancelTouchMarquee();
          }
        }
        return;
      }
      const { x, y } = this.cellAt(e);
      const prevHoverGroup = this.hoveredGroup;
      let hit = this.hitAt(x, y, true);
      let nextHoverGroup = hit?.hoverGroup ?? null;
      if (nextHoverGroup && nextHoverGroup !== prevHoverGroup) {
        this.hoveredGroup = nextHoverGroup;
        hit = this.hitAt(x, y);
        nextHoverGroup = hit?.hoverGroup ?? nextHoverGroup;
      }
      this.element.style.cursor = this.selection.style.cursor = hit
        ? hit.type === 'input' || hit.type === 'textarea'
          ? 'text'
          : 'pointer'
        : this.selectionRegions.length && this.selectionRegionForStart(x, y)
          ? 'text'
          : 'default';
      const nextHover = hit?.id ?? null;
      const nextMenuHover = hit?.menuIndex ?? null;
      const mHit = this.marqueeAt(x, y);
      this.setMarqueeTarget(mHit);
      if (nextHover !== this.hovered || nextMenuHover !== this.menuHover || nextHoverGroup !== prevHoverGroup) {
        this.hovered = nextHover;
        this.hoveredGroup = nextHoverGroup;
        this.menuHover = nextMenuHover;
        this.paint();
      }
    });
    this.element.addEventListener('pointerleave', () => this.clearHover());
    this.element.addEventListener('click', (e) => {
      if (!this.isSurfaceTarget(e.target)) return;
      const action = this._clickAction;
      this._clickAction = null;
      if (this._suppressNextClick && Date.now() < this._suppressNextClick) {
        this._suppressNextClick = 0;
        return;
      }
      if (!action && !window.getSelection()?.isCollapsed) return;
      const { x, y } = this.cellAt(e);
      const hit = this.hitAt(x, y);
      if (!hit) return;
      if (action) {
        const same = hit.menuIndex !== undefined
          ? hit.menuIndex === action.menuIndex
          : hit.id === action.id || (Boolean(action.buttonGroup) && hit.buttonGroup === action.buttonGroup);
        if (!same) return;
      }
      if (hit.menuIndex !== undefined) {
        this.menu?.children[hit.menuIndex]?.click();
        return;
      }
      const el = this.nodes.get(hit.id)?.el;
      if (!el || el.disabled) return;
      const isTextField = el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || Boolean(el.isContentEditable);
      if (isTextField) {
        this._pointerFocusing = false;
        el.focus({ preventScroll: true });
      } else if (hit.hoverOnly) {
        if (this.focused === hit.id && typeof el.blur === 'function') el.blur();
        el.click();
      } else {
        this._pointerFocusing = true;
        try {
          el.focus({ preventScroll: true });
        } finally {
          this._pointerFocusing = false;
        }
        el.click();
      }
    });

    if (!this.context) throw new Error('Canvas 2D is unavailable');
    this.resize();
    this.onWindowResize = () => this.resize();
    window.addEventListener('resize', this.onWindowResize);
    this.onOutside = (e) => {
      if (!this.menu) return;
      if (this.menu.contains(e.target)) return;
      if (e.target === this.menuTrigger) return;
      if (this.isSurfaceTarget(e.target)) {
        const { x, y } = this.cellAt(e);
        const hit = this.hitAt(x, y);
        if (hit && (hit.menuIndex !== undefined || hit.id === this.menuId)) return;
      }
      this.closeMenu();
    };
    document.addEventListener('pointerdown', this.onOutside, true);
    this.onKey = (e) => {
      if (e.key === 'Escape' && this.menu) {
        e.preventDefault();
        this.closeMenu(true);
      }
    };
    this.element.addEventListener('keydown', this.onKey);
    this.fontReady = this.styleReady
      .then(() =>
        Promise.allSettled([
          document.fonts?.load(`${this.fontSize}px "PT Mono"`),
          document.fonts?.load(`${this.fontSize}px ${this.fontFamily}`),
        ])
      )
      .then(() => {
        if (!this.disposed) {
          this.updateSelectionLetterSpacing();
          this.paint();
        }
      });
  }

  displayText(item) {
    const held = !item.disabled && (this.pressed?.id === item.id || (item.type === 'menu' && this.menuId === item.id));
    if (held && item.heldText !== undefined) return item.heldText;
    if (item.type === 'menu') {
      const label = buttonText(item.text ?? '', false, true).slice(1, -1);
      if (item.id === this.menuId && this.menuInfo) {
        const { openUp, openLeft, branchX } = this.menuInfo;
        if (openLeft) {
          const width = branchX - item.x;
          const prefix = fitText(' '.repeat(this.actionOffset(item) + 1) + label, width, item.ellipsis ?? true);
          return prefix + ' '.repeat(Math.max(0, width - textWidth(prefix))) + (openUp ? '╯' : '╮');
        }
        const corner = openUp ? '╰' : '╭';
        return corner + label;
      }
      return '(' + label + ')';
    }
    return buttonText(item.text ?? '', held);
  }

  actionOffset() {
    return 0;
  }

  actionWidth(item) {
    const disp = this.displayText(item);
    const text = fitButtonText(
      disp,
      item.width ?? Math.max(1, textWidth(disp)),
      item.ellipsis ?? true
    );
    return item.fullHitWidth && item.width ? item.width : textWidth(text.trimEnd());
  }

  marqueeText(item) {
    if (!item) return '';
    return ['button', 'link', 'menu'].includes(item.type) ? this.displayText(item) : String(item.text ?? '');
  }

  isMarqueeItem(item) {
    if (!item || item.marquee === false || item.wrap || item.hitOnly || (item.height ?? 1) > 1) return false;
    if (!['text', 'button', 'link'].includes(item.type)) return false;
    const clipW = item.marqueeWidth ?? item.width;
    if (!clipW || clipW < 2) return false;
    const txt = this.marqueeText(item);
    if (!txt || /^[\s─━═│┃┆┄╭╮╰╯┌┐└┘├┤┬┴┼]+$/.test(txt)) return false;
    return textWidth(txt) > clipW;
  }

  cellAt(event) {
    const r = this.element.getBoundingClientRect();
    const scale = r.width / (this.columns * this.cellWidth) || 1;
    return {
      x: Math.floor((event.clientX - r.left) / scale / this.cellWidth),
      y: Math.floor((event.clientY - r.top) / scale / this.cellHeight),
    };
  }

  marqueeAt(x, y) {
    for (let k = this.items.length - 1; k >= 0; k--) {
      const i = this.items[k];
      if (y < i.y || y >= i.y + (i.height ?? 1)) continue;
      const hitW = i.width ?? i.marqueeWidth ?? 1;
      if (x >= i.x && x < i.x + hitW && this.isMarqueeItem(i)) return i;
    }
    return null;
  }

  setMarqueeTarget(item, immediate = false) {
    const nextId = item?.id ?? null;
    if (nextId === this.marqueeId) return;
    clearInterval(this.marqueeTimer);
    this.marqueeTimer = null;
    clearTimeout(this.touchMarqueeTimer);
    this.touchMarqueeTimer = null;
    this.marqueeId = nextId;
    this.marqueeOffset = 0;
    this.marqueeDir = 1;
    this.marqueePause = immediate ? 0 : 4;
    if (!item) {
      this.paint();
      return;
    }
    const clipW = item.marqueeWidth ?? item.width ?? 1;
    const rawText = this.marqueeText(item);
    const isAction = ['button', 'link', 'menu'].includes(item.type);
    const enclosed = isAction && clipW >= 3 && rawText.startsWith('(') && rawText.endsWith(')');
    const innerClipW = enclosed ? clipW - 2 : clipW;
    const gs = glyphs(enclosed ? rawText.slice(1, -1) : rawText);
    let maxShift = 0;
    while (maxShift < gs.length && textWidth(gs.slice(maxShift).join('')) > innerClipW) {
      maxShift++;
    }
    this.paint();
    if (maxShift <= 0) return;
    this.marqueeTimer = setInterval(() => {
      if (this.disposed || this.marqueeId !== nextId) {
        clearInterval(this.marqueeTimer);
        this.marqueeTimer = null;
        return;
      }
      if (this.marqueePause > 0) {
        this.marqueePause--;
        return;
      }
      this.marqueeOffset += this.marqueeDir;
      if (this.marqueeOffset >= maxShift) {
        this.marqueeOffset = maxShift;
        this.marqueeDir = -1;
        this.marqueePause = 7;
      } else if (this.marqueeOffset <= 0) {
        this.marqueeOffset = 0;
        this.marqueeDir = 1;
        this.marqueePause = 6;
      }
      this.paint();
    }, 115);
  }

  isItemHoverVisible(item) {
    if (!item?.hoverOnly) return true;
    const grp = item.hoverGroup ?? item.id;
    return (
      this.hovered === item.id ||
      (this.focused === item.id && !this._focusFromPointer && this.nodes.get(item.id)?.el.matches(':focus-visible')) ||
      this.menuId === item.id ||
      (this.hoveredGroup !== null && this.hoveredGroup === grp)
    );
  }

  isActionHit(hit) {
    return Boolean(hit && (hit.menuIndex !== undefined || hit.type === 'button' || hit.type === 'link' || hit.type === 'menu'));
  }

  isSurfaceTarget(target) {
    return target === this.element || Boolean(target && this.selection.contains(target));
  }

  clearHover() {
    if (!this.touchMarquee?.active) this.setMarqueeTarget(null);
    this.element.style.cursor = 'default';
    this.selection.style.cursor = 'default';
    if (this.hovered !== null || this.menuHover !== null || this.hoveredGroup !== null) {
      this.hovered = null;
      this.hoveredGroup = null;
      this.menuHover = null;
      this.paint();
    }
  }

  hitAt(x, y, includeHoverOnly = false) {
    if (this.menuInfo) {
      const m = this.menuInfo;
      if (x >= m.x && x < m.x + m.width && y >= m.y && y < m.y + Math.min(m.visibleRows, m.options.length)) {
        const index = y - m.y + (m.offset ?? 0);
        const option = m.options[index];
        if (!option) return null;
        const label = menuOptionLabel(m, option);
        return !option.disabled && x >= label.x && x < label.x + textWidth(label.text) ? { menuIndex: index } : null;
      }
    }
    for (let k = this.items.length - 1; k >= 0; k--) {
      const i = this.items[k];
      const t = i.type;
      if (
        (t === 'button' || t === 'link' || t === 'menu' || t === 'input' || t === 'textarea') &&
        !i.disabled &&
        !this.nodes.get(i.id)?.el?.inert &&
        (includeHoverOnly || this.isItemHoverVisible(i)) &&
        y >= i.y &&
        y < i.y + (i.height ?? 1) &&
        x >= i.x + this.actionOffset(i) &&
        x < i.x + (t === 'input' || t === 'textarea' ? i.width : this.actionWidth(i))
      ) {
        return i;
      }
    }
    return undefined;
  }

  visibleRowBounds(bufferRows = 24) {
    if (!this.scrollHost) {
      return { startRow: 0, endRow: this.rows, visStart: 0, visEnd: this.rows };
    }
    const ch = this.cellHeight || 1;
    const hostH = this.scrollHost.clientHeight || (this.viewportRows ?? this.rows) * ch;
    const visRows = Math.min(this.rows, Math.max(4, Math.ceil(hostH / ch) + 2));
    const visStart = Math.max(0, Math.min(Math.max(0, this.rows - visRows), Math.floor(this.scrollHost.scrollTop / ch)));
    const visEnd = Math.min(this.rows, visStart + visRows);
    const startRow = Math.max(0, visStart - bufferRows);
    const endRow = Math.min(this.rows, visEnd + bufferRows);
    return { startRow, endRow, visStart, visEnd };
  }

  reconcileVirtualNodes(startRow, endRow) {
    const keepIds = new Set();
    const selection = this.hasTextRegions ? window.getSelection() : null;
    const range = selection?.rangeCount && !selection.isCollapsed ? selection.getRangeAt(0) : null;
    for (let k = 0; k < this.items.length; k++) {
      const item = this.items[k];
      const t = item.type;
      if (t === 'art' || t === 'box' || t === 'vline' || t === 'line' || t === 'text' || t === 'rich' || t === 'selectionRegion') continue;
      const ih = item.height ?? 1;
      const inRange = item.y + ih > startRow && item.y < endRow;
      const pinned = item.id === this.focused || item.id === this.menuId || t === 'scroll' || t === 'overlay';
      const region = !inRange && range && t === 'selectableText' && this.nodes.get(item.id)?.el;
      if (inRange || pinned || (region && range.intersectsNode(region))) {
        keepIds.add(item.id);
        this.reconcile(item);
      }
    }
    for (const [id, entry] of this.nodes) {
      if (!keepIds.has(id)) {
        entry.richController?.dispose(); entry.view?.dispose();
        entry.caretMirror?.remove();
        entry.inlineActionEl?.remove();
        entry.ink?.remove();
        entry.rail?.remove();
        entry.scrim?.remove();
        entry.el.remove();
        this.nodes.delete(id);
      }
    }
  }

  syncVirtualWindow(force = false) {
    if (!this.scrollHost || this.disposed) return false;
    const { startRow, endRow, visStart, visEnd } = this.visibleRowBounds(24);
    const margin = 4;
    const needRelayout =
      force ||
      this._laidOutEnd <= this._laidOutStart ||
      visStart < this._laidOutStart + (this._laidOutStart > 0 ? margin : 0) ||
      visEnd > this._laidOutEnd - (this._laidOutEnd < this.rows ? margin : 0);
    if (!needRelayout) return false;
    this.reconcileVirtualNodes(startRow, endRow);
    this.layoutCells();
    return true;
  }

  scheduleSyncSelection() {
    if (this._selSyncTimer) return;
    this._selSyncTimer = setTimeout(() => {
      this._selSyncTimer = null;
      if (!this.disposed) this.syncSelection();
    }, 350);
  }

  setSelectionTextOnly(enabled) {
    this.selection.classList.toggle('fm-text-only', Boolean(enabled));
  }

  hasActiveSelection() {
    const sel = typeof window !== 'undefined' ? window.getSelection() : null;
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return false;
    return this.selection.contains(sel.anchorNode) && this.selection.contains(sel.focusNode);
  }

  clearSelection() {
    if (!this.hasActiveSelection()) return false;
    try {
      window.getSelection()?.removeAllRanges();
    } catch {}
    this._selAnchorRegion = null;
    return true;
  }

  getSelectionInfo() {
    if (!this.hasActiveSelection()) return null;
    const sel = window.getSelection();
    if (!sel || sel.rangeCount === 0 || sel.isCollapsed) return null;
    const range = sel.getRangeAt(0);
    if (!this.selection.contains(range.commonAncestorContainer)) return null;
    const rawText = this.selectionRegions.length
      ? this.extractCleanSelectionText(range)
      : sel.toString();
    const text = String(rawText || '').replace(/\r\n?/g, '\n').trim();
    if (!text) return null;

    const countNewlines = (str) => {
      let n = 0;
      for (let k = 0; k < str.length; k++) if (str.charCodeAt(k) === 10) n++;
      return n;
    };
    const baseRow = this._selStartRow || 0;
    let startRow = baseRow;
    let endRow = baseRow;
    try {
      const preStart = document.createRange();
      preStart.selectNodeContents(this.selection);
      preStart.setEnd(range.startContainer, range.startOffset);
      startRow = baseRow + countNewlines(preStart.toString());

      const preEnd = document.createRange();
      preEnd.selectNodeContents(this.selection);
      preEnd.setEnd(range.endContainer, range.endOffset);
      endRow = baseRow + countNewlines(preEnd.toString());
    } catch {}
    if (endRow < startRow) endRow = startRow;

    let region = null;
    const regions = this.selectionRegions || [];
    const spans = (r, row) => {
      const rStart = Math.min(r.headerY ?? r.y, r.y);
      const rEnd = Math.max(r.footerEndY ?? r.footerY ?? r.y + (r.height ?? 1), r.y + (r.height ?? 1));
      return row >= rStart && row < rEnd;
    };
    const overlaps = (r) => {
      const rStart = Math.min(r.headerY ?? r.y, r.y);
      const rEnd = Math.max(r.footerEndY ?? r.footerY ?? r.y + (r.height ?? 1), r.y + (r.height ?? 1));
      return rEnd > startRow && rStart <= endRow;
    };
    for (const r of regions) {
      if (startRow >= r.y && startRow < (r.footerY ?? r.y + (r.height ?? 1))) {
        region = r;
        break;
      }
    }
    if (!region && this._selAnchorRegion && regions.includes(this._selAnchorRegion) && overlaps(this._selAnchorRegion)) {
      region = this._selAnchorRegion;
    }
    if (!region) {
      region = regions.find((r) => spans(r, startRow)) || regions.find(overlaps) || null;
    }

    return {
      text,
      startRow,
      endRow,
      regionId: region?.id || '',
      msgIdx: Number.isInteger(region?.msgIdx) ? region.msgIdx : -1,
      msgNum: Number(region?.msgNum || 0),
      entryId: region?.entryId || '',
    };
  }

  selectionRegionForStart(x, y) {
    return findSelectionStartRegion(this.selectionRegions, x, y, (cx, cy) => {
      const cell = this.grid.cells[cy]?.[cx];
      return Boolean(cell && (cell.continuation || (cell.glyph ?? ' ') !== ' '));
    });
  }

  extractCleanSelectionText(range) {
    if (!range || range.collapsed) return '';
    const isIgnored = (node) => Boolean(node.parentElement?.closest('.fm-sel-border, .fm-sel-pad'));
    if (range.startContainer === range.endContainer && range.startContainer.nodeType === Node.TEXT_NODE) {
      return isIgnored(range.startContainer) ? '' : range.startContainer.data.slice(range.startOffset, range.endOffset);
    }
    const root =
      range.commonAncestorContainer.nodeType === Node.TEXT_NODE
        ? range.commonAncestorContainer.parentNode
        : range.commonAncestorContainer;
    if (!root) return null;
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    let out = '';
    let node;
    while ((node = walker.nextNode())) {
      if (!range.intersectsNode(node)) continue;
      if (isIgnored(node)) continue;
      const start = node === range.startContainer ? range.startOffset : 0;
      const end = node === range.endContainer ? range.endOffset : node.data.length;
      if (end > start) out += node.data.slice(start, end);
    }
    return out;
  }

  syncSelection() {
    if (this.hasTextRegions) return;
    const rows = this.grid.cells;
    const rowCount = rows.length;
    let startRow = 0;
    let endRow = rowCount;
    if (this.scrollHost) {
      const bounds = this.visibleRowBounds(24);
      startRow = Math.max(0, Math.min(rowCount, bounds.startRow));
      endRow = Math.max(startRow, Math.min(rowCount, bounds.endRow));
    }
    const span = endRow - startRow;
    const hasSmartRegions = this.selectionRegions.length > 0;
    const rowPlans = hasSmartRegions ? buildSelectionRowPlans(this.selectionRegions, startRow, endRow) : null;
    const rowSegments = hasSmartRegions ? new Array(span) : null;
    const lines = new Array(span);
    for (let y = startRow; y < endRow; y++) {
      const row = rows[y];
      if (hasSmartRegions) {
        const segs = classifyRowSegments(row, rowPlans.get(y));
        rowSegments[y - startRow] = segs;
        let s = '';
        for (let si = 0; si < segs.length; si++) {
          const cells = segs[si].cells;
          for (let ci = 0; ci < cells.length; ci++) s += cells[ci].glyph;
        }
        lines[y - startRow] = s;
      } else {
        let s = '';
        if (row) {
          for (let x = 0; x < row.length; x++) {
            const c = row[x];
            if (!c) s += ' ';
            else if (!c.continuation) s += c.glyph ?? ' ';
          }
        }
        lines[y - startRow] = s;
      }
    }
    const text = lines.join('\n');
    let selSig = '';
    if (hasSmartRegions) {
      const parts = [];
      for (let i = 0; i < this.selectionRegions.length; i++) {
        const r = this.selectionRegions[i];
        if ((r.footerEndY ?? r.footerY ?? r.y + 1) <= startRow || (r.headerY ?? r.y) >= endRow) continue;
        parts.push(
          `${r.id}:${r.headerY}:${r.y}:${r.footerY}:${r.footerEndY}:${r.alignRight ? 1 : 0}:${r.railX}:${(r.rows || []).map((l) => `${l.y},${l.startX},${l.endX}`).join(';')}`
        );
      }
      selSig = parts.join('|');
    }
    const sameWindow = this._selStartRow === startRow && this._selEndRow === endRow;
    if (sameWindow && this.selectionText.data === text && this._selSig === selSig) return;
    if (this._pointerDown) {
      this._selSyncDeferred = true;
      return;
    }
    this._selStartRow = startRow;
    this._selEndRow = endRow;
    this._selSig = selSig;
    if (this.scrollHost && (startRow > 0 || endRow < rowCount)) {
      this.selection.style.top = startRow * this.cellHeight + 'px';
      this.selection.style.bottom = 'auto';
      this.selection.style.height = span * this.cellHeight + 'px';
    } else {
      this.selection.style.top = '0px';
      this.selection.style.bottom = '0px';
      this.selection.style.height = '';
    }
    const isTouchDevice =
      typeof window !== 'undefined' &&
      (Boolean(window.AmadeusAndroid) || window.matchMedia?.('(pointer: coarse)')?.matches);
    const selection = window.getSelection();
    const inside =
      sameWindow &&
      !isTouchDevice &&
      selection &&
      this.selection.contains(selection.anchorNode) &&
      this.selection.contains(selection.focusNode);
    const offset = (node, n) => {
      const range = document.createRange();
      range.selectNodeContents(this.selection);
      range.setEnd(node, n);
      return range.toString().length;
    };
    const anchor = inside ? offset(selection.anchorNode, selection.anchorOffset) : 0;
    const focus = inside ? offset(selection.focusNode, selection.focusOffset) : 0;
    this.selectionText.data = text;
    if (isTouchDevice) {
      if (this.selection.firstChild !== this.selectionText || this.selection.childNodes.length !== 1) {
        this.selection.replaceChildren(this.selectionText);
      }
      return;
    }
    const fragment = document.createDocumentFragment();
    let pending = '';
    let special = false;
    const flush = () => {
      if (pending) {
        fragment.append(document.createTextNode(pending));
        pending = '';
      }
    };
    if (hasSmartRegions) {
      const appendCells = (target, cells) => {
        let plain = '';
        const flushPlain = () => {
          if (plain) {
            target.append(document.createTextNode(plain));
            plain = '';
          }
        };
        for (let ci = 0; ci < cells.length; ci++) {
          const c = cells[ci];
          if (c.hasCell && c.glyph !== ' ' && !hasPtMonoGlyph(c.glyph)) {
            special = true;
            flushPlain();
            target.append(this.selectionGlyph(c.glyph, c.width));
          } else {
            plain += c.glyph;
          }
        }
        flushPlain();
      };
      for (let y = startRow; y < endRow; y++) {
        const segs = rowSegments[y - startRow];
        for (let si = 0; si < segs.length; si++) {
          const seg = segs[si];
          if (seg.kind === 'border' || seg.kind === 'pad') {
            special = true;
            flush();
            const spanEl = document.createElement('span');
            spanEl.className = seg.kind === 'border' ? 'fm-sel-border' : 'fm-sel-pad';
            appendCells(spanEl, seg.cells);
            fragment.append(spanEl);
          } else {
            for (let ci = 0; ci < seg.cells.length; ci++) {
              const c = seg.cells[ci];
              if (c.hasCell && c.glyph !== ' ' && !hasPtMonoGlyph(c.glyph)) {
                special = true;
                flush();
                fragment.append(this.selectionGlyph(c.glyph, c.width));
              } else {
                pending += c.glyph;
              }
            }
          }
        }
        if (y < endRow - 1) pending += '\n';
      }
      flush();
    } else {
      for (let y = startRow; y < endRow; y++) {
        const row = rows[y];
        if (row) {
          for (let x = 0; x < row.length; x++) {
            const cell = row[x];
            if (cell?.continuation) continue;
            const glyph = cell?.glyph ?? ' ';
            if (cell && glyph !== ' ' && !hasPtMonoGlyph(glyph)) {
              special = true;
              flush();
              fragment.append(this.selectionGlyph(glyph, cell.width));
            } else {
              pending += glyph;
            }
          }
        }
        if (y < endRow - 1) pending += '\n';
      }
      flush();
    }
    this.selection.replaceChildren(special ? fragment : this.selectionText);
    if (inside) {
      const locate = (off) => {
        const walker = document.createTreeWalker(this.selection, NodeFilter.SHOW_TEXT);
        let node, last;
        while ((node = walker.nextNode())) {
          last = node;
          if (off <= node.length) return [node, off];
          off -= node.length;
        }
        return [last, last?.length ?? 0];
      };
      const [a, ao] = locate(Math.min(anchor, text.length));
      const [f, fo] = locate(Math.min(focus, text.length));
      if (a && f) selection.setBaseAndExtent(a, ao, f, fo);
    }
  }

  selectionGlyph(glyph, width) {
    const box = document.createElement('span');
    box.className = 'fm-fallback';
    box.style.width = width * this.cellWidth + 'px';
    const ink = document.createElement('span');
    ink.textContent = glyph;
    box.append(ink);
    return box;
  }

  getElement() {
    return this.element;
  }

  mount(parent) {
    parent.append(this.element);
    return this;
  }

  _perfRecord(field) {
    const rec = fmPerfEntry(this._perfId, this._geometryVersion);
    rec[field] = (rec[field] || 0) + 1;
  }

  _bumpGeometry() {
    this._geometryVersion++;
    this._visualDirty = true;
  }

  _hasActiveBeforeCells() {
    if (typeof this.onBeforeCells !== 'function') return false;
    return typeof this.isBeforeCellsActive === 'function' ? Boolean(this.isBeforeCellsActive()) : true;
  }

  _visualStateSig() {
    const activeId = typeof document !== 'undefined' ? document.activeElement?.dataset?.fmId || '' : '';
    return `${this.hovered || ''}|${this.hoveredGroup || ''}|${this.pressed?.id || ''}|${this.menuId || ''}|${this.marqueeId || ''}|${this.marqueeOffset || 0}|${this.focused || ''}|${activeId}|${this.buttonSurface || ''}|${this.buttonColor || ''}`;
  }

  resizeGrid(columns, rows, skipPaint = false) {
    if (this.columns === columns && this.rows === rows) return this;
    if (this.menu) this.closeMenu();
    this.columns = columns;
    this.rows = rows;
    this.grid = new Grid(columns, rows);
    this._laidOutStart = 0;
    this._laidOutEnd = 0;
    this._writtenStart = 0;
    this._writtenEnd = 0;
    this._bumpGeometry();
    this.resize(skipPaint);
    return this;
  }

  applyFontVars() {
    this.element.style.font = `${this.fontSize}px/${this.cellHeight}px ${this.fontFamily}`;
    this.element.style.fontSize = this.fontSize + 'px';
    this.element.style.lineHeight = this.cellHeight + 'px';
    this.element.style.fontFamily = this.fontFamily;
    this.element.style.setProperty('--fm-fs', this.fontSize + 'px');
    this.element.style.setProperty('--fm-ch', this.cellHeight + 'px');
    this.element.style.setProperty('--fm-ff', this.fontFamily);
    this.updateSelectionLetterSpacing();
  }

  updateSelectionLetterSpacing() {
    if (!this.context) return;
    this.context.font = `${this.fontSize}px ${this.fontFamily}`;
    this.spaceAdvance = this.context.measureText(' ').width;
    const rawLs = this.cellWidth - this.spaceAdvance;
    const lsPx = Math.floor(rawLs * 100) / 100 + 'px';
    this.selection.style.letterSpacing = lsPx;
    this.element.style.setProperty('--fm-ls', lsPx);
    for (const entry of this.nodes.values()) {
      if (entry.ink) this.syncInputInk(entry);
      if (entry.inlineActionEl || entry.item?.inlineAction) this.syncInlineAction(entry);
    }
  }

  resize(skipPaint = false) {
    const w = this.columns * this.cellWidth;
    const fullH = this.rows * this.cellHeight;
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    this.element.style.width = w + 'px';
    this.element.style.height = fullH + 'px';
    let canvasCols = this.columns;
    let canvasRows = this.rows;
    if (this.scrollHost) {
      if (this.scrollAxis === 'x') {
        const hostW = this.scrollHost.clientWidth || (this.viewportCols ?? this.columns) * this.cellWidth;
        canvasCols = Math.min(this.columns, Math.max(8, Math.ceil(hostW / this.cellWidth) + 2));
      } else {
        const hostH = this.scrollHost.clientHeight || (this.viewportRows ?? this.rows) * this.cellHeight;
        canvasRows = Math.min(this.rows, Math.max(4, Math.ceil(hostH / this.cellHeight) + 2));
      }
    }
    const canvasW = canvasCols * this.cellWidth;
    const canvasH = canvasRows * this.cellHeight;
    this.canvasCols = canvasCols;
    this.canvasRows = canvasRows;
    this.canvas.width = Math.max(1, Math.round(canvasW * dpr));
    this.canvas.height = Math.max(1, Math.round(canvasH * dpr));
    this.canvas.style.width = canvasW + 'px';
    this.canvas.style.height = canvasH + 'px';
    if (!this.scrollHost || this.scrollAxis !== 'x') this.canvas.style.left = '0px';
    if (!this.scrollHost || this.scrollAxis === 'x') this.canvas.style.top = '0px';
    this.dpr = dpr;
    this._bumpGeometry();
    this.updateSelectionLetterSpacing();
    if (!skipPaint) this.paint();
  }

  setScale(scale) {
    if (!Number.isFinite(scale) || scale <= 0) throw new RangeError('invalid scale');
    this.scale = scale;
    this.element.style.transformOrigin = 'top left';
    this.element.style.transform = `scale(${scale})`;
    return this;
  }

  applyPaletteVars() {
    const p = this.palette;
    for (const [k, v] of Object.entries({
      ink: p.foreground,
      placeholder: p.placeholder,
      bg: p.background,
      line: p.line,
      light: p.light ?? p.positive, pos: p.light ?? p.positive, amber: p.amber ?? p.light ?? p.positive, dim: p.dim,
      surface: p.surface || p.background,
      hover: p.hoverBg || p.background,
      sel: p.selectionBg || '#9f4b8688',
      scrim: p.scrim || 'rgba(12,8,22,0.72)',
    })) {
      this.element.style.setProperty('--fm-' + k, v);
    }
    this.element.style.background = p.background;
    this.element.style.colorScheme = p.scheme === 'light' ? 'light' : 'dark';
  }

  setPalette(nextPalette = {}) {
    this.palette = { ...this.palette, ...nextPalette };
    for (const entry of this.nodes.values()) {
      if (entry.inlineActionEl || entry.item?.inlineAction) this.syncInlineAction(entry);
    }
    this._bumpGeometry();
    this.applyPaletteVars();
    for (const entry of this.nodes.values()) {
      if (entry.view) {
        if (entry.isOverlay) {
          const baseBg = this.palette.overlayBg || this.palette.background;
          entry.view.setPalette({
            ...this.palette,
            background: entry.item?.background || baseBg,
            surface: this.palette.surface || baseBg,
            hoverBg: this.palette.hoverBg || baseBg,
          });
        } else if (entry.item?.background) {
          entry.view.setPalette({ ...this.palette, background: entry.item.background });
        } else {
          entry.view.setPalette(this.palette);
        }
      }
    }
    this.paint();
    return this;
  }

  setBoxGap(boxGap) {
    const next = Math.max(0, Math.min(4, Math.round(Number(boxGap) || 0)));
    if (next === this.boxGap) return this;
    this.boxGap = next;
    this._bumpGeometry();
    for (const entry of this.nodes.values()) {
      if (entry.ink) this.syncInputInk(entry);
      if (entry.inlineActionEl || entry.item?.inlineAction) this.syncInlineAction(entry);
      if (entry.view) {
        entry.view.setBoxGap(next);
      }
    }
    this.paintCanvas();
    return this;
  }

  setFontFamily(fontFamily) {
    if (!fontFamily || fontFamily === this.fontFamily) return this;
    this.fontFamily = fontFamily;
    this._bumpGeometry();
    this.applyFontVars();
    for (const entry of this.nodes.values()) {
      if (entry.view) {
        entry.view.setFontFamily(fontFamily);
      }
    }
    this.paint();
    return this;
  }

  setMetrics({ cellWidth, cellHeight, fontSize }, skipPaint = false) {
    for (const value of [cellWidth, cellHeight, fontSize]) {
      if (!Number.isFinite(value) || value <= 0) throw new RangeError('invalid font metrics');
    }
    this.cellWidth = cellWidth;
    this.cellHeight = cellHeight;
    this.fontSize = fontSize;
    this._bumpGeometry();
    this.applyFontVars();
    for (const entry of this.nodes.values()) {
      if (entry.view) {
        entry.view.setMetrics({ cellWidth, cellHeight, fontSize }, skipPaint);
      }
    }
    this.closeMenu();
    this.resize(skipPaint);
    return this;
  }

  setMetricsAndGrid(metrics, columns, rows) {
    this.setMetrics(metrics, true);
    if (this.columns !== columns || this.rows !== rows) {
      this.columns = columns;
      this.rows = rows;
      this.grid = new Grid(columns, rows);
      this._laidOutStart = 0;
      this._laidOutEnd = 0;
      this._writtenStart = 0;
      this._writtenEnd = 0;
      this.resize(true);
    }
    return this;
  }

  render(items) {
    if (this.disposed) throw new Error('surface is disposed');
    this._perfRecord('renders');
    const ids = new Set();
    const indexById = new Map();
    for (let idx = 0; idx < items.length; idx++) {
      const item = items[idx];
      if (!item.id || ids.has(item.id)) throw new Error('every item needs a unique id: ' + item.id);
      ids.add(item.id);
      indexById.set(item.id, idx);
      if (![item.x, item.y].every(Number.isInteger)) throw new TypeError('coordinates must be integers');
      if (
        item.type === 'scroll' &&
        (item.axis === 'x'
          ? (!Number.isInteger(item.height) || item.height < 2 || !Number.isInteger(item.width) || item.width < 1)
          : (!Number.isInteger(item.height) || item.height < 1 || !Number.isInteger(item.width) || item.width < 2))
      ) {
        throw new RangeError(
          item.axis === 'x'
            ? 'horizontal scroll regions need width >= 1 and height >= 2'
            : 'scroll regions need width >= 2 and height >= 1'
        );
      }
      if (item.width !== undefined && (!Number.isInteger(item.width) || item.width < 1)) {
        throw new RangeError('invalid item width');
      }
    }
    const visualSig = this._visualStateSig();
    const prevItems = this.items;
    const prevHadRegions = Boolean(this.hasTextRegions);
    const hasRegions = items.some(item => item.type === 'selectableText');
    let canSkipPaint =
      !this._visualDirty &&
      this._lastRenderGeomVer === this._geometryVersion &&
      this._lastVisualSig === visualSig &&
      !this._hasActiveBeforeCells() &&
      !this.menu &&
      hasRegions === prevHadRegions &&
      prevItems.length > 0 &&
      fmItemsVisuallyEqual(prevItems, items);

    if (hasRegions !== prevHadRegions) {
      this.hasTextRegions = hasRegions;
      this._selStartRow = -1;
      this.selectionText.data = '';
      this.selection.replaceChildren(...(hasRegions ? [] : [this.selectionText]));
      Object.assign(this.selection.style, { top: '0px', bottom: '0px', height: '' });
      canSkipPaint = false;
    }
    this.items = items.map((item) => ({ ...item }));
    this._itemIndexById = indexById;
    this.selectionRegions = this.items.filter((item) => item.type === 'selectionRegion');
    if (this._selAnchorRegion) {
      this._selAnchorRegion = this.selectionRegions.find((r) => r.id === this._selAnchorRegion.id) ?? null;
    }
    if (this._selDrag?.region) {
      this._selDrag.region = this.selectionRegions.find((r) => r.id === this._selDrag.region.id) ?? null;
    }
    if (!this.selectionRegions.length) {
      this.setSelectionTextOnly(false);
    }
    if (this.menu) {
      const current = this.items.find((i) => i.id === this.menuId);
      const previous = this.nodes.get(this.menuId)?.item;
      const signature = (options) => JSON.stringify((options ?? []).map((o) => [o.text, !!o.disabled]));
      if (
        !current ||
        current.disabled ||
        current.type !== 'menu' ||
        current.x !== previous?.x || current.y !== previous?.y || current.width !== previous?.width ||
        current.text !== previous?.text || current.compact !== previous?.compact ||
        signature(current.options) !== signature(this.menuInfo.options)
      ) {
        this.closeMenu();
        canSkipPaint = false;
      }
    }
    const prevNodeCount = this.nodes.size;
    let nodesMutated = false;
    if (this.scrollHost) {
      const { startRow, endRow } = this.visibleRowBounds(24);
      this.reconcileVirtualNodes(startRow, endRow);
      if (this.nodes.size !== prevNodeCount) nodesMutated = true;
    } else {
      const hasOverlayNext = this.items.some((it) => it.type === 'overlay');
      if (hasOverlayNext !== Boolean(this._overlayActive)) nodesMutated = true;
      if (hasOverlayNext && !this._overlayActive) {
        const activeEl = typeof document !== 'undefined' ? document.activeElement : null;
        this._prevFocusBeforeOverlay =
          activeEl && activeEl !== document.body && !activeEl.closest?.('.fm-overlay-box')
            ? activeEl
            : null;
      } else if (!hasOverlayNext && this._overlayActive) {
        for (const node of this._overlayInertNodes) {
          if (node.isConnected) node.inert = false;
        }
        this._overlayInertNodes.clear();
      }
      for (const [id, entry] of this.nodes) {
        if (!ids.has(id)) {
          nodesMutated = true;
          if (entry.dragging) entry.dragging = false;
          entry.richController?.dispose(); entry.view?.dispose();
          entry.caretMirror?.remove();
        entry.inlineActionEl?.remove();
          entry.ink?.remove();
          entry.rail?.remove();
          entry.scrim?.remove();
          entry.el.remove();
          this.nodes.delete(id);
        }
      }
      for (const item of this.items) this.reconcile(item);
      if (this.nodes.size !== prevNodeCount) nodesMutated = true;
      this.syncOverlayState();
    }
    if (canSkipPaint && !nodesMutated && !this._visualDirty && this._lastRenderGeomVer === this._geometryVersion) {
      this._perfRecord('skippedRenders');
    } else {
      this._visualDirty = false;
      this._lastRenderGeomVer = this._geometryVersion;
      this._lastVisualSig = this._visualStateSig();
      this.paint();
    }
    return this;
  }

  /**
   * Fast-path update for pure canvas text/rich indicators whose geometry is unchanged.
   * Repaints only the dirty rows intersecting visible canvas bounds.
   */
  patchItems(patches) {
    if (
      this.disposed ||
      !this.context ||
      !Array.isArray(patches) ||
      !patches.length ||
      !this.items.length ||
      this.menuInfo ||
      this._hasActiveBeforeCells()
    ) {
      return { patched: false, changed: false };
    }
    const staged = [];
    for (let i = 0; i < patches.length; i++) {
      const p = patches[i];
      if (!p || !p.id) return { patched: false, changed: false };
      const idx = this._itemIndexById.get(p.id);
      if (idx === undefined) return { patched: false, changed: false };
      const item = this.items[idx];
      if (!item || (item.type !== 'text' && item.type !== 'rich')) {
        return { patched: false, changed: false };
      }
      if (
        (p.x !== undefined && p.x !== item.x) ||
        (p.y !== undefined && p.y !== item.y) ||
        (p.width !== undefined && p.width !== item.width) ||
        (p.height !== undefined && p.height !== item.height)
      ) {
        return { patched: false, changed: false };
      }
      const nextText = p.text !== undefined ? p.text : item.text;
      const nextColor = p.color !== undefined ? p.color : item.color;
      const nextBg = p.bg !== undefined ? p.bg : item.bg;
      const nextTextBg = p.textBg !== undefined ? p.textBg : item.textBg;
      const nextAlpha = p.alpha !== undefined ? p.alpha : item.alpha;
      const nextBold = p.bold !== undefined ? p.bold : item.bold;
      const nextRuns = p.runs !== undefined ? p.runs : item.runs;
      const changed =
        nextText !== item.text ||
        nextColor !== item.color ||
        nextBg !== item.bg ||
        nextTextBg !== item.textBg ||
        nextAlpha !== item.alpha ||
        Boolean(nextBold) !== Boolean(item.bold) ||
        (item.type === 'rich' && !fmRunsEqual(item.runs, nextRuns));
      if (changed) {
        staged.push({ idx, item, nextText, nextColor, nextBg, nextTextBg, nextAlpha, nextBold, nextRuns });
      }
    }
    if (!staged.length) {
      this._perfRecord('patchSkips');
      return { patched: true, changed: false };
    }
    const visRows = this.canvasRows || this.rows;
    const ch = this.cellHeight;
    const startRow =
      this.scrollHost && visRows < this.rows
        ? Math.max(0, Math.min(this.rows - visRows, Math.floor(this.scrollHost.scrollTop / ch)))
        : 0;
    const endRow = Math.min(this.rows, startRow + visRows);
    const dirtyRows = new Set();
    for (let i = 0; i < staged.length; i++) {
      const s = staged[i];
      const nextItem = {
        ...s.item,
        text: s.nextText,
        color: s.nextColor,
        bg: s.nextBg,
        textBg: s.nextTextBg,
        alpha: s.nextAlpha,
        bold: s.nextBold,
        ...(s.item.type === 'rich' ? { runs: Array.isArray(s.nextRuns) ? s.nextRuns.map((r) => ({ ...r })) : [] } : {}),
      };
      this.items[s.idx] = nextItem;
      const ih = Math.max(1, nextItem.height ?? 1);
      for (let r = nextItem.y; r < nextItem.y + ih; r++) {
        if (r >= startRow && r < endRow) dirtyRows.add(r);
      }
    }
    if (!dirtyRows.size) {
      this._perfRecord('patchSkips');
      return { patched: true, changed: false };
    }
    this._perfRecord('patchCalls');
    if (this.scrollHost && (startRow < this._laidOutStart || endRow > this._laidOutEnd)) {
      this.syncVirtualWindow(true);
      this.paintCanvas();
      return { patched: true, changed: true };
    }
    this.layoutCells(dirtyRows);
    this.paintCanvas(dirtyRows);
    return { patched: true, changed: true };
  }

  reconcileTextRegion(item) {
    let entry = this.nodes.get(item.id);
    if (!entry) {
      const el = document.createElement('div');
      el.className = 'fm-text-region';
      // Scrolling upwards can mount an earlier message after a later one.
      const next = Array.from(this.selection.children).find(node => Number(node.dataset.row) > item.y);
      this.selection.insertBefore(el, next ?? null);
      entry = { el };
      this.nodes.set(item.id, entry);
    }
    entry.item = item;
    const el = entry.el;
    el.dataset.row = String(item.y);
    el.style.top = item.y * this.cellHeight + 'px';
    let previousY = -1;
    item.lines.forEach((line, i) => {
      let row = el.children[i];
      if (!row) {
        row = document.createElement('div');
        el.append(row);
      }
      row.style.marginLeft = line.x * this.cellWidth + 'px';
      row.style.marginTop = (line.y - previousY - 1) * this.cellHeight + 'px';
      row.style.height = this.cellHeight + 'px';
      previousY = line.y;
      if (row.textContent === line.text && entry.cellWidth === this.cellWidth) return;
      const content = document.createDocumentFragment();
      let plain = '';
      for (const glyph of glyphs(line.text)) {
        if (hasPtMonoGlyph(glyph)) {
          plain += glyph;
        } else {
          if (plain) content.append(plain);
          plain = '';
          content.append(this.selectionGlyph(glyph, widthOf(glyph)));
        }
      }
      if (plain) content.append(plain);
      row.replaceChildren(content);
    });
    while (el.children.length > item.lines.length) el.lastElementChild.remove();
    entry.cellWidth = this.cellWidth;
  }

  reconcile(item) {
    const previous = this.nodes.get(item.id);
    if (previous?.ink && previous.item.type !== item.type) previous.ink.remove();
    if ((item.type === 'image' || item.type === 'video') && item.zoomable) return this.reconcileZoomMedia(item);
    if (item.type === 'pane') return this.reconcilePane(item);
    if (item.type === 'selectableText') {
      this.reconcileTextRegion(item);
      return;
    }
    if (item.type === 'scroll') {
      this.reconcileScroll(item);
      return;
    }
    if (item.type === 'overlay') {
      this.reconcileOverlay(item);
      return;
    }
    if (item.type === 'drag') {
      this.reconcileDrag(item);
      return;
    }
    if (item.type === 'splitter') {
      this.reconcileSplitter(item);
      return;
    }
    if (
      item.type === 'art' ||
      item.type === 'box' ||
      item.type === 'vline' ||
      item.type === 'line' ||
      item.type === 'text' ||
      item.type === 'rich' ||
      item.type === 'selectionRegion'
    ) {
      // Pure canvas-grid primitives don't need individual DOM nodes
      return;
    }

    const isTextarea = item.type === 'textarea';
    const isRichTextarea = isTextarea && Boolean(item.richTokens) && typeof item.richComposerFactory === 'function';
    const tag = isRichTextarea ? 'div' : { button: 'button', menu: 'button', input: 'input', textarea: 'textarea', link: 'a', image: 'img', video: 'video', audio: 'audio', console: 'iframe', iframe: 'iframe' }[
      item.type
    ] || 'span';
    let entry = this.nodes.get(item.id);
    if (entry && (entry.el.tagName.toLowerCase() !== tag || Boolean(entry.isRichTextarea) !== isRichTextarea)) {
      entry.richController?.dispose(); entry.view?.dispose();
      entry.caretMirror?.remove();
        entry.inlineActionEl?.remove();
      entry.rail?.remove();
      entry.scrim?.remove();
      entry.el.remove();
      this.nodes.delete(item.id);
      entry = null;
    }
    if (!entry) {
      const el = document.createElement(tag);
      el.className = 'fm-node' + (isTextarea ? ' fm-textarea' : '');
      el.dataset.fmId = item.id;
      entry = { el, item, isTextarea, isRichTextarea };
      if (isRichTextarea) {
        entry.richController = item.richComposerFactory(el, {
          getItem: () => entry.item,
          getPalette: () => entry.item.richTokenPalette || this.palette,
          onSelectionSynced: () => {
            entry.syncCaret?.();
            if (entry.inlineActionEl || entry.item?.inlineAction) this.syncInlineAction(entry);
          },
          onTokenActivate: (tok, ev) => entry.item.onTokenActivate?.(tok, ev),
        });
      }
      this.nodes.set(item.id, entry);
      this.layer.append(el);
      el.addEventListener('focus', () => {
        this.focused = item.id;
        this._focusFromPointer = Boolean(this._pointerFocusing);
        this.paint();
      });
      el.addEventListener('blur', () => {
        if (this.focused === item.id) {
          this.focused = null;
          this._focusFromPointer = false;
        }
        this.paint();
      });
      el.addEventListener('pointerenter', () => {
        this.hovered = item.id;
        this.hoveredGroup = entry.item.hoverGroup ?? null;
        if (this.isMarqueeItem(entry.item)) this.setMarqueeTarget(entry.item);
        this.paint();
      });
      el.addEventListener('pointerleave', () => {
        if (this.hovered === item.id) this.hovered = null;
        if (this.hoveredGroup && this.hoveredGroup === entry.item.hoverGroup) this.hoveredGroup = null;
        if (this.marqueeId === item.id) this.setMarqueeTarget(null);
        this.paint();
      });
      el.addEventListener('mousedown', (e) => {
        if (e.button === 0 && entry.item.keepSelection) e.preventDefault();
      });
      el.addEventListener('pointerdown', (e) => {
        if (e.button !== 0 || entry.item.disabled) return;
        if (['button', 'link', 'menu'].includes(entry.item.type)) {
          this.pressed = { id: item.id };
          this.paint();
        }
      });
      el.addEventListener('click', (e) => {
        const current = entry.item;
        if (current.disabled) return;
        if (current.type === 'menu') {
          this.menuId === current.id ? this.closeMenu() : this.openMenu(current, el);
          return;
        }
        current.onActivate?.(e);
      });
      if (tag === 'input' || isTextarea) {
        enableRightClickPaste(el);
        el.addEventListener('scroll', () => {
          if (entry.ink) entry.ink.firstChild.style.transform = `translate(${-el.scrollLeft}px, ${-el.scrollTop}px)`;
          if (entry.inlineActionEl || entry.item?.inlineAction) this.syncInlineAction(entry);
        }, { passive: true });
        for (const event of ['compositionstart', 'compositionend']) {
          el.addEventListener(event, () => {
            entry.composing = event === 'compositionstart';
            if (entry.inlineActionEl || entry.item?.inlineAction) this.syncInlineAction(entry);
            this.syncInputInk(entry);
          });
        }
      }
      el.addEventListener('input', () => {
        entry.item.value = el.value;
        this.syncInputInk(entry);
        entry.item.onInput?.(el.value);
        if (entry.inlineActionEl || entry.item?.inlineAction) this.syncInlineAction(entry);
        if (isTextarea) this.updateTextareaScrollbar(entry);
        this.paint();
      });
      if (isTextarea) {
        el.spellcheck = false;
        el.setAttribute('autocorrect', 'off');
        for (const event of ['focus', 'blur', 'keyup', 'pointerup', 'selectionchange']) {
          el.addEventListener(event, () => {
            if (entry.inlineActionEl || entry.item?.inlineAction) this.syncInlineAction(entry);
          });
        }
        if (item.nativeText !== false && !CSS.supports('caret-shape', 'block')) this.installWideCaret(entry);
        el.addEventListener('scroll', () => {
          this.updateTextareaScrollbar(entry);
        });
        this.createTextareaScrollbar(entry);
      }
      el.addEventListener('keydown', (e) => {
        if (
          !entry.item.disabled &&
          ['button', 'link', 'menu'].includes(entry.item.type) &&
          ['Enter', ' '].includes(e.key)
        ) {
          this.pressed = { id: item.id };
          this.paint();
        }
        if (e.key === 'Enter' && !e.isComposing && entry.item.type === 'input') {
          e.preventDefault();
          entry.item.onSubmit?.(el.value, {
            sendNow: Boolean(e.ctrlKey || e.metaKey),
            ctrlKey: Boolean(e.ctrlKey),
            metaKey: Boolean(e.metaKey),
            event: e,
          });
        }
        if (e.key === 'Enter' && entry.item.type === 'textarea') {
          const mobileEnterNewline =
            entry.item.enterNewline !== undefined
              ? Boolean(entry.item.enterNewline)
              : typeof window !== 'undefined' &&
                (Boolean(window.AmadeusAndroid) ||
                  Boolean(window.webkit?.messageHandlers?.amadeusIos) ||
                  /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent || '') ||
                  Boolean(window.matchMedia?.('(pointer: coarse)')?.matches));
          const enterAction = classifyTextareaEnterKey(e, mobileEnterNewline);
          if (enterAction === 'newline' && entry.richController) {
            e.preventDefault();
            entry.richController.insertNewline();
          } else if (enterAction === 'submit' || enterAction === 'submit-now') {
            e.preventDefault();
            entry.item.onSubmit?.(el.value, {
              sendNow: enterAction === 'submit-now',
              ctrlKey: Boolean(e.ctrlKey),
              metaKey: Boolean(e.metaKey),
              event: e,
            });
          }
        }
        if (e.key === 'ArrowDown' && entry.item.type === 'menu') {
          e.preventDefault();
          this.openMenu(entry.item, el);
        }
      });
    }
    entry.item = item;
    const el = entry.el;
    const width = ['button', 'link', 'menu'].includes(item.type)
      ? this.actionWidth(item)
      : item.width ?? Math.max(1, textWidth(item.text ?? ''));
    const height = item.height ?? 1;
    const textWidthCells = isTextarea ? Math.max(1, width - 1) : width;
    Object.assign(el.style, {
      left: (item.x + this.actionOffset(item)) * this.cellWidth + 'px',
      top: item.y * this.cellHeight + 'px',
      width: (textWidthCells - this.actionOffset(item)) * this.cellWidth + 'px',
      height: height * this.cellHeight + 'px',
    });
    if (isTextarea) {
      this.updateTextareaScrollbar(entry);
    }
    el.setAttribute('aria-label', item.label ?? item.text ?? item.id);
    el.inert = item.x + width <= 0 || item.y + height <= 0 || item.x >= this.columns || item.y >= this.rows;

    if (tag === 'input') {
      const useNative = item.nativeText !== false;
      el.classList.toggle('fm-native-text', useNative);
      el.type = item.inputType ?? 'text';
      el.placeholder = item.placeholder ?? '';
      el.autocomplete = item.autocomplete ?? 'off';
      if (document.activeElement !== el && el.value !== (item.value ?? '')) el.value = item.value ?? '';
      else if (item.forceClear && el.value !== (item.value ?? '')) el.value = item.value ?? '';
      el.maxLength = item.maxLength ?? 512;
      el.disabled = !!item.disabled;
      if (item.inputMode) el.inputMode = item.inputMode;
    } else if (isTextarea) {
      const useNative = item.nativeText !== false;
      el.classList.toggle('fm-native-text', useNative);
      el.placeholder = useNative ? item.placeholder ?? '' : '';
      const firstBreak = el.placeholder.indexOf('\n');
      if (firstBreak !== -1) {
        const leadRows = wrapWords(el.placeholder.slice(0, firstBreak), textWidthCells).length;
        el.style.setProperty('--fm-placeholder-lead-height', leadRows * this.cellHeight + 'px');
      }
      if (document.activeElement !== el && el.value !== (item.value ?? '')) el.value = item.value ?? '';
      else if (item.forceClear && el.value !== (item.value ?? '')) el.value = item.value ?? '';
      el.disabled = !!item.disabled;
      if (item.enterKeyHint) el.enterKeyHint = item.enterKeyHint;
      else if (item.enterNewline) el.enterKeyHint = 'enter';
      entry.richController?.refreshTokens();
      entry.syncCaret?.();
    } else if (tag === 'iframe') {
      if (item.sandbox !== undefined) {
        if (item.sandbox === null || item.sandbox === false) { if (el.hasAttribute('sandbox')) el.removeAttribute('sandbox'); }
        else if (el.getAttribute('sandbox') !== String(item.sandbox)) el.setAttribute('sandbox', String(item.sandbox));
      }
      if (item.referrerPolicy !== undefined && el.referrerPolicy !== item.referrerPolicy) el.referrerPolicy = item.referrerPolicy;
      if (item.allow !== undefined && el.getAttribute('allow') !== String(item.allow)) el.setAttribute('allow', String(item.allow));
      const nextTitle = item.label || (item.type === 'console' ? 'консоль Amadeus' : 'iframe');
      if (el.title !== nextTitle) el.title = nextTitle;
      const forceReload = item.reloadKey !== undefined && entry.reloadKey !== undefined && entry.reloadKey !== item.reloadKey;
      entry.reloadKey = item.reloadKey;
      if (item.srcdoc !== undefined) {
        const nextDoc = String(item.srcdoc);
        if (el.hasAttribute('src')) el.removeAttribute('src');
        if (entry.srcdoc !== nextDoc || forceReload) {
          entry.srcdoc = nextDoc;
          el.srcdoc = nextDoc;
        }
      } else {
        if (entry.srcdoc !== undefined) {
          entry.srcdoc = undefined;
          el.removeAttribute('srcdoc');
        }
        const nextSrc = item.src ?? (item.type === 'console' ? '/app/api/console/view' : 'about:blank');
        if (el.getAttribute('src') !== nextSrc || forceReload) el.src = nextSrc;
      }
      Object.assign(el.style, {
        visibility: item.hidden ? 'hidden' : 'visible',
        opacity: item.hidden ? '0' : item.inactive ? '0.5' : String(item.alpha ?? 1),
        pointerEvents: item.hidden || item.inactive ? 'none' : 'auto',
        zIndex: item.hidden ? '-1' : '5',
        border: '0',
        background: item.bg || this.palette.background,
      });
    } else if (tag === 'img') {
      if (el.getAttribute('src') !== item.src) el.src = item.src;
      el.alt = item.label ?? '';
      el.loading = 'lazy';
      el.decoding = 'async';
      el.style.opacity = '1';
      el.style.objectFit = item.fit || 'contain';
      el.style.imageRendering = item.pixelated ? 'pixelated' : 'auto';
      el.style.background = item.bg || this.palette.background;
      el.style.pointerEvents = item.onActivate ? 'auto' : 'none';
      el.style.cursor = item.onActivate ? 'pointer' : 'default';
      el.style.zIndex = item.onActivate ? '4' : '';
    } else if (tag === 'video' || tag === 'audio') {
      if (el.getAttribute('src') !== item.src) el.src = item.src;
      el.controls = Boolean(item.controls);
      el.muted = item.muted !== false;
      el.loop = Boolean(item.loop);
      if (tag === 'video') el.playsInline = true;
      el.preload = item.preload || 'metadata';
      el.style.opacity = '1';
      el.style.objectFit = item.fit || 'contain';
      el.style.background = item.bg || this.palette.background;
      el.style.pointerEvents = item.controls || item.onActivate ? 'auto' : 'none';
      el.style.cursor = item.onActivate ? 'pointer' : 'default';
      el.style.zIndex = item.controls || item.onActivate ? '4' : '';
    } else {
      el.textContent = item.text ?? '';
      if (tag === 'button') {
        el.type = 'button';
        el.disabled = !!item.disabled;
      }
      if (tag === 'a') {
        el.href = item.href;
        el.rel = 'noopener';
      }
      if (item.type === 'menu') {
        el.setAttribute('aria-haspopup', 'menu');
        el.setAttribute('aria-expanded', String(this.menuId === item.id));
      }
    }
    if (tag === 'input' || isTextarea) this.syncInputInk(entry);
    if (isTextarea) this.syncInlineAction(entry);
  }

  reconcileZoomMedia(item) {
    const mediaTag = item.type === 'video' ? 'video' : 'img';
    let entry = this.nodes.get(item.id);
    if (entry && (!entry.isZoomMedia || entry.mediaTag !== mediaTag)) {
      entry.richController?.dispose(); entry.view?.dispose();
      entry.caretMirror?.remove();
        entry.inlineActionEl?.remove();
      entry.rail?.remove();
      entry.scrim?.remove();
      entry.el.remove();
      this.nodes.delete(item.id);
      entry = null;
    }
    if (!entry) {
      entry = createZoomMediaEntry(this.layer, item);
      this.nodes.set(item.id, entry);
    }
    updateZoomMediaEntry(entry, item, {
      cellWidth: this.cellWidth,
      cellHeight: this.cellHeight,
      background: this.palette.background,
    });
  }

  reconcileSplitter(item) {
    let entry = this.nodes.get(item.id);
    if (entry && !entry.isSplitter) {
      entry.richController?.dispose(); entry.view?.dispose();
      entry.el.remove();
      this.nodes.delete(item.id);
      entry = null;
    }
    if (!entry) {
      const el = document.createElement('div');
      el.className = 'fm-splitter';
      el.dataset.fmId = item.id;
      el.setAttribute('role', 'separator');
      entry = { el, item, isSplitter: true, hover: false, dragging: false };
      this.nodes.set(item.id, entry);
      this.layer.append(el);
      el.addEventListener('dblclick', () => entry.item.onDoubleClick?.());
      const pointerCell = e => {
        const r = this.element.getBoundingClientRect();
        return entry.item.axis === 'y'
          ? (e.clientY - r.top) * this.rows / r.height
          : (e.clientX - r.left) * this.columns / r.width;
      };
      el.addEventListener('pointerenter', () => {
        entry.hover = true;
        this.paint();
      });
      el.addEventListener('pointerleave', () => {
        entry.hover = false;
        this.paint();
      });
      el.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        entry.dragging = true;
        entry.grabOffset = pointerCell(e) - entry.item[entry.item.axis || 'x'];
        if (e.isTrusted) el.setPointerCapture(e.pointerId);
        entry.item.onDragStart?.();
        this.paint();
      });
      el.addEventListener('pointermove', (e) => {
        if (!entry.dragging) return;
        entry.item.onDrag?.(Math.round(pointerCell(e) - entry.grabOffset));
      });
      const stop = () => {
        if (!entry.dragging) return;
        entry.dragging = false;
        entry.item.onDragEnd?.();
        this.paint();
      };
      el.addEventListener('pointerup', stop);
      el.addEventListener('pointercancel', stop);
      el.addEventListener('lostpointercapture', stop);
    }
    entry.item = item;
    const horizontal = item.axis === 'y';
    entry.el.setAttribute('aria-orientation', horizontal ? 'horizontal' : 'vertical');
    Object.assign(entry.el.style, {
      left: Math.max(0, item.x * this.cellWidth - (horizontal ? 0 : 1)) + 'px',
      top: item.y * this.cellHeight + 'px',
      width: (horizontal ? item.width * this.cellWidth : Math.max(10, this.cellWidth + 2)) + 'px',
      height: (horizontal ? 1 : item.height ?? 1) * this.cellHeight + 'px',
      cursor: horizontal ? 'row-resize' : 'col-resize',
    });
  }

  reconcileDrag(item) {
    let entry = this.nodes.get(item.id);
    if (entry && !entry.isDrag) {
      entry.richController?.dispose(); entry.view?.dispose();
      entry.el.remove();
      this.nodes.delete(item.id);
      entry = null;
    }
    if (!entry) {
      const el = document.createElement('div');
      el.className = 'fm-drag';
      el.dataset.fmId = item.id;
      entry = { el, item, isDrag: true };
      this.nodes.set(item.id, entry);
      this.layer.append(el);
      el.addEventListener('dblclick', () => {
        entry.item.onDoubleClick?.();
      });
    }
    entry.item = item;
    Object.assign(entry.el.style, {
      left: item.x * this.cellWidth + 'px',
      top: item.y * this.cellHeight + 'px',
      width: (item.width ?? 1) * this.cellWidth + 'px',
      height: (item.height ?? 1) * this.cellHeight + 'px',
    });
  }

  reconcilePane(item) {
    let entry = this.nodes.get(item.id);
    if (!entry) {
      const el = document.createElement('div');
      el.className = 'fm-pane';
      el.dataset.fmId = item.id;
      const view = new FrameMono({
        columns: item.width, rows: item.height, cellWidth: this.cellWidth, cellHeight: this.cellHeight,
        fontSize: this.fontSize, fontFamily: this.fontFamily, boxGap: this.boxGap, palette: this.palette,
        label: item.label,
        perfId: `${this._perfId}/${item.id}`,
        buttonSurface: item.buttonSurface ?? this.buttonSurface,
        buttonColor: item.buttonColor ?? this.buttonColor,
      }).mount(el);
      const activate = document.createElement('button');
      activate.className = 'fm-pane-activate';
      activate.type = 'button';
      // The activation button owns the first click. Preview the content underneath it
      // using the same marquee and wheel handling as an active surface.
      const surfaceAt = event => {
        const { x, y } = view.cellAt(event);
        for (const node of view.nodes.values()) {
          const item = node.item;
          if (item.type === 'scroll' && x >= item.x && x < item.x + item.width &&
              y >= item.y && y < item.y + item.height) return node.view;
        }
        return view;
      };
      const preview = (surface, event) => {
        if (entry.preview && entry.preview !== surface) entry.preview.setMarqueeTarget(null);
        entry.preview = surface;
        if (surface) {
          const { x, y } = surface.cellAt(event);
          surface.setMarqueeTarget(surface.marqueeAt(x, y));
        }
      };
      activate.addEventListener('pointermove', e => {
        if (e.pointerType !== 'touch') preview(surfaceAt(e), e);
      });
      activate.addEventListener('pointerleave', () => preview(null));
      activate.addEventListener('wheel', e => {
        const surface = surfaceAt(e);
        if (surface.scrollByWheel(e)) preview(surface, e);
      }, { passive: false });
      activate.addEventListener('click', e => {
        e.preventDefault();
        e.stopPropagation();
        entry.item.onActivate?.();
      });
      el.append(activate);
      this.layer.append(el);
      entry = { el, view, activate, isPane: true, item };
      this.nodes.set(item.id, entry);
    }
    const { el, view, activate } = entry;
    entry.item = item;
    Object.assign(el.style, {
      left: item.x * this.cellWidth + 'px', top: item.y * this.cellHeight + 'px',
      width: item.width * this.cellWidth + 'px', height: item.height * this.cellHeight + 'px',
    });
    el.classList.toggle('fm-pane-inactive', !!item.inactive);
    if (!item.inactive && entry.preview) {
      entry.preview.setMarqueeTarget(null);
      entry.preview = null;
    }
    activate.hidden = !item.inactive;
    activate.setAttribute('aria-label', 'активировать окно · ' + item.label);
    view.element.inert = !!(item.inactive || item.locked);
    view.buttonSurface = item.buttonSurface ?? this.buttonSurface;
    view.buttonColor = item.buttonColor ?? this.buttonColor;
    if (view.columns !== item.width || view.rows !== item.height) view.resizeGrid(item.width, item.height, true);
    view.render(item.items);
    if (item.locked && view.menu) view.closeMenu();
    // Keep header and border actions above the activation shield and outside inert content.
    const promoted = new Set();
    const promoteById = (id) => {
      if (!id) return;
      const actionEl = view.nodes.get(id)?.el;
      if (actionEl) promoted.add(actionEl);
    };
    promoteById(item.actionId);
    if (!item.locked) {
      if (Array.isArray(item.actionIds)) {
        for (const id of item.actionIds) promoteById(id);
      }
      const bottomY = item.height - 1;
      for (const node of view.nodes.values()) {
        const child = node?.item;
        if (!child || !node.el) continue;
        if (!['button', 'link', 'menu'].includes(child.type)) continue;
        const y = child.y ?? 0;
        if (y <= 1 || y === bottomY) promoted.add(node.el);
      }
    }
    for (const child of Array.from(el.children)) {
      if (!child.classList.contains('fm-pane-action') || promoted.has(child)) continue;
      child.classList.remove('fm-pane-action');
      view.layer.append(child);
    }
    for (const action of promoted) {
      if (action.parentNode !== el) {
        action.classList.add('fm-pane-action');
        el.append(action);
      }
    }
  }

  reconcileOverlay(item) {
    let entry = this.nodes.get(item.id);
    if (entry && !entry.isOverlay) {
      entry.richController?.dispose(); entry.view?.dispose();
      entry.el.remove();
      this.nodes.delete(item.id);
      entry = null;
    }
    const cols = item.width;
    const rows = item.height;
    const baseBg = this.palette.overlayBg || this.palette.background;
    const nextBg = item.background || baseBg;
    const nextSurface = this.palette.surface || baseBg;
    const nextHoverBg = this.palette.hoverBg || baseBg;
    if (!entry) {
      const scrim = document.createElement('div');
      scrim.className = 'fm-overlay-scrim';
      scrim.addEventListener('pointerdown', (e) => {
        if (e.target === scrim) entry.item.onDismiss?.();
      });
      const el = document.createElement('div');
      el.className = 'fm-overlay-box';
      el.dataset.fmId = item.id;
      const view = new FrameMono({
        columns: cols,
        rows,
        cellWidth: this.cellWidth,
        cellHeight: this.cellHeight,
        fontSize: this.fontSize,
        fontFamily: this.fontFamily,
        boxGap: this.boxGap,
        palette: { ...this.palette, background: nextBg, surface: nextSurface, hoverBg: nextHoverBg },
        label: item.label ?? item.id,
        perfId: `${this._perfId}/${item.id}`,
        buttonSurface: item.buttonSurface ?? 'modal',
        buttonColor: item.buttonColor ?? null,
      }).mount(el);
      view.element.addEventListener('pointerdown', (e) => {
        if (entry.item?.background !== 'transparent') return;
        if (e.target !== view.element && e.target !== view.selection) return;
        const { x, y } = view.cellAt(e);
        const cell = view.grid.cells[y]?.[x];
        if (!cell || (!cell.bg && (!cell.glyph || cell.glyph === ' '))) {
          entry.item.onDismiss?.();
        }
      });
      entry = { el, view, scrim, item, isOverlay: true };
      this.nodes.set(item.id, entry);
      this.element.append(scrim, el);
    }
    entry.item = item;
    const { el, view, scrim } = entry;
    if (
      view.palette.background !== nextBg ||
      view.palette.surface !== nextSurface ||
      view.palette.hoverBg !== nextHoverBg
    ) {
      view.setPalette({ ...this.palette, background: nextBg, surface: nextSurface, hoverBg: nextHoverBg });
    }
    const scrimTopRows = Math.max(0, Number(item.scrimTopRows ?? 0) || 0);
    scrim.style.top = scrimTopRows > 0 ? scrimTopRows * this.cellHeight + 'px' : '0';
    const scrimBottomRows = Math.max(0, Number(item.scrimBottomRows ?? 0) || 0);
    scrim.style.bottom = scrimBottomRows > 0 ? scrimBottomRows * this.cellHeight + 'px' : '0';
    Object.assign(el.style, {
      left: item.x * this.cellWidth + 'px',
      top: item.y * this.cellHeight + 'px',
      width: cols * this.cellWidth + 'px',
      height: rows * this.cellHeight + 'px',
    });
    view.buttonSurface = item.buttonSurface ?? 'modal';
    view.buttonColor = item.buttonColor ?? null;
    if (view.columns !== cols || view.rows !== rows) {
      view.resizeGrid(cols, rows, true);
    }
    view.render(item.items ?? []);
  }

  syncOverlayState() {
    if (this.scrollHost) return;
    let activeOverlay = null;
    for (const entry of this.nodes.values()) {
      if (entry.isOverlay) {
        activeOverlay = entry;
        break;
      }
    }
    if (activeOverlay) {
      this._overlayActive = true;
      const keepIds = new Set(
        Array.isArray(activeOverlay.item?.keepInteractiveIds)
          ? activeOverlay.item.keepInteractiveIds
          : []
      );
      for (const node of this.element.querySelectorAll('.fm-node, .fm-scroll, .fm-pane-activate')) {
        if (node.closest('.fm-overlay-box')) continue;
        const id = node.dataset?.fmId;
        if (id && keepIds.has(id)) {
          if (this._overlayInertNodes.has(node)) {
            node.inert = false;
            this._overlayInertNodes.delete(node);
          }
          continue;
        }
        if (!node.inert) {
          node.inert = true;
          this._overlayInertNodes.add(node);
        }
      }
      if (this.hovered && this.nodes.get(this.hovered)?.el?.inert) {
        this.hovered = null;
        this.hoveredGroup = null;
      }
      const clearChildHover = (view) => {
        if (!view?.nodes) return;
        for (const childEntry of view.nodes.values()) {
          if (childEntry.isOverlay || !childEntry.view) continue;
          if (childEntry.el?.inert) childEntry.view.clearHover();
          clearChildHover(childEntry.view);
        }
      };
      clearChildHover(this);
      if (typeof document !== 'undefined' && !document.activeElement?.closest?.('.fm-overlay-box')) {
        const focusTarget =
          activeOverlay.el.querySelector(
            'input.fm-node:not([disabled]):not([inert]), textarea.fm-node:not([disabled]):not([inert]), .fm-rich-textarea.fm-node:not(.is-disabled):not([inert])'
          ) ||
          activeOverlay.el.querySelector(
            'button.fm-node:not([disabled]):not([inert]), a.fm-node:not([inert])'
          );
        if (focusTarget && typeof focusTarget.focus === 'function') {
          focusTarget.focus({ preventScroll: true });
        }
      }
    } else if (this._overlayActive) {
      this._overlayActive = false;
      for (const node of this._overlayInertNodes) {
        if (node.isConnected) node.inert = false;
      }
      this._overlayInertNodes.clear();
      const prev = this._prevFocusBeforeOverlay;
      this._prevFocusBeforeOverlay = null;
      if (prev && prev.isConnected && typeof prev.focus === 'function') {
        prev.focus({ preventScroll: true });
      }
    }
  }

  scrollByWheel(event) {
    const host = this.scrollHost;
    if (!host || event.ctrlKey) return false;
    if (this.scrollAxis === 'x') {
      if (host.scrollWidth <= host.clientWidth) return false;
      const rawDelta = Math.abs(event.deltaX) >= Math.abs(event.deltaY) ? event.deltaX : event.deltaY;
      if (!rawDelta) return false;
      event.preventDefault();
      event.stopPropagation();
      const unit = event.deltaMode === 1 ? this.cellWidth * 3 : event.deltaMode === 2 ? host.clientWidth : 1;
      const delta = rawDelta * unit;
      host.scrollLeft += Math.sign(delta) * Math.max(1, Math.round(Math.abs(delta) / this.cellWidth)) * this.cellWidth;
      return true;
    }
    if (host.scrollHeight <= host.clientHeight || Math.abs(event.deltaX) > Math.abs(event.deltaY)) return false;
    event.preventDefault();
    event.stopPropagation();
    const unit = event.deltaMode === 1 ? this.cellHeight : event.deltaMode === 2 ? host.clientHeight : 1;
    const delta = event.deltaY * unit;
    host.scrollTop += Math.sign(delta) * Math.max(1, Math.round(Math.abs(delta) / this.cellHeight)) * this.cellHeight;
    return true;
  }

  reconcileScroll(item) {
    const isHoriz = item.axis === 'x';
    let entry = this.nodes.get(item.id);
    if (entry && (!entry.view || Boolean(entry.horizontal) !== isHoriz)) {
      entry.richController?.dispose(); entry.view?.dispose();
      entry.rail?.remove();
      entry.el.remove();
      this.nodes.delete(item.id);
      entry = null;
    }
    const children = item.items ?? [];
    const hideRail = item.railPosition === 'none';
    const viewportCols = isHoriz || hideRail ? item.width : item.width - 1;
    const viewportRows = isHoriz && !hideRail ? item.height - 1 : item.height;
    let columns = viewportCols;
    let rows = viewportRows;
    if (isHoriz) {
      columns = Math.max(viewportCols, item.contentCols ?? 0);
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        const childW = child.width ?? Math.max(1, textWidth(child.text ?? ''));
        const right = child.x + childW;
        if (right > columns) columns = right;
      }
    } else {
      rows = Math.max(item.height, item.contentRows ?? 0);
      for (let i = 0; i < children.length; i++) {
        const child = children[i];
        const menuPad =
          child.type === 'menu'
            ? child.noScrollPad
              ? 0
              : Math.min(child.options?.length ?? 0, child.maxRows ?? child.options?.length ?? 0)
            : 0;
        const bottom = child.y + (child.height ?? 1) + menuPad;
        if (bottom > rows) rows = bottom;
      }
    }
    const scrollBg = item.background || this.palette.background;
    if (!entry) {
      const el = document.createElement('div');
      el.className = isHoriz ? 'fm-scroll fm-scroll-x' : 'fm-scroll';
      el.dataset.fmId = item.id;
      el.tabIndex = 0;
      el.setAttribute('role', 'region');
      const view = new FrameMono({
        columns,
        rows,
        cellWidth: this.cellWidth,
        cellHeight: this.cellHeight,
        fontSize: this.fontSize,
        fontFamily: this.fontFamily,
        boxGap: this.boxGap,
        palette: item.background ? { ...this.palette, background: item.background } : this.palette,
        label: item.label ?? item.id,
        perfId: `${this._perfId}/${item.id}`,
        scrollHost: el,
        scrollAxis: isHoriz ? 'x' : 'y',
        viewportRows,
        viewportCols,
        buttonSurface: item.buttonSurface ?? this.buttonSurface,
        buttonColor: item.buttonColor ?? this.buttonColor,
      }).mount(el);
      entry = { el, view, item, horizontal: isHoriz };
      this.nodes.set(item.id, entry);
      this.layer.append(el);
      this.createScrollbar(entry);
      el.addEventListener('wheel', e => { entry.item?.onUserScrollInput?.(); view.scrollByWheel(e); }, { passive: false });
      el.addEventListener('touchstart', () => entry.item?.onUserScrollInput?.(), { passive: true });
      el.addEventListener('keydown', (e) => {
        if (e.key === 'ArrowUp' || e.key === 'ArrowDown' || e.key === 'PageUp' || e.key === 'PageDown' || e.key === 'Home' || e.key === 'End') {
          entry.item?.onUserScrollInput?.();
        }
      });
      el.addEventListener('pointerleave', () => view.clearHover());
      let scrollRaf = 0;
      el.addEventListener(
        'scroll',
        () => {
          if (scrollRaf) return;
          scrollRaf = requestAnimationFrame(() => {
            scrollRaf = 0;
            if (this.disposed || view.disposed) return;
            const hoveredCleared = view.hovered !== null || view.menuHover !== null || view.hoveredGroup !== null;
            if (hoveredCleared) {
              view.hovered = null;
              view.hoveredGroup = null;
              view.menuHover = null;
            }
            if (!view.syncVirtualWindow(hoveredCleared) && hoveredCleared) {
              view.layoutCells();
            }
            view.paintCanvas();
            this.updateScrollbar(entry);
            entry.item?.onScroll?.(this._scrollMetrics(entry));
          });
        },
        { passive: true }
      );
      el.addEventListener('scrollend', () => {
        if (isHoriz) {
          el.scrollLeft = Math.round(el.scrollLeft / this.cellWidth) * this.cellWidth;
        } else {
          el.scrollTop = Math.round(el.scrollTop / this.cellHeight) * this.cellHeight;
        }
      });
    }
    entry.item = item;
    const { el, view } = entry;
    if (view.palette.background !== scrollBg) {
      view.setPalette(item.background ? { ...this.palette, background: item.background } : this.palette);
    }
    const prevVpRows = view.viewportRows;
    const prevVpCols = view.viewportCols;
    view.viewportRows = viewportRows;
    view.viewportCols = viewportCols;
    const railTop = isHoriz && item.railPosition === 'top';
    Object.assign(el.style, {
      left: item.x * this.cellWidth + 'px',
      top: (item.y + (railTop ? 1 : 0)) * this.cellHeight + 'px',
      width: viewportCols * this.cellWidth + 'px',
      height: viewportRows * this.cellHeight + 'px',
    });
    el.setAttribute('aria-label', item.label ?? item.id);
    view.buttonSurface = item.buttonSurface ?? this.buttonSurface;
    view.buttonColor = item.buttonColor ?? this.buttonColor;
    if (view.columns !== columns || view.rows !== rows || prevVpRows !== viewportRows || prevVpCols !== viewportCols) {
      if (view.columns !== columns || view.rows !== rows) {
        view.grid = new Grid(columns, rows);
        view.columns = columns;
        view.rows = rows;
        view._laidOutStart = 0;
        view._laidOutEnd = 0;
        view._writtenStart = 0;
        view._writtenEnd = 0;
      }
      view.resize(true);
      this._visualDirty = true;
    }
    const prevScrollPos = isHoriz ? el.scrollLeft : el.scrollTop;
    view.render(children);
    const scrollSig = `${columns}|${rows}|${viewportCols}|${viewportRows}|${prevScrollPos}|${isHoriz ? el.scrollLeft : el.scrollTop}`;
    if (entry._lastScrollSig !== scrollSig) {
      entry._lastScrollSig = scrollSig;
      this._visualDirty = true;
      if (typeof item.onScroll === 'function') {
        queueMicrotask(() => {
          if (!this.disposed && !view.disposed) entry.item?.onScroll?.(this._scrollMetrics(entry));
        });
      }
    }
    this.updateScrollbar(entry, false);
  }

  scrollbarMetrics(entry) {
    if (entry.horizontal) {
      const width = entry.item.width;
      const clientW = entry.el.clientWidth || width * this.cellWidth;
      const scrollW = Math.max(clientW, entry.el.scrollWidth || (entry.view?.columns ?? width) * this.cellWidth);
      const max = Math.max(0, scrollW - clientW);
      const length = max ? Math.max(1, Math.floor((width * clientW) / scrollW)) : width;
      const travel = width - length;
      const start = max ? Math.max(0, Math.min(travel, Math.round((entry.el.scrollLeft / max) * travel))) : 0;
      return { width, max, length, travel, start };
    }
    const height = entry.item.height;
    const max = Math.max(0, entry.el.scrollHeight - entry.el.clientHeight);
    const length = max ? Math.max(1, Math.floor((height * entry.el.clientHeight) / entry.el.scrollHeight)) : height;
    const travel = height - length;
    const start = max ? Math.round((entry.el.scrollTop / max) * travel) : 0;
    return { height, max, length, travel, start };
  }

  inputGlyphAtlas() {
    const { cellWidth: cw, cellHeight: ch, boxGap, dpr } = this;
    const key = [cw, ch, boxGap, dpr].join('/');
    if (this.inputAtlas?.key === key) return this.inputAtlas;
    const canvas = document.createElement('canvas');
    const tileHeight = Math.max(1, Math.round(ch * dpr));
    canvas.width = Math.max(1, Math.round(cw * dpr));
    canvas.height = tileHeight * INPUT_GLYPHS.length;
    const c = canvas.getContext('2d');
    c.scale(canvas.width / cw, tileHeight / ch);
    INPUT_GLYPHS.forEach((glyph, row) => {
      if (glyph === '░') drawShadeRun(c, 0, row * ch, 1, cw, ch, '#fff', boxGap);
      else if (STATUS_GLYPHS.has(glyph)) drawStatusGlyph(c, glyph, 0, row * ch, cw, ch, '#fff');
      else drawBoxGlyph(c, glyph, 0, row * ch, cw, ch, '#fff', 1, boxGap);
    });
    this.inputAtlas = { key, mask: 'url("' + canvas.toDataURL() + '")' };
    return this.inputAtlas;
  }

  // Keep the native control in charge of wrapping, editing, selection and IME.
  // Only mirror its ink when the value contains a glyph drawn by the grid.
  syncInputInk(entry) {
    const { el } = entry;
    const multiline = Boolean(entry.isTextarea) || el.tagName === 'TEXTAREA';
    const editableText = multiline || ['text', 'search', 'url', 'tel'].includes(el.type);
    const hasRichTokens = Boolean(entry.richController?.getSegments().some((s) => s.kind === 'token'));
    const value = editableText && !entry.composing && !hasRichTokens && entry.item.nativeText !== false ? el.value : '';
    if (!value || (entry.inkValue !== value && value.search(INPUT_GLYPH_RE) < 0)) {
      if (entry.ink) {
        entry.ink.remove();
        entry.ink = null;
        entry.inkValue = null;
        el.classList.remove('fm-custom-ink');
        entry.caretMirror?.classList.remove('fm-custom-ink');
        entry.inlineActionEl?.classList.remove('fm-custom-ink');
      }
      return;
    }
    if (typeof FontFace !== 'undefined' && 'sizeAdjust' in FontFace.prototype) {
      const face = inputSymbolFace(this.spaceAdvance, this.fontSize);
      if (this.inputFace !== face) {
        this.inputFace = face;
        this.element.style.setProperty('--fm-symbol-font', face.family);
        face.loaded.then(() => {
          if (this.disposed || this.inputFace !== face) return;
          for (const node of this.nodes.values()) if (node.ink) this.syncInputInk(node);
        }, () => {});
      }
    }
    if (!entry.ink) {
      const ink = document.createElement('div');
      ink.className = 'fm-input-ink' + (multiline ? ' fm-multiline-ink' : '');
      ink.inert = true;
      ink.setAttribute('aria-hidden', 'true');
      ink.append(document.createElement('div'));
      el.after(ink);
      entry.ink = ink;
      entry.inkValue = null;
      el.classList.add('fm-custom-ink');
      entry.caretMirror?.classList.add('fm-custom-ink');
      entry.inlineActionEl?.classList.add('fm-custom-ink');
    }
    const ink = entry.ink;
    const lines = ink.firstChild;
    const { left, top, width, height } = el.style;
    Object.assign(ink.style, { left, top, width, height });
    if (entry.inkValue !== value) {
      const fragment = document.createDocumentFragment();
      let start = 0;
      for (const match of value.matchAll(INPUT_GLYPH_RE)) {
        if (match.index > start) fragment.append(value.slice(start, match.index));
        const cell = document.createElement('span');
        cell.textContent = match[0];
        cell.style.setProperty('--fm-glyph-row', -INPUT_GLYPHS.indexOf(match[0]));
        fragment.append(cell);
        start = match.index + match[0].length;
      }
      fragment.append(value.slice(start));
      lines.replaceChildren(fragment);
      entry.inkValue = value;
    }
    const atlas = this.inputGlyphAtlas();
    ink.style.setProperty('--fm-glyph-mask', atlas.mask);
    ink.style.setProperty('--fm-glyph-width', this.cellWidth + 'px');
    ink.style.setProperty('--fm-atlas-height', this.cellHeight * INPUT_GLYPHS.length + 'px');
    // Inline glyph bounds depend on the font ascent. Anchor the mask to the grid row.
    const offset = lines.querySelector('span').offsetTop;
    ink.style.setProperty('--fm-glyph-top', (Math.round(offset / this.cellHeight) * this.cellHeight - offset) + 'px');
    lines.style.transform = `translate(${-el.scrollLeft}px, ${-el.scrollTop}px)`;
  }

  // In older WebViews mirror native wrapping to draw only the insertion mark.
  // The textarea still owns the text, selection, clipboard and IME.
  installWideCaret(entry) {
    const { el } = entry;
    const mirror = document.createElement('div');
    mirror.className = 'fm-caret-mirror';
    mirror.setAttribute('aria-hidden', 'true');
    const before = document.createTextNode('');
    const after = document.createElement('span');
    mirror.append(before, after);
    el.classList.add('fm-wide-caret');
    const sync = () => {
      if (entry.richController) {
        const parts = entry.richController.getDisplayPartsAtCaret();
        if (document.activeElement !== el || !parts.collapsed) {
          mirror.remove();
          return;
        }
        if (!mirror.isConnected) el.after(mirror);
        const { left, top, width, height } = el.style;
        Object.assign(mirror.style, { left, top, width, height });
        before.data = parts.before;
        after.textContent = parts.after || '\u200b';
        mirror.scrollTop = el.scrollTop;
        mirror.scrollLeft = el.scrollLeft;
        return;
      }
      if (document.activeElement !== el || el.selectionStart !== el.selectionEnd) {
        mirror.remove();
        return;
      }
      if (!mirror.isConnected) el.after(mirror);
      const { left, top, width, height } = el.style;
      Object.assign(mirror.style, { left, top, width, height });
      const pos = el.selectionStart;
      before.data = el.value.slice(0, pos);
      after.textContent = el.value.slice(pos) || '\u200b';
      mirror.scrollTop = el.scrollTop;
      mirror.scrollLeft = el.scrollLeft;
    };
    for (const event of ['focus', 'blur', 'input', 'selectionchange', 'keyup', 'pointerup', 'scroll']) {
      el.addEventListener(event, sync);
    }
    entry.syncCaret = sync;
    entry.caretMirror = mirror;
  }

  syncInlineAction(entry) {
    const { el, item } = entry;
    if (!el || (!entry.isTextarea && el.tagName !== 'TEXTAREA')) return;
    const action = item?.inlineAction;
    if (!action || !action.text || item.disabled || entry.composing || item.nativeText === false) {
      if (entry.inlineActionEl) {
        entry.inlineActionEl.remove();
        entry.inlineActionEl = null;
        entry.inlineActionBefore = null;
        entry.inlineActionBtn = null;
        entry.inlineActionAfter = null;
      }
      el.classList.remove('fm-has-inline-action', 'fm-inline-action-masked');
      if (entry.ink) entry.ink.style.visibility = '';
      return;
    }
    if (!entry.inlineActionEl) {
      const box = document.createElement('div');
      box.className = 'fm-inline-action';
      const beforeNode = document.createElement('span');
      beforeNode.className = 'fm-inline-action-before';
      const btn = document.createElement('span');
      btn.className = 'fm-inline-action-btn';
      btn.setAttribute('role', 'button');
      btn.tabIndex = -1;
      const afterNode = document.createElement('span');
      afterNode.className = 'fm-inline-action-after';
      box.append(beforeNode, btn, afterNode);
      btn.addEventListener('mousedown', (e) => {
        if (e.button === 0 && entry.item?.inlineAction?.keepSelection) {
          e.preventDefault();
          e.stopPropagation();
        }
      });
      btn.addEventListener('pointerdown', (e) => {
        if (e.button === 0) e.stopPropagation();
      });
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const cur = entry.item?.inlineAction;
        if (!cur || entry.item?.disabled) return;
        cur.onActivate?.(e);
      });
      entry.inlineActionEl = box;
      entry.inlineActionBefore = beforeNode;
      entry.inlineActionBtn = btn;
      entry.inlineActionAfter = afterNode;
    }
    const box = entry.inlineActionEl;
    const beforeNode = entry.inlineActionBefore;
    const btn = entry.inlineActionBtn;
    const afterNode = entry.inlineActionAfter;
    const anchor = entry.ink?.isConnected ? entry.ink : el;
    if (!box.isConnected) anchor.after(box);
    const { left, top, width, height } = el.style;
    Object.assign(box.style, { left, top, width, height });
    box.inert = el.inert;
    box.classList.toggle('fm-custom-ink', el.classList.contains('fm-custom-ink'));

    const widthCells = Math.max(1, (item.width ?? 1) - 1);
    const fullText = buttonText(action.text, false, true);
    const shortText = action.shortText ? buttonText(action.shortText, false, true) : '';
    const richSplit = entry.richController ? entry.richController.getSegmentsSplitAtCaret() : null;
    const richDispBefore = richSplit ? richSplit.before.map((s) => s.display).join('') : '';
    const richDispAfter = richSplit ? richSplit.after.map((s) => s.display).join('') : '';
    const seg = buildInlineCaretActionSegments({
      value: richSplit ? richDispBefore + richDispAfter : el.value,
      selStart: richSplit ? richDispBefore.length : el.selectionStart,
      selEnd: richSplit ? richDispBefore.length : el.selectionEnd,
      text: fullText,
      shortText,
      maxWidthCells: widthCells,
    });
    if (richSplit) {
      const fillRich = (target, segList, leadPad, trailPad) => {
        const frag = document.createDocumentFragment();
        if (leadPad) frag.append(document.createTextNode(leadPad));
        for (let k = 0; k < segList.length; k++) {
          const part = segList[k];
          if (part.kind === 'token') {
            const sp = document.createElement('span');
            sp.className = 'fm-composer-token' + (part.colorKind === 'muted' ? ' fm-composer-token--muted' : '');
            sp.textContent = part.display;
            frag.append(sp);
          } else {
            frag.append(document.createTextNode(part.display));
          }
        }
        if (trailPad) frag.append(document.createTextNode(trailPad));
        target.replaceChildren(frag);
      };
      box.style.setProperty('--fm-token-link', el.style.getPropertyValue('--fm-token-link'));
      box.style.setProperty('--fm-token-muted', el.style.getPropertyValue('--fm-token-muted'));
      fillRich(beforeNode, richSplit.before, '', seg.padBefore);
      fillRich(afterNode, richSplit.after, seg.padAfter, '');
    } else {
      beforeNode.textContent = seg.before + seg.padBefore;
    }
    btn.textContent = seg.label;
    if (!richSplit) afterNode.textContent = seg.padAfter + seg.after;
    btn.setAttribute('aria-label', action.label ?? seg.label);
    const restingColor = action.color ?? this.palette.light ?? this.palette.positive;
    const hoverColor = action.hoverColor ?? intentHoverColor(action.intent, this.palette);
    btn.style.setProperty('--fm-inline-action-color', restingColor);
    btn.style.setProperty('--fm-inline-action-hover', hoverColor);

    el.classList.toggle('fm-has-inline-action', seg.hidePlaceholder);
    box.scrollTop = el.scrollTop;
    box.scrollLeft = el.scrollLeft;

    let scrolledOutOfSync = false;
    if (typeof box.getBoundingClientRect === 'function' && typeof btn.getBoundingClientRect === 'function') {
      const mRect = box.getBoundingClientRect();
      const bRect = btn.getBoundingClientRect();
      if (mRect.height > 0 && bRect.height > 0) {
        if (bRect.bottom > mRect.bottom + 1) {
          const step = Math.max(1, this.cellHeight);
          const delta = Math.ceil((bRect.bottom - mRect.bottom) / step) * step;
          box.scrollTop += delta;
          scrolledOutOfSync = true;
        } else if (bRect.top < mRect.top - 1) {
          const step = Math.max(1, this.cellHeight);
          const delta = Math.ceil((mRect.top - bRect.top) / step) * step;
          box.scrollTop = Math.max(0, box.scrollTop - delta);
          scrolledOutOfSync = true;
        }
      }
    }

    const masked = Boolean(seg.reflowText || scrolledOutOfSync);
    el.classList.toggle('fm-inline-action-masked', masked);
    box.classList.toggle('fm-inline-action-reflow', masked);
    if (entry.ink) entry.ink.style.visibility = masked ? 'hidden' : '';
  }

  drawScrollbar(entry) {
    const { item } = entry;
    if (item.railPosition === 'none') return;
    const { max, start, length } = this.scrollbarMetrics(entry);
    if (!max) return;
    const thumbColor = entry.railHover || entry.drag ? (this.palette.amber ?? this.palette.light ?? this.palette.positive) : this.palette.foreground;
    if (entry.horizontal) {
      const y = item.railPosition === 'top' ? item.y : item.y + item.height - 1;
      for (let col = 0; col < item.width; col++) {
        const x = item.x + col;
        const thumb = col >= start && col < start + length;
        // An embedded horizontal rail shares the divider already painted in this cell.
        const cell = this.grid.cells[y]?.[x];
        const trackColor = cell?.glyph === '─' ? cell.color : this.palette.line;
        this.grid.write(x, y, thumb ? '━' : '─', { color: thumb ? thumbColor : trackColor });
      }
      return;
    }
    const x = item.x + item.width - 1;
    for (let row = 0; row < item.height; row++) {
      const y = item.y + row;
      const thumb = row >= start && row < start + length;
      // An embedded rail shares the border already painted in this cell.
      const cell = this.grid.cells[y]?.[x];
      const trackColor = cell?.glyph === '│' ? cell.color : this.palette.line;
      this.grid.write(x, y, thumb ? '┃' : '│', { color: thumb ? thumbColor : trackColor });
    }
  }

  createTextareaScrollbar(entry) {
    const rail = document.createElement('div');
    entry.rail = rail;
    rail.className = 'fm-scrollbar';
    rail.setAttribute('aria-hidden', 'true');
    this.layer.append(rail);
    const rowAt = (e) => {
      const r = rail.getBoundingClientRect();
      return ((e.clientY - r.top) / Math.max(1, r.height)) * (entry.item.height ?? 1);
    };
    const set = (top) => {
      const max = Math.max(0, entry.el.scrollHeight - entry.el.clientHeight);
      entry.el.scrollTop = Math.max(0, Math.min(max, top));
      this.updateTextareaScrollbar(entry);
    };
    rail.addEventListener('pointerenter', () => { entry.railHover = true; this.paint(); });
    rail.addEventListener('pointerleave', () => { entry.railHover = false; this.paint(); });
    rail.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      const m = this.scrollbarMetrics(entry);
      const row = rowAt(e);
      if (row >= m.start && row < m.start + m.length) {
        entry.drag = { row, top: entry.el.scrollTop };
        if (e.isTrusted) rail.setPointerCapture(e.pointerId);
      } else {
        set(entry.el.scrollTop + (row < m.start ? -1 : 1) * entry.el.clientHeight);
      }
      this.paint();
    });
    rail.addEventListener('pointermove', (e) => {
      if (!entry.drag) return;
      const m = this.scrollbarMetrics(entry);
      if (m.travel) set(entry.drag.top + ((rowAt(e) - entry.drag.row) / m.travel) * m.max);
    });
    const release = () => { entry.drag = null; this.paint(); };
    rail.addEventListener('pointerup', release);
    rail.addEventListener('pointercancel', release);
    rail.addEventListener('lostpointercapture', release);
    rail.addEventListener('wheel', (e) => {
      e.preventDefault();
      e.stopPropagation();
      const delta = e.deltaMode === 1 ? e.deltaY * this.cellHeight : e.deltaY;
      set(entry.el.scrollTop + delta);
    }, { passive: false });
  }

  updateTextareaScrollbar(entry) {
    if (!entry?.rail) return;
    const { rail, item, el } = entry;
    const h = item.height ?? 1;
    const max = Math.max(0, el.scrollHeight - el.clientHeight);
    Object.assign(rail.style, {
      left: (item.x + item.width - 1) * this.cellWidth + 'px',
      top: item.y * this.cellHeight + 'px',
      width: this.cellWidth + 'px',
      height: h * this.cellHeight + 'px',
    });
    rail.hidden = max <= 2;
    this.paint();
  }

  createScrollbar(entry) {
    const isHoriz = Boolean(entry.horizontal);
    const rail = document.createElement('div');
    entry.rail = rail;
    rail.className = 'fm-scrollbar';
    rail.tabIndex = 0;
    rail.setAttribute('role', 'scrollbar');
    rail.setAttribute('aria-orientation', isHoriz ? 'horizontal' : 'vertical');
    rail.setAttribute('aria-valuemin', '0');
    entry.el.id = 'fm-scroll-' + crypto.randomUUID();
    rail.setAttribute('aria-controls', entry.el.id);
    this.layer.append(rail);
    const posAt = (e) => {
      const r = rail.getBoundingClientRect();
      if (isHoriz) return ((e.clientX - r.left) / Math.max(1, r.width)) * entry.item.width;
      return ((e.clientY - r.top) / Math.max(1, r.height)) * entry.item.height;
    };
    const set = (offset) => {
      if (isHoriz) {
        entry.el.scrollLeft = Math.max(0, Math.round(offset / this.cellWidth) * this.cellWidth);
      } else {
        entry.el.scrollTop = Math.max(0, Math.round(offset / this.cellHeight) * this.cellHeight);
      }
      this.updateScrollbar(entry);
    };
    rail.addEventListener('pointerenter', () => {
      entry.railHover = true;
      this.paint();
    });
    rail.addEventListener('pointerleave', () => {
      entry.railHover = false;
      this.paint();
    });
    rail.addEventListener('pointerdown', (e) => {
      if (e.button !== 0) return;
      e.preventDefault();
      entry.item?.onUserScrollInput?.();
      rail.focus({ preventScroll: true });
      const m = this.scrollbarMetrics(entry);
      const pos = posAt(e);
      const current = isHoriz ? entry.el.scrollLeft : entry.el.scrollTop;
      const page = isHoriz ? entry.el.clientWidth : entry.el.clientHeight;
      if (pos >= m.start && pos < m.start + m.length) {
        entry.drag = { pos, origin: current, pointer: e.pointerId };
        if (e.isTrusted) rail.setPointerCapture(e.pointerId);
      } else {
        set(current + (pos < m.start ? -1 : 1) * page);
      }
      this.paint();
    });
    rail.addEventListener('pointermove', (e) => {
      if (!entry.drag) return;
      const m = this.scrollbarMetrics(entry);
      if (m.travel) set(entry.drag.origin + ((posAt(e) - entry.drag.pos) / m.travel) * m.max);
    });
    const release = () => {
      entry.drag = null;
      this.paint();
    };
    rail.addEventListener('pointerup', release);
    rail.addEventListener('pointercancel', release);
    rail.addEventListener('lostpointercapture', release);
    rail.addEventListener('keydown', (e) => {
      const m = this.scrollbarMetrics(entry);
      const current = isHoriz ? entry.el.scrollLeft : entry.el.scrollTop;
      const step = isHoriz
        ? {
            ArrowLeft: -this.cellWidth * 3,
            ArrowRight: this.cellWidth * 3,
            PageUp: -entry.el.clientWidth,
            PageDown: entry.el.clientWidth,
          }
        : {
            ArrowUp: -this.cellHeight,
            ArrowDown: this.cellHeight,
            PageUp: -entry.el.clientHeight,
            PageDown: entry.el.clientHeight,
          };
      if (e.key in step) {
        e.preventDefault();
        entry.item?.onUserScrollInput?.();
        set(current + step[e.key]);
      } else if (e.key === 'Home' || e.key === 'End') {
        e.preventDefault();
        entry.item?.onUserScrollInput?.();
        set(e.key === 'Home' ? 0 : m.max);
      }
    });
    rail.addEventListener(
      'wheel',
      (e) => {
        if (e.ctrlKey) return;
        e.preventDefault();
        e.stopPropagation();
        entry.item?.onUserScrollInput?.();
        if (isHoriz) {
          const rawDelta = Math.abs(e.deltaX) >= Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
          const delta =
            e.deltaMode === 1
              ? rawDelta * this.cellWidth * 3
              : e.deltaMode === 2
                ? rawDelta * entry.el.clientWidth
                : rawDelta;
          set(entry.el.scrollLeft + delta);
          return;
        }
        const delta =
          e.deltaMode === 1
            ? e.deltaY * this.cellHeight
            : e.deltaMode === 2
              ? e.deltaY * entry.el.clientHeight
              : e.deltaY;
        set(entry.el.scrollTop + delta);
      },
      { passive: false }
    );
  }

  updateScrollbar(entry, repaint = true) {
    const { rail, item } = entry;
    if (item.railPosition === 'none') {
      rail.hidden = true;
      return;
    }
    const m = this.scrollbarMetrics(entry);
    if (entry.horizontal) {
      const railTop = item.railPosition === 'top';
      Object.assign(rail.style, {
        left: item.x * this.cellWidth + 'px',
        top: (railTop ? item.y : item.y + item.height - 1) * this.cellHeight + 'px',
        width: item.width * this.cellWidth + 'px',
        height: this.cellHeight + 'px',
      });
      rail.hidden = !m.max;
      rail.setAttribute('aria-label', item.label ?? 'прокрутка');
      rail.setAttribute('aria-valuemax', String(Math.round(m.max / this.cellWidth)));
      rail.setAttribute('aria-valuenow', String(Math.round(entry.el.scrollLeft / this.cellWidth)));
      if (repaint) this.paint();
      return;
    }
    Object.assign(rail.style, {
      left: (item.x + item.width - 1) * this.cellWidth + 'px',
      top: item.y * this.cellHeight + 'px',
      width: this.cellWidth + 'px',
      height: item.height * this.cellHeight + 'px',
    });
    rail.hidden = !m.max;
    rail.setAttribute('aria-label', item.label ?? 'прокрутка');
    rail.setAttribute('aria-valuemax', String(m.max / this.cellHeight));
    rail.setAttribute('aria-valuenow', String(Math.round(entry.el.scrollTop / this.cellHeight)));
    if (repaint) this.paint();
  }

  getNode(id) {
    if (this.nodes.has(id)) return this.nodes.get(id);
    for (const entry of this.nodes.values()) {
      if (entry.isPane && !entry.item.active) continue;
      const found = entry.view?.getNode(id);
      if (found) return found;
    }
  }

  _scrollMetrics(entry) {
    if (!entry?.view) return null;
    const ch = Math.max(1, this.cellHeight);
    const maxPx = Math.max(0, entry.el.scrollHeight - entry.el.clientHeight);
    const topPx = Math.max(0, Math.min(maxPx, entry.el.scrollTop));
    return { cellHeight: ch, topPx, maxPx, topRow: topPx / ch, maxRow: maxPx / ch, remainingRows: Math.max(0, (maxPx - topPx) / ch) };
  }

  getScrollMetrics(id) {
    return this._scrollMetrics(this.getNode(id));
  }

  setScrollTopPx(id, px) {
    const entry = this.getNode(id);
    if (!entry?.view) return this;
    const maxPx = Math.max(0, entry.el.scrollHeight - entry.el.clientHeight);
    entry.el.scrollTop = Math.max(0, Math.min(maxPx, Number(px) || 0));
    entry.view.syncVirtualWindow();
    entry.view.paintCanvas();
    this.updateScrollbar(entry);
    entry.item?.onScroll?.(this._scrollMetrics(entry));
    return this;
  }

  scrollTo(id, row = 0) {
    const entry = this.getNode(id);
    if (!entry?.view) return this;
    entry.el.scrollTop = Math.max(0, row) * this.cellHeight;
    entry.view.syncVirtualWindow();
    entry.view.paintCanvas();
    this.updateScrollbar(entry);
    entry.item?.onScroll?.(this._scrollMetrics(entry));
    return this;
  }

  scrollToBottom(id) {
    const entry = this.getNode(id);
    if (!entry?.view) return this;
    entry.el.scrollTop = Math.max(0, entry.el.scrollHeight - entry.el.clientHeight);
    entry.view.syncVirtualWindow();
    entry.view.paintCanvas();
    this.updateScrollbar(entry);
    entry.item?.onScroll?.(this._scrollMetrics(entry));
    return this;
  }

  scrollToEndX(id) {
    const entry = this.getNode(id);
    if (!entry?.view) return this;
    entry.el.scrollLeft = Math.max(0, entry.el.scrollWidth - entry.el.clientWidth);
    entry.view.paintCanvas();
    this.updateScrollbar(entry);
    return this;
  }

  isNearBottom(id, thresholdRows = 3) {
    const entry = this.getNode(id);
    if (!entry?.view) return true;
    const remaining = entry.el.scrollHeight - entry.el.clientHeight - entry.el.scrollTop;
    return remaining <= thresholdRows * this.cellHeight;
  }

  closeMenus() {
    this.closeMenu();
    for (const entry of this.nodes.values()) entry.view?.closeMenus();
  }

  openMenu(item, trigger) {
    for (const v of [...ACTIVE_MENU_VIEWS]) {
      if (v !== this) v.closeMenu();
    }
    this.closeMenu();
    this.menuId = item.id;
    this.menuTrigger = trigger;
    const menu = document.createElement('div');
    menu.className = 'fm-menu';
    menu.setAttribute('role', 'menu');
    menu.setAttribute('aria-label', item.label ?? item.text);
    const options = item.options ?? [];
    const desiredW = Math.max(2, ...options.map((o) => textWidth(buttonText(o.text, false, true)) + 2));
    const maxMenuRows = Number.isFinite(item.maxRows) && item.maxRows > 0 ? Math.floor(item.maxRows) : 14;
    const wantRows = Math.max(1, Math.min(options.length, maxMenuRows));
    let availBelow = Math.max(0, this.rows - (item.y + 1));
    let availAbove = Math.max(0, item.y);
    if (this.scrollHost) {
      const viewTopRow = Math.floor(this.scrollHost.scrollTop / this.cellHeight);
      const viewBotRow = Math.floor((this.scrollHost.scrollTop + this.scrollHost.clientHeight) / this.cellHeight);
      const visBelow = Math.max(0, Math.min(this.rows, viewBotRow) - (item.y + 1));
      const visAbove = Math.max(0, item.y - viewTopRow);
      if (availBelow >= wantRows && visBelow < wantRows && visAbove >= wantRows) {
        availBelow = visBelow;
        availAbove = visAbove;
      }
    }
    const openUp =
      item.openUp === true
        ? availAbove > 0
        : item.openUp === false
          ? availBelow <= 0 && availAbove > 0
          : availBelow < wantRows && availAbove > availBelow;
    const visibleRows = openUp
      ? Math.max(1, Math.min(wantRows, availAbove))
      : Math.max(1, Math.min(wantRows, Math.max(1, availBelow)));
    const y = openUp ? Math.max(0, item.y - visibleRows) : item.y + 1;
    if (this.scrollHost) {
      if (openUp) {
        const neededTop = y * this.cellHeight;
        if (neededTop < this.scrollHost.scrollTop) {
          this.scrollHost.scrollTop = Math.max(0, neededTop);
        }
      } else {
        const neededBottom = (y + visibleRows) * this.cellHeight;
        const viewBottom = this.scrollHost.scrollTop + this.scrollHost.clientHeight;
        if (neededBottom > viewBottom) {
          this.scrollHost.scrollTop = Math.max(0, neededBottom - this.scrollHost.clientHeight);
        }
      }
    }
    const needsScroll = options.length > visibleRows;
    const wantedW = Math.min(this.columns, desiredW + Number(needsScroll));
    const leftBracketX = item.x + this.actionOffset(item);
    const openLeft = leftBracketX + wantedW > this.columns;
    const triggerW = Math.min(textWidth(this.displayText(item).trimEnd()), item.width ?? this.columns,
      item.marqueeWidth ?? this.columns, this.columns - item.x);
    const branchX = openLeft ? item.x + Math.max(1, triggerW) - 1 : leftBracketX;
    const totalW = openLeft ? Math.min(wantedW, branchX + 1) : wantedW;
    const x = openLeft ? branchX + 1 - totalW : branchX;
    const listW = totalW - Number(needsScroll);
    const info = { x, y, width: totalW, listW, branchX, options, visibleRows, offset: 0, openUp, openLeft };

    Object.assign(menu.style, {
      left: x * this.cellWidth + 'px',
      top: y * this.cellHeight + 'px',
      width: totalW * this.cellWidth + 'px',
      height: visibleRows * this.cellHeight + 'px',
    });

    const listEl = document.createElement('div');
    listEl.className = 'fm-menu-list';
    listEl.style.width = listW * this.cellWidth + 'px';
    listEl.style.height = visibleRows * this.cellHeight + 'px';
    menu.append(listEl);

    options.forEach((option, index) => {
      const b = document.createElement('button');
      b.type = 'button';
      const prefEl = document.createElement('span');
      prefEl.className = 'fm-menu-pref';
      prefEl.style.width = this.cellWidth + 'px';
      prefEl.style.height = this.cellHeight + 'px';
      prefEl.style[openLeft ? 'marginLeft' : 'marginRight'] = this.cellWidth + 'px';
      const prefChar = menuBranch(info, index);
      prefEl.append(boxGlyphSvg(prefChar, this.cellWidth, this.cellHeight, this.boxGap));
      const lblEl = document.createElement('span');
      lblEl.className = 'fm-menu-lbl';
      lblEl.textContent = menuOptionLabel(info, option).text;
      if (openLeft) {
        lblEl.style.textAlign = 'right';
        b.append(lblEl, prefEl);
      } else {
        b.append(prefEl, lblEl);
      }
      // Native HTML tooltips are intentionally omitted across FrameMono UI.
      b.setAttribute('aria-label', option.text);
      b.setAttribute('role', 'menuitem');
      b.disabled = !!option.disabled;
      b.addEventListener('keydown', (e) => {
        if (!b.disabled && ['Enter', ' '].includes(e.key)) {
          this.pressed = { menuIndex: index };
          this.paint();
        }
      });
      b.onclick = () => {
        const current = this.nodes.get(item.id)?.item.options?.[index];
        this.closeMenu(true);
        if (current && !current.disabled) current.onActivate?.();
      };
      listEl.append(b);
    });

    if (needsScroll) {
      const rail = document.createElement('div');
      rail.className = 'fm-menu-rail';
      rail.style.width = this.cellWidth + 'px';
      rail.style.height = visibleRows * this.cellHeight + 'px';
      let railHover = false;
      let drag = null;
      const paintMenuRail = () => {
        const max = Math.max(1, listEl.scrollHeight - listEl.clientHeight);
        const length = Math.max(1, Math.floor((visibleRows * listEl.clientHeight) / Math.max(1, listEl.scrollHeight)));
        const travel = Math.max(0, visibleRows - length);
        const start = travel ? Math.round((listEl.scrollTop / max) * travel) : 0;
        const nodes = [];
        for (let r = 0; r < visibleRows; r++) {
          const sp = document.createElement('span');
          const thumb = r >= start && r < start + length;
          sp.style.width = this.cellWidth + 'px';
          sp.style.height = this.cellHeight + 'px';
          sp.style.color = thumb ? (railHover || drag ? (this.palette.amber ?? this.palette.light ?? this.palette.positive) : this.palette.foreground) : this.palette.line;
          sp.append(boxGlyphSvg(thumb ? '┃' : '│', this.cellWidth, this.cellHeight, this.boxGap));
          nodes.push(sp);
        }
        rail.replaceChildren(...nodes);
      };
      const rowAt = (e) => {
        const rc = rail.getBoundingClientRect();
        return ((e.clientY - rc.top) / Math.max(1, rc.height)) * visibleRows;
      };
      const setTop = (top) => {
        const max = Math.max(0, listEl.scrollHeight - listEl.clientHeight);
        const snapped = Math.round(top / this.cellHeight) * this.cellHeight;
        listEl.scrollTop = Math.max(0, Math.min(max, snapped));
        paintMenuRail();
      };
      listEl.addEventListener('scroll', () => {
        info.offset = Math.min(options.length - visibleRows, Math.round(listEl.scrollTop / this.cellHeight));
        paintMenuRail();
        this.paint();
      });
      listEl.addEventListener('wheel', (e) => {
        e.preventDefault();
        e.stopPropagation();
        const delta = e.deltaMode === 1 ? e.deltaY * this.cellHeight : e.deltaY;
        setTop(listEl.scrollTop + Math.sign(delta) * Math.max(1, Math.round(Math.abs(delta) / this.cellHeight)) * this.cellHeight);
      }, { passive: false });
      rail.addEventListener('pointerenter', () => { railHover = true; paintMenuRail(); });
      rail.addEventListener('pointerleave', () => { railHover = false; paintMenuRail(); });
      rail.addEventListener('pointerdown', (e) => {
        if (e.button !== 0) return;
        e.preventDefault();
        const max = Math.max(1, listEl.scrollHeight - listEl.clientHeight);
        const length = Math.max(1, Math.floor((visibleRows * listEl.clientHeight) / Math.max(1, listEl.scrollHeight)));
        const travel = Math.max(0, visibleRows - length);
        const start = travel ? Math.round((listEl.scrollTop / max) * travel) : 0;
        const r = rowAt(e);
        if (r >= start && r < start + length) {
          drag = { r, top: listEl.scrollTop };
          if (e.isTrusted) rail.setPointerCapture(e.pointerId);
        } else {
          setTop(listEl.scrollTop + (r < start ? -1 : 1) * listEl.clientHeight);
        }
        paintMenuRail();
      });
      rail.addEventListener('pointermove', (e) => {
        if (!drag) return;
        const max = Math.max(1, listEl.scrollHeight - listEl.clientHeight);
        const length = Math.max(1, Math.floor((visibleRows * listEl.clientHeight) / Math.max(1, listEl.scrollHeight)));
        const travel = Math.max(0, visibleRows - length);
        if (travel) setTop(drag.top + ((rowAt(e) - drag.r) / travel) * max);
      });
      const release = () => { drag = null; paintMenuRail(); };
      rail.addEventListener('pointerup', release);
      rail.addEventListener('pointercancel', release);
      rail.addEventListener('lostpointercapture', release);
      if (openLeft) menu.prepend(rail);
      else menu.append(rail);
      requestAnimationFrame(paintMenuRail);
    }

    menu.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        this.closeMenu(true);
        return;
      }
      if (!['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(e.key)) return;
      e.preventDefault();
      const buttons = [...listEl.querySelectorAll('button:not(:disabled)')];
      if (!buttons.length) return;
      const i = buttons.indexOf(document.activeElement);
      const next =
        e.key === 'Home'
          ? 0
          : e.key === 'End'
            ? buttons.length - 1
            : (i + (e.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
      buttons[next].focus();
    });
    const menuHost = trigger?.classList?.contains('fm-pane-action') && trigger.parentElement
      ? trigger.parentElement
      : this.element;
    menuHost.append(menu);
    const menuButtons = [...listEl.querySelectorAll('button')];
    const selectedIdx = options.findIndex((o) => o && o.selected && !o.disabled);
    if (needsScroll && selectedIdx >= 0) {
      const maxOffset = Math.max(0, options.length - visibleRows);
      const targetRow = Math.max(0, Math.min(maxOffset, selectedIdx - Math.floor(visibleRows / 2)));
      listEl.scrollTop = targetRow * this.cellHeight;
      info.offset = targetRow;
    }
    this.menu = menu;
    this.menuInfo = info;
    ACTIVE_MENU_VIEWS.add(this);
    this.paint();
    trigger.setAttribute('aria-expanded', 'true');
    const focusTarget = (selectedIdx >= 0 ? menuButtons[selectedIdx] : null) || listEl.querySelector('button:not(:disabled)');
    focusTarget?.focus({ preventScroll: true });
  }

  closeMenu(restoreFocus = false) {
    ACTIVE_MENU_VIEWS.delete(this);
    this.menu?.remove();
    this.menuTrigger?.setAttribute('aria-expanded', 'false');
    if (restoreFocus) this.menuTrigger?.focus();
    this.menu = null;
    this.menuId = null;
    this.menuTrigger = null;
    this.menuInfo = null;
    this.menuHover = null;
    this.pressed = null;
    this.paint();
  }

  emboldenButton(x, y, text) {
    for (let column = x; column < x + textWidth(text); column++) {
      const cell = this.grid.cells[y]?.[column];
      if (cell && !cell.continuation) cell.embolden = true;
    }
  }

  focus(id) {
    this.getNode(id)?.el.focus();
  }

  layoutCells(dirtyRows = null) {
    this._perfRecord('layoutCalls');
    const p = this.palette;
    const isVirtualized = Boolean(this.scrollHost);
    const hasDirty = Boolean(dirtyRows && dirtyRows.size > 0);
    let rangeStart = 0;
    let rangeEnd = this.rows;
    if (hasDirty) {
      for (const r of dirtyRows) {
        if (r >= 0 && r < this.rows) this.grid.clearRange(r, r + 1);
      }
      this.inputUnderlines = this.inputUnderlines.filter((u) => !dirtyRows.has(u.y));
    } else if (isVirtualized) {
      const bounds = this.visibleRowBounds(24);
      rangeStart = bounds.startRow;
      rangeEnd = bounds.endRow;
      const prevStart = Math.min(this._laidOutStart, this._writtenStart);
      const prevEnd = Math.max(this._laidOutEnd, this._writtenEnd);
      if (prevEnd > prevStart) {
        this.grid.clearRange(prevStart, prevEnd);
      }
      this.grid.clearRange(rangeStart, rangeEnd);
      this.inputUnderlines = [];
    } else {
      this.grid.clear();
      this.inputUnderlines = [];
    }
    let writtenStart = rangeStart;
    let writtenEnd = rangeEnd;

    // Wrapped inline buttons share their pointer state across visual rows.
    const hoveredButtonGroup =
      this.nodes.get(this.hovered)?.item.buttonGroup ??
      (this.hovered ? this.items.find((i) => i.id === this.hovered)?.buttonGroup : undefined);
    const pressedButtonGroup =
      this.nodes.get(this.pressed?.id)?.item.buttonGroup ??
      (this.pressed?.id ? this.items.find((i) => i.id === this.pressed.id)?.buttonGroup : undefined);
    const boxes = [];
    for (const item of this.items) {
      if (item.type === 'box') {
        boxes.push({
          x: item.x,
          y: item.y,
          w: Math.max(2, item.width ?? 10),
          h: Math.max(2, item.height ?? 3),
          color: item.color ?? p.line,
          titleColor: item.titleColor,
          dividers: Array.isArray(item.dividers) ? item.dividers : null,
        });
      }
    }
    const restingButtonColor = (item) => {
      const explicit = item.color ?? resolveButtonSurfaceColor(item.buttonSurface, p);
      if (item.height > 1) return explicit;
      for (let i = boxes.length - 1; i >= 0; i--) {
        const b = boxes[i];
        const onBorder = item.y === b.y || item.y === b.y + b.h - 1 || (b.dividers && b.dividers.includes(item.y - b.y));
        if (onBorder && item.x >= b.x && item.x < b.x + b.w) {
          // Passive strokes are too faint for controls, including plugin actions.
          if (b.color === p.line || b.color === p.dim) return p.muted;
          return explicit ?? b.titleColor ?? b.color;
        }
      }
      return explicit;
    };

    for (const item of this.items) {
      if (item.type === 'overlay' || item.type === 'pane' || item.type === 'drag' || item.type === 'selectableText' || item.type === 'selectionRegion' || item.hitOnly) continue;
      if (item.hoverOnly && !this.isItemHoverVisible(item)) continue;
      if (hasDirty || isVirtualized) {
        const ih =
          item.height !== undefined
            ? item.height
            : item.type === 'art'
              ? (item.lines?.length ?? 1)
              : item.type === 'vline' || item.type === 'splitter'
                ? Math.max(1, this.rows - item.y)
                : 1;
        if (hasDirty) {
          const pad = item.type === 'art' && item.inkHalo ? 1 : 0;
          const y0 = item.y - pad;
          const y1 = item.y + ih + pad;
          let hitsDirty = false;
          for (const dr of dirtyRows) {
            if (dr >= y0 && dr < y1) {
              hitsDirty = true;
              break;
            }
          }
          if (!hitsDirty) continue;
        } else {
          if (item.y + ih <= rangeStart || item.y >= rangeEnd) continue;
          if (item.y < writtenStart) writtenStart = Math.max(0, item.y);
          if (item.y + ih > writtenEnd) writtenEnd = Math.min(this.rows, item.y + ih);
        }
      }
      if (item.type === 'scroll') {
        const entry = this.nodes.get(item.id);
        if (entry?.rail) {
          this.drawScrollbar(entry);
        }
        continue;
      }
      if (item.type === 'line') {
        const w = item.width ?? this.columns - item.x;
        this.grid.write(item.x, item.y, (item.char || '─').repeat(Math.max(0, Math.min(w, this.columns - item.x))), {
          color: item.color ?? p.line,
        });
        continue;
      }
      if (item.type === 'vline') {
        const h = item.height ?? this.rows - item.y;
        const ch = item.char || '│';
        for (let i = 0; i < h; i++) {
          this.grid.write(item.x, item.y + i, ch, { color: item.color ?? p.line });
        }
        continue;
      }
      if (item.type === 'splitter') {
        const entry = this.nodes.get(item.id);
        const hot = entry?.hover || entry?.dragging;
        const color = hot ? (p.amber ?? p.light ?? p.positive) : item.color ?? p.line;
        if (item.axis === 'y') {
          const ch = hot ? '━' : item.char || '┄';
          this.grid.write(item.x, item.y, ch.repeat(item.width), { color });
        } else {
          const ch = hot ? '┃' : item.char || '┆';
          const height = item.height ?? this.rows - item.y;
          for (let i = 0; i < height; i++) this.grid.write(item.x, item.y + i, ch, { color });
        }
        continue;
      }
      if (item.type === 'box') {
        const w = Math.max(2, item.width ?? 10);
        const h = Math.max(2, item.height ?? 3);
        const bc = item.color ?? p.line;
        const tl = item.sharp ? '┌' : '╭';
        const tr = item.sharp ? '┐' : '╮';
        const bl = item.sharp ? '└' : '╰';
        const br = item.sharp ? '┘' : '╯';
        if (item.bg) this.grid.fillBg(item.x, item.y, w, h, item.bg);
        const titleStr = item.title ? ' ' + fitText(item.title, Math.max(0, w - 4)) + ' ' : '';
        const topFill = Math.max(0, w - 2 - textWidth(titleStr));
        this.grid.write(item.x, item.y, tl + (titleStr ? '─' + titleStr + '─'.repeat(Math.max(0, topFill - 1)) : '─'.repeat(w - 2)) + tr, {
          color: bc,
        });
        if (titleStr) {
          this.grid.write(item.x + 2, item.y, titleStr, { color: item.titleColor ?? item.color ?? p.muted });
        }
        for (let r = 1; r < h - 1; r++) {
          this.grid.write(item.x, item.y + r, '│', { color: bc });
          this.grid.write(item.x + w - 1, item.y + r, '│', { color: bc });
        }
        if (Array.isArray(item.dividers)) {
          for (const dr of item.dividers) {
            if (dr > 0 && dr < h - 1) {
              this.grid.write(item.x, item.y + dr, '├' + '─'.repeat(w - 2) + '┤', { color: bc });
            }
          }
        }
        this.grid.write(item.x, item.y + h - 1, bl + '─'.repeat(w - 2) + br, { color: bc });
        continue;
      }
      if (item.type === 'art') {
        const lines = item.lines ?? [];
        const maxW = item.width ?? this.columns - item.x;
        for (let i = 0; i < lines.length; i++) {
          if (item.height !== undefined && i >= item.height) break;
          const rowSpec = typeof lines[i] === 'string' ? { text: lines[i] } : lines[i];
          if (!rowSpec?.text) continue;
          const txt = fitText(rowSpec.text, maxW, false);
          const chars = glyphs(txt);
          let col = item.x;
          for (const g of chars) {
            const w = widthOf(g);
            if (!w) continue;
            if (g !== ' ') {
              const style = {
                color: rowSpec.color ?? item.color ?? p.foreground,
                alpha: rowSpec.alpha ?? item.alpha ?? 1,
                ...(item.inkBg ? { bg: item.inkBg } : {}),
              };
              this.grid.write(col, item.y + i, g, style);
              if (item.inkHalo) {
                for (let dy = -1; dy <= 1; dy++) {
                  for (let dx = -1; dx <= 1; dx++) {
                    if (!dx && !dy) continue;
                    const ny = item.y + i + dy;
                    const nx = col + dx;
                    if (ny >= 0 && ny < this.rows && nx >= 0 && nx < this.columns) {
                      const haloRow = this.grid.ensureRow(ny);
                      if (!haloRow[nx]) haloRow[nx] = { glyph: ' ', width: 1, bg: item.inkHalo };
                    }
                  }
                }
              }
            }
            col += w;
          }
        }
        continue;
      }
      if (item.type === 'image' || item.type === 'video' || item.type === 'audio' || item.type === 'iframe' || item.type === 'console') continue;
      if (item.type === 'rich') {
        const maxW = item.width ?? this.columns - item.x;
        let col = item.x;
        const limitX = item.x + maxW;
        if (item.bg) this.grid.fillBg(item.x, item.y, maxW, 1, item.bg);
        const rawTextBg = item.textBg === true ? p.background : item.textBg;
        let textBg = rawTextBg || undefined;
        let textBgLimit = limitX;
        if (textBg) {
          let scanCol = item.x;
          let lastInkEnd = item.x;
          for (const run of item.runs ?? []) {
            if (!run || !run.text) continue;
            for (const g of glyphs(String(run.text))) {
              const gw = widthOf(g);
              if (!gw) continue;
              if (scanCol + gw > limitX) break;
              scanCol += gw;
              if (g !== ' ') lastInkEnd = scanCol;
            }
            if (scanCol >= limitX) break;
          }
          textBgLimit = lastInkEnd;
          if (textBgLimit <= item.x) textBg = undefined;
        }
        for (const run of item.runs ?? []) {
          if (!run || !run.text) continue;
          const baseBg = run.bg || item.bg || undefined;
          const style = {
            color: (run.strike && p.muted) || run.color || item.color || p.foreground,
            alpha: run.alpha ?? item.alpha ?? 1,
            ...(baseBg ? { bg: baseBg } : {}),
            ...(run.bold ? { bold: true } : {}),
            ...(run.italic ? { italic: true } : {}),
            ...(run.strike ? { strike: true } : {}),
            ...(run.underline ? { underline: true } : {}),
          };
          const bgStyle = textBg && !baseBg ? { ...style, bg: textBg } : style;
          for (const g of glyphs(String(run.text))) {
            const gw = widthOf(g);
            if (!gw) continue;
            if (col + gw > limitX) break;
            this.grid.write(col, item.y, g, textBg && !baseBg && col + gw <= textBgLimit ? bgStyle : style);
            col += gw;
          }
          if (col >= limitX) break;
        }
        continue;
      }

      const width =
        item.width ??
        Math.max(1, textWidth(['button', 'link', 'menu'].includes(item.type) ? this.displayText(item) : item.text ?? ''));
      const height = item.height ?? 1;
      if (item.bg) this.grid.fillBg(item.x, item.y, width, height, item.bg);

      const held = !item.disabled && (
        this.pressed?.id === item.id ||
        (item.buttonGroup && item.buttonGroup === pressedButtonGroup) ||
        (item.type === 'menu' && this.menuId === item.id)
      );
      const active = item.id === this.hovered || held || (item.buttonGroup && item.buttonGroup === hoveredButtonGroup);
      const isInteractiveButton = ['button', 'link', 'menu'].includes(item.type);
      const nativeColor = isInteractiveButton
        ? restingButtonColor(item) ??
          resolveButtonSurfaceColor(this.buttonSurface, p) ??
          resolveButtonSurfaceColor(this.buttonColor, p) ??
          p.foreground
        : item.color ?? p.foreground;
      const color = item.disabled
        ? (isInteractiveButton ? p.dim : nativeColor)
        : active && (['button', 'link', 'menu', 'input', 'textarea'].includes(item.type) || (item.type === 'text' && Boolean(item.buttonGroup)))
          ? item.hoverColor ?? intentHoverColor(item.intent, p)
          : nativeColor;

      const isFocusedInput =
        (item.type === 'input' || item.type === 'textarea') &&
        document.activeElement === this.nodes.get(item.id)?.el;

      if (item.type === 'input' || item.type === 'textarea') {
        if (item.underline === true) {
          this.inputUnderlines.push({ x: item.x, y: item.y + height - 1, width, active: isFocusedInput });
        }
        if (item.type === 'input' && !item.bg && p.surface && p.surface !== p.background) {
          this.grid.fillBg(item.x, item.y, width, height, p.surface);
        }
        if (item.type === 'textarea') {
          const entry = this.nodes.get(item.id);
          if (entry?.el && entry.el.scrollHeight > entry.el.clientHeight + 2) {
            this.drawScrollbar(entry);
          }
        }
        if (isFocusedInput || item.nativeText !== false) continue;
      }

      const rawVal =
        item.type === 'input' || item.type === 'textarea'
          ? this.nodes.get(item.id)?.el.value || item.value || ''
          : item.text ?? '';
      const isPlaceholder = (item.type === 'input' || item.type === 'textarea') && !rawVal && !!item.placeholder;
      const value = isPlaceholder ? item.placeholder : rawVal;
      if (item.type === 'button' && item.framed) {
        const alpha = (item.alpha ?? 1) * (item.disabled ? 0.65 : 1);
        const hasInterior = width > 2 && height > 2;
        if (width >= 2 && height >= 2) {
          const bc = hasInterior ? item.borderColor ?? p.line : color;
          const tl = item.sharp ? '┌' : '╭';
          const tr = item.sharp ? '┐' : '╮';
          const bl = item.sharp ? '└' : '╰';
          const br = item.sharp ? '┘' : '╯';
          this.grid.write(item.x, item.y, tl + '─'.repeat(width - 2) + tr, { color: bc, alpha });
          for (let r = 1; r < height - 1; r++) {
            this.grid.write(item.x, item.y + r, '│', { color: bc, alpha });
            this.grid.write(item.x + width - 1, item.y + r, '│', { color: bc, alpha });
          }
          this.grid.write(item.x, item.y + height - 1, bl + '─'.repeat(width - 2) + br, { color: bc, alpha });
          if (hasInterior) {
            const innerW = width - 2;
            const innerH = height - 2;
            const fillLine = item.fill ? item.fill.repeat(innerW) : null;
            const innerLines = fillLine
              ? Array(innerH).fill(fillLine)
              : wrapWords(String(item.text ?? ''), innerW).slice(0, innerH);
            innerLines.forEach((line, i) => {
              this.grid.write(item.x + 1, item.y + 1 + i, line, { color, alpha, bg: item.bg });
              if (held) this.emboldenButton(item.x + 1, item.y + 1 + i, line);
            });
          }
          continue;
        }
        const fillLine = (item.fill || '+').repeat(width);
        for (let r = 0; r < height; r++) {
          this.grid.write(item.x, item.y + r, fillLine, { color, alpha, bg: item.bg });
          if (held) this.emboldenButton(item.x, item.y + r, fillLine);
        }
        continue;
      }
      const text =
        item.inputType === 'password'
          ? '•'.repeat(glyphs(value).length)
          : ['button', 'link', 'menu'].includes(item.type)
            ? this.displayText(item)
            : value;
      const isActionItem = ['button', 'link', 'menu'].includes(item.type);
      const wrapW = item.type === 'textarea' ? Math.max(1, width - 1) : item.marqueeWidth ?? width;
      let lines;
      if (item.wrap || item.type === 'textarea') {
        lines = wrapWords(text, wrapW).slice(0, height);
      } else if (item.marquee !== false && item.id === this.marqueeId) {
        const enclosed = isActionItem && wrapW >= 3 && text.startsWith('(') && text.endsWith(')');
        if (enclosed) {
          const gs = glyphs(text.slice(1, -1));
          const sliced = gs.slice(this.marqueeOffset).join('');
          const innerFit = fitText(sliced, wrapW - 2, false);
          const pad = Math.max(0, wrapW - 2 - textWidth(innerFit));
          lines = ['(' + innerFit + ' '.repeat(pad) + ')'];
        } else {
          const gs = glyphs(String(text));
          const sliced = gs.slice(this.marqueeOffset).join('');
          lines = [fitText(sliced, wrapW, false)];
        }
      } else {
        lines = [isActionItem ? fitButtonText(text, wrapW, item.ellipsis ?? true) : fitText(text, wrapW, item.ellipsis ?? true)];
      }
      const resolvedTextBg = item.textBg === true ? p.background : item.textBg;
      const lineBg = item.bg ?? (item.type === 'input' && p.surface && p.surface !== p.background ? p.surface : undefined);
      lines.forEach((line, i) => {
        const writeBg = lineBg ?? (resolvedTextBg && line.trim().length ? resolvedTextBg : undefined);
        this.grid.write(item.x, item.y + i, line, {
          color: isPlaceholder ? item.placeholderColor ?? p.placeholder ?? '#866e98' : color,
          alpha: (item.alpha ?? 1) * (item.disabled ? (isInteractiveButton ? 0.65 : 0.42) : 1),
          bg: writeBg,
          bold: Boolean(item.bold),
        });
        if (held && ['button', 'menu', 'link'].includes(item.type)) this.emboldenButton(item.x, item.y + i, line);
        if (item.type === 'menu' && item.id === this.menuId && i === 0) {
          const corner = this.grid.cells[item.y]?.[this.menuInfo.branchX];
          if (corner) {
            corner.color = item.hoverColor ?? p.foreground;
            corner.embolden = false;
          }
        }
      });
    }

    if (this.menuInfo) {
      const { x, y, width, branchX, options, visibleRows, offset } = this.menuInfo;
      const menuBg = p.surface || p.background;
      options.slice(offset, offset + visibleRows).forEach((option, row) => {
        const i = row + offset;
        const held = !option.disabled && this.pressed?.menuIndex === i;
        const active = this.menuHover === i || held;
        const color = option.disabled
          ? p.dim
          : active
            ? intentHoverColor(option.intent, p)
            : p.foreground;
        this.grid.fillBg(x, y + row, width, 1, menuBg);
        this.grid.write(x, y + row, ' '.repeat(width), { color: p.foreground, bg: menuBg });
        this.grid.write(branchX, y + row, menuBranch(this.menuInfo, i), { color: p.foreground, bg: menuBg });
        const label = menuOptionLabel(this.menuInfo, option, held);
        this.grid.write(label.x, y + row, label.text, { color, alpha: option.disabled ? 0.65 : 1, bg: menuBg });
        if (held) this.emboldenButton(label.x, y + row, label.text);
      });
      if (isVirtualized) {
        if (y < writtenStart) writtenStart = Math.max(0, y);
        if (y + visibleRows > writtenEnd) writtenEnd = Math.min(this.rows, y + visibleRows);
      }
    }

    if (!hasDirty) {
      if (isVirtualized) {
        this._laidOutStart = rangeStart;
        this._laidOutEnd = rangeEnd;
        this._writtenStart = writtenStart;
        this._writtenEnd = writtenEnd;
      } else {
        this._laidOutStart = 0;
        this._laidOutEnd = this.rows;
        this._writtenStart = 0;
        this._writtenEnd = this.rows;
      }
      this.scheduleSyncSelection();
    } else if (this.hasActiveSelection()) {
      this.scheduleSyncSelection();
    }
  }

  paintCanvas(dirtyRows = null) {
    if (!this.context || this.disposed) return;
    this._perfRecord('paintCalls');
    const c = this.context;
    const { cellWidth: cw, cellHeight: ch, palette: p } = this;
    const visRows = this.canvasRows || this.rows;
    let canvasShifted = false;
    let startRow = 0;
    if (this.scrollHost && visRows < this.rows) {
      startRow = Math.max(0, Math.min(this.rows - visRows, Math.floor(this.scrollHost.scrollTop / ch)));
      const nextTop = startRow * ch + 'px';
      if (this.canvas.style.top !== nextTop) {
        this.canvas.style.top = nextTop;
        canvasShifted = true;
      }
    } else if (this.canvas.style.top !== '0px') {
      this.canvas.style.top = '0px';
      canvasShifted = true;
    }
    const endRow = Math.min(this.rows, startRow + visRows);
    if (this.scrollHost && (startRow < this._laidOutStart || endRow > this._laidOutEnd)) {
      this.syncVirtualWindow(true);
      canvasShifted = true;
    }
    const visCols = this.canvasCols || this.columns;
    let startCol = 0;
    if (this.scrollHost && this.scrollAxis === 'x' && visCols < this.columns) {
      startCol = Math.max(0, Math.min(this.columns - visCols, Math.floor(this.scrollHost.scrollLeft / cw)));
      const nextLeft = startCol * cw + 'px';
      if (this.canvas.style.left !== nextLeft) {
        this.canvas.style.left = nextLeft;
        canvasShifted = true;
      }
    } else if (this.canvas.style.left !== '0px') {
      this.canvas.style.left = '0px';
      canvasShifted = true;
    }
    const endCol = Math.min(this.columns, startCol + visCols);
    const baseFont = `${this.fontSize}px ${this.fontFamily}`;
    const hasBeforeCells = this._hasActiveBeforeCells();
    const useDirtyRows =
      Boolean(dirtyRows && dirtyRows.size > 0) &&
      !canvasShifted &&
      !hasBeforeCells;
    if (useDirtyRows) {
      this._perfRecord('dirtyRowPaints');
    }

    const dpr = this.dpr ?? 1;
    // Synthetic bold changes hinting and cap height. Reuse the regular glyph
    // at a whole-pixel offset, fading the extra ink at small sizes.
    const weightPx = this.fontSize * dpr / 20;
    const offsetPx = Math.max(1, Math.round(weightPx));
    const boldOffset = offsetPx / dpr;
    const boldAlpha = Math.min(1, weightPx / offsetPx);
    c.setTransform(dpr, 0, 0, dpr, 0, 0);
    c.globalAlpha = 1;
    c.fillStyle = p.background;
    if (!useDirtyRows) {
      if (p.background === 'transparent') c.clearRect(0, 0, (endCol - startCol) * cw, (endRow - startRow) * ch);
      else c.fillRect(0, 0, (endCol - startCol) * cw, (endRow - startRow) * ch);
    }
    c.font = baseFont;
    c.textBaseline = 'middle';
    c.textAlign = 'left';

    if (hasBeforeCells) {
      c.save();
      this.onBeforeCells(c, this);
      c.restore();
      c.globalAlpha = 1;
      c.font = baseFont;
      c.textBaseline = 'middle';
      c.textAlign = 'left';
    }

    let curFill = p.background;
    let curAlpha = 1;
    let curFont = baseFont;
    let curAlign = 'left';
    const strikeLineW = Math.max(1, Math.round(this.fontSize / 13));
    const gridCells = this.grid.cells;

    for (let y = startRow; y < endRow; y++) {
      if (useDirtyRows && !dirtyRows.has(y)) continue;
      const py = (y - startRow) * ch;
      if (useDirtyRows) {
        if (curAlpha !== 1) {
          c.globalAlpha = 1;
          curAlpha = 1;
        }
        if (p.background === 'transparent') {
          c.clearRect(0, py, (endCol - startCol) * cw, ch);
        } else {
          if (curFill !== p.background) {
            c.fillStyle = p.background;
            curFill = p.background;
          }
          c.fillRect(0, py, (endCol - startCol) * cw, ch);
        }
      }
      const row = gridCells[y];
      if (!row) continue;
      const midY = py + 0.5 * ch;

      // Pass 1: batch contiguous horizontal background fills
      const skipDefaultBg = !hasBeforeCells && p.background !== 'transparent';
      let bx = startCol;
      while (bx < endCol) {
        const cell = row[bx];
        const bg = cell && !cell.continuation ? cell.bg : null;
        if (!bg || (skipDefaultBg && bg === p.background)) {
          bx++;
          continue;
        }
        let span = cell.width || 1;
        let nx = bx + span;
        while (nx < endCol) {
          const nc = row[nx];
          if (!nc || nc.continuation || nc.bg !== bg) break;
          const nw = nc.width || 1;
          span += nw;
          nx += nw;
        }
        if (curAlpha !== 1) {
          c.globalAlpha = 1;
          curAlpha = 1;
        }
        if (curFill !== bg) {
          c.fillStyle = bg;
          curFill = bg;
        }
        c.fillRect((bx - startCol) * cw, py, span * cw, ch);
        bx = nx;
      }

      // Pass 2: draw glyphs without per-cell save()/clip()/restore() GPU thrash
      const glyphStart = startCol > 0 && row[startCol]?.continuation ? startCol - 1 : startCol;
      for (let x = glyphStart; x < endCol; x++) {
        const cell = row[x];
        if (!cell || cell.continuation) continue;
        const g = cell.glyph;
        const color = cell.color ?? p.foreground;
        const alpha = cell.alpha ?? 1;
        const px = (x - startCol) * cw;

        if (!g || g === ' ') {
          if (cell.strike || cell.underline) {
            if (curAlpha !== alpha) {
              c.globalAlpha = alpha;
              curAlpha = alpha;
            }
            c.strokeStyle = color;
            c.lineWidth = strikeLineW;
            if (cell.strike) {
              c.beginPath();
              c.moveTo(px, py + Math.round(0.52 * ch) + 0.5);
              c.lineTo(px + cell.width * cw, py + Math.round(0.52 * ch) + 0.5);
              c.stroke();
            }
            if (cell.underline) {
              c.beginPath();
              c.moveTo(px, py + ch - 1.5);
              c.lineTo(px + cell.width * cw, py + ch - 1.5);
              c.stroke();
            }
          }
          continue;
        }

        const isBoldGlyph = Boolean(cell.bold || cell.embolden);
        if (BOX_GLYPHS.has(g)) {
          drawBoxGlyph(c, g, px, py, cw, ch, color, alpha, this.boxGap, isBoldGlyph);
          curAlpha = alpha;
          continue;
        }
        const gCode = g.length === 1 ? g.charCodeAt(0) : 0;
        if (gCode >= 0x2800 && gCode <= 0x28ff) {
          drawBrailleGlyph(c, gCode, px, py, cw, ch, color, alpha, isBoldGlyph);
          curAlpha = alpha;
          curFill = color;
          continue;
        }

        if (curAlpha !== alpha) {
          c.globalAlpha = alpha;
          curAlpha = alpha;
        }
        if (curFill !== color) {
          c.fillStyle = color;
          curFill = color;
        }
        const wantFont = cell.italic ? `italic ${baseFont}` : baseFont;
        if (curFont !== wantFont) {
          c.font = wantFont;
          curFont = wantFont;
        }

        const isNativeGlyph = hasPtMonoGlyph(g);
        const wantAlign = isNativeGlyph ? 'left' : 'center';
        if (curAlign !== wantAlign) {
          c.textAlign = wantAlign;
          curAlign = wantAlign;
        }

        if (g === '░') {
          const first = x;
          if (!cell.strike && !cell.underline) {
            while (x + 1 < endCol) {
              const next = row[x + 1];
              if (next?.glyph !== g || next.color !== cell.color || next.alpha !== cell.alpha ||
                  next.strike || next.underline) break;
              x++;
            }
          }
          drawShadeRun(c, (first - startCol) * cw, py, x - first + 1, cw, ch, color, this.boxGap);
        } else if (STATUS_GLYPHS.has(g)) {
          drawStatusGlyph(c, g, px, py, cw, ch, color, isBoldGlyph);
        } else {
          const width = cell.width * cw;
          const tx = isNativeGlyph ? px : px + width * 0.5;
          if (isNativeGlyph) c.fillText(g, tx, midY, width);
          else c.fillText(g, tx, midY);
          if (isBoldGlyph && (isNativeGlyph || !/[\p{Emoji_Presentation}\ufe0f]/u.test(g))) {
            c.globalAlpha = alpha * boldAlpha;
            if (isNativeGlyph) c.fillText(g, tx + boldOffset, midY, width);
            else c.fillText(g, tx + boldOffset, midY);
            c.globalAlpha = alpha;
          }
        }

        if (cell.strike || cell.underline) {
          c.strokeStyle = color;
          c.lineWidth = strikeLineW;
          if (cell.strike) {
            c.beginPath();
            c.moveTo(px, py + Math.round(0.52 * ch) + 0.5);
            c.lineTo(px + cell.width * cw, py + Math.round(0.52 * ch) + 0.5);
            c.stroke();
          }
          if (cell.underline) {
            c.beginPath();
            c.moveTo(px, py + ch - 1.5);
            c.lineTo(px + cell.width * cw, py + ch - 1.5);
            c.stroke();
          }
        }
      }
    }

    if (this.inputUnderlines.length) {
      if (curAlpha !== 1) c.globalAlpha = 1;
      for (const u of this.inputUnderlines) {
        if (u.y < startRow || u.y >= endRow) continue;
        if (useDirtyRows && !dirtyRows.has(u.y)) continue;
        c.fillStyle = u.active ? (p.light ?? p.positive) : p.line;
        c.fillRect((u.x - startCol) * cw, (u.y - startRow + 1) * ch - 1, u.width * cw, 1);
      }
    }
  }

  paint() {
    if (!this.context || this.disposed) return;
    this._visualDirty = false;
    this._lastRenderGeomVer = this._geometryVersion;
    this._lastVisualSig = this._visualStateSig();
    this.layoutCells();
    this.paintCanvas();
  }

  repaint() {
    this.updateSelectionLetterSpacing();
    this.paintCanvas();
    for (const entry of this.nodes.values()) {
      entry.view?.repaint();
    }
  }

  drawTo(context, x = 0, y = 0, width = this.columns * this.cellWidth, height = this.rows * this.cellHeight) {
    context.drawImage(this.canvas, x, y, width, height);
    const sx = width / (this.columns * this.cellWidth);
    const sy = height / (this.rows * this.cellHeight);
    for (const { item, el, view, horizontal } of this.nodes.values()) {
      if (view && !item.isOverlay) {
        const hideRail = item.railPosition === 'none';
        const clipW = horizontal || hideRail ? item.width : item.type === 'scroll' ? item.width - 1 : item.width;
        const clipH = horizontal && !hideRail ? item.height - 1 : item.height;
        const viewY = horizontal && item.railPosition === 'top' ? item.y + 1 : item.y;
        context.save();
        context.beginPath();
        context.rect(
          x + item.x * this.cellWidth * sx,
          y + viewY * this.cellHeight * sy,
          clipW * this.cellWidth * sx,
          clipH * this.cellHeight * sy
        );
        context.clip();
        view.drawTo(
          context,
          x + (item.x * this.cellWidth - (horizontal ? el.scrollLeft : 0)) * sx,
          y + (viewY * this.cellHeight - (horizontal ? 0 : el.scrollTop)) * sy,
          view.columns * this.cellWidth * sx,
          view.rows * this.cellHeight * sy
        );
        context.restore();
      }
    }
  }

  snapshot() {
    const grid = new Grid(this.columns, this.rows);
    grid.cells = this.grid.cells.map((row) => (row ? row.map((cell) => (cell ? { ...cell } : null)) : null));
    for (const { item, el, view, horizontal } of this.nodes.values()) {
      if (view && item.type === 'scroll') {
        const lines = view.snapshot().split('\n');
        if (horizontal) {
          const left = Math.floor(el.scrollLeft / this.cellWidth);
          const visH = item.railPosition === 'none' ? item.height : item.height - 1;
          const viewY = item.railPosition === 'top' ? item.y + 1 : item.y;
          for (let row = 0; row < visH; row++) {
            const lineGlyphs = glyphs((lines[row] ?? '').padEnd(view.columns, ' '));
            grid.write(item.x, viewY + row, fitText(lineGlyphs.slice(left).join(''), item.width));
          }
        } else {
          const top = Math.floor(el.scrollTop / this.cellHeight);
          for (let row = 0; row < item.height; row++) {
            grid.write(item.x, item.y + row, fitText((lines[top + row] ?? '').padEnd(view.columns, ' '), view.columns));
          }
        }
      }
    }
    return grid.toString();
  }

  dispose() {
    for (const entry of this.nodes.values()) entry.inlineActionEl?.remove();
    for (const entry of this.nodes.values()) {
      entry.richController?.dispose(); entry.view?.dispose();
      entry.scrim?.remove();
    }
    clearInterval(this.marqueeTimer);
    this.marqueeTimer = null;
    clearTimeout(this.touchHoldTimer);
    this.touchHoldTimer = null;
    clearTimeout(this.touchMarqueeTimer);
    this.touchMarqueeTimer = null;
    clearTimeout(this._selSyncTimer);
    this._selSyncTimer = null;
    if (this.scrollHost && this.onHostScroll) {
      this.scrollHost.removeEventListener('scroll', this.onHostScroll);
    }
    this.closeMenu();
    window.removeEventListener('pointerup', this.releaseHold);
    window.removeEventListener('pointercancel', this.releaseHold);
    window.removeEventListener('blur', this.releaseHold);
    window.removeEventListener('pointermove', this.onWindowPointerMove);
    window.removeEventListener('keydown', this.onWindowKeyDown);
    document.removeEventListener('selectionchange', this.onSelectionChange);
    this.selection.removeEventListener('copy', this.onSelectionCopy);
    window.removeEventListener('keyup', this.releaseKey);
    window.removeEventListener('resize', this.onWindowResize);
    document.removeEventListener('pointerdown', this.onOutside, true);
    this.element.removeEventListener('keydown', this.onKey);
    this.element.remove();
    this.nodes.clear();
    this._overlayInertNodes.clear();
    this._prevFocusBeforeOverlay = null;
    this._overlayActive = false;
    this.disposed = true;
  }
}
