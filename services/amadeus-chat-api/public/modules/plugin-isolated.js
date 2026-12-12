// This bootstrap runs in a data: module worker, never in the UI realm.
function bootstrap() {
  let next = 0;
  const pending = new Map();
  const listeners = new Map();
  const servers = new Map();
  async function register({ name, description, tools }) {
    const handlers = new Map();
    const descriptions = tools.map(({ handler, ...tool }) => {
      if (typeof handler !== 'function') throw new Error('нужен обработчик инструмента');
      handlers.set(tool.name, handler);
      return tool;
    });
    const key = ++next;
    const controller = new AbortController();
    servers.set(key, { handlers, controller });
    try {
      await rpc('mcp-register', key, name, descriptions, description);
    } catch (err) {
      servers.delete(key);
      throw err;
    }
    return async () => {
      controller.abort();
      servers.delete(key);
      await rpc('mcp-remove', key);
    };
  }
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
    if (data.toolCall) {
      const { server, name, args, toolCall } = data;
      try {
        const { handlers, controller } = servers.get(server);
        const result = await handlers.get(name)(args, { signal: controller.signal });
        postMessage({ toolReply: toolCall, result });
      } catch (err) {
        postMessage({ toolReply: toolCall, error: String(err) });
      }
    } else if (data.change) {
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
          db: { local: database('local'), cloud: database('cloud'), shared: database('shared') },
          showNotice: msg => rpc('notice', String(msg)),
          mcp: { register },
          files: {
            list: path => rpc('files.list', path),
            read: path => rpc('files.read', path),
            mkdir: path => rpc('files.mkdir', path),
            upload: (path, data) => rpc('files.upload', path, data),
          },
          dialogs: {
            list: () => rpc('dialogs.list'),
            history: (key, limit) => rpc('dialogs.history', key, limit),
            create: options => rpc('dialogs.create', options),
            send: (key, text) => rpc('dialogs.send', key, text),
          },
          limits: { get: source => rpc('limits.get', source) },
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
  const servers = new Map();
  const calls = new Map();
  let nextCall = 0;
  function toolCall(server, name, args) {
    return new Promise((resolve, reject) => {
      const id = ++nextCall;
      const timer = setTimeout(() => finish({ error: 'плагин не ответил' }), 60000);
      function finish({ result, error }) {
        clearTimeout(timer);
        calls.delete(id);
        if (error) reject(new Error(error));
        else resolve(result);
      }
      calls.set(id, finish);
      worker.postMessage({ toolCall: id, server, name, args });
    });
  }
  let nextView = 0;
  let connection;
  async function invoke(op, args) {
    const [first, second, third] = args;
    switch (op) {
      case 'files.list': return handle.files.list(first);
      case 'files.read': return handle.files.read(first);
      case 'files.mkdir': return handle.files.mkdir(first);
      case 'files.upload': return handle.files.upload(first, second);
      case 'dialogs.list': return handle.dialogs.list();
      case 'dialogs.history': return handle.dialogs.history(first, second);
      case 'dialogs.create': return handle.dialogs.create(first);
      case 'dialogs.send': return handle.dialogs.send(first, second);
      case 'limits.get': return handle.limits.get(first);
      case 'mcp-register': {
        if (!Number.isSafeInteger(first) || servers.has(first)) throw new Error('неверная регистрация');
        const close = await handle.mcp.register({
          name: second, description: args[3], tools: third.map(tool => ({
            ...tool, handler: args => toolCall(first, tool.name, args),
          })),
        });
        servers.set(first, close);
        return;
      }
      case 'mcp-remove': {
        const close = servers.get(first);
        servers.delete(first);
        return close?.();
      }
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
    if (first !== 'local' && first !== 'cloud' && first !== 'shared') throw new Error('неизвестная база');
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
      for (const finish of calls.values()) finish({ error: 'плагин отключён' });
      worker.terminate();
      reject(new Error('плагин отключён'));
    });
    worker.onerror = event => reject(new Error(event.message || 'ошибка запуска изолированного плагина'));
    worker.onmessage = async ({ data }) => {
      if (data?.toolReply) return calls.get(data.toolReply)?.(data);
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
