import { pluginAccount } from './plugin-account.js';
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

export function pluginServices(id, host, cleanups, managed = null) {
  const owner = String(host.getOwner?.() || '');
  const controller = new AbortController();
  cleanups.add(() => controller.abort());
  function check() {
    if (controller.signal.aborted || !/^[1-9]\d{0,18}$/.test(owner) ||
        String(host.getOwner?.()) !== owner || !/^[a-z0-9][a-z0-9_-]{1,39}$/.test(id)) {
      throw new Error('нет активной сессии плагина');
    }
  }
  const local = createLocalDb([owner, id], cleanups, check);
  const remote = url => async request => {
    const response = await host.api(url, {
      method: 'POST', signal: controller.signal, body: JSON.stringify({ owner, id, ...request }),
    });
    return request.action === 'usage' ? response.usage : response;
  };
  const make = (send, label) => database(send, check, cleanups,
    msg => host.showNotice?.(id + ' · ' + label + ' · ' + msg, 10000));
  const bridge = globalThis.window?.go?.main?.App;
  const native = Object.freeze({
    available: Boolean(managed || bridge?.PluginConnect),
    async connect(name = id) {
      check();
      if (name !== id) throw new Error('неверный идентификатор плагина');
      if (managed) return managed;
      if (!bridge?.PluginConnect) throw new Error('нужен Amadeus для компьютера версии 2.4.0 или новее');
      const token = await bridge.PluginConnect(id, 1);
      let closed = false;
      const close = async () => {
        if (closed) return;
        closed = true;
        cleanups.delete(dispose);
        await bridge.PluginClose(token);
      };
      const dispose = () => { void close().catch(console.error); };
      try { check(); } catch (err) { dispose(); throw err; }
      cleanups.add(dispose);
      return Object.freeze({
        version: 1, close,
        async call(method, params = {}) {
          check();
          if (closed) throw new Error('соединение закрыто');
          const result = await bridge.PluginCall(token, method, JSON.stringify(params));
          check();
          return JSON.parse(result);
        },
      });
    },
  });
  return {
    ...pluginAccount(id, owner, host, check, controller.signal),
    webview: createWebviewApi(id, cleanups, check),
    db: Object.freeze({
      local: make(local, 'устройство'),
      cloud: make(remote('/app/api/plugins/db'), 'облако'),
      shared: make(remote('/app/api/plugins/db/shared'), 'общая база'),
    }),
    native,
  };
}
