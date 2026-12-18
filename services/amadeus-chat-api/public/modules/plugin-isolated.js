// This bootstrap runs in a data: module worker, never in the UI realm.
function bootstrap() {
  let next = 0;
  const pending = new Map();
  const listeners = new Map();
  const servers = new Map();
  const sidebarHandlers = new Map();
  const settingsHandlers = new Map();
  let settingsLifecycle = { onOpen: null, onClose: null };
  const llmStreams = new Map();
  async function runWithLlmSignal(reqId, signal, fn) {
    if (signal?.aborted) {
      const err = new Error('запрос отменён');
      err.name = 'AbortError';
      throw err;
    }
    const onAbort = () => { void rpc('llm.abort', reqId).catch(() => {}); };
    signal?.addEventListener?.('abort', onAbort, { once: true });
    try {
      return await fn();
    } finally {
      signal?.removeEventListener?.('abort', onAbort);
    }
  }
  function serializeSidebarSpec(spec) {
    if (typeof spec === 'function') {
      throw new TypeError('в изолированном плагине amadeus.sidebar.setRow принимает объект или массив кнопок');
    }
    if (!spec || typeof spec !== 'object') {
      throw new TypeError('amadeus.sidebar.setRow ожидает объект или массив кнопок');
    }
    const rawButtons = Array.isArray(spec)
      ? spec
      : Array.isArray(spec.buttons)
        ? spec.buttons
        : [spec];
    const nextHandlers = new Map();
    const buttons = [];
    for (let i = 0; i < rawButtons.length && buttons.length < 8; i++) {
      const btn = rawButtons[i];
      if (!btn || typeof btn !== 'object') continue;
      const key = String(i);
      const hasActivate = typeof btn.onActivate === 'function';
      const hasSecondaryActivate = typeof btn.onSecondaryActivate === 'function';
      if (hasActivate || hasSecondaryActivate) {
        nextHandlers.set(key, {
          onActivate: hasActivate ? btn.onActivate : null,
          onSecondaryActivate: hasSecondaryActivate ? btn.onSecondaryActivate : null,
        });
      }
      buttons.push({
        key,
        ...(btn.id !== undefined ? { id: String(btn.id) } : {}),
        ...(btn.text !== undefined ? { text: String(btn.text) } : {}),
        ...(btn.shortText !== undefined ? { shortText: Array.isArray(btn.shortText) ? btn.shortText.map(String) : String(btn.shortText) } : {}),
        ...(btn.compactText !== undefined ? { compactText: Array.isArray(btn.compactText) ? btn.compactText.map(String) : String(btn.compactText) } : {}),
        ...(Array.isArray(btn.variants) ? { variants: btn.variants.map(String) } : {}),
        ...(Array.isArray(btn.labels) ? { labels: btn.labels.map(String) } : {}),
        ...(btn.icon !== undefined ? { icon: String(btn.icon) } : {}),
        ...(btn.action !== undefined ? { action: String(btn.action) } : {}),
        ...(btn.label !== undefined ? { label: String(btn.label) } : {}),
        ...(btn.active !== undefined ? { active: Boolean(btn.active) } : {}),
        ...(btn.disabled !== undefined ? { disabled: Boolean(btn.disabled) } : {}),
        ...(btn.intent !== undefined ? { intent: String(btn.intent) } : {}),
        hasActivate,
        hasSecondaryActivate,
      });
    }
    sidebarHandlers.clear();
    for (const [k, v] of nextHandlers) sidebarHandlers.set(k, v);
    const hasNotifications = !Array.isArray(spec) && (
      Object.hasOwn(spec, 'notifications') || Object.hasOwn(spec, 'dots') || Object.hasOwn(spec, 'badge')
    );
    return {
      buttons,
      hasNotifications,
      notifications: hasNotifications ? (spec.notifications ?? spec.dots ?? spec.badge) : undefined,
    };
  }
  function serializeSettingsSpec(spec) {
    if (typeof spec === 'function') {
      throw new TypeError('в изолированном плагине amadeus.settings.setTab принимает объект { title?, controls, footer?, onOpen?, onClose? }');
    }
    if (!spec || typeof spec !== 'object' || !Array.isArray(spec.controls)) {
      throw new TypeError('amadeus.settings.setTab ожидает объект с массивом controls');
    }
    const nextHandlers = new Map();
    const controls = [];
    for (let i = 0; i < spec.controls.length && controls.length < 64; i++) {
      const c = spec.controls[i];
      if (!c || typeof c !== 'object') continue;
      const key = 'c:' + i;
      const hasChange = typeof c.onChange === 'function';
      const hasInput = typeof c.onInput === 'function';
      const hasSubmit = typeof c.onSubmit === 'function';
      const hasActivate = typeof c.onActivate === 'function';
      if (hasChange || hasInput || hasSubmit || hasActivate) {
        nextHandlers.set(key, {
          onChange: hasChange ? c.onChange : null,
          onInput: hasInput ? c.onInput : null,
          onSubmit: hasSubmit ? c.onSubmit : null,
          onActivate: hasActivate ? c.onActivate : null,
        });
      }
      controls.push({
        key,
        type: String(c.type || 'text'),
        ...(c.id !== undefined ? { id: String(c.id) } : {}),
        ...(c.label !== undefined ? { label: String(c.label) } : {}),
        ...(c.text !== undefined ? { text: String(c.text) } : {}),
        ...(c.value !== undefined ? { value: c.value } : {}),
        ...(c.placeholder !== undefined ? { placeholder: String(c.placeholder) } : {}),
        ...(c.tone !== undefined ? { tone: String(c.tone) } : {}),
        ...(c.intent !== undefined ? { intent: String(c.intent) } : {}),
        ...(c.disabled !== undefined ? { disabled: Boolean(c.disabled) } : {}),
        ...(c.min !== undefined ? { min: Number(c.min) } : {}),
        ...(c.max !== undefined ? { max: Number(c.max) } : {}),
        ...(c.step !== undefined ? { step: Number(c.step) } : {}),
        ...(c.width !== undefined ? { width: Number(c.width) } : {}),
        ...(c.rows !== undefined ? { rows: Number(c.rows) } : {}),
        ...(c.height !== undefined ? { height: Number(c.height) } : {}),
        ...(c.suffix !== undefined ? { suffix: String(c.suffix) } : {}),
        ...(c.hint !== undefined ? { hint: String(c.hint) } : {}),
        ...(c.onLabel !== undefined ? { onLabel: String(c.onLabel) } : {}),
        ...(c.offLabel !== undefined ? { offLabel: String(c.offLabel) } : {}),
        ...(Array.isArray(c.options)
          ? {
              options: c.options.slice(0, 64).map(o =>
                o && typeof o === 'object'
                  ? { value: o.value, label: String(o.label ?? o.text ?? o.value ?? '') }
                  : { value: o, label: String(o ?? '') }
              ),
            }
          : {}),
        hasChange,
        hasInput,
        hasSubmit,
        hasActivate,
      });
    }
    const footer = [];
    if (Array.isArray(spec.footer)) {
      for (let i = 0; i < spec.footer.length && footer.length < 4; i++) {
        const b = spec.footer[i];
        if (!b || typeof b !== 'object') continue;
        const key = 'f:' + i;
        const hasActivate = typeof b.onActivate === 'function';
        if (hasActivate) nextHandlers.set(key, { onActivate: b.onActivate });
        footer.push({
          key,
          ...(b.id !== undefined ? { id: String(b.id) } : {}),
          text: String(b.text ?? b.label ?? ''),
          ...(b.label !== undefined ? { label: String(b.label) } : {}),
          ...(b.intent !== undefined ? { intent: String(b.intent) } : {}),
          ...(b.disabled !== undefined ? { disabled: Boolean(b.disabled) } : {}),
          hasActivate,
        });
      }
    }
    settingsHandlers.clear();
    for (const [k, v] of nextHandlers) settingsHandlers.set(k, v);
    const hasOpen = typeof spec.onOpen === 'function';
    const hasClose = typeof spec.onClose === 'function';
    settingsLifecycle = {
      onOpen: hasOpen ? spec.onOpen : null,
      onClose: hasClose ? spec.onClose : null,
    };
    return {
      ...(spec.title !== undefined && String(spec.title).trim() ? { title: String(spec.title).trim() } : {}),
      controls,
      footer,
      hasOpen,
      hasClose,
    };
  }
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
    } else if (data.sidebarAction) {
      const h = sidebarHandlers.get(data.sidebarAction.key);
      const fn = data.sidebarAction.secondary ? h?.onSecondaryActivate : h?.onActivate;
      if (typeof fn === 'function') {
        Promise.resolve().then(() => fn()).catch(err => console.error('[amadeus plugin sidebar]', err));
      }
    } else if (data.settingsAction) {
      const { key, kind, value } = data.settingsAction;
      let fn = null;
      if (kind === 'open') fn = settingsLifecycle.onOpen;
      else if (kind === 'close') fn = settingsLifecycle.onClose;
      else fn = settingsHandlers.get(key)?.[kind];
      if (typeof fn === 'function') {
        Promise.resolve().then(() => fn(value)).catch(err => console.error('[amadeus plugin settings]', err));
      }
    } else if (data.llmStream) {
      const sub = llmStreams.get(data.llmStream);
      if (sub && data.event) {
        try {
          sub.onEvent?.(data.event);
          if (data.event.type === 'delta') sub.onDelta?.(data.event);
        } catch (err) {
          console.error('[amadeus plugin llm stream]', err);
        }
      }
    } else if (data.change) {
      for (const fn of listeners.get(data.change)) fn();
    } else if (data.n) {
      const request = pending.get(data.n);
      pending.delete(data.n);
      if (data.error) {
        const err = new Error(data.error);
        if (data.status !== undefined) err.status = data.status;
        if (data.data !== undefined) err.data = data.data;
        request?.reject(err);
      } else {
        request?.resolve(data.value);
      }
    } else {
      try {
        if (self.origin !== 'null') throw new Error('нет изолированного окружения');
        const mod = await import(data.url);
        const mount = mod.default || mod.mount;
        await mount({
          id: data.id, name: data.name,
          db: { local: database('local'), cloud: database('cloud'), shared: database('shared') },
          showNotice: msg => rpc('notice', String(msg)),
          sidebar: Object.freeze({
            async setRow(spec) {
              if (spec === null || spec === undefined || spec === false) {
                sidebarHandlers.clear();
                await rpc('sidebar-clear');
                return () => rpc('sidebar-clear');
              }
              const payload = serializeSidebarSpec(spec);
              await rpc('sidebar-set', payload);
              return () => {
                sidebarHandlers.clear();
                return rpc('sidebar-clear');
              };
            },
            setNotifications: dots => rpc('sidebar-notifications', dots),
            clearRow() {
              sidebarHandlers.clear();
              return rpc('sidebar-clear');
            },
          }),
          settings: Object.freeze({
            async setTab(spec) {
              if (spec === null || spec === undefined || spec === false) {
                settingsHandlers.clear();
                settingsLifecycle = { onOpen: null, onClose: null };
                await rpc('settings-clear');
                return () => rpc('settings-clear');
              }
              const payload = serializeSettingsSpec(spec);
              await rpc('settings-set', payload);
              return () => {
                settingsHandlers.clear();
                settingsLifecycle = { onOpen: null, onClose: null };
                return rpc('settings-clear');
              };
            },
            clearTab() {
              settingsHandlers.clear();
              settingsLifecycle = { onOpen: null, onClose: null };
              return rpc('settings-clear');
            },
            open: () => rpc('settings-open'),
          }),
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
          limits: { get: (source, options) => rpc('limits.get', source, options) },
          llm: Object.freeze({
            models(options = {}) {
              const { signal, ...rest } = options && typeof options === 'object' ? options : {};
              const reqId = ++next;
              return runWithLlmSignal(reqId, signal, () => rpc('llm.models', reqId, rest));
            },
            chat(options = {}) {
              if (!options || typeof options !== 'object' || Array.isArray(options)) {
                return Promise.reject(new TypeError('ожидается объект параметров llm'));
              }
              const { signal, onDelta, onEvent, ...rest } = options;
              const reqId = ++next;
              return runWithLlmSignal(reqId, signal, () => rpc('llm.chat', reqId, rest));
            },
            stream(options = {}, onDeltaArg = null) {
              if (!options || typeof options !== 'object' || Array.isArray(options)) {
                return Promise.reject(new TypeError('ожидается объект параметров llm'));
              }
              const { signal, onDelta, onEvent, ...rest } = options;
              const handleDelta = typeof onDeltaArg === 'function' ? onDeltaArg : (typeof onDelta === 'function' ? onDelta : null);
              const handleEvent = typeof onEvent === 'function' ? onEvent : null;
              const reqId = ++next;
              llmStreams.set(reqId, { onDelta: handleDelta, onEvent: handleEvent });
              return runWithLlmSignal(reqId, signal, () => rpc('llm.stream', reqId, rest)).finally(() => {
                llmStreams.delete(reqId);
              });
            },
          }),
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
  const llmControllers = new Map();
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
      case 'sidebar-set': {
        if (!handle.sidebar) throw new Error('боковая панель недоступна');
        if (!first || typeof first !== 'object' || !Array.isArray(first.buttons)) {
          throw new Error('неверный формат строки сайдбара');
        }
        const buttons = first.buttons.map((b) => {
          const key = String(b.key ?? '');
          return {
            ...b,
            onActivate: b.hasActivate
              ? () => worker.postMessage({ sidebarAction: { key, secondary: false } })
              : undefined,
            onSecondaryActivate: b.hasSecondaryActivate
              ? () => worker.postMessage({ sidebarAction: { key, secondary: true } })
              : undefined,
          };
        });
        handle.sidebar.setRow({
          buttons,
          ...(first.hasNotifications ? { notifications: first.notifications } : {}),
        });
        return;
      }
      case 'sidebar-notifications':
        if (!handle.sidebar) throw new Error('боковая панель недоступна');
        handle.sidebar.setNotifications(first);
        return;
      case 'sidebar-clear':
        handle.sidebar?.clearRow();
        return;
      case 'settings-set': {
        if (!handle.settings) throw new Error('вкладка настроек недоступна');
        if (!first || typeof first !== 'object' || !Array.isArray(first.controls)) {
          throw new Error('неверный формат вкладки настроек');
        }
        const controls = first.controls.map((c) => {
          const key = String(c.key ?? '');
          return {
            ...c,
            onChange: c.hasChange ? (val) => worker.postMessage({ settingsAction: { key, kind: 'onChange', value: val } }) : undefined,
            onInput: c.hasInput ? (val) => worker.postMessage({ settingsAction: { key, kind: 'onInput', value: val } }) : undefined,
            onSubmit: c.hasSubmit ? (val) => worker.postMessage({ settingsAction: { key, kind: 'onSubmit', value: val } }) : undefined,
            onActivate: c.hasActivate ? () => worker.postMessage({ settingsAction: { key, kind: 'onActivate' } }) : undefined,
          };
        });
        const footer = Array.isArray(first.footer)
          ? first.footer.map((b) => {
              const key = String(b.key ?? '');
              return {
                ...b,
                onActivate: b.hasActivate ? () => worker.postMessage({ settingsAction: { key, kind: 'onActivate' } }) : undefined,
              };
            })
          : undefined;
        handle.settings.setTab({
          ...(first.title ? { title: first.title } : {}),
          controls,
          ...(footer?.length ? { footer } : {}),
          ...(first.hasOpen ? { onOpen: () => worker.postMessage({ settingsAction: { kind: 'open' } }) } : {}),
          ...(first.hasClose ? { onClose: () => worker.postMessage({ settingsAction: { kind: 'close' } }) } : {}),
        });
        return;
      }
      case 'settings-clear':
        handle.settings?.clearTab();
        return;
      case 'settings-open':
        handle.settings?.open();
        return;
      case 'files.list': return handle.files.list(first);
      case 'files.read': return handle.files.read(first);
      case 'files.mkdir': return handle.files.mkdir(first);
      case 'files.upload': return handle.files.upload(first, second);
      case 'dialogs.list': return handle.dialogs.list();
      case 'dialogs.history': return handle.dialogs.history(first, second);
      case 'dialogs.create': return handle.dialogs.create(first);
      case 'dialogs.send': return handle.dialogs.send(first, second);
      case 'limits.get': return handle.limits.get(first, second);
      case 'llm.abort': {
        const ctrl = llmControllers.get(first);
        if (ctrl) {
          llmControllers.delete(first);
          ctrl.abort();
        }
        return;
      }
      case 'llm.models': {
        const hasId = Number.isSafeInteger(first);
        const opts = hasId ? second : first;
        const ctrl = new AbortController();
        if (hasId) llmControllers.set(first, ctrl);
        try {
          return await handle.llm.models({ ...(opts && typeof opts === 'object' ? opts : {}), signal: ctrl.signal });
        } finally {
          if (hasId) llmControllers.delete(first);
        }
      }
      case 'llm.chat': {
        const hasId = Number.isSafeInteger(first);
        const opts = hasId ? second : first;
        const ctrl = new AbortController();
        if (hasId) llmControllers.set(first, ctrl);
        try {
          return await handle.llm.chat({ ...(opts && typeof opts === 'object' ? opts : {}), signal: ctrl.signal });
        } finally {
          if (hasId) llmControllers.delete(first);
        }
      }
      case 'llm.stream': {
        const hasId = Number.isSafeInteger(first);
        const opts = hasId ? second : first;
        const ctrl = new AbortController();
        if (hasId) llmControllers.set(first, ctrl);
        try {
          return await handle.llm.stream({
            ...(opts && typeof opts === 'object' ? opts : {}),
            signal: ctrl.signal,
            onEvent(event) {
              if (!ctrl.signal.aborted && hasId) {
                worker.postMessage({ llmStream: first, event });
              }
            },
          });
        } finally {
          if (hasId) llmControllers.delete(first);
        }
      }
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
      handle.sidebar?.clearRow();
      handle.settings?.clearTab();
      for (const ctrl of llmControllers.values()) {
        try { ctrl.abort(); } catch {}
      }
      llmControllers.clear();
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
        const payload = { n: data.n, error: err?.message ? String(err.message) : String(err) };
        if (err && typeof err === 'object') {
          if (Number.isInteger(err.status)) payload.status = err.status;
          if (err.data && typeof err.data === 'object') {
            try { payload.data = JSON.parse(JSON.stringify(err.data)); } catch {}
          }
        }
        worker.postMessage(payload);
      }
    };
    worker.postMessage({ id: handle.id, name: handle.name, available: handle.native.available, views: handle.webview.available, url: source(code) });
  });
}
