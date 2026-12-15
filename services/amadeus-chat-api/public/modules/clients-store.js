import { compareSemver } from './formatters.js';
import { CLIENT_SDK_VERSION, OFFICIAL_CLIENT_VERSION } from '../sdk/version.js';

export const ACTIVE_CLIENT_STORAGE_KEY = 'amadeus.activeClient.v1';
export const INSTALLED_CLIENTS_STORAGE_KEY = 'amadeus.installedClients.v1';

export const CLIENT_AGENT_PROMPT = [
  'для создания и обновления альтернативных клиентов Amadeus используй встроенный MCP-сервер `clients` (исходники: https://github.com/Master-Ferrari/kurisu):',
  '- `read_client_guide` — изучи два формата клиентов (`web` — на базе официального SDK без отдельной сборки, и `standalone` — глобальный реворк со своими сборками), `/app/sdk/amadeus-client.js`, `window.AmadeusClientHost` и правила публикации;',
  '- `read_client_changelog` — проверь изменения официального клиента и SDK начиная с версии `targetCoreVersion`;',
  '- `list_sdk_files` / `read_sdk_file` / `search_client_code` — чтение исходников SDK и референсного клиента;',
  '- `list_clients` — список клиентов в витрине и черновиков (с `id` вернёт файлы и сборки клиента);',
  '- `install_local_client` — сохранить черновик только для меня и проверить на устройстве без публикации;',
  '- `upload_client_build` — загрузить отдельную сборку (.exe/.dmg/.apk/.ipa) для глобального реворка без SSH;',
  '- `publish_client` — опубликовать или обновить клиент в общей витрине (только по моей просьбе);',
  '- `remove_client` — удалить черновик или снять клиент с витрины.',
].join('\n');

function safeStorage(storage) {
  if (storage) return storage;
  return typeof localStorage !== 'undefined' ? localStorage : null;
}

export function readInstalledClients(storage = null) {
  const st = safeStorage(storage);
  if (!st) return {};
  try {
    const parsed = JSON.parse(st.getItem(INSTALLED_CLIENTS_STORAGE_KEY) || '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

export function writeInstalledClients(map, storage = null) {
  const st = safeStorage(storage);
  if (!st) return;
  try {
    st.setItem(INSTALLED_CLIENTS_STORAGE_KEY, JSON.stringify(map || {}));
  } catch {}
}

export function readActiveClient(storage = null) {
  const st = safeStorage(storage);
  if (!st) return null;
  try {
    const parsed = JSON.parse(st.getItem(ACTIVE_CLIENT_STORAGE_KEY) || 'null');
    if (parsed && typeof parsed.id === 'string' && parsed.id !== 'default') return parsed;
    return null;
  } catch {
    return null;
  }
}

export function writeActiveClient(entry, storage = null) {
  const st = safeStorage(storage);
  if (!st) return;
  try {
    if (!entry || entry.id === 'default') st.removeItem(ACTIVE_CLIENT_STORAGE_KEY);
    else st.setItem(ACTIVE_CLIENT_STORAGE_KEY, JSON.stringify(entry));
  } catch {}
}

export function hasClientUpdate(item, installedEntry) {
  if (!item || !installedEntry) return false;
  if (item.source === 'draft') {
    return Boolean(installedEntry.sha256 && item.sha256 && installedEntry.sha256 !== item.sha256);
  }
  if (installedEntry.sha256 && item.sha256 && installedEntry.sha256 !== item.sha256) return true;
  return compareSemver(item.version, installedEntry.version) > 0;
}

export function isClientBehindOfficial(item, officialVersion = OFFICIAL_CLIENT_VERSION) {
  if (!item?.targetCoreVersion || !officialVersion) return false;
  return compareSemver(officialVersion, item.targetCoreVersion) > 0;
}

export function clientEntryUrl(id, source = 'catalog') {
  if (!id || id === 'default') return '/app/?client=default';
  return source === 'draft'
    ? `/app/clients/draft/${encodeURIComponent(id)}/`
    : `/app/clients/${encodeURIComponent(id)}/`;
}

export function buildUnifiedClientRows({
  catalog = [],
  drafts = [],
  installed = {},
  active = null,
  officialVersion = OFFICIAL_CLIENT_VERSION,
} = {}) {
  const mapRow = (item, source) => {
    const inst = installed[item.id] || null;
    const isInstalled = Boolean(inst && (inst.source || 'catalog') === source);
    const isActive = Boolean(active && active.id === item.id && (active.source || 'catalog') === source);
    const updateAvailable = isInstalled && hasClientUpdate({ ...item, source }, inst);
    return {
      ...item,
      source,
      installed: isInstalled,
      installedVersion: isInstalled ? inst.version || item.version : null,
      isActive,
      hasUpdate: updateAvailable,
      behindOfficial: isClientBehindOfficial(item, officialVersion),
      url: item.url || clientEntryUrl(item.id, source),
    };
  };
  return {
    catalogRows: (catalog || []).map((c) => mapRow(c, 'catalog')),
    draftRows: (drafts || []).map((d) => mapRow(d, 'draft')),
  };
}

export function createClientsStore({
  api,
  draw = () => {},
  showNotice = () => {},
  storage = null,
  navigate = (url) => {
    if (typeof window !== 'undefined') window.location.assign(url);
  },
} = {}) {
  const state = {
    loading: false,
    loaded: false,
    busyId: '',
    error: '',
    official: {
      id: 'default',
      name: 'Amadeus',
      version: OFFICIAL_CLIENT_VERSION,
      sdkVersion: CLIENT_SDK_VERSION,
    },
    catalog: [],
    drafts: [],
  };

  async function refresh() {
    state.loading = true;
    state.error = '';
    draw();
    try {
      const data = await api('/app/api/clients', { cache: 'no-store' });
      if (data?.official) state.official = data.official;
      state.catalog = Array.isArray(data?.catalog) ? data.catalog : [];
      state.drafts = Array.isArray(data?.drafts) ? data.drafts : [];
      state.loaded = true;
    } catch (err) {
      state.error = err?.message || 'не удалось загрузить список клиентов';
    } finally {
      state.loading = false;
      draw();
    }
  }

  function getRows() {
    const srvVer = state.official?.version;
    const officialVersion =
      srvVer && compareSemver(srvVer, OFFICIAL_CLIENT_VERSION) > 0 ? srvVer : OFFICIAL_CLIENT_VERSION;
    return buildUnifiedClientRows({
      catalog: state.catalog,
      drafts: state.drafts,
      installed: readInstalledClients(storage),
      active: readActiveClient(storage),
      officialVersion,
    });
  }

  function hasAnyClientUpdate() {
    const { catalogRows, draftRows } = getRows();
    return [...catalogRows, ...draftRows].some((r) => r.hasUpdate);
  }

  function installRecord(item, source = 'catalog') {
    const map = readInstalledClients(storage);
    map[item.id] = {
      id: item.id,
      name: item.name || item.id,
      version: item.version || '1.0.0',
      targetCoreVersion: item.targetCoreVersion || '',
      sha256: item.sha256 || '',
      source,
      installedAt: Date.now(),
    };
    writeInstalledClients(map, storage);
  }

  function installAndActivate(item, source = 'catalog') {
    if (!item?.id) return;
    installRecord(item, source);
    writeActiveClient(
      { id: item.id, source, version: item.version || '', sha256: item.sha256 || '' },
      storage
    );
    navigate(clientEntryUrl(item.id, source));
  }

  function updateOnly(item, source = 'catalog') {
    if (!item?.id) return;
    installRecord(item, source);
    showNotice(`клиент «${item.name || item.id}» обновлён до v${item.version}`);
    draw();
  }

  function removeLocal(id) {
    const map = readInstalledClients(storage);
    delete map[id];
    writeInstalledClients(map, storage);
    const active = readActiveClient(storage);
    if (active?.id === id) writeActiveClient(null, storage);
    showNotice('клиент удалён с устройства');
    draw();
  }

  async function publishDraft(item, owner) {
    if (!item?.id || state.busyId) return;
    state.busyId = item.id;
    draw();
    try {
      await api('/app/api/clients/publish', {
        method: 'POST',
        body: JSON.stringify({
          id: item.id,
          owner,
          fromDraft: true,
          expectedSha256: item.sha256,
        }),
      });
      showNotice(`клиент «${item.name || item.id}» опубликован в витрине`);
      await refresh();
    } catch (err) {
      showNotice(`ошибка публикации: ${err?.message || err}`);
    } finally {
      state.busyId = '';
      draw();
    }
  }

  async function deleteDraft(item) {
    if (!item?.id || state.busyId) return;
    state.busyId = item.id;
    draw();
    try {
      await api('/app/api/clients/draft/delete', {
        method: 'POST',
        body: JSON.stringify({ id: item.id }),
      });
      removeLocal(item.id);
      await refresh();
    } catch (err) {
      showNotice(`ошибка удаления черновика: ${err?.message || err}`);
    } finally {
      state.busyId = '';
      draw();
    }
  }

  async function unpublishCatalog(item, owner) {
    if (!item?.id || state.busyId) return;
    state.busyId = item.id;
    draw();
    try {
      await api('/app/api/clients/unpublish', {
        method: 'POST',
        body: JSON.stringify({ id: item.id, owner, version: item.versionKey }),
      });
      showNotice(`клиент «${item.name || item.id}» удалён из витрины`);
      await refresh();
    } catch (err) {
      showNotice(`ошибка удаления: ${err?.message || err}`);
    } finally {
      state.busyId = '';
      draw();
    }
  }

  function handleSseEvent(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.action === 'draft_saved' && payload.client?.id) {
      showNotice(`сохранён черновик клиента «${payload.client.name || payload.client.id}» v${payload.client.version}`);
      void refresh();
      return;
    }
    if (payload.action === 'catalog_changed' || payload.action === 'draft_changed' || payload.action === 'apply') {
      void refresh();
    }
  }

  return {
    state,
    refresh,
    getRows,
    hasAnyClientUpdate,
    installAndActivate,
    updateOnly,
    removeLocal,
    publishDraft,
    deleteDraft,
    unpublishCatalog,
    handleSseEvent,
  };
}
