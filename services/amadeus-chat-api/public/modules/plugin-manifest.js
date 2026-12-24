// Shared plugin manifest parser, validator, permission catalog and requirement checker.
// Imported by both the Node.js server and the browser/desktop client.

export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;
export const PLUGIN_PLATFORMS = Object.freeze(['windows', 'macos', 'ios', 'android', 'web']);
export const PLUGIN_NATIVE_TARGETS = Object.freeze(['windows-amd64', 'darwin-amd64', 'darwin-arm64']);
export const PLUGIN_MIN_VERSION_TARGETS = Object.freeze(['desktop', 'windows', 'macos', 'ios', 'android']);
export const MAX_PLUGIN_ICON_CHARS = 96 * 1024;

const SEMVER_RE = /^\d+\.\d+\.\d+$/;
const ICON_DATA_URL_RE = /^data:image\/(png|jpeg|webp);base64,[A-Za-z0-9+/]+={0,2}$/;

export const PLUGIN_PERMISSION_ORDER = Object.freeze([
  'native',
  'ui',
  'files.write',
  'dialogs.send',
  'files.read',
  'dialogs.read',
  'dialogs.create',
  'limits',
  'llm',
  'mcp',
  'webview',
  'webview.devtools',
  'db.local',
  'db.cloud',
  'db.shared',
  'media.local',
  'media.cloud',
  'media.shared',
]);

export const PLUGIN_PERMISSIONS = Object.freeze({
  native: Object.freeze({
    id: 'native',
    level: 'danger',
    label: 'запуск нативной программы с правами пользователя ОС',
  }),
  ui: Object.freeze({
    id: 'ui',
    level: 'danger',
    label: 'полный доступ к интерфейсу и странице Amadeus',
  }),
  'files.write': Object.freeze({
    id: 'files.write',
    level: 'warn',
    label: 'создавать папки и загружать файлы в личное хранилище',
  }),
  'dialogs.send': Object.freeze({
    id: 'dialogs.send',
    level: 'warn',
    label: 'отправлять сообщения в диалоги и запускать агента',
  }),
  'files.read': Object.freeze({
    id: 'files.read',
    level: 'normal',
    label: 'читать файлы и папки личного хранилища',
  }),
  'dialogs.read': Object.freeze({
    id: 'dialogs.read',
    level: 'normal',
    label: 'читать список и историю диалогов без привязки к Telegram',
  }),
  'dialogs.create': Object.freeze({
    id: 'dialogs.create',
    level: 'normal',
    label: 'создавать диалоги без привязки к Telegram',
  }),
  limits: Object.freeze({
    id: 'limits',
    level: 'normal',
    label: 'получать лимиты аккаунта',
  }),
  llm: Object.freeze({
    id: 'llm',
    level: 'normal',
    label: 'отправлять запросы к LLM через Groq',
  }),
  mcp: Object.freeze({
    id: 'mcp',
    level: 'normal',
    label: 'регистрировать инструменты мсп для агентов',
  }),
  webview: Object.freeze({
    id: 'webview',
    level: 'normal',
    label: 'открывать встроенные и отдельные окна WebView',
  }),
  'webview.devtools': Object.freeze({
    id: 'webview.devtools',
    level: 'warn',
    label: 'инспектировать страницы WebView (скриншоты, сеть, консоль, DOM, JS)',
  }),
  'db.local': Object.freeze({
    id: 'db.local',
    level: 'normal',
    label: 'хранить данные в локальной базе SQLite на устройстве',
  }),
  'db.cloud': Object.freeze({
    id: 'db.cloud',
    level: 'normal',
    label: 'хранить данные в личной облачной базе SQLite',
  }),
  'db.shared': Object.freeze({
    id: 'db.shared',
    level: 'normal',
    label: 'читать и писать в общую базу SQLite плагина',
  }),
  'media.local': Object.freeze({
    id: 'media.local',
    level: 'normal',
    label: 'хранить медиафайлы плагина локально на устройстве',
  }),
  'media.cloud': Object.freeze({
    id: 'media.cloud',
    level: 'normal',
    label: 'хранить личные медиафайлы плагина в облаке',
  }),
  'media.shared': Object.freeze({
    id: 'media.shared',
    level: 'normal',
    label: 'читать и писать в общие медиафайлы плагина',
  }),
});

const VALID_PERMISSIONS = new Set(PLUGIN_PERMISSION_ORDER);
const VALID_PLATFORMS = new Set(PLUGIN_PLATFORMS);
const VALID_MIN_VERSION_TARGETS = new Set(PLUGIN_MIN_VERSION_TARGETS);
const VALID_NATIVE_TARGETS = new Set(PLUGIN_NATIVE_TARGETS);

export function validatePluginIcon(raw) {
  if (raw === undefined || raw === null || raw === '') {
    return { ok: true, icon: '' };
  }
  if (typeof raw !== 'string') {
    return { ok: false, error: 'иконка плагина должна быть строкой data:image/(png|jpeg|webp);base64,...' };
  }
  const trimmed = raw.trim();
  if (!trimmed) return { ok: true, icon: '' };
  if (trimmed.length > MAX_PLUGIN_ICON_CHARS) {
    return { ok: false, error: 'иконка плагина превышает 96 КБ' };
  }
  if (!ICON_DATA_URL_RE.test(trimmed)) {
    return { ok: false, error: 'иконка плагина должна быть в формате data:image/(png|jpeg|webp);base64,...' };
  }
  return { ok: true, icon: trimmed };
}

function normalizePlatformToken(token) {
  const clean = String(token || '').trim().toLowerCase();
  if (clean === 'darwin' || clean === 'mac') return 'macos';
  if (clean === 'win' || clean === 'win32') return 'windows';
  return clean;
}

function splitTokens(raw) {
  return String(raw || '')
    .split(/[\s,]+/)
    .map(s => s.trim())
    .filter(Boolean);
}

function sortPermissions(set) {
  return PLUGIN_PERMISSION_ORDER.filter(p => set.has(p));
}

function inferLegacyPermissions(code, isolated, id) {
  const perms = new Set();
  if (!isolated) perms.add('ui');
  if (id === 'localhost' || /\bnative\s*\.\s*connect\b/.test(code)) perms.add('native');
  if (/\bmcp\s*\.\s*register\b/.test(code)) perms.add('mcp');
  if (/\bwebview\s*\.\s*create\b/.test(code)) perms.add('webview');
  if (/\b(?:cdp|onCdp)\s*\(/.test(code)) perms.add('webview.devtools');
  if (/\bfiles\s*\.\s*(?:list|read)\b/.test(code)) perms.add('files.read');
  if (/\bfiles\s*\.\s*(?:mkdir|upload)\b/.test(code)) perms.add('files.write');
  if (/\bdialogs\s*\.\s*(?:list|history)\b/.test(code)) perms.add('dialogs.read');
  if (/\bdialogs\s*\.\s*create\b/.test(code)) perms.add('dialogs.create');
  if (/\bdialogs\s*\.\s*send\b/.test(code)) perms.add('dialogs.send');
  if (/\blimits\s*\.\s*get\b/.test(code)) perms.add('limits');
  if (/\bllm\s*\.\s*(?:models|chat|stream)\b/.test(code)) perms.add('llm');
  if (/\bdb\s*\.\s*local\b/.test(code)) perms.add('db.local');
  if (/\bdb\s*\.\s*cloud\b/.test(code)) perms.add('db.cloud');
  if (/\bdb\s*\.\s*shared\b/.test(code)) perms.add('db.shared');
  if (/\bmedia\s*\.\s*local\b/.test(code)) perms.add('media.local');
  if (/\bmedia\s*\.\s*cloud\b/.test(code)) perms.add('media.cloud');
  if (/\bmedia\s*\.\s*shared\b/.test(code)) perms.add('media.shared');
  return perms;
}

export function sanitizeNativeBinaries(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const out = {};
  for (const [target, info] of Object.entries(raw)) {
    if (!VALID_NATIVE_TARGETS.has(target) || !info || typeof info !== 'object') continue;
    const sha256 = String(info.sha256 || '').trim().toLowerCase();
    if (!/^[a-f0-9]{64}$/.test(sha256)) continue;
    out[target] = {
      sha256,
      size: Math.max(0, Number(info.size || 0)),
      updatedAt: Number(info.updatedAt || 0),
    };
  }
  return out;
}

export function parsePluginManifest(code = '', { id = '', icon = undefined, nativeBinaries = null } = {}) {
  const cleanId = String(id || '').trim().toLowerCase();
  const text = String(code || '').replace(/\r\n?/g, '\n');
  const lines = text.split('\n');

  let isolated = false;
  let requiresNative = cleanId === 'localhost';
  let hasExplicitPermissions = false;
  let headerIcon = '';
  const permissions = new Set();
  const platforms = new Set();
  const requires = new Set();
  const conflicts = new Set();
  const minVersions = {};
  const errors = [];

  for (let i = 0; i < Math.min(lines.length, 48); i++) {
    const trimmed = lines[i].trim();
    if (!trimmed) continue;
    if (!trimmed.startsWith('//')) break;
    const match = /^\/\/\s*@amadeus(?:\s+([a-z-]+)(?:\s+(.*))?)?\s*$/i.exec(trimmed);
    if (!match) continue;
    const key = String(match[1] || '').toLowerCase();
    const rest = String(match[2] || '').trim();

    if (key === 'isolated') {
      if (i === 0 || lines.slice(0, i).every(l => !l.trim() || /^\s*\/\/\s*@amadeus\b/.test(l))) {
        isolated = true;
      } else {
        isolated = true;
      }
      if (rest) errors.push('директива @amadeus isolated не принимает аргументов');
    } else if (key === 'native') {
      requiresNative = true;
      permissions.add('native');
      if (rest) errors.push('директива @amadeus native не принимает аргументов');
    } else if (key === 'permissions') {
      hasExplicitPermissions = true;
      const tokens = splitTokens(rest);
      if (!tokens.length) {
        errors.push('укажи разрешения после @amadeus permissions или напиши none');
      } else {
        for (const tok of tokens) {
          const perm = tok.toLowerCase();
          if (perm === 'none') continue;
          if (!VALID_PERMISSIONS.has(perm)) {
            errors.push(`неизвестное разрешение «${tok}»`);
          } else {
            permissions.add(perm);
            if (perm === 'native') requiresNative = true;
          }
        }
      }
    } else if (key === 'platforms') {
      const tokens = splitTokens(rest);
      if (!tokens.length) {
        errors.push('укажи платформы после @amadeus platforms');
      } else {
        for (const tok of tokens) {
          const plat = normalizePlatformToken(tok);
          if (!VALID_PLATFORMS.has(plat)) {
            errors.push(`неизвестная платформа «${tok}» (допустимы: ${PLUGIN_PLATFORMS.join(', ')})`);
          } else {
            platforms.add(plat);
          }
        }
      }
    } else if (key === 'requires') {
      const tokens = splitTokens(rest);
      if (!tokens.length) {
        errors.push('укажи id плагинов после @amadeus requires');
      } else {
        for (const tok of tokens) {
          const dep = tok.toLowerCase();
          if (!PLUGIN_ID_RE.test(dep)) {
            errors.push(`неверный id зависимости «${tok}»`);
          } else if (cleanId && dep === cleanId) {
            errors.push('плагин не может зависеть сам от себя');
          } else {
            requires.add(dep);
          }
        }
      }
    } else if (key === 'conflicts') {
      const tokens = splitTokens(rest);
      if (!tokens.length) {
        errors.push('укажи id плагинов после @amadeus conflicts');
      } else {
        for (const tok of tokens) {
          const cid = tok.toLowerCase();
          if (!PLUGIN_ID_RE.test(cid)) {
            errors.push(`неверный id несовместимого плагина «${tok}»`);
          } else if (cleanId && cid === cleanId) {
            errors.push('плагин не может конфликтовать сам с собой');
          } else {
            conflicts.add(cid);
          }
        }
      }
    } else if (key === 'min-version') {
      const tokens = splitTokens(rest);
      if (tokens.length !== 2) {
        errors.push('формат директивы: @amadeus min-version <desktop|windows|macos|ios|android> <x.y.z>');
      } else {
        const target = normalizePlatformToken(tokens[0]);
        const ver = tokens[1];
        if (!VALID_MIN_VERSION_TARGETS.has(target)) {
          errors.push(`неизвестная цель версии «${tokens[0]}»`);
        } else if (!SEMVER_RE.test(ver)) {
          errors.push(`неверный формат версии «${ver}» (ожидается x.y.z)`);
        } else {
          minVersions[target] = ver;
        }
      }
    } else if (key === 'icon') {
      const check = validatePluginIcon(rest);
      if (!check.ok) {
        errors.push(check.error);
      } else {
        headerIcon = check.icon;
      }
    } else {
      errors.push(`неизвестная директива @amadeus ${key || ''}`.trim());
    }
  }

  for (const dep of requires) {
    if (conflicts.has(dep)) {
      errors.push(`плагин «${dep}» указан одновременно в requires и conflicts`);
    }
  }

  const legacy = !hasExplicitPermissions;
  if (legacy) {
    for (const inferred of inferLegacyPermissions(text, isolated, cleanId)) {
      permissions.add(inferred);
    }
  }
  if (!isolated) permissions.add('ui');
  if (requiresNative) permissions.add('native');

  let finalIcon = headerIcon;
  if (icon !== undefined) {
    const check = validatePluginIcon(icon);
    if (!check.ok) errors.push(check.error);
    else finalIcon = check.icon;
  }

  return {
    version: 2,
    isolated,
    requiresNative,
    legacy,
    permissions: sortPermissions(permissions),
    platforms: PLUGIN_PLATFORMS.filter(p => platforms.has(p)),
    requires: [...requires].sort(),
    conflicts: [...conflicts].sort(),
    minVersions,
    icon: finalIcon,
    nativeBinaries: sanitizeNativeBinaries(nativeBinaries),
    errors,
  };
}

export function validatePluginManifest(code, opts = {}) {
  const manifest = parsePluginManifest(code, opts);
  if (manifest.errors.length) {
    return { ok: false, error: manifest.errors[0], errors: manifest.errors, manifest };
  }
  return { ok: true, manifest };
}

export function serializeManifestMeta(manifest) {
  if (!manifest || typeof manifest !== 'object') return null;
  const nativeBinaries = sanitizeNativeBinaries(manifest.nativeBinaries);
  return {
    version: 2,
    isolated: Boolean(manifest.isolated),
    requiresNative: Boolean(manifest.requiresNative),
    legacy: Boolean(manifest.legacy),
    permissions: Array.isArray(manifest.permissions)
      ? PLUGIN_PERMISSION_ORDER.filter(p => manifest.permissions.includes(p))
      : [],
    platforms: Array.isArray(manifest.platforms)
      ? PLUGIN_PLATFORMS.filter(p => manifest.platforms.includes(p))
      : [],
    requires: Array.isArray(manifest.requires)
      ? manifest.requires.filter(id => PLUGIN_ID_RE.test(id))
      : [],
    conflicts: Array.isArray(manifest.conflicts)
      ? manifest.conflicts.filter(id => PLUGIN_ID_RE.test(id))
      : [],
    minVersions: manifest.minVersions && typeof manifest.minVersions === 'object'
      ? Object.fromEntries(
          Object.entries(manifest.minVersions).filter(
            ([k, v]) => VALID_MIN_VERSION_TARGETS.has(k) && SEMVER_RE.test(String(v || ''))
          )
        )
      : {},
    ...(manifest.icon ? { icon: manifest.icon } : {}),
    ...(Object.keys(nativeBinaries).length ? { nativeBinaries } : {}),
  };
}

export function compareSemver(a, b) {
  const pa = String(a || '').trim().replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  const pb = String(b || '').trim().replace(/^v/i, '').split('.').map(n => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    const diff = (pa[i] || 0) - (pb[i] || 0);
    if (diff !== 0) return diff > 0 ? 1 : -1;
  }
  return 0;
}

export function detectClientEnv({
  platform = '',
  desktopVersion = '',
  win = globalThis.window,
  nav = globalThis.navigator,
  installedIds = new Set(),
  enabledIds = new Set(),
} = {}) {
  const ua = String(nav?.userAgent || '');
  const goApp = win?.go?.main?.App;
  const hasDesktopBridge = Boolean(goApp);
  const rawPlat = normalizePlatformToken(platform);

  let resolvedPlatform = 'web';
  let clientVersion = '';

  if (hasDesktopBridge) {
    resolvedPlatform = rawPlat === 'macos' ? 'macos' : 'windows';
    clientVersion = String(desktopVersion || '').trim();
  } else if (win?.AmadeusAndroid || /AmadeusAndroid\//i.test(ua)) {
    resolvedPlatform = 'android';
    const m = /AmadeusAndroid\/(\d+\.\d+\.\d+)/i.exec(ua);
    clientVersion = m ? m[1] : '';
  } else if (win?.webkit?.messageHandlers?.amadeusViews || /AmadeusIOS\//i.test(ua)) {
    resolvedPlatform = 'ios';
    const m = /AmadeusIOS\/(\d+\.\d+\.\d+)/i.exec(ua);
    clientVersion = m ? m[1] : '';
  } else if (rawPlat && VALID_PLATFORMS.has(rawPlat)) {
    resolvedPlatform = rawPlat;
    clientVersion = String(desktopVersion || '').trim();
  }

  return {
    platform: resolvedPlatform,
    clientVersion,
    hasDesktopBridge,
    hasManagedNative: Boolean(goApp?.PluginInstallManaged || goApp?.PluginStartManaged),
    installedIds: installedIds instanceof Set ? installedIds : new Set(installedIds || []),
    enabledIds: enabledIds instanceof Set ? enabledIds : new Set(enabledIds || []),
  };
}

export function formatPlatformName(plat) {
  const map = {
    windows: 'windows',
    macos: 'macos',
    ios: 'ios',
    android: 'android',
    web: 'браузер',
    desktop: 'компьютер',
  };
  return map[plat] || plat;
}

export function matchNativeBinaryForPlatform(nativeBinaries, platform, arch = '') {
  const bins = sanitizeNativeBinaries(nativeBinaries);
  if (platform === 'windows') {
    return bins['windows-amd64'] ? { target: 'windows-amd64', ...bins['windows-amd64'] } : null;
  }
  if (platform === 'macos') {
    if (arch === 'amd64' && bins['darwin-amd64']) return { target: 'darwin-amd64', ...bins['darwin-amd64'] };
    if (arch === 'arm64' && bins['darwin-arm64']) return { target: 'darwin-arm64', ...bins['darwin-arm64'] };
    if (bins['darwin-arm64']) return { target: 'darwin-arm64', ...bins['darwin-arm64'] };
    if (bins['darwin-amd64']) return { target: 'darwin-amd64', ...bins['darwin-amd64'] };
  }
  return null;
}

export function checkPluginRequirements(manifest, env) {
  const m = manifest || {};
  const checks = [];
  const reasons = [];

  const platforms = Array.isArray(m.platforms) ? m.platforms : [];
  if (platforms.length) {
    const ok = platforms.includes(env.platform);
    const label = ok
      ? `платформа: ${formatPlatformName(env.platform)}`
      : `требуется платформа: ${platforms.map(formatPlatformName).join(', ')} (сейчас ${formatPlatformName(env.platform)})`;
    checks.push({ kind: 'platform', ok, label });
    if (!ok) reasons.push(label);
  }

  if (m.requiresNative) {
    const isDesktop = env.platform === 'windows' || env.platform === 'macos';
    if (!isDesktop || !env.hasDesktopBridge) {
      const label = 'требуется Amadeus для компьютера';
      checks.push({ kind: 'native-platform', ok: false, label });
      reasons.push(label);
    } else if (!env.hasManagedNative) {
      const label = 'обнови Amadeus для компьютера до 2.6.0 или новее';
      checks.push({ kind: 'native-bridge', ok: false, label });
      reasons.push(label);
    } else {
      checks.push({ kind: 'native-platform', ok: true, label: `нативная среда: ${formatPlatformName(env.platform)}` });
    }
  }

  const minVersions = m.minVersions && typeof m.minVersions === 'object' ? m.minVersions : {};
  for (const [target, requiredVer] of Object.entries(minVersions)) {
    const applies =
      target === env.platform ||
      (target === 'desktop' && (env.platform === 'windows' || env.platform === 'macos'));
    if (!applies) continue;
    const ok = Boolean(env.clientVersion && compareSemver(env.clientVersion, requiredVer) >= 0);
    const label = ok
      ? `версия Amadeus: ${env.clientVersion} (>= ${requiredVer})`
      : env.clientVersion
        ? `нужен Amadeus ${requiredVer} или новее (сейчас ${env.clientVersion})`
        : `нужен Amadeus ${requiredVer} или новее`;
    checks.push({ kind: 'min-version', ok, label });
    if (!ok) reasons.push(label);
  }

  for (const depId of Array.isArray(m.requires) ? m.requires : []) {
    const enabled = env.enabledIds?.has(depId);
    const installed = env.installedIds?.has(depId);
    const ok = Boolean(enabled);
    const label = ok
      ? `зависимость: ${depId} (включён)`
      : installed
        ? `требуется включить плагин ${depId}`
        : `требуется установить плагин ${depId}`;
    checks.push({ kind: 'requires', ok, label, pluginId: depId });
    if (!ok) reasons.push(label);
  }

  for (const cid of Array.isArray(m.conflicts) ? m.conflicts : []) {
    const activeConflict = Boolean(env.enabledIds?.has(cid));
    const ok = !activeConflict;
    const label = ok
      ? `совместимость: нет конфликта с ${cid}`
      : `несовместим с включённым плагином ${cid}`;
    checks.push({ kind: 'conflicts', ok, label, pluginId: cid });
    if (!ok) reasons.push(label);
  }

  return { ok: reasons.length === 0, checks, reasons };
}

export function needsReapproval(prevApproval, manifest, nativeSha256 = '') {
  const m = manifest || { permissions: [], requiresNative: false };
  const perms = Array.isArray(m.permissions) ? m.permissions : [];
  if (!prevApproval || typeof prevApproval !== 'object' || !Array.isArray(prevApproval.permissions)) {
    return { needed: true, addedPermissions: [...perms], nativeChanged: Boolean(m.requiresNative) };
  }
  const granted = new Set(prevApproval.permissions);
  const addedPermissions = perms.filter(p => !granted.has(p));
  const cleanNative = String(nativeSha256 || '').trim().toLowerCase();
  const prevNative = String(prevApproval.nativeSha256 || '').trim().toLowerCase();
  const nativeChanged = Boolean(m.requiresNative && (!cleanNative || cleanNative !== prevNative));
  return {
    needed: addedPermissions.length > 0 || nativeChanged,
    addedPermissions,
    nativeChanged,
  };
}

export function orderByDependencies(
  items,
  {
    getId = item => item?.id,
    getRequires = item => item?.manifest?.requires,
  } = {}
) {
  const list = Array.isArray(items) ? items : [];
  const byId = new Map();
  for (const item of list) {
    const id = String(getId(item) || '').trim().toLowerCase();
    if (id && !byId.has(id)) byId.set(id, item);
  }
  const visited = new Set();
  const visiting = new Set();
  const ordered = [];
  const visit = item => {
    const id = String(getId(item) || '').trim().toLowerCase();
    if (!id || visited.has(id) || visiting.has(id)) return;
    visiting.add(id);
    const reqs = Array.isArray(getRequires(item)) ? getRequires(item) : [];
    for (const reqId of reqs) {
      const dep = byId.get(String(reqId || '').trim().toLowerCase());
      if (dep) visit(dep);
    }
    visiting.delete(id);
    visited.add(id);
    ordered.push(item);
  };
  for (const item of list) visit(item);
  return ordered;
}

export function resolvePluginDependencyGraph(
  targetId,
  { getPlugin, env = {}, activeManifests = null } = {}
) {
  const cleanTargetId = String(targetId || '').trim().toLowerCase();
  const baseInstalled = env?.installedIds instanceof Set
    ? env.installedIds
    : new Set(env?.installedIds || []);
  const baseEnabled = env?.enabledIds instanceof Set
    ? env.enabledIds
    : new Set(env?.enabledIds || []);

  const visiting = [];
  const visited = new Set();
  const order = [];
  const satisfied = [];
  const satisfiedSet = new Set();
  const missing = [];
  const missingSet = new Set();
  const cycles = [];
  const cycleKeys = new Set();

  function visit(id, requiredBy = null) {
    const cleanId = String(id || '').trim().toLowerCase();
    if (!cleanId) return;
    const cycleIdx = visiting.indexOf(cleanId);
    if (cycleIdx !== -1) {
      const cyclePath = [...visiting.slice(cycleIdx), cleanId];
      const key = cyclePath.join('>');
      if (!cycleKeys.has(key)) {
        cycleKeys.add(key);
        cycles.push({ path: cyclePath });
      }
      return;
    }
    if (visited.has(cleanId)) return;
    if (cleanId !== cleanTargetId && baseEnabled.has(cleanId)) {
      if (!satisfiedSet.has(cleanId)) {
        satisfiedSet.add(cleanId);
        satisfied.push(cleanId);
      }
      visited.add(cleanId);
      return;
    }
    const plugin = typeof getPlugin === 'function' ? getPlugin(cleanId) : null;
    if (!plugin) {
      if (cleanId !== cleanTargetId && !missingSet.has(cleanId)) {
        missingSet.add(cleanId);
        missing.push({ id: cleanId, requiredBy });
      }
      return;
    }
    visiting.push(cleanId);
    const reqs = Array.isArray(plugin.manifest?.requires) ? plugin.manifest.requires : [];
    for (const depId of reqs) {
      visit(depId, cleanId);
    }
    visiting.pop();
    visited.add(cleanId);
    order.push(plugin);
  }

  visit(cleanTargetId, null);

  const plannedIds = new Set(
    order.map(p => String(p?.id || '').trim().toLowerCase()).filter(Boolean)
  );
  const plannedById = new Map(
    order.map(p => [String(p?.id || '').trim().toLowerCase(), p])
  );
  const combinedChecks = [];
  const combinedReasons = [];
  const seenOkLabels = new Set();

  const pushCheck = (check, isFailure = !check.ok) => {
    if (isFailure) {
      combinedChecks.push(check);
      combinedReasons.push(check.label);
      return;
    }
    const key = `${check.kind || ''}:${check.label}`;
    if (seenOkLabels.has(key)) return;
    seenOkLabels.add(key);
    combinedChecks.push(check);
  };

  for (const cycle of cycles) {
    pushCheck({
      kind: 'cycle',
      ok: false,
      label: `циклическая зависимость: ${cycle.path.join(' → ')}`,
      path: cycle.path,
    }, true);
  }

  for (const miss of missing) {
    const label = miss.requiredBy && miss.requiredBy !== cleanTargetId
      ? `зависимость ${miss.id} для ${miss.requiredBy} не найдена в каталоге`
      : `зависимость ${miss.id} не найдена в каталоге`;
    pushCheck({
      kind: 'requires-missing',
      ok: false,
      label,
      pluginId: miss.id,
      requiredBy: miss.requiredBy,
    }, true);
  }

  const evaluated = [];
  for (const plugin of order) {
    const pid = String(plugin.id || '').trim().toLowerCase();
    const isTarget = pid === cleanTargetId;
    const simInstalled = new Set([...baseInstalled, ...plannedIds]);
    simInstalled.delete(pid);
    const simEnabled = new Set([...baseEnabled, ...plannedIds]);
    simEnabled.delete(pid);
    const simEnv = {
      ...(env || {}),
      installedIds: simInstalled,
      enabledIds: simEnabled,
    };
    const rawReq = checkPluginRequirements(plugin.manifest || {}, simEnv);
    const checks = [];
    const reasons = [];

    for (const ch of rawReq.checks) {
      if (ch.kind === 'requires' && !ch.ok && missingSet.has(ch.pluginId)) {
        continue;
      }
      let nextCh = ch;
      if (ch.kind === 'requires' && ch.ok) {
        if (plannedById.has(ch.pluginId) && !baseEnabled.has(ch.pluginId)) {
          const depPlan = plannedById.get(ch.pluginId);
          const actionWord = depPlan?.action === 'enable' ? 'будет включён' : 'будет установлен';
          nextCh = { ...ch, label: `зависимость: ${ch.pluginId} · ${actionWord}` };
        } else if (baseEnabled.has(ch.pluginId)) {
          nextCh = { ...ch, label: `зависимость: ${ch.pluginId} · уже включён` };
        }
      } else if (ch.kind === 'conflicts' && !ch.ok && plannedById.has(ch.pluginId) && !baseEnabled.has(ch.pluginId)) {
        nextCh = { ...ch, label: `несовместим с плагином ${ch.pluginId}` };
      }
      checks.push(nextCh);
      if (!nextCh.ok) reasons.push(nextCh.label);
    }

    if (plugin.manifest?.requiresNative && plugin.nativeMissing) {
      const ch = {
        kind: 'native-binary',
        ok: false,
        label: 'нет сборки нативной программы для этого компьютера',
      };
      checks.push(ch);
      reasons.push(ch.label);
    }

    if (activeManifests && typeof activeManifests[Symbol.iterator] === 'function') {
      const alreadyConflicted = new Set(
        checks.filter(c => c.kind === 'conflicts' && !c.ok).map(c => c.pluginId)
      );
      for (const [activeId, activeManifest] of activeManifests) {
        if (!activeId || activeId === pid || alreadyConflicted.has(activeId)) continue;
        if (Array.isArray(activeManifest?.conflicts) && activeManifest.conflicts.includes(pid)) {
          const ch = {
            kind: 'conflicts',
            ok: false,
            label: `несовместим с включённым плагином ${activeId}`,
            pluginId: activeId,
          };
          checks.push(ch);
          reasons.push(ch.label);
          alreadyConflicted.add(activeId);
        }
      }
    }

    const reqResult = { ok: reasons.length === 0, checks, reasons };
    evaluated.push({ ...plugin, isTarget, requirements: reqResult });

    for (const ch of checks) {
      if (ch.kind === 'requires' && ch.ok && !isTarget) {
        continue;
      }
      if (!ch.ok) {
        const label = isTarget ? ch.label : `зависимость ${pid}: ${ch.label}`;
        pushCheck({ ...ch, label, sourcePluginId: pid }, true);
      } else {
        pushCheck(ch, false);
      }
    }
  }

  return {
    ok: combinedReasons.length === 0,
    order: evaluated,
    dependencies: evaluated.filter(p => !p.isTarget),
    satisfied,
    missing,
    cycles,
    checks: combinedChecks,
    reasons: combinedReasons,
  };
}
