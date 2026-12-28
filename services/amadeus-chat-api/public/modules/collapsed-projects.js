export const LEGACY_COLLAPSED_PROJECTS_KEY = 'amadeus.collapsedProjects';

export function collapsedProjectsPrefKey(owner) {
  const ownerStr = owner === null || owner === undefined ? '' : String(owner).trim();
  return ownerStr ? `${LEGACY_COLLAPSED_PROJECTS_KEY}.${ownerStr}` : LEGACY_COLLAPSED_PROJECTS_KEY;
}

export function normalizeCollapsedMap(raw) {
  const out = {};
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (typeof item !== 'string') continue;
      const id = item.trim();
      if (id && id !== '__proto__') out[id] = true;
    }
    return out;
  }
  if (raw && typeof raw === 'object') {
    for (const [key, value] of Object.entries(raw)) {
      if (!value) continue;
      const id = String(key).trim();
      if (id && id !== '__proto__') out[id] = true;
    }
  }
  return out;
}

export function collapsedMapToIds(map) {
  if (!map || typeof map !== 'object' || Array.isArray(map)) return [];
  return Object.keys(normalizeCollapsedMap(map));
}

function safeGetItem(storage, key) {
  if (!storage || typeof storage.getItem !== 'function') return null;
  try {
    const val = storage.getItem(key);
    return typeof val === 'string' ? val : null;
  } catch {
    return null;
  }
}

export function loadCollapsedProjectsFromStorage(owner, storage = globalThis?.localStorage) {
  const ownerKey = collapsedProjectsPrefKey(owner);
  let raw = safeGetItem(storage, ownerKey);
  if (raw === null && ownerKey !== LEGACY_COLLAPSED_PROJECTS_KEY) {
    raw = safeGetItem(storage, LEGACY_COLLAPSED_PROJECTS_KEY);
  }
  if (raw === null) return {};
  try {
    return normalizeCollapsedMap(JSON.parse(raw));
  } catch {
    return {};
  }
}

export function saveCollapsedProjectsToStorage(owner, map, storage = globalThis?.localStorage) {
  const normalized = normalizeCollapsedMap(map);
  if (!storage || typeof storage.setItem !== 'function') return normalized;
  const serialized = JSON.stringify(normalized);
  const ownerKey = collapsedProjectsPrefKey(owner);
  try {
    storage.setItem(ownerKey, serialized);
  } catch {}
  if (ownerKey !== LEGACY_COLLAPSED_PROJECTS_KEY) {
    try {
      storage.setItem(LEGACY_COLLAPSED_PROJECTS_KEY, serialized);
    } catch {}
  }
  return normalized;
}

export function reconcileServerCollapsedProjects({ serverCollapsed, localMap, validProjectIds } = {}) {
  if (Array.isArray(serverCollapsed)) {
    return {
      map: normalizeCollapsedMap(serverCollapsed),
      shouldMigrateToServer: false,
    };
  }
  const validSet = new Set(['__ungrouped__']);
  if (validProjectIds && typeof validProjectIds !== 'string' && typeof validProjectIds[Symbol.iterator] === 'function') {
    for (const rawId of validProjectIds) {
      if (typeof rawId !== 'string') continue;
      const id = rawId.trim();
      if (id && id !== '__proto__') validSet.add(id);
    }
  }
  const normalizedLocal = normalizeCollapsedMap(localMap);
  const filtered = {};
  for (const id of Object.keys(normalizedLocal)) {
    if (validSet.has(id)) filtered[id] = true;
  }
  return {
    map: filtered,
    shouldMigrateToServer: Object.keys(filtered).length > 0,
  };
}
