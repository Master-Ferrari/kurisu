// Shared Amadeus Plugin Rules, Manifest Parser, Static Validator, Runtime Sanitizer,
// Starter Templates, and Vibe-Coder Agent Prompt.
// Zero dependencies — runs identically in Node.js (server registry) and Browser (client runtime).

export const PLUGIN_RULES_VERSION = '1.0.0';
export const MAX_PLUGIN_CODE_BYTES = 256 * 1024;
export const MAX_PLUGIN_STORAGE_BYTES = 512 * 1024;

export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9-]{1,30}[a-z0-9]$/;
export const PLUGIN_SEMVER_RE = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
export const RESERVED_PLUGIN_IDS = new Set([
  'catalog',
  'installed',
  'studio',
  'rules',
  'amadeus',
  'kurisu',
  'core',
  'system',
  'internal',
]);
export const ALLOWED_RENDER_MODES = Object.freeze(['framemono', 'canvas', 'iframe', 'hybrid']);
export const ALLOWED_PROPER_WORDS = new Set(['Amadeus', 'Kurisu']);

const ALLOWED_ITEM_TYPES = new Set([
  'text',
  'rich',
  'box',
  'button',
  'menu',
  'input',
  'textarea',
  'scroll',
  'pluginCanvas',
  'pluginFrame',
]);

export function utf8ByteLength(str) {
  const s = String(str ?? '');
  if (typeof TextEncoder !== 'undefined') {
    return new TextEncoder().encode(s).byteLength;
  }
  return Buffer.byteLength(s, 'utf8');
}

export function comparePluginSemver(a, b) {
  const ma = String(a || '').trim().match(PLUGIN_SEMVER_RE);
  const mb = String(b || '').trim().match(PLUGIN_SEMVER_RE);
  if (!ma && !mb) return 0;
  if (!ma) return -1;
  if (!mb) return 1;
  for (let i = 1; i <= 3; i++) {
    const na = Number(ma[i]);
    const nb = Number(mb[i]);
    if (na !== nb) return na > nb ? 1 : -1;
  }
  return 0;
}

/**
 * Checks Amadeus typography case rule:
 * All words must be either strictly lowercase or strictly ALL CAPS,
 * with the sole mixed-case exceptions being `Amadeus` and `Kurisu` (never `@kurisu` / `@Kurisu`).
 */
export function checkAmadeusUiCase(text) {
  const raw = String(text ?? '');
  if (/@kurisu\b/i.test(raw)) {
    return {
      ok: false,
      offending: '@kurisu',
      reason: 'упоминание Kurisu пишется без символа @ и с заглавной буквы: Kurisu',
    };
  }
  const words = raw.match(/[A-Za-zА-ЯЁа-яё]+/g) || [];
  for (const word of words) {
    if (ALLOWED_PROPER_WORDS.has(word)) continue;
    const isLower = word === word.toLowerCase();
    const isUpper = word === word.toUpperCase();
    if (!isLower && !isUpper) {
      return {
        ok: false,
        offending: word,
        reason: `слово «${word}» нарушает правило регистра — тексты UI должны быть в нижнем регистре или КАПСОМ (исключения только Amadeus и Kurisu)`,
      };
    }
  }
  return { ok: true };
}

export function isBracketedButtonLabel(text) {
  const s = String(text ?? '').trim();
  return s.length >= 3 && s.startsWith('[') && s.endsWith(']') && !s.slice(1, -1).includes('[') && !s.slice(1, -1).includes(']');
}

export function hasNonButtonParentheses(text) {
  const s = String(text ?? '');
  return /\([^()\n]{1,40}\)/.test(s) || /\[[^[\]\n]{1,40}\]/.test(s);
}

/**
 * Strips comments and extracts code segments + string literals for accurate static checks.
 */
function scanJsTokens(source) {
  const src = String(source ?? '');
  const len = src.length;
  let i = 0;
  let stripped = '';
  const stringLiterals = [];

  while (i < len) {
    const ch = src[i];
    const next = src[i + 1];
    // Single-line comment
    if (ch === '/' && next === '/') {
      i += 2;
      while (i < len && src[i] !== '\n') i++;
      continue;
    }
    // Block comment
    if (ch === '/' && next === '*') {
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') stripped += '\n';
        i++;
      }
      i += 2;
      stripped += ' ';
      continue;
    }
    // Single or double quoted string
    if (ch === "'" || ch === '"') {
      const quote = ch;
      let lit = '';
      const start = i;
      i++;
      while (i < len && src[i] !== quote) {
        if (src[i] === '\\') {
          const esc = src[i + 1] || '';
          lit += decodeEscape(esc);
          i += 2;
          continue;
        }
        if (src[i] === '\n') break;
        lit += src[i++];
      }
      if (i < len && src[i] === quote) i++;
      stringLiterals.push({ value: lit, quote, start });
      stripped += '""';
      continue;
    }
    // Template literal (preserve newlines, collect static text chunks)
    if (ch === '`') {
      const start = i;
      i++;
      let lit = '';
      let depth = 0;
      while (i < len) {
        if (src[i] === '\\') {
          lit += decodeEscape(src[i + 1] || '');
          i += 2;
          continue;
        }
        if (src[i] === '$' && src[i + 1] === '{') {
          depth++;
          lit += '${...}';
          i += 2;
          while (i < len && depth > 0) {
            if (src[i] === '{') depth++;
            else if (src[i] === '}') depth--;
            else if (src[i] === "'" || src[i] === '"') {
              const q = src[i++];
              while (i < len && src[i] !== q) {
                if (src[i] === '\\') i += 2;
                else i++;
              }
            }
            if (depth > 0) i++;
          }
          if (i < len && src[i] === '}') i++;
          continue;
        }
        if (src[i] === '`') {
          i++;
          break;
        }
        if (src[i] === '\n') stripped += '\n';
        lit += src[i++];
      }
      stringLiterals.push({ value: lit, quote: '`', start });
      stripped += '``';
      continue;
    }
    stripped += ch;
    i++;
  }

  return { stripped, stringLiterals };
}

function decodeEscape(esc) {
  switch (esc) {
    case 'n': return '\n';
    case 'r': return '\r';
    case 't': return '\t';
    case '\\': return '\\';
    case "'": return "'";
    case '"': return '"';
    case '`': return '`';
    default: return esc;
  }
}

/**
 * Deterministic zero-eval parser for `export const manifest = { ... }` (also supports Object.freeze({ ... })).
 */
export function parseExportedManifest(code) {
  const src = String(code ?? '');
  const match = /\bexport\s+const\s+manifest\s*=\s*(?:Object\.freeze\s*\(\s*)?\{/m.exec(src);
  if (!match) {
    return {
      ok: false,
      error: 'не найден экспорт манифеста: добавь export const manifest = { id, name, version, description }',
    };
  }
  const braceStart = src.indexOf('{', match.index);
  let pos = braceStart;
  const len = src.length;

  function skipWsAndComments() {
    while (pos < len) {
      const c = src[pos];
      if (c === ' ' || c === '\t' || c === '\r' || c === '\n') {
        pos++;
        continue;
      }
      if (c === '/' && src[pos + 1] === '/') {
        pos += 2;
        while (pos < len && src[pos] !== '\n') pos++;
        continue;
      }
      if (c === '/' && src[pos + 1] === '*') {
        pos += 2;
        while (pos < len && !(src[pos] === '*' && src[pos + 1] === '/')) pos++;
        pos += 2;
        continue;
      }
      break;
    }
  }

  function parseString() {
    const quote = src[pos];
    if (quote !== "'" && quote !== '"' && quote !== '`') {
      throw new Error(`ожидалась строка на позиции ${pos}`);
    }
    pos++;
    let out = '';
    while (pos < len) {
      const c = src[pos];
      if (c === '\\') {
        out += decodeEscape(src[pos + 1] || '');
        pos += 2;
        continue;
      }
      if (quote === '`' && c === '$' && src[pos + 1] === '{') {
        throw new Error('внутри manifest нельзя использовать шаблонные выражения ${...}');
      }
      if (c === quote) {
        pos++;
        return out;
      }
      if (quote !== '`' && (c === '\n' || c === '\r')) {
        throw new Error('незакрытая строка в manifest');
      }
      out += c;
      pos++;
    }
    throw new Error('незакрытая строка в manifest');
  }

  function parseIdentifier() {
    const start = pos;
    while (pos < len && /[A-Za-z0-9_$-]/.test(src[pos])) pos++;
    return src.slice(start, pos);
  }

  function parseValue(depth) {
    if (depth > 6) throw new Error('слишком глубокая вложенность в manifest');
    skipWsAndComments();
    if (pos >= len) throw new Error('неожиданный конец файла внутри manifest');
    const c = src[pos];
    if (c === '{') return parseObject(depth + 1);
    if (c === '[') return parseArray(depth + 1);
    if (c === "'" || c === '"' || c === '`') return parseString();
    if (c === '-' || (c >= '0' && c <= '9')) {
      const start = pos;
      if (src[pos] === '-') pos++;
      while (pos < len && /[0-9.]/.test(src[pos])) pos++;
      const num = Number(src.slice(start, pos));
      if (!Number.isFinite(num)) throw new Error('некорректное число в manifest');
      return num;
    }
    const ident = parseIdentifier();
    if (ident === 'true') return true;
    if (ident === 'false') return false;
    if (ident === 'null') return null;
    if (ident === 'Object' && src.slice(pos).match(/^\s*\.\s*freeze\s*\(/)) {
      const openParen = src.indexOf('(', pos);
      pos = openParen + 1;
      const val = parseValue(depth + 1);
      skipWsAndComments();
      if (src[pos] !== ')') throw new Error('ожидалась закрывающая скобка Object.freeze(...)');
      pos++;
      return val;
    }
    throw new Error(
      `manifest должен содержать только статические литералы (строки, числа, true/false, массивы, объекты), найдено: ${ident || src[pos]}`
    );
  }

  function parseArray(depth) {
    pos++; // '['
    const arr = [];
    while (pos < len) {
      skipWsAndComments();
      if (src[pos] === ']') {
        pos++;
        return arr;
      }
      arr.push(parseValue(depth));
      skipWsAndComments();
      if (src[pos] === ',') {
        pos++;
        continue;
      }
      if (src[pos] === ']') {
        pos++;
        return arr;
      }
      throw new Error('ожидалась запятая или ] в массиве manifest');
    }
    throw new Error('незакрытый массив в manifest');
  }

  function parseObject(depth) {
    pos++; // '{'
    const obj = {};
    while (pos < len) {
      skipWsAndComments();
      if (src[pos] === '}') {
        pos++;
        return obj;
      }
      let key = '';
      if (src[pos] === "'" || src[pos] === '"') {
        key = parseString();
      } else {
        key = parseIdentifier();
      }
      if (!key) throw new Error('ожидался ключ поля в manifest');
      skipWsAndComments();
      if (src[pos] !== ':') {
        throw new Error(`после ключа «${key}» в manifest ожидалось двоеточие (сокращённые поля запрещены)`);
      }
      pos++;
      obj[key] = parseValue(depth);
      skipWsAndComments();
      if (src[pos] === ',') {
        pos++;
        continue;
      }
      if (src[pos] === '}') {
        pos++;
        return obj;
      }
      throw new Error(`ожидалась запятая или } после поля «${key}» в manifest`);
    }
    throw new Error('незакрытый объект manifest');
  }

  try {
    const manifest = parseObject(0);
    return { ok: true, manifest };
  } catch (err) {
    return { ok: false, error: err?.message || 'ошибка разбора manifest' };
  }
}

export function normalizeAndValidateManifest(rawManifest, { existingVersion = null } = {}) {
  const errors = [];
  const warnings = [];
  if (!rawManifest || typeof rawManifest !== 'object' || Array.isArray(rawManifest)) {
    return { ok: false, errors: ['manifest должен быть объектом'], warnings, manifest: null };
  }

  const id = typeof rawManifest.id === 'string' ? rawManifest.id.trim() : '';
  if (!id) {
    errors.push('manifest.id обязателен (например: focus-timer)');
  } else if (!PLUGIN_ID_RE.test(id)) {
    errors.push('manifest.id должен быть в kebab-case латиницей: 3..32 символа a-z, 0-9 и дефис');
  } else if (RESERVED_PLUGIN_IDS.has(id)) {
    errors.push(`manifest.id «${id}» зарезервирован системой`);
  }

  const name = typeof rawManifest.name === 'string' ? rawManifest.name.trim() : '';
  if (name.length < 2 || name.length > 36) {
    errors.push('manifest.name должен быть длиной от 2 до 36 символов');
  } else {
    const caseRes = checkAmadeusUiCase(name);
    if (!caseRes.ok) errors.push(`manifest.name: ${caseRes.reason}`);
    if (hasNonButtonParentheses(name)) {
      errors.push('manifest.name не должен содержать скобки () или [] — в Amadeus скобки строго для кнопок');
    }
  }

  const version = typeof rawManifest.version === 'string' ? rawManifest.version.trim() : '';
  if (!PLUGIN_SEMVER_RE.test(version)) {
    errors.push('manifest.version должен быть в формате semver X.Y.Z (например: 1.0.0)');
  } else if (existingVersion && comparePluginSemver(version, existingVersion) <= 0) {
    errors.push(`manifest.version (${version}) должен быть строго выше опубликованной версии (${existingVersion})`);
  }

  const description = typeof rawManifest.description === 'string' ? rawManifest.description.trim() : '';
  if (description.length < 4 || description.length > 180) {
    errors.push('manifest.description должен быть длиной от 4 до 180 символов');
  } else {
    const caseRes = checkAmadeusUiCase(description);
    if (!caseRes.ok) errors.push(`manifest.description: ${caseRes.reason}`);
    if (hasNonButtonParentheses(description)) {
      errors.push('manifest.description не должен содержать скобки () или [] — используй тире, двоеточие или ·');
    }
  }

  let tags = [];
  if (rawManifest.tags !== undefined) {
    if (!Array.isArray(rawManifest.tags) || rawManifest.tags.length > 4) {
      errors.push('manifest.tags должен быть массивом до 4 коротких тегов');
    } else {
      for (const rawTag of rawManifest.tags) {
        const tag = typeof rawTag === 'string' ? rawTag.trim() : '';
        if (tag.length < 2 || tag.length > 18) {
          errors.push('каждый тег в manifest.tags должен быть строкой от 2 до 18 символов');
          break;
        }
        const caseRes = checkAmadeusUiCase(tag);
        if (!caseRes.ok) {
          errors.push(`manifest.tags: ${caseRes.reason}`);
          break;
        }
        if (hasNonButtonParentheses(tag)) {
          errors.push('теги в manifest.tags не должны содержать скобки');
          break;
        }
        if (!tags.includes(tag)) tags.push(tag);
      }
    }
  }

  const renderMode =
    rawManifest.renderMode === undefined ? 'framemono' : String(rawManifest.renderMode || '').trim();
  if (!ALLOWED_RENDER_MODES.includes(renderMode)) {
    errors.push(`manifest.renderMode должен быть одним из: ${ALLOWED_RENDER_MODES.join(', ')}`);
  }

  const rawSurfaces =
    rawManifest.surfaces && typeof rawManifest.surfaces === 'object' && !Array.isArray(rawManifest.surfaces)
      ? rawManifest.surfaces
      : {};
  const pane = rawSurfaces.pane !== undefined ? Boolean(rawSurfaces.pane) : true;
  const sidebar = Boolean(rawSurfaces.sidebar);
  const modal = Boolean(rawSurfaces.modal);
  let chatAction = null;
  if (rawSurfaces.chatAction) {
    if (typeof rawSurfaces.chatAction !== 'object' || Array.isArray(rawSurfaces.chatAction)) {
      errors.push('manifest.surfaces.chatAction должен быть объектом { label: "[действие]" }');
    } else {
      const label = typeof rawSurfaces.chatAction.label === 'string' ? rawSurfaces.chatAction.label.trim() : '';
      if (!isBracketedButtonLabel(label) || label.length > 26) {
        errors.push('manifest.surfaces.chatAction.label должен быть кнопкой в скобках до 26 символов, например: "[в заметки]"');
      } else {
        const caseRes = checkAmadeusUiCase(label.slice(1, -1));
        if (!caseRes.ok) errors.push(`chatAction.label: ${caseRes.reason}`);
        else chatAction = { label };
      }
    }
  }
  if (!pane && !modal && !chatAction) {
    errors.push('плагин должен поддерживать хотя бы одну точку входа: surfaces.pane, surfaces.modal или surfaces.chatAction');
  }

  const manifest = {
    id,
    name,
    version,
    description,
    tags,
    renderMode,
    surfaces: {
      pane,
      sidebar,
      modal,
      chatAction,
    },
  };

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    manifest: errors.length === 0 ? manifest : null,
  };
}

/**
 * Full static validation of a single-file Amadeus ES module plugin.
 */
export function validatePluginSource(code, { existingVersion = null } = {}) {
  const errors = [];
  const warnings = [];

  if (typeof code !== 'string' || !code.trim()) {
    return {
      ok: false,
      errors: ['код плагина пуст'],
      warnings,
      manifest: null,
      sizeBytes: 0,
    };
  }

  const sizeBytes = utf8ByteLength(code);
  if (sizeBytes > MAX_PLUGIN_CODE_BYTES) {
    return {
      ok: false,
      errors: [`размер модуля (${Math.ceil(sizeBytes / 1024)} КБ) превышает лимит 256 КБ`],
      warnings,
      manifest: null,
      sizeBytes,
    };
  }

  const parsedManifest = parseExportedManifest(code);
  if (!parsedManifest.ok) {
    errors.push(parsedManifest.error);
  }

  let normalizedManifest = null;
  if (parsedManifest.ok) {
    const norm = normalizeAndValidateManifest(parsedManifest.manifest, { existingVersion });
    errors.push(...norm.errors);
    warnings.push(...norm.warnings);
    normalizedManifest = norm.manifest;
  }

  const { stripped, stringLiterals } = scanJsTokens(code);

  if (!/\bexport\s+default\b/.test(stripped)) {
    errors.push('модуль обязан иметь точку входа export default function (sdk) { ... } или export default { ... }');
  }

  // Forbidden internal / engine / cookie accesses
  if (/\bdocument\s*\.\s*cookie\b/.test(stripped)) {
    errors.push('доступ к document.cookie запрещён — используй sdk.storage');
  }
  if (/\beval\s*\(/.test(stripped) || /\bnew\s+Function\s*\(/.test(stripped)) {
    errors.push('использование eval() и new Function() запрещено правилами безопасности площадки');
  }

  for (const lit of stringLiterals) {
    const val = lit.value;
    if (/^\/internal(?:\/|$)|\b127\.0\.0\.1:24785\/internal\b/i.test(val) || val.includes('x-amadeus-internal-key')) {
      errors.push('обращение к внутренним эндпоинтам /internal/* и внутренним ключам запрещено');
      break;
    }
  }

  for (const lit of stringLiterals) {
    const val = lit.value;
    if (
      /\bagy[-_]?token\b|\bcodex[-_]?token\b|antigravity-cli\/.*token|\.openclaw\//i.test(val)
    ) {
      errors.push('обращение к внутренним токенам или внутренним API движков agy и codex запрещено');
      break;
    }
  }

  for (const lit of stringLiterals) {
    if (/<script\b[^>]*\bsrc\s*=\s*["']https?:\/\//i.test(lit.value)) {
      errors.push('внешние CDN-скрипты в iframe запрещены — модуль должен быть полностью автономным');
      break;
    }
  }

  // Design rule: no hardcoded hex/rgb colors in FrameMono UI item fields
  const rawWithoutComments = removeCommentsPreservingCode(code);
  if (/\b(?:color|borderColor|titleColor|bg)\s*:\s*['"`]#(?:[0-9a-fA-F]{3,8})['"`]/.test(rawWithoutComments)) {
    errors.push(
      'запрещены hex-цвета в элементах сетки (color/bg/borderColor) — используй токены sdk.palette (PALETTE.positive, PALETTE.muted, PALETTE.line и др.), чтобы работали все 10 тем'
    );
  }

  // Design rule: static FrameMono button literals must have [текст] brackets & valid case
  const buttonBlocks = rawWithoutComments.match(/\{[^{}]{0,260}\btype\s*:\s*['"](?:button|menu)['"][^{}]{0,260}\}/g) || [];
  for (const block of buttonBlocks) {
    const txtMatch = /\btext\s*:\s*(['"])([^'"\\]+)\1/.exec(block);
    if (!txtMatch) continue;
    const btnTxt = txtMatch[2].trim();
    if (!isBracketedButtonLabel(btnTxt)) {
      errors.push(`кнопка «${btnTxt}» должна быть записана в квадратных скобках: "[${btnTxt.replace(/^[([]|[)\]]$/g, '')}]"`);
      break;
    }
    const inner = btnTxt.slice(1, -1);
    const caseRes = checkAmadeusUiCase(inner);
    if (!caseRes.ok) {
      errors.push(`текст кнопки «${btnTxt}»: ${caseRes.reason}`);
      break;
    }
  }

  // Helpful non-blocking warning if direct window.setInterval is used instead of sdk.setInterval
  if (/\b(?:window\.)?setInterval\s*\(/.test(stripped) && !/\bsdk\.setInterval\s*\(/.test(stripped)) {
    warnings.push('рекомендуется использовать sdk.setInterval вместо глобального setInterval, чтобы таймер автоматически очищался при выключении плагина');
  }

  return {
    ok: errors.length === 0,
    errors,
    warnings,
    manifest: errors.length === 0 ? normalizedManifest : parsedManifest.manifest || null,
    sizeBytes,
  };
}

function removeCommentsPreservingCode(source) {
  const src = String(source ?? '');
  let out = '';
  let i = 0;
  while (i < src.length) {
    const c = src[i];
    const n = src[i + 1];
    if (c === '/' && n === '/') {
      i += 2;
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (c === '/' && n === '*') {
      i += 2;
      while (i < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i += 2;
      continue;
    }
    if (c === "'" || c === '"' || c === '`') {
      const q = c;
      out += c;
      i++;
      while (i < src.length) {
        if (src[i] === '\\') {
          out += src[i] + (src[i + 1] || '');
          i += 2;
          continue;
        }
        out += src[i];
        if (src[i] === q) {
          i++;
          break;
        }
        i++;
      }
      continue;
    }
    out += c;
    i++;
  }
  return out;
}

/**
 * Builds the injected theme CSS + postMessage bridge for `pluginFrame` sandboxed iframes.
 */
export function buildSandboxedPluginSrcdoc(html, palette = {}, fontFamily = 'IBM Plex Mono') {
  const p = palette || {};
  const cssVars = [
    `--amadeus-bg: ${p.background || '#130e20'}`,
    `--amadeus-fg: ${p.foreground || '#eee2ee'}`,
    `--amadeus-line: ${p.line || '#452e5c'}`,
    `--amadeus-positive: ${p.positive || '#ffb4d1'}`,
    `--amadeus-negative: ${p.negative || '#ff6b98'}`,
    `--amadeus-muted: ${p.muted || '#9b83ad'}`,
    `--amadeus-dim: ${p.dim || '#6e5882'}`,
    `--amadeus-green: ${p.green || '#8ee0a8'}`,
    `--amadeus-amber: ${p.amber || '#ffd18c'}`,
    `--amadeus-code-bg: ${p.codeBg || '#1b132e'}`,
    `--amadeus-code-ink: ${p.codeInk || '#f3d8f0'}`,
    `--amadeus-font: '${String(fontFamily).replace(/'/g, '')}', monospace`,
  ].join(';');

  const bridge = `<style id="amadeus-theme-vars">
:root { ${cssVars}; color-scheme: dark light; }
html, body {
  margin: 0; padding: 0;
  background: var(--amadeus-bg);
  color: var(--amadeus-fg);
  font-family: var(--amadeus-font);
  overflow: hidden;
}
</style>
<script>
(function(){
  const listeners = new Set();
  window.amadeusFrame = {
    palette: ${JSON.stringify({
      background: p.background || '#130e20',
      foreground: p.foreground || '#eee2ee',
      line: p.line || '#452e5c',
      positive: p.positive || '#ffb4d1',
      negative: p.negative || '#ff6b98',
      muted: p.muted || '#9b83ad',
      dim: p.dim || '#6e5882',
      green: p.green || '#8ee0a8',
      amber: p.amber || '#ffd18c',
      codeBg: p.codeBg || '#1b132e',
      codeInk: p.codeInk || '#f3d8f0',
    })},
    send(payload) {
      parent.postMessage({ __amadeusPluginFrame: true, payload }, '*');
    },
    onMessage(fn) {
      if (typeof fn === 'function') listeners.add(fn);
      return () => listeners.delete(fn);
    }
  };
  window.addEventListener('message', function(ev) {
    const d = ev && ev.data;
    if (!d || !d.__amadeusHost) return;
    if (d.type === 'theme' && d.palette) {
      window.amadeusFrame.palette = d.palette;
      const r = document.documentElement.style;
      r.setProperty('--amadeus-bg', d.palette.background || '');
      r.setProperty('--amadeus-fg', d.palette.foreground || '');
      r.setProperty('--amadeus-line', d.palette.line || '');
      r.setProperty('--amadeus-positive', d.palette.positive || '');
      r.setProperty('--amadeus-negative', d.palette.negative || '');
      r.setProperty('--amadeus-muted', d.palette.muted || '');
      r.setProperty('--amadeus-dim', d.palette.dim || '');
      r.setProperty('--amadeus-green', d.palette.green || '');
      r.setProperty('--amadeus-amber', d.palette.amber || '');
      r.setProperty('--amadeus-code-bg', d.palette.codeBg || '');
      r.setProperty('--amadeus-code-ink', d.palette.codeInk || '');
    }
    for (const fn of listeners) {
      try { fn(d); } catch (e) {}
    }
  });
})();
<\/script>`;

  const raw = String(html ?? '');
  if (/<head\b[^>]*>/i.test(raw)) {
    return raw.replace(/<head\b[^>]*>/i, (m) => m + bridge);
  }
  return `<!doctype html><html><head><meta charset="utf-8">${bridge}</head><body>${raw}</body></html>`;
}

/**
 * Runtime guard for FrameMono items returned by a plugin.
 * Namespaces IDs so plugins never collide with Amadeus nodes or split panes,
 * clamps coordinates to the allocated body rect, enforces button brackets & 2-role button colors,
 * and wraps callbacks in the plugin's Error Boundary.
 */
export function sanitizePluginFrameItems(
  rawItems,
  {
    pluginId = 'plugin',
    paneKey = '0',
    offsetX = 0,
    offsetY = 0,
    maxW = 80,
    maxH = 24,
    PALETTE = {},
    fontFamily = 'IBM Plex Mono',
    wrapCallback = (fn) => fn,
  } = {}
) {
  if (!Array.isArray(rawItems)) return [];
  const prefix = `plg:${paneKey}:${pluginId}:`;
  const allowedPaletteValues = new Set(Object.values(PALETTE).filter((v) => typeof v === 'string'));
  const allowedBtnColors = new Set(
    [PALETTE.positive, PALETTE.muted, PALETTE.dim].filter((v) => typeof v === 'string')
  );

  function cleanColor(c, fallback) {
    if (typeof c === 'string' && allowedPaletteValues.has(c)) return c;
    return fallback;
  }

  function mapList(list, ox, oy, boundW, boundH, depth = 0) {
    if (!Array.isArray(list) || depth > 3) return [];
    const out = [];
    const seenIds = new Set();
    for (let idx = 0; idx < list.length; idx++) {
      const it = list[idx];
      if (!it || typeof it !== 'object') continue;
      const type = it.type;
      if (!ALLOWED_ITEM_TYPES.has(type)) continue;

      const localX = Math.max(0, Math.floor(Number(it.x) || 0));
      const localY = Math.max(0, Math.floor(Number(it.y) || 0));
      if (localX >= boundW || (depth === 0 && localY >= boundH)) continue;

      const maxAvailW = Math.max(1, boundW - localX);
      const maxAvailH = depth === 0 ? Math.max(1, boundH - localY) : Math.max(1, Math.floor(Number(it.height) || 1));

      const rawId = typeof it.id === 'string' && it.id ? it.id : `${type}-${depth}-${idx}`;
      let fullId = rawId.startsWith(prefix) ? rawId : prefix + rawId;
      if (seenIds.has(fullId)) fullId = `${fullId}-${idx}`;
      seenIds.add(fullId);
      const next = {
        ...it,
        id: fullId,
        x: ox + localX,
        y: oy + localY,
      };
      if (it.hoverGroup) next.hoverGroup = prefix + String(it.hoverGroup);

      if (it.width !== undefined) {
        next.width = Math.max(1, Math.min(maxAvailW, Math.floor(Number(it.width) || 1)));
      }
      if (it.height !== undefined) {
        next.height = Math.max(1, Math.min(maxAvailH, Math.floor(Number(it.height) || 1)));
      }

      if (type === 'button' || type === 'menu') {
        const rawTxt = String(it.text ?? 'действие').trim();
        const inner = rawTxt.replace(/^[([]+|[)\]]+$/g, '').trim() || 'действие';
        next.text = `[${inner}]`;
        // Strictly 2 button color roles (positive / muted-dim), plus danger only if explicitly requested
        if (it.intent && it.intent !== 'positive' && it.intent !== 'danger') {
          delete next.intent;
        }
        if (it.color !== undefined) {
          next.color = allowedBtnColors.has(it.color) ? it.color : PALETTE.muted;
        }
        if (it.bg !== undefined) {
          next.bg = cleanColor(it.bg, undefined);
        }
        if (typeof it.onActivate === 'function') {
          next.onActivate = wrapCallback(it.onActivate);
        }
        if (type === 'menu' && Array.isArray(it.options)) {
          next.options = it.options.slice(0, 24).map((opt) => ({
            text: String(opt?.text ?? ''),
            disabled: Boolean(opt?.disabled),
            onActivate: typeof opt?.onActivate === 'function' ? wrapCallback(opt.onActivate) : undefined,
          }));
        }
      } else if (type === 'text') {
        next.width = Math.max(1, Math.min(maxAvailW, Math.floor(Number(it.width) || maxAvailW)));
        next.color = cleanColor(it.color, PALETTE.foreground);
        if (it.bg !== undefined) next.bg = cleanColor(it.bg, undefined);
      } else if (type === 'rich') {
        next.width = Math.max(1, Math.min(maxAvailW, Math.floor(Number(it.width) || maxAvailW)));
        next.runs = Array.isArray(it.runs)
          ? it.runs.map((r) => ({
              text: String(r?.text ?? ''),
              color: cleanColor(r?.color, PALETTE.foreground),
              bg: r?.bg !== undefined ? cleanColor(r.bg, undefined) : undefined,
            }))
          : [];
      } else if (type === 'box') {
        next.width = Math.max(2, Math.min(maxAvailW, Math.floor(Number(it.width) || maxAvailW)));
        next.height = Math.max(2, Math.min(maxAvailH, Math.floor(Number(it.height) || 2)));
        next.color = cleanColor(it.color, PALETTE.line);
        if (it.fill !== undefined && it.bg !== undefined) next.bg = cleanColor(it.bg, undefined);
      } else if (type === 'input' || type === 'textarea') {
        next.width = Math.max(4, Math.min(maxAvailW, Math.floor(Number(it.width) || Math.min(20, maxAvailW))));
        if (type === 'textarea') {
          next.height = Math.max(1, Math.min(maxAvailH, Math.floor(Number(it.height) || 3)));
        }
        if (typeof it.onInput === 'function') next.onInput = wrapCallback(it.onInput);
        if (typeof it.onSubmit === 'function') next.onSubmit = wrapCallback(it.onSubmit);
      } else if (type === 'scroll') {
        const sw = Math.max(4, Math.min(maxAvailW, Math.floor(Number(it.width) || maxAvailW)));
        const sh = Math.max(2, Math.min(maxAvailH, Math.floor(Number(it.height) || maxAvailH)));
        next.width = sw;
        next.height = sh;
        const children = mapList(it.items || [], 0, 0, Math.max(1, sw - 1), 9999, depth + 1);
        next.items = children;
        next.contentRows = Math.max(sh, Math.floor(Number(it.contentRows) || sh));
      } else if (type === 'pluginCanvas') {
        next.width = Math.max(2, Math.min(maxAvailW, Math.floor(Number(it.width) || maxAvailW)));
        next.height = Math.max(2, Math.min(maxAvailH, Math.floor(Number(it.height) || maxAvailH)));
        next.bg = cleanColor(it.bg, PALETTE.background);
        if (typeof it.onPaint === 'function') next.onPaint = wrapCallback(it.onPaint);
        if (typeof it.onPointer === 'function') next.onPointer = wrapCallback(it.onPointer);
        if (typeof it.onKeyDown === 'function') next.onKeyDown = wrapCallback(it.onKeyDown);
      } else if (type === 'pluginFrame') {
        next.width = Math.max(4, Math.min(maxAvailW, Math.floor(Number(it.width) || maxAvailW)));
        next.height = Math.max(2, Math.min(maxAvailH, Math.floor(Number(it.height) || maxAvailH)));
        next.bg = cleanColor(it.bg, PALETTE.background);
        next.srcdoc = buildSandboxedPluginSrcdoc(it.html || '', PALETTE, fontFamily);
        if (typeof it.onMessage === 'function') next.onMessage = wrapCallback(it.onMessage);
      }

      out.push(next);
    }
    return out;
  }

  return mapList(rawItems, offsetX, offsetY, maxW, maxH, 0);
}

export const PLUGIN_RULES_SECTIONS = Object.freeze([
  Object.freeze({
    title: '1. дизайн и эстетика Amadeus',
    bullets: Object.freeze([
      'регистр: все тексты UI, заголовки, описания и теги пишутся строго в нижнем регистре или КАПСОМ. единственные исключения — слова Amadeus и Kurisu без символа @',
      'кнопки: любая кнопка обязана быть в скобках — в коде пишется [текст], на экране рисуется как кнопка в круглых скобках. в обычных текстовых подписях скобки запрещены',
      '2 роли кнопок: спокойная по умолчанию (PALETTE.muted / PALETTE.dim) и главная акцентная (intent: "positive" / PALETTE.positive). intent: "danger" — только для удаления и закрытия',
      '10 тем оформления: никаких hex-цветов вроде #ff00aa в сетке — бери цвета только из sdk.palette (foreground, positive, muted, dim, line, green, amber, negative, codeBg)',
      'адаптивность: окна делятся до 4 панелей и открываются с телефона — верстай от ctx.width и ctx.height через sdk.ui.fitText и sdk.ui.wrapWords',
    ]),
  }),
  Object.freeze({
    title: '2. архитектура клиентского модуля',
    bullets: Object.freeze([
      'один автономный ES-модуль до 256 КБ: экспортирует export const manifest = { ... } и export default function (sdk) { ... }',
      '3 режима рендера в панели: нативная сетка framemono, прямой DPI-холст pluginCanvas и изолированный html-виджет pluginFrame — их можно комбинировать в одном окне',
      'локальность устройства: установленные плагины и их sdk.storage хранятся локально на конкретном устройстве — на десктопе и телефоне у каждого свой независимый набор',
      'чистые границы: используй sdk.storage, sdk.setInterval и sdk.chat. внешние CDN-скрипты, document.cookie, /internal/* и внутренние токены/API движков agy и codex запрещены',
    ]),
  }),
  Object.freeze({
    title: '3. правила публикации на площадку друзей',
    bullets: Object.freeze([
      'общая витрина: опубликовать модуль может любой авторизованный друг — после авто-проверки правил он сразу появляется в общем каталоге с твоим ником',
      'идентификатор и semver: manifest.id пишется в kebab-case (например: wave-lab), manifest.version — строгий X.Y.Z. каждое обновление обязано повышать версию',
      'права автора: обновлять и удалять свой плагин может его автор, а администратор площадки — любой модуль. исходный код всех модулей открыт друзьям по кнопке [исходник]',
      'сначала локальный тест: перед публикацией нажми [тест локально] в мастерской, проверь модуль в узком окне и в светлой/тёмной теме, затем жми [опубликовать]',
    ]),
  }),
]);

export const PLUGIN_STARTER_TEMPLATES = Object.freeze({
  framemono: `export const manifest = {
  id: 'my-grid-tool',
  name: 'моя утилита',
  version: '1.0.0',
  description: 'шаблон нативного плагина на сетке framemono с локальным счётчиком',
  tags: ['утилиты', 'шаблон'],
  renderMode: 'framemono',
  surfaces: {
    pane: true,
    sidebar: false,
    chatAction: { label: '[в мою утилиту]' },
  },
};

export default function createPlugin(sdk) {
  let count = Number(sdk.storage.get('count', 0)) || 0;
  let note = String(sdk.storage.get('note', '')) || '';

  function save() {
    sdk.storage.set('count', count);
    sdk.storage.set('note', note);
    sdk.redraw();
  }

  return {
    onChatAction({ session, messages }) {
      const last = messages[messages.length - 1];
      note = last ? last.text.slice(0, 120) : (session?.title || '');
      save();
      sdk.openPane();
      sdk.notify('текст из диалога захвачен');
    },

    renderPane(ctx) {
      const { width, PALETTE } = ctx;
      const { fitText, wrapWords, textWidth } = sdk.ui;
      const innerW = Math.max(12, width - 2);
      const items = [
        {
          id: 'hdr',
          type: 'text',
          x: 1,
          y: 0,
          width: innerW,
          text: fitText(\`счётчик кликов: \${count}\`, innerW, true),
          color: PALETTE.positive,
        },
        {
          id: 'inc',
          type: 'button',
          x: 1,
          y: 2,
          text: '[+ добавить]',
          intent: 'positive',
          onActivate: () => { count++; save(); sdk.beep({ freq: 740 }); },
        },
        {
          id: 'rst',
          type: 'button',
          x: 1 + textWidth('[+ добавить]') + 2,
          y: 2,
          text: '[сбросить]',
          onActivate: () => { count = 0; save(); },
        },
        {
          id: 'inp',
          type: 'input',
          x: 1,
          y: 4,
          width: Math.min(44, innerW),
          value: note,
          placeholder: 'быстрая заметка…',
          onInput: (v) => { note = v; sdk.storage.set('note', v); },
        },
      ];

      let y = 6;
      for (const line of wrapWords(note || 'заметка пока пуста', innerW).slice(0, 6)) {
        items.push({ id: \`ln-\${y}\`, type: 'text', x: 1, y: y++, width: innerW, text: line, color: PALETTE.muted });
      }
      return {
        headerActions: [
          {
            id: 'to-self',
            text: '[в самочат]',
            onActivate: () => sdk.chat.sendToSelfChat(\`моя утилита · \${count}: \${note || 'без текста'}\`),
          },
        ],
        items,
      };
    },
  };
}
`,

  canvas: `export const manifest = {
  id: 'my-canvas-toy',
  name: 'орбита частиц',
  version: '1.0.0',
  description: 'гибридный шаблон: кнопки framemono сверху и живой холст canvas внутри панели',
  tags: ['визуал', 'холст'],
  renderMode: 'hybrid',
  surfaces: { pane: true },
};

export default function createPlugin(sdk) {
  let running = true;
  let speed = 1;
  let phase = 0;
  let pointer = { x: 0.5, y: 0.5 };

  sdk.setInterval(() => {
    if (!running) return;
    phase += 0.045 * speed;
    sdk.redraw();
  }, 40);

  return {
    renderPane(ctx) {
      const { width, height, PALETTE } = ctx;
      const { textWidth } = sdk.ui;
      const toggleTxt = running ? '[пауза]' : '[пуск]';
      const spdTxt = \`[скорость:\${speed}x]\`;
      return {
        items: [
          {
            id: 'toggle',
            type: 'button',
            x: 1,
            y: 0,
            text: toggleTxt,
            intent: 'positive',
            onActivate: () => { running = !running; sdk.redraw(); },
          },
          {
            id: 'speed',
            type: 'button',
            x: 1 + textWidth(toggleTxt) + 2,
            y: 0,
            text: spdTxt,
            onActivate: () => { speed = speed >= 3 ? 1 : speed + 1; sdk.redraw(); },
          },
          {
            id: 'stage',
            type: 'pluginCanvas',
            x: 0,
            y: 2,
            width,
            height: Math.max(4, height - 2),
            onPointer: (ev) => {
              if (ev.normX !== undefined) {
                pointer = { x: ev.normX, y: ev.normY };
                sdk.redraw();
              }
            },
            onPaint: (canvas, info) => {
              const g = canvas.getContext('2d');
              if (!g) return;
              g.save();
              g.scale(info.dpr, info.dpr);
              g.fillStyle = PALETTE.background;
              g.fillRect(0, 0, info.widthPx, info.heightPx);
              const cx = info.widthPx * pointer.x;
              const cy = info.heightPx * pointer.y;
              const rBase = Math.min(info.widthPx, info.heightPx) * 0.28;
              g.strokeStyle = PALETTE.line;
              g.beginPath();
              g.arc(cx, cy, rBase, 0, Math.PI * 2);
              g.stroke();
              for (let i = 0; i < 12; i++) {
                const a = phase + (i * Math.PI * 2) / 12;
                const px = cx + Math.cos(a) * rBase;
                const py = cy + Math.sin(a * 1.5) * (rBase * 0.72);
                g.fillStyle = i % 3 === 0 ? PALETTE.positive : PALETTE.muted;
                g.beginPath();
                g.arc(px, py, i % 3 === 0 ? 4 : 2.5, 0, Math.PI * 2);
                g.fill();
              }
              g.restore();
            },
          },
        ],
      };
    },
  };
}
`,

  iframe: `export const manifest = {
  id: 'my-html-widget',
  name: 'песочница виджета',
  version: '1.0.0',
  description: 'изолированный html-виджет внутри рамки панели с авто-темой Amadeus',
  tags: ['виджет', 'шаблон'],
  renderMode: 'iframe',
  surfaces: { pane: true },
};

const WIDGET_HTML = \`
<style>
  .wrap { padding: 14px; display: flex; flex-direction: column; gap: 10px; }
  .card { border: 1px solid var(--amadeus-line); padding: 12px; background: var(--amadeus-code-bg); }
  .title { color: var(--amadeus-positive); font-size: 14px; }
  .hint { color: var(--amadeus-muted); font-size: 12px; }
  button {
    font: inherit; cursor: pointer; border: 0; background: transparent;
    color: var(--amadeus-positive); padding: 0;
  }
</style>
<div class="wrap">
  <div class="card">
    <div class="title">виджет внутри Amadeus</div>
    <div class="hint" id="out">нажми кнопку чтобы отправить сигнал хосту</div>
  </div>
  <div><button id="ping">(отправить сигнал в статусбар)</button></div>
</div>
<script>
  let n = 0;
  document.getElementById('ping').onclick = () => {
    n++;
    document.getElementById('out').textContent = 'отправлено сигналов: ' + n;
    window.amadeusFrame.send({ count: n });
  };
<\\/script>
\`;

export default function createPlugin(sdk) {
  return {
    renderPane(ctx) {
      return {
        items: [
          {
            id: 'frame',
            type: 'pluginFrame',
            x: 0,
            y: 0,
            width: ctx.width,
            height: ctx.height,
            html: WIDGET_HTML,
            onMessage: (msg) => {
              sdk.notify(\`сигнал от виджета: \${msg?.count || 1}\`);
            },
          },
        ],
      };
    },
  };
}
`,
});

export function buildVibeCoderPrompt() {
  return `ты пишешь клиентский плагин для Amadeus — терминально-сеточного интерфейса на движке framemono.
верни ОДИН самодостаточный ES-модуль (.js) до 256 КБ без сборщиков и без внешних CDN.

ЖЕЛЕЗНЫЕ ПРАВИЛА ДИЗАЙНА И ВАЛИДАТОРА (нарушение не пройдёт авто-публикацию):
1. РЕГИСТР: все тексты интерфейса, manifest.name, manifest.description, manifest.tags и подписи кнопок пишутся СТРОГО в нижнем регистре или КАПСОМ. единственные разрешённые слова с заглавной буквы: Amadeus и Kurisu (строго без @).
2. КНОПКИ: любая кнопка в сетке пишется в квадратных скобках: text: '[действие]' (движок сам рисует круглые скобки). в обычных текстах (manifest.name, manifest.description, type: 'text') скобки () и [] запрещены!
3. ЦВЕТА И 10 ТЕМ: никаких hex-цветов ('#ff00aa') в элементах сетки! бери цвета только из sdk.palette (PALETTE.foreground, PALETTE.positive, PALETTE.muted, PALETTE.dim, PALETTE.line, PALETTE.green, PALETTE.amber, PALETTE.negative, PALETTE.codeBg, PALETTE.background). у кнопок только 2 роли: дефолтная спокойная и акцентная (intent: 'positive'); intent: 'danger' — только для удаления/закрытия.
4. БЕЗОПАСНОСТЬ: запрещены eval, new Function, document.cookie, /internal/*, внешние <script src="http..."> и любые внутренние токены/API движков agy и codex.

КОНТРАКТ МОДУЛЯ:
export const manifest = {
  id: 'my-plugin-id', // kebab-case латиницей, 3..32 символа
  name: 'название плагина', // нижний регистр или КАПС, без скобок
  version: '1.0.0', // semver X.Y.Z
  description: 'короткое описание в нижнем регистре без скобок',
  tags: ['утилиты'], // до 4 тегов в нижнем регистре
  renderMode: 'framemono', // 'framemono' | 'canvas' | 'iframe' | 'hybrid'
  surfaces: {
    pane: true, // окно в тайлинге панелей
    sidebar: false, // опциональная быстрая кнопка в сайдбаре
    modal: false, // модалка через sdk.openModal()
    chatAction: null, // или { label: '[действие с чатом]' }
  },
};

export default function createPlugin(sdk) {
  // sdk.palette — живая палитра активной темы
  // sdk.ui — { textWidth(s), fitText(s, maxW, ellipsis), wrapWords(s, maxW) }
  // sdk.storage — локальное хранилище устройства: get(key, fallback), set(key, val), remove(key), clear()
  // sdk.redraw() — запросить перерисовку
  // sdk.notify(text) — показать сообщение в статусбаре Amadeus
  // sdk.beep({ freq, durationMs, type }) — короткий звуковой сигнал с учётом настроек звука
  // sdk.setInterval(fn, ms) / sdk.setTimeout(fn, ms) — авто-очищаемые таймеры
  // sdk.openPane({ newPane }) / sdk.openModal(data) / sdk.closeModal()
  // sdk.chat — { getActiveSession(), getMessages(), insertIntoComposer(text), sendToSelfChat(text), copyText(text) }

  return {
    mount() {},
    unmount() {},
    onChatAction({ session, messages }) {},
    renderPane(ctx) {
      // ctx: { width, height, paneId, active, PALETTE, theme }
      // внешнюю рамку и шапку окна рисовать НЕ надо — Amadeus рисует их сам!
      // координаты items локальные: x от 0 до ctx.width - 1, y от 0 до ctx.height - 1.
      // доступные type:
      // - 'text': { id, type: 'text', x, y, width, text, color: PALETTE.foreground }
      // - 'rich': { id, type: 'rich', x, y, width, runs: [{ text, color }] }
      // - 'button': { id, type: 'button', x, y, text: '[нажми]', intent?: 'positive', onActivate: () => {} }
      // - 'menu': { id, type: 'menu', x, y, text: '[выбор ▾]', options: [{ text: 'пункт', onActivate: () => {} }] }
      // - 'input': { id, type: 'input', x, y, width, value, placeholder, onInput: (v) => {}, onSubmit: (v) => {} }
      // - 'textarea': { id, type: 'textarea', x, y, width, height, value, placeholder, onInput: (v) => {} }
      // - 'box': { id, type: 'box', x, y, width, height, color: PALETTE.line }
      // - 'scroll': { id, type: 'scroll', x, y, width, height, contentRows, items: [...] }
      // - 'pluginCanvas': { id, type: 'pluginCanvas', x, y, width, height, onPaint: (canvas, info) => {}, onPointer: (ev) => {} }
      // - 'pluginFrame': { id, type: 'pluginFrame', x, y, width, height, html: '<div>...</div>', onMessage: (msg) => {} }
      //   (внутри pluginFrame доступны CSS-переменные --amadeus-bg, --amadeus-fg, --amadeus-line, --amadeus-positive, --amadeus-muted, --amadeus-code-bg и мост window.amadeusFrame.send(data))
      return {
        headerActions: [], // опциональные кнопки в правой части шапки окна: [{ id, text: '[действие]', onActivate }]
        items: [],
      };
    },
    renderModal(ctx) {
      // ctx: { width, height, data, PALETTE, close }
      return { title: manifest.name, items: [] };
    },
  };
}

задача для плагина: `;
}
