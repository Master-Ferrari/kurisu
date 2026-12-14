import { pluginAccount } from './plugin-account.js?v=manifest1';
import { createWebviewApi } from './plugin-webview.js';
import { createLocalDb } from './plugin-local.js';

function database(send, check, cleanups, notice) {
  const listeners = new Set();
  let previous, timer, stopped = false;
  const warnings = new Map();

  function warn(usage) {
    if (!usage) return;
    for (const [name, bytes, limit] of [
      ['база', usage.bytes, usage.limit],
      ['все базы этого типа', usage.totalBytes, usage.totalLimit],
    ]) {
      if (!limit) continue;
      const ratio = bytes / limit;
      const threshold = ratio >= .95 ? 95 : ratio >= .8 ? 80 : 0;
      if (threshold > (warnings.get(name) || 0)) {
        notice(name + ' — занято ' + Math.floor(ratio * 100) + '% из ' + limit / 1048576 + ' МИБ');
      }
      warnings.set(name, threshold);
    }
  }

  function observe(revision) {
    const changed = previous !== undefined && previous !== revision;
    previous = revision;
    if (changed) for (const fn of listeners) {
      Promise.resolve().then(() => { if (!stopped && listeners.has(fn)) return fn(); }).catch(console.error);
    }
  }

  // Never overlap polls. An initial refresh also covers writes that raced
  // subscription before the first revision was available.
  async function poll() {
    timer = -1; // A subscription can be replaced while this poll is pending.
    try {
      check();
      const { revision } = await send({ action: 'revision' });
      check();
      if (previous === undefined) previous = null;
      observe(revision);
    } catch { /* retry on reconnect */ }
    timer = !stopped && listeners.size ? setTimeout(poll, 3000) : null;
  }
  cleanups.add(() => {
    stopped = true;
    clearTimeout(timer);
    listeners.clear();
  });

  return Object.freeze({
    async query(sql, params = []) {
      check();
      if (typeof sql !== 'string' || !Array.isArray(params)) throw new TypeError('ожидаются SQL и массив параметров');
      try {
        const { rows, usage } = await send({ action: 'query', sql, params });
        check();
        warn(usage);
        observe(usage.revision);
        return rows;
      } catch (err) {
        if (err.status === 507 || /недостаточно места|достигнут лимит/.test(err.message)) notice(err.message);
        throw err;
      }
    },
    async usage() {
      check();
      const info = await send({ action: 'usage' });
      check();
      warn(info);
      return info;
    },
    onChange(fn) {
      check();
      if (typeof fn !== 'function') throw new TypeError('ожидается функция');
      listeners.add(fn);
      if (listeners.size === 1 && !timer) void poll();
      return () => listeners.delete(fn);
    },
  });
}

export function pluginServices(
  id,
  host,
  cleanups,
  managed = null,
  { enforcedPermissions = null, approvedPermissions = null } = {}
) {
  const owner = String(host.getOwner?.() || '');
  const controller = new AbortController();
  cleanups.add(() => controller.abort());
  function check() {
    if (controller.signal.aborted || !/^[1-9]\d{0,18}$/.test(owner) ||
        String(host.getOwner?.()) !== owner || !/^[a-z0-9][a-z0-9_-]{1,39}$/.test(id)) {
      throw new Error('нет активной сессии плагина');
    }
  }
  function checkPerm(scope) {
    check();
    if (enforcedPermissions && !enforcedPermissions.has(scope)) {
      throw new Error('нет разрешения плагина: ' + scope);
    }
  }
  const local = createLocalDb([owner, id], cleanups, () => checkPerm('db.local'));
  const remote = (url, perm) => async request => {
    checkPerm(perm);
    const response = await host.api(url, {
      method: 'POST', signal: controller.signal, body: JSON.stringify({ owner, id, ...request }),
    });
    return request.action === 'usage' ? response.usage : response;
  };
  const make = (send, label, perm) => database(send, () => checkPerm(perm), cleanups,
    msg => host.showNotice?.(id + ' · ' + label + ' · ' + msg, 10000));
  const rawWebview = createWebviewApi(id, cleanups, () => checkPerm('webview'));
  const webview = enforcedPermissions && !enforcedPermissions.has('webview')
    ? Object.freeze({
        available: false,
        async create() { throw new Error('нет разрешения плагина: webview'); },
      })
    : rawWebview;
  const native = Object.freeze({
    available: Boolean(managed && (!enforcedPermissions || enforcedPermissions.has('native'))),
    async connect(name = id) {
      checkPerm('native');
      if (name !== id) throw new Error('неверный идентификатор плагина');
      if (!managed) throw new Error('нативная программа не подключена · добавь разрешение native в манифест плагина');
      return managed;
    },
  });
  return {
    ...pluginAccount(id, owner, host, check, controller.signal, { enforcedPermissions, approvedPermissions }),
    webview,
    db: Object.freeze({
      local: make(local, 'устройство', 'db.local'),
      cloud: make(remote('/app/api/plugins/db', 'db.cloud'), 'облако', 'db.cloud'),
      shared: make(remote('/app/api/plugins/db/shared', 'db.shared'), 'общая база', 'db.shared'),
    }),
    native,
  };
}
