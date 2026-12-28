// A server belongs to the live plugin instance. Reloading its JS replaces
// the handlers without changing saved chat/project bindings.
export function createPluginMcp(id, host, rec) {
  const owner = String(host.getOwner?.() || '');
  const clientId = host.getClientId?.();
  const registrations = new Map();
  let stopped = false;
  function request(action, fields) {
    return host.api('/app/api/plugins/mcp', {
      method: 'POST', body: JSON.stringify({ owner, action, ...fields }),
      ...(action === 'remove' ? { keepalive: true } : {}),
    });
  }
  rec.cleanups.add(() => {
    stopped = true;
    for (const entry of registrations.values()) entry.close();
  });
  rec.wakeMcp = name => registrations.get(name)?.wake();
  rec.listMcps = () => [...registrations.values()].filter(entry => entry.ready).map(entry => entry.server);

  async function register({ name = id, description, tools } = {}) {
    if (!clientId || !owner || stopped || String(host.getOwner()) !== owner) throw new Error('нет активной сессии');
    if (typeof name !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(name) ||
        ['pc', 'amadeus', 'plugins', 'clients', 'pages', 'mcp'].includes(name) || registrations.has(name)) throw new Error('имя мсп занято или недопустимо');
    if (!Array.isArray(tools) || !tools.length) throw new Error('нужен список инструментов');
    const handlers = new Map();
    const descriptions = tools.map(tool => {
      if (typeof tool.handler !== 'function' || handlers.has(tool.name)) throw new Error('неверный обработчик инструмента');
      handlers.set(tool.name, tool.handler);
      return {
        name: tool.name, description: tool.description || '', readOnly: tool.readOnly === true,
        inputSchema: tool.inputSchema || { type: 'object', properties: {} },
      };
    });

    let key, timer, polling = false, again = false;
    const controller = new AbortController();
    const active = () => !stopped && !controller.signal.aborted && String(host.getOwner()) === owner;
    const remove = lease => request('remove', { key: lease }).catch(() => {});
    function close() {
      if (controller.signal.aborted) return;
      clearInterval(timer);
      controller.abort();
      registrations.delete(name);
      if (!stopped) host.draw?.();
      if (key) return remove(key);
    }
    async function publish() {
      const response = await request('register', { id, clientId, name, description, tools: descriptions, localOnly: Boolean(rec.managed) });
      if (!active()) return remove(response.key);
      key = response.key;
    }
    async function invoke(lease, call) {
      const reply = { key: lease, callId: call.callId };
      try {
        const handler = handlers.get(call.name);
        if (!handler) throw new Error('инструмент недоступен');
        const value = await handler(call.args, { signal: controller.signal });
        const json = JSON.stringify(value ?? null);
        if (new Blob([json]).size > 1900000) throw new Error('слишком большой ответ мсп');
        reply.result = JSON.parse(json);
      } catch (err) {
        reply.error = String(err?.message || err).slice(0, 2000);
      }
      if (active() && key === lease) await request('reply', reply);
    }
    async function wake() {
      if (!active() || !key) return;
      if (polling) { again = true; return; }
      polling = true;
      try {
        const { calls } = await request('poll', { key });
        if (active()) for (const call of calls) void invoke(key, call).catch(console.error);
      } catch (err) {
        if (active() && err.status === 410) await publish().catch(console.error);
      } finally {
        polling = false;
        if (again) { again = false; void wake(); }
      }
    }
    const entry = { close, wake, ready: false, server: { name, description } };
    registrations.set(name, entry);
    try {
      await publish();
      if (active()) {
        entry.ready = true;
        timer = setInterval(wake, 15000);
        host.draw?.();
        void wake();
      }
      return close;
    } catch (err) {
      close();
      throw err;
    }
  }
  return Object.freeze({ register });
}
