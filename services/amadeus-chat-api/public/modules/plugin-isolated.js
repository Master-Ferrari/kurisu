// This bootstrap runs in a data: module worker, never in the UI realm.
function bootstrap() {
  let next = 0;
  const pending = new Map();
  const listeners = new Map();
  function rpc(op, ...args) {
    return new Promise((resolve, reject) => {
      const n = ++next;
      pending.set(n, { resolve, reject });
      postMessage({ n, op, args });
    });
  }
  function database(scope) {
    const set = new Set();
    listeners.set(scope, set);
    return {
      query: (sql, params = []) => rpc('query', scope, sql, params),
      usage: () => rpc('usage', scope),
      onChange(fn) {
        if (!set.size) void rpc('watch', scope);
        set.add(fn);
        return () => {
          if (set.delete(fn) && !set.size) void rpc('unsubscribe', scope);
        };
      },
    };
  }
  self.onmessage = async ({ data }) => {
    if (data.change) {
      for (const fn of listeners.get(data.change)) fn();
    } else if (data.n) {
      const request = pending.get(data.n);
      pending.delete(data.n);
      if (data.error) request?.reject(new Error(data.error));
      else request?.resolve(data.value);
    } else {
      try {
        if (self.origin !== 'null') throw new Error('нет изолированного окружения');
        const mod = await import(data.url);
        const mount = mod.default || mod.mount;
        await mount({
          id: data.id, name: data.name,
          db: { local: database('local'), cloud: database('cloud') },
          showNotice: msg => rpc('notice', String(msg)),
          webview: {
            available: data.views,
            async create(options) {
              const { key, mode } = await rpc('view-create', options);
              const call = (op, ...args) => rpc('view', key, op, args);
              return Object.freeze({
                mode,
                navigate: url => call('navigate', url),
                setBounds: (x, y, width, height) => call('setBounds', x, y, width, height),
                back: () => call('back'), forward: () => call('forward'),
                reload: () => call('reload'), show: () => call('show'),
                hide: () => call('hide'), destroy: () => call('destroy'),
              });
            },
          },
          native: {
            available: data.available,
            async connect(id = data.id) {
              await rpc('connect', id);
              return {
                version: 1,
                call: (method, params = {}) => rpc('call', method, params),
                close: () => rpc('close'),
              };
            },
          },
        });
        postMessage({ ready: true });
      } catch (err) {
        postMessage({ failed: String(err) });
      }
    }
  };
}

export function runIsolated(code, handle, cleanups) {
  const source = text => 'data:text/javascript;charset=utf-8,' + encodeURIComponent(text);
  const worker = new Worker(source('(' + bootstrap.toString() + ')()'), { type: 'module' });
  const subscriptions = new Map();
  const views = new Map();
  let nextView = 0;
  let connection;
  async function invoke(op, args) {
    const [first, second, third] = args;
    switch (op) {
      case 'view-create': {
        const view = await handle.webview.create(first);
        const key = ++nextView;
        views.set(key, view);
        return { key, mode: view.mode };
      }
      case 'view': {
        const view = views.get(first);
        if (!view || !['navigate', 'setBounds', 'back', 'forward', 'reload', 'show', 'hide', 'destroy'].includes(second)
            || !Array.isArray(third)) throw new Error('неверная команда окна');
        if (second === 'destroy') views.delete(first);
        return view[second](...third);
      }
      case 'notice': handle.showNotice?.(String(first).slice(0, 500)); return;
      case 'connect':
        if (connection) throw new Error('программа уже подключена');
        connection = await handle.native.connect(first);
        return;
      case 'call': return connection.call(first, second);
      case 'close': await connection?.close(); connection = null; return;
    }
    if (first !== 'local' && first !== 'cloud') throw new Error('неизвестная база');
    const db = handle.db[first];
    switch (op) {
      case 'query': return db.query(second, third);
      case 'usage': return db.usage();
      case 'watch':
        subscriptions.get(first)?.();
        subscriptions.set(first, db.onChange(() => worker.postMessage({ change: first })));
        return;
      case 'unsubscribe':
        subscriptions.get(first)?.();
        subscriptions.delete(first);
        return;
      default: throw new Error('неизвестный вызов');
    }
  }
  return new Promise((resolve, reject) => {
    cleanups.add(() => {
      worker.terminate();
      reject(new Error('плагин отключён'));
    });
    worker.onerror = event => reject(new Error(event.message || 'ошибка запуска изолированного плагина'));
    worker.onmessage = async ({ data }) => {
      if (data?.ready) return resolve();
      if (data?.failed) return reject(new Error(data.failed));
      if (!Number.isSafeInteger(data?.n) || !Array.isArray(data.args)) return;
      try {
        const value = await invoke(data.op, data.args);
        worker.postMessage({ n: data.n, value });
      } catch (err) {
        worker.postMessage({ n: data.n, error: String(err) });
      }
    };
    worker.postMessage({ id: handle.id, name: handle.name, available: handle.native.available, views: handle.webview.available, url: source(code) });
  });
}
