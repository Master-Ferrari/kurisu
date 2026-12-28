import { fitText, glyphs, textWidth, widthOf } from '../framemono/grid.js';

export const COMPOSER_ATTACH_ROWS = 6;
export const ATTACH_CARD_HEIGHT = COMPOSER_ATTACH_ROWS - 1;
export const ATTACH_CARD_GAP = 1;

function takePrefixGlyphs(gs, maxW) {
  let out = '';
  let used = 0;
  let count = 0;
  for (let i = 0; i < gs.length; i++) {
    const w = widthOf(gs[i]);
    if (used + w > maxW) break;
    out += gs[i];
    used += w;
    count++;
  }
  return { text: out, width: used, count };
}

function takeSuffixGlyphs(gs, maxW) {
  let used = 0;
  let start = gs.length;
  for (let i = gs.length - 1; i >= 0; i--) {
    const w = widthOf(gs[i]);
    if (used + w > maxW) break;
    used += w;
    start = i;
  }
  return { text: gs.slice(start).join(''), width: used, count: gs.length - start };
}

export function formatAttachmentName(name = '', maxWidth = 13) {
  const clean = String(name || '').replace(/[\r\n\t]/g, ' ');
  const limit = Math.floor(Number(maxWidth) || 0);
  if (limit <= 0 || !clean) return '';
  if (textWidth(clean) <= limit) return clean;
  if (limit <= 3) return fitText(clean, limit, true);

  const dot = clean.lastIndexOf('.');
  const hasExt = dot > 0 && dot < clean.length - 1;
  if (hasExt) {
    const stem = clean.slice(0, dot);
    const ext = clean.slice(dot);
    const extW = textWidth(ext);
    const stemBudget = limit - extW - 1;
    if (stemBudget >= 2) {
      const stemGlyphs = glyphs(stem);
      const headBudget = Math.ceil(stemBudget / 2);
      const head = takePrefixGlyphs(stemGlyphs, headBudget);
      const tailBudget = Math.max(0, stemBudget - head.width);
      const tail = takeSuffixGlyphs(stemGlyphs.slice(head.count), tailBudget);
      const extraHead = stemBudget - head.width - tail.width;
      const finalHead = extraHead > 0 ? takePrefixGlyphs(stemGlyphs, head.width + extraHead) : head;
      return `${finalHead.text}…${tail.text}${ext}`;
    }
    if (stemBudget === 1) {
      const stemGlyphs = glyphs(stem);
      const head = takePrefixGlyphs(stemGlyphs, 1);
      if (head.text) return `${head.text}…${ext}`;
    }
  }

  const bodyBudget = limit - 1;
  const allGlyphs = glyphs(clean);
  const headBudget = Math.ceil(bodyBudget / 2);
  const head = takePrefixGlyphs(allGlyphs, headBudget);
  const tailBudget = Math.max(0, bodyBudget - head.width);
  const tail = takeSuffixGlyphs(allGlyphs.slice(head.count), tailBudget);
  return `${head.text}…${tail.text}`;
}

function encodeQuotePathSegment(seg) {
  return String(seg || '').replace(
    /[\s%#?()\[\]<>"'`\\{}|^]/g,
    (ch) => '%' + ch.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')
  );
}

function hasExternalVmWorkspace(workspace) {
  if (!workspace || typeof workspace !== 'object') return false;
  const items = workspace.mode === 'multi' && Array.isArray(workspace.items) ? workspace.items : [workspace];
  return items.some((it) => it && typeof it === 'object' && it.mode === 'vm');
}

export function buildAttachmentQuoteRef(att, { workspace = null } = {}) {
  if (!att || typeof att !== 'object') return '';
  const rel = String(att.relPath || '').trim().replace(/\\/g, '/').replace(/^\/+/, '');
  const mountRoot = hasExternalVmWorkspace(workspace) ? 'files' : 'repo';
  if (rel) {
    const encoded = rel
      .split('/')
      .filter(Boolean)
      .map(encodeQuotePathSegment)
      .join('/');
    if (encoded) return `file:///${mountRoot}/${encoded}`;
  }
  const name = String(att.name || '').trim().replace(/[\\/]+/g, '_');
  if (name) return `file:///${mountRoot}/${encodeQuotePathSegment(name)}`;
  return '';
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|gif|webp|avif|bmp|svg|ico|heic|heif)$/i;
const VIDEO_EXT_RE = /\.(?:mp4|mov|webm|mkv|avi|m4v|ogv|3gp)$/i;
const AUDIO_EXT_RE = /\.(?:mp3|wav|ogg|flac|m4a|aac|opus|wma)$/i;
const ARCHIVE_EXT_RE = /^(?:zip|tar|gz|tgz|bz2|xz|7z|rar|zst)$/i;
const SHEET_EXT_RE = /^(?:csv|tsv|xls|xlsx|ods|numbers)$/i;
const DOC_EXT_RE = /^(?:doc|docx|odt|rtf|pages)$/i;
const TEXT_EXT_RE =
  /^(?:txt|md|markdown|js|mjs|cjs|ts|tsx|jsx|py|go|rs|c|h|cc|cpp|hpp|cs|java|kt|rb|php|swift|sh|bash|zsh|ps1|bat|cmd|json|jsonc|yaml|yml|toml|ini|cfg|conf|env|css|scss|less|html|htm|xml|sql|csv|tsv|log|diff|patch|dockerfile|makefile|gitignore)$/i;

const svgCache = new Map();

export function extractFileExtension(name = '') {
  const base = String(name || '').trim().split(/[\\/]/).pop() || '';
  const dot = base.lastIndexOf('.');
  if (dot <= 0 || dot === base.length - 1) return '';
  return base.slice(dot + 1).toLowerCase().replace(/[^a-z0-9]/g, '').slice(0, 6);
}

export function inferAttachmentKind(name = '', mime = '') {
  const m = String(mime || '').toLowerCase();
  if (m.startsWith('image/')) return 'image';
  if (m.startsWith('video/')) return 'video';
  if (m.startsWith('audio/')) return 'audio';
  const n = String(name || '');
  if (IMAGE_EXT_RE.test(n)) return 'image';
  if (VIDEO_EXT_RE.test(n)) return 'video';
  if (AUDIO_EXT_RE.test(n)) return 'audio';
  return 'file';
}

export function isTextPreviewable(name = '', mime = '') {
  const m = String(mime || '').toLowerCase();
  if (
    m.startsWith('text/') ||
    m === 'application/json' ||
    m === 'application/javascript' ||
    m === 'application/xml' ||
    m === 'application/x-yaml' ||
    m === 'application/toml' ||
    m === 'application/sql' ||
    m === 'application/x-sh'
  ) {
    return true;
  }
  const ext = extractFileExtension(name);
  if (ext && TEXT_EXT_RE.test(ext)) return true;
  const base = String(name || '').trim().split(/[\\/]/).pop()?.toLowerCase() || '';
  return base === 'dockerfile' || base === 'makefile' || base === 'readme' || base === 'license';
}

export function formatAttachmentSubtitle(att) {
  const ext = extractFileExtension(att?.name || '');
  const kind = att?.kind || inferAttachmentKind(att?.name, att?.mime);
  if (kind === 'image') return ext ? `фото · ${ext}` : 'фото';
  if (kind === 'video') return ext ? `видео · ${ext}` : 'видео';
  if (kind === 'audio') return ext ? `аудио · ${ext}` : 'аудио';
  return ext || 'файл';
}

export async function extractTextSnippet(file, { maxBytes = 1536, maxLines = 6, maxLineChars = 22 } = {}) {
  if (!file || typeof file.slice !== 'function') return [];
  try {
    const raw = await file.slice(0, maxBytes).text();
    if (!raw || raw.includes('\u0000')) return [];
    const lines = [];
    for (const part of raw.replace(/\r\n?/g, '\n').split('\n')) {
      const cleaned = part.replace(/\t/g, '  ').replace(/[\u0000-\u001f\u007f]/g, '').trimEnd();
      if (!cleaned.trim()) continue;
      lines.push(cleaned.slice(0, maxLineChars));
      if (lines.length >= maxLines) break;
    }
    return lines;
  } catch {
    return [];
  }
}

const videoThumbCache = new Map();

export function getCachedVideoThumbnail(videoUrl) {
  const key = String(videoUrl || '').trim();
  return key ? videoThumbCache.get(key) || '' : '';
}

export function generateVideoThumbnail(videoUrl, { width = 160, height = 100, timeoutMs = 6000 } = {}) {
  const cacheKey = String(videoUrl || '').trim();
  if (!cacheKey) return Promise.resolve('');
  const cached = videoThumbCache.get(cacheKey);
  if (cached) return Promise.resolve(cached);
  if (typeof document === 'undefined') return Promise.resolve('');
  return new Promise((resolve) => {
    const video = document.createElement('video');
    let done = false;
    let seekAttempted = false;
    const finish = (dataUrl = '') => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      if (dataUrl) {
        if (videoThumbCache.size >= 128) videoThumbCache.clear();
        videoThumbCache.set(cacheKey, dataUrl);
      }
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {}
      resolve(dataUrl);
    };
    const timer = setTimeout(() => finish(''), timeoutMs);
    const capture = () => {
      if (done) return;
      const vw = video.videoWidth || 0;
      const vh = video.videoHeight || 0;
      if (!vw || !vh) {
        finish('');
        return;
      }
      try {
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) {
          finish('');
          return;
        }
        const scale = Math.max(width / vw, height / vh);
        const dw = vw * scale;
        const dh = vh * scale;
        ctx.drawImage(video, (width - dw) / 2, (height - dh) / 2, dw, dh);
        // Subtle play marker in the bottom-right corner so video thumbnails stay distinct from photos.
        const cx = width - 20;
        const cy = height - 20;
        ctx.fillStyle = 'rgba(0,0,0,0.58)';
        ctx.beginPath();
        ctx.arc(cx, cy, 13, 0, Math.PI * 2);
        ctx.fill();
        ctx.fillStyle = '#ffffff';
        ctx.beginPath();
        ctx.moveTo(cx - 4, cy - 6);
        ctx.lineTo(cx + 6, cy);
        ctx.lineTo(cx - 4, cy + 6);
        ctx.closePath();
        ctx.fill();
        finish(canvas.toDataURL('image/jpeg', 0.82));
      } catch {
        finish('');
      }
    };
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.addEventListener('error', () => finish(''), { once: true });
    video.addEventListener('loadedmetadata', () => {
      if (done) return;
      const dur = Number.isFinite(video.duration) ? video.duration : 0;
      const targetTime = dur > 0.1 ? Math.min(0.25, dur * 0.1) : 0;
      if (targetTime > 0 && !seekAttempted) {
        seekAttempted = true;
        try {
          video.currentTime = targetTime;
          return;
        } catch {}
      }
      if (video.readyState >= 2) capture();
    }, { once: true });
    video.addEventListener('seeked', capture, { once: true });
    video.addEventListener('loadeddata', () => {
      if (!seekAttempted) capture();
    }, { once: true });
    video.src = videoUrl;
  });
}

export function revokeAttachmentPreview(att) {
  if (!att || typeof att !== 'object') return;
  if (typeof URL !== 'undefined' && typeof URL.revokeObjectURL === 'function' && typeof att.previewUrl === 'string' && att.previewUrl.startsWith('blob:')) {
    try {
      URL.revokeObjectURL(att.previewUrl);
    } catch {}
  }
  att.previewUrl = '';
}

function escapeXml(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function hashSeed(str) {
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h = Math.imul(h ^ str.charCodeAt(i), 16777619);
  }
  return h >>> 0;
}

export function buildFileThumbnailSvg(att, palette = {}) {
  const bg = palette.cardBg || palette.background || '#1b142c';
  const baseBg = palette.background || '#130e20';
  const line = palette.line || '#412c56';
  const fg = palette.foreground || '#e9dce8';
  const muted = palette.muted || '#9b83ad';
  const dim = palette.dim || '#6e5882';
  const accent = palette.light || palette.positive || '#ffb4d1';
  const warn = palette.amber || accent;
  const danger = palette.negative || '#ff7096';

  const name = String(att?.name || 'файл');
  const kind = att?.kind || inferAttachmentKind(name, att?.mime);
  const ext = extractFileExtension(name);
  const badge = (ext || (kind === 'audio' ? 'aud' : kind === 'video' ? 'vid' : kind === 'image' ? 'img' : 'file')).toUpperCase().slice(0, 5);
  const snippet = Array.isArray(att?.textSnippet) ? att.textSnippet.slice(0, 6) : [];
  const cacheKey = [bg, baseBg, line, fg, muted, dim, accent, kind, badge, snippet.join('\n'), kind === 'audio' ? name : ''].join('|');
  if (svgCache.has(cacheKey)) return svgCache.get(cacheKey);

  let body = '';
  const badgeW = Math.max(36, badge.length * 10 + 16);
  const badgeX = 160 - badgeW - 8;
  const badgeColor = ext === 'pdf' ? danger : ARCHIVE_EXT_RE.test(ext) ? warn : accent;

  if (snippet.length > 0) {
    const linesXml = snippet
      .map((ln, idx) => {
        const fill = idx === 0 ? fg : muted;
        const y = 21 + idx * 12;
        return `<text x="14" y="${y}" fill="${fill}" font-family="monospace" font-size="10">${escapeXml(ln)}</text>`;
      })
      .join('');
    body = `
      <path d="M8 6h126l18 18v70H8z" fill="${baseBg}" stroke="${line}" stroke-width="2"/>
      <path d="M134 6v18h18" fill="${bg}" stroke="${line}" stroke-width="2"/>
      ${linesXml}
      <rect x="${badgeX}" y="70" width="${badgeW}" height="20" rx="4" fill="${badgeColor}"/>
      <text x="${badgeX + badgeW / 2}" y="84" text-anchor="middle" fill="${baseBg}" font-family="monospace" font-size="11" font-weight="700">${escapeXml(badge)}</text>
    `;
  } else if (kind === 'audio') {
    const seed = hashSeed(`${name}:${att?.size || 0}`);
    const bars = [];
    for (let i = 0; i < 16; i++) {
      const v = ((seed >>> ((i * 5) % 24)) ^ (i * 17)) & 31;
      const h = 14 + (v % 44);
      const y = Math.round(44 - h / 2);
      const x = 14 + i * 8;
      const fill = i % 3 === 0 ? accent : muted;
      bars.push(`<rect x="${x}" y="${y}" width="4" height="${h}" rx="2" fill="${fill}" opacity="${i % 2 ? '0.9' : '0.68'}"/>`);
    }
    body = `
      <rect x="4" y="4" width="152" height="92" rx="6" fill="${baseBg}" stroke="${line}" stroke-width="2"/>
      ${bars.join('')}
      <rect x="${badgeX}" y="72" width="${badgeW}" height="20" rx="4" fill="${accent}"/>
      <text x="${badgeX + badgeW / 2}" y="86" text-anchor="middle" fill="${baseBg}" font-family="monospace" font-size="11" font-weight="700">${escapeXml(badge)}</text>
    `;
  } else if (kind === 'video') {
    body = `
      <rect x="4" y="4" width="152" height="92" rx="6" fill="${baseBg}" stroke="${line}" stroke-width="2"/>
      <rect x="12" y="10" width="12" height="8" rx="1" fill="${line}"/>
      <rect x="36" y="10" width="12" height="8" rx="1" fill="${line}"/>
      <rect x="60" y="10" width="12" height="8" rx="1" fill="${line}"/>
      <rect x="84" y="10" width="12" height="8" rx="1" fill="${line}"/>
      <rect x="108" y="10" width="12" height="8" rx="1" fill="${line}"/>
      <rect x="132" y="10" width="12" height="8" rx="1" fill="${line}"/>
      <circle cx="80" cy="52" r="18" fill="${bg}" stroke="${accent}" stroke-width="2.5"/>
      <polygon points="75,43 91,52 75,61" fill="${accent}"/>
      <rect x="${badgeX}" y="72" width="${badgeW}" height="20" rx="4" fill="${accent}"/>
      <text x="${badgeX + badgeW / 2}" y="86" text-anchor="middle" fill="${baseBg}" font-family="monospace" font-size="11" font-weight="700">${escapeXml(badge)}</text>
    `;
  } else if (kind === 'image') {
    body = `
      <rect x="4" y="4" width="152" height="92" rx="6" fill="${baseBg}" stroke="${line}" stroke-width="2"/>
      <circle cx="44" cy="34" r="10" fill="${accent}" opacity="0.85"/>
      <polygon points="16,84 58,42 94,76 116,56 144,84" fill="${muted}" opacity="0.55"/>
      <rect x="${badgeX}" y="72" width="${badgeW}" height="20" rx="4" fill="${accent}"/>
      <text x="${badgeX + badgeW / 2}" y="86" text-anchor="middle" fill="${baseBg}" font-family="monospace" font-size="11" font-weight="700">${escapeXml(badge)}</text>
    `;
  } else if (ARCHIVE_EXT_RE.test(ext)) {
    body = `
      <rect x="14" y="10" width="132" height="80" rx="6" fill="${baseBg}" stroke="${line}" stroke-width="2"/>
      <rect x="74" y="12" width="12" height="76" fill="${bg}"/>
      <rect x="76" y="18" width="8" height="6" rx="1" fill="${warn}"/>
      <rect x="76" y="30" width="8" height="6" rx="1" fill="${muted}"/>
      <rect x="76" y="42" width="8" height="6" rx="1" fill="${warn}"/>
      <rect x="76" y="54" width="8" height="6" rx="1" fill="${muted}"/>
      <rect x="26" y="24" width="38" height="6" rx="2" fill="${dim}"/>
      <rect x="26" y="38" width="30" height="6" rx="2" fill="${dim}"/>
      <rect x="96" y="24" width="38" height="6" rx="2" fill="${dim}"/>
      <rect x="${badgeX}" y="70" width="${badgeW}" height="20" rx="4" fill="${warn}"/>
      <text x="${badgeX + badgeW / 2}" y="84" text-anchor="middle" fill="${baseBg}" font-family="monospace" font-size="11" font-weight="700">${escapeXml(badge)}</text>
    `;
  } else if (SHEET_EXT_RE.test(ext)) {
    body = `
      <rect x="10" y="8" width="140" height="84" rx="5" fill="${baseBg}" stroke="${line}" stroke-width="2"/>
      <rect x="11" y="9" width="138" height="18" fill="${line}" opacity="0.55"/>
      <path d="M10 27h140M10 47h140M10 67h140M56 8v84M104 8v84" stroke="${line}" stroke-width="1.5"/>
      <rect x="${badgeX}" y="70" width="${badgeW}" height="20" rx="4" fill="${accent}"/>
      <text x="${badgeX + badgeW / 2}" y="84" text-anchor="middle" fill="${baseBg}" font-family="monospace" font-size="11" font-weight="700">${escapeXml(badge)}</text>
    `;
  } else {
    const isPdf = ext === 'pdf';
    const isDoc = DOC_EXT_RE.test(ext);
    const barFill = isPdf ? danger : isDoc ? accent : muted;
    body = `
      <path d="M16 6h110l18 18v70H16z" fill="${baseBg}" stroke="${line}" stroke-width="2"/>
      <path d="M126 6v18h18" fill="${bg}" stroke="${line}" stroke-width="2"/>
      <rect x="28" y="20" width="66" height="8" rx="2" fill="${barFill}" opacity="0.88"/>
      <rect x="28" y="36" width="96" height="5" rx="2" fill="${muted}" opacity="0.72"/>
      <rect x="28" y="48" width="84" height="5" rx="2" fill="${dim}" opacity="0.85"/>
      <rect x="28" y="60" width="92" height="5" rx="2" fill="${dim}" opacity="0.72"/>
      <rect x="${badgeX}" y="70" width="${badgeW}" height="20" rx="4" fill="${badgeColor}"/>
      <text x="${badgeX + badgeW / 2}" y="84" text-anchor="middle" fill="${baseBg}" font-family="monospace" font-size="11" font-weight="700">${escapeXml(badge)}</text>
    `;
  }

  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="160" height="100" viewBox="0 0 160 100"><rect width="160" height="100" fill="${bg}"/>${body}</svg>`;
  const src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
  if (svgCache.size >= 256) svgCache.clear();
  svgCache.set(cacheKey, src);
  return src;
}

export function resolveAttachmentCardMetrics(cardW) {
  const width = Math.max(12, Math.floor(Number(cardW) || 26));
  const thumbW = width >= 24 ? 8 : width >= 18 ? 6 : width >= 16 ? 5 : 4;
  const thumbH = 3;
  const thumbOffsetX = 2;
  const infoOffsetX = thumbOffsetX + thumbW + 1;
  const infoW = Math.max(3, width - 2 - infoOffsetX);
  return { cardW: width, thumbW, thumbH, thumbOffsetX, infoOffsetX, infoW };
}

export function buildAttachmentCardItems({
  att = {},
  key = '0',
  idPrefix = 'patt',
  x = 0,
  y = 0,
  cardW = 26,
  cardH = ATTACH_CARD_HEIGHT,
  palette = {},
  missing = false,
  borderColor = palette.line,
  nameColor = palette.foreground,
  statusText = '',
  statusColor = palette.muted,
  onThumbActivate = null,
  bottomItem = null,
  topRightButton = null,
} = {}) {
  const { cardW: width, thumbW, thumbH, thumbOffsetX, infoOffsetX, infoW } = resolveAttachmentCardMetrics(cardW);
  const name = String(att?.name || 'файл');
  const kind = att?.kind || inferAttachmentKind(name, att?.mime);
  const thumbX = x + thumbOffsetX;
  const infoX = x + infoOffsetX;
  const mediaSrc = att?.previewUrl || att?.url || '';
  const thumbUrl = att?.thumbUrl || (kind === 'video' && mediaSrc ? getCachedVideoThumbnail(mediaSrc) : '');
  const canClickThumb = !missing && typeof onThumbActivate === 'function';
  const items = [];

  // 1. Rounded frame around the attachment
  items.push({
    id: `${idPrefix}-box-${key}`,
    type: 'box',
    x,
    y,
    width,
    height: cardH,
    color: borderColor,
  });

  // 2. Real thumbnail (image / video frame / live file miniature)
  if (!missing && kind === 'image' && mediaSrc) {
    items.push({
      id: `${idPrefix}-thumb-${key}`,
      type: 'image',
      x: thumbX,
      y: y + 1,
      width: thumbW,
      height: thumbH,
      src: mediaSrc,
      fit: 'cover',
      bg: palette.cardBg || palette.background,
      label: `предпросмотр ${name}`,
      ...(canClickThumb ? { onActivate: () => onThumbActivate(att, mediaSrc) } : {}),
    });
  } else if (!missing && kind === 'video' && (thumbUrl || mediaSrc)) {
    if (thumbUrl) {
      items.push({
        id: `${idPrefix}-thumb-${key}`,
        type: 'image',
        x: thumbX,
        y: y + 1,
        width: thumbW,
        height: thumbH,
        src: thumbUrl,
        fit: 'cover',
        bg: palette.cardBg || palette.background,
        label: `предпросмотр видео ${name}`,
        ...(canClickThumb && mediaSrc ? { onActivate: () => onThumbActivate(att, mediaSrc) } : {}),
      });
    } else {
      items.push({
        id: `${idPrefix}-thumb-${key}`,
        type: 'video',
        x: thumbX,
        y: y + 1,
        width: thumbW,
        height: thumbH,
        src: mediaSrc,
        fit: 'cover',
        muted: true,
        controls: false,
        preload: 'metadata',
        bg: palette.cardBg || palette.background,
        label: `предпросмотр видео ${name}`,
        ...(canClickThumb ? { onActivate: () => onThumbActivate(att, mediaSrc) } : {}),
      });
    }
  } else {
    items.push({
      id: `${idPrefix}-thumb-${key}`,
      type: 'image',
      x: thumbX,
      y: y + 1,
      width: thumbW,
      height: thumbH,
      src: buildFileThumbnailSvg({ ...att, kind }, palette),
      fit: 'cover',
      bg: palette.cardBg || palette.background,
      label: name,
      ...(canClickThumb ? { onActivate: () => onThumbActivate(att, mediaSrc) } : {}),
    });
  }

  // 3. Filename with smart middle truncation preserving extension (назва…ние.png)
  items.push({
    id: `${idPrefix}-name-${key}`,
    type: 'text',
    x: infoX,
    y: y + 1,
    width: infoW,
    text: formatAttachmentName(name, infoW),
    label: name,
    color: nameColor,
  });

  // 4. Size or status line
  if (statusText) {
    items.push({
      id: `${idPrefix}-meta-${key}`,
      type: 'text',
      x: infoX,
      y: y + 2,
      width: infoW,
      text: fitText(statusText, infoW, true),
      color: statusColor,
    });
  }

  // 5. Bottom slot (action button / progress bar / secondary note)
  const resolvedBottom = typeof bottomItem === 'function' ? bottomItem({ infoX, infoY: y + 3, infoW }) : bottomItem;
  if (resolvedBottom) {
    items.push({
      x: infoX,
      y: y + 3,
      width: infoW,
      ...resolvedBottom,
    });
  }

  // 6. Optional compact button embedded on the top-right rounded border (e.g. [×] or [↓])
  if (topRightButton) {
    const btnW = Math.max(3, textWidth(String(topRightButton.text || '')));
    items.push({
      id: `${idPrefix}-${topRightButton.idSuffix || 'top'}-${key}`,
      type: 'button',
      x: Math.max(x + 2, x + width - btnW - 2),
      y,
      text: topRightButton.text,
      bg: palette.background,
      color: topRightButton.color ?? palette.muted,
      ...(topRightButton.intent ? { intent: topRightButton.intent } : {}),
      label: topRightButton.label || name,
      onActivate: topRightButton.onActivate,
    });
  }

  return items;
}

export function buildComposerAttachmentItems({
  attachments = [],
  x,
  y,
  width,
  railPosition = 'top',
  palette = {},
  formatBytes = (b) => `${b || 0} B`,
  onRemove,
  onPreview,
  onQuote,
} = {}) {
  if (!Array.isArray(attachments) || !attachments.length || width < 1) return null;

  const cardH = ATTACH_CARD_HEIGHT; // 5 rows for rounded box, 6th row is the embedded top-border scrollbar
  const gap = ATTACH_CARD_GAP;
  const cardW = width >= 28 ? 26 : Math.max(18, width - 2);
  const cardItems = [];

  attachments.forEach((att, idx) => {
    const bx = 1 + idx * (cardW + gap);
    const key = att.id ? String(att.id).replace(/[^a-zA-Z0-9_-]/g, '_') : String(idx);
    const name = String(att.name || 'файл');
    const isUploading = att.status === 'uploading';
    const isError = att.status === 'error';
    const pct = Math.max(0, Math.min(100, Math.round(Number(att.progress || 0))));
    const mediaSrc = att.previewUrl || att.url || '';

    const statusText = isUploading
      ? `загрузка ${pct}%`
      : isError
        ? 'ошибка'
        : Number(att.size || 0) > 0
          ? formatBytes(att.size)
          : 'готово';

    const bottomItem = ({ infoW }) => {
      if (isUploading) {
        const filled = Math.max(0, Math.min(infoW, Math.round((pct / 100) * infoW)));
        const rest = Math.max(0, infoW - filled);
        return {
          id: `patt-sub-${key}`,
          type: 'rich',
          runs: [
            ...(filled > 0 ? [{ text: '━'.repeat(filled), color: palette.light || palette.positive || palette.foreground }] : []),
            ...(rest > 0 ? [{ text: '─'.repeat(rest), color: palette.line }] : []),
          ],
        };
      }
      if (isError) {
        return {
          id: `patt-sub-${key}`,
          type: 'text',
          text: att.error || 'не загружен',
          color: palette.dim,
        };
      }
      return {
        id: `patt-quote-${key}`,
        type: 'button',
        text: '[цитировать]',
        color: palette.muted,
        label: `цитировать файл ${name}`,
        onActivate: () => onQuote?.(att),
      };
    };

    cardItems.push(
      ...buildAttachmentCardItems({
        att,
        key,
        idPrefix: 'patt',
        x: bx,
        y: 0,
        cardW,
        cardH,
        palette,
        borderColor: isError ? palette.negative : palette.line,
        nameColor: isError ? palette.negative : palette.foreground,
        statusText,
        statusColor: isUploading ? palette.amber || palette.muted : isError ? palette.negative : palette.muted,
        onThumbActivate: onPreview && mediaSrc ? (target, src) => onPreview(target, src) : null,
        bottomItem,
        topRightButton: {
          idSuffix: 'rm',
          text: '[×]',
          color: palette.muted,
          intent: 'danger',
          label: `удалить файл ${name}`,
          onActivate: () => onRemove?.(att),
        },
      })
    );
  });

  const contentCols = Math.max(width, 1 + attachments.length * (cardW + gap));

  return {
    id: 'scroll-composer-attachments',
    type: 'scroll',
    axis: 'x',
    railPosition,
    x,
    y,
    width,
    height: COMPOSER_ATTACH_ROWS,
    contentCols,
    label: 'прикреплённые файлы',
    buttonSurface: 'composer',
    items: cardItems,
  };
}

export function attachmentIdentityKey(att) {
  if (!att || typeof att !== 'object') return '';
  const rel = typeof att.relPath === 'string' ? att.relPath.trim() : '';
  if (rel) return `rel:${rel}`;
  const tok = typeof att.token === 'string' ? att.token.trim() : '';
  if (tok) return `tok:${tok}`;
  const id = typeof att.id === 'string' ? att.id.trim() : '';
  if (id) return `id:${id}`;
  return '';
}

export function normalizeDraftAttachment(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const relPath = typeof raw.relPath === 'string' ? raw.relPath.trim() : '';
  const token = typeof raw.token === 'string' ? raw.token.trim() : '';
  if (!relPath && !token) return null;
  const name = String(raw.name || relPath.split('/').pop() || 'файл').trim() || 'файл';
  const mime = String(raw.mime || '').trim();
  const kind = raw.kind || inferAttachmentKind(name, mime);
  const id =
    (typeof raw.id === 'string' && raw.id.trim()) ||
    (token ? `att_${token.slice(0, 12)}` : `att_${hashSeed(relPath).toString(36)}`);
  const url = String(raw.url || (token ? `/app/api/media/${token}` : '')).trim();
  const downloadUrl = String(raw.downloadUrl || (token ? `/app/api/media/${token}?download=1` : url)).trim();
  return {
    id,
    name,
    size: Number.isFinite(Number(raw.size)) && Number(raw.size) > 0 ? Number(raw.size) : 0,
    mime,
    kind,
    relPath,
    token,
    url,
    downloadUrl,
    previewUrl: typeof raw.previewUrl === 'string' ? raw.previewUrl : '',
    thumbUrl: typeof raw.thumbUrl === 'string' ? raw.thumbUrl : '',
    textSnippet: Array.isArray(raw.textSnippet) ? raw.textSnippet : [],
    abortController: null,
    status: 'ready',
    progress: 100,
    error: '',
  };
}

export function normalizeDraftAttachments(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const out = [];
  const seen = new Set();
  for (const raw of list) {
    const norm = normalizeDraftAttachment(raw);
    if (!norm) continue;
    const key = attachmentIdentityKey(norm);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    out.push(norm);
  }
  return out;
}

export function serializeDraftAttachments(list) {
  if (!Array.isArray(list) || !list.length) return [];
  const out = [];
  const seen = new Set();
  for (const a of list) {
    if (!a || typeof a !== 'object') continue;
    if (a.status === 'uploading' || a.status === 'error') continue;
    const relPath = typeof a.relPath === 'string' ? a.relPath.trim() : '';
    const token = typeof a.token === 'string' ? a.token.trim() : '';
    if (!relPath && !token) continue;
    const key = relPath ? `rel:${relPath}` : `tok:${token}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({
      id: typeof a.id === 'string' ? a.id.trim() : '',
      relPath,
      token,
      name: String(a.name || ''),
      mime: String(a.mime || ''),
    });
  }
  return out;
}

export function draftStateSignature(text, attachments) {
  const refs = serializeDraftAttachments(attachments).map(
    (a) => `${a.relPath}|${a.token}|${a.name}|${a.mime}`
  );
  return JSON.stringify([String(text ?? ''), refs]);
}

export function mergePendingAttachmentsWithDraft(currentPending = [], draftReady = []) {
  const existingByKey = new Map();
  const inFlight = [];
  for (const item of Array.isArray(currentPending) ? currentPending : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.status === 'uploading' || item.status === 'error') {
      inFlight.push(item);
      continue;
    }
    const key = attachmentIdentityKey(item);
    if (key && !existingByKey.has(key)) existingByKey.set(key, item);
  }

  const next = [];
  const seen = new Set();
  for (const raw of normalizeDraftAttachments(draftReady)) {
    const key = attachmentIdentityKey(raw);
    if (key && seen.has(key)) continue;
    if (key) seen.add(key);
    const prev = key ? existingByKey.get(key) : null;
    if (prev) {
      next.push({
        ...prev,
        name: raw.name || prev.name,
        size: raw.size || prev.size,
        mime: raw.mime || prev.mime,
        kind: raw.kind || prev.kind,
        relPath: raw.relPath || prev.relPath,
        token: raw.token || prev.token,
        url: raw.url || prev.url,
        downloadUrl: raw.downloadUrl || prev.downloadUrl,
        status: 'ready',
        progress: 100,
        error: '',
      });
    } else {
      next.push(raw);
    }
  }

  for (const item of inFlight) next.push(item);
  return next;
}
