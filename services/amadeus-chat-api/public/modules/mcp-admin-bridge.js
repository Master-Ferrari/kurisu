// Desktop frontend bridge for the built-in `mcp` Amadeus server.
// Allows an agent (when explicitly granted the `mcp` built-in MCP in a chat)
// to inspect, configure, and test local MCP servers on this Amadeus Desktop PC.

export function createMcpAdminBridge({
  api,
  getNative,
  getOwner,
  getClientId,
  getPcMount,
  getPlatform,
  onLocalMcpsChanged,
}) {
  let key = '';
  let regOwner = '';
  let timer = null;
  let polling = false;
  let again = false;
  let stopped = false;
  let registering = null;
  let lastMeta = '';

  const currentMeta = () => {
    const mount = getPcMount?.() || {};
    return {
      bindingId: String(mount.bindingId || '').trim(),
      deviceId: String(mount.deviceId || '').trim(),
      deviceLabel: String(mount.deviceLabel || '').trim(),
      platform: String(getPlatform?.() || '').trim(),
    };
  };

  function request(action, fields, opts = {}) {
    const owner = String(getOwner?.() || '');
    return api('/app/api/mcp-admin', {
      method: 'POST',
      body: JSON.stringify({ owner, action, ...fields }),
      ...(opts.keepalive ? { keepalive: true } : {}),
    });
  }

  async function unregister(keepalive = false) {
    const oldKey = key;
    const oldOwner = regOwner;
    key = '';
    regOwner = '';
    lastMeta = '';
    if (timer) {
      clearInterval(timer);
      timer = null;
    }
    if (!oldKey || !oldOwner) return;
    try {
      await api('/app/api/mcp-admin', {
        method: 'POST',
        body: JSON.stringify({ owner: oldOwner, action: 'unregister', key: oldKey }),
        ...(keepalive ? { keepalive: true } : {}),
      });
    } catch {}
  }

  async function ensureRegistered() {
    const native = getNative?.();
    const owner = String(getOwner?.() || '');
    const clientId = String(getClientId?.() || '');
    if (stopped || !native?.listMcpServers || !owner || !clientId) {
      if (key) void unregister(false);
      return false;
    }
    if (key && regOwner === owner) {
      const meta = currentMeta();
      const sig = JSON.stringify(meta);
      if (sig !== lastMeta) {
        lastMeta = sig;
        request('update', { key, ...meta }).catch((err) => {
          if (err?.status === 410) {
            key = '';
            void ensureRegistered();
          }
        });
      }
      return true;
    }
    if (key && regOwner !== owner) {
      await unregister(false);
    }
    if (registering) return registering;
    registering = (async () => {
      try {
        const meta = currentMeta();
        const res = await request('register', { clientId, ...meta });
        if (stopped || String(getOwner?.() || '') !== owner) {
          if (res?.key) {
            api('/app/api/mcp-admin', {
              method: 'POST',
              body: JSON.stringify({ owner, action: 'unregister', key: res.key }),
            }).catch(() => {});
          }
          return false;
        }
        key = String(res?.key || '');
        regOwner = owner;
        lastMeta = JSON.stringify(meta);
        if (key && !timer) {
          timer = setInterval(() => {
            void wake();
          }, 15_000);
        }
        return Boolean(key);
      } catch {
        return false;
      } finally {
        registering = null;
      }
    })();
    return registering;
  }

  async function runOp(op, params = {}) {
    const native = getNative?.();
    if (!native?.listMcpServers) {
      throw new Error('управление локальными мсп доступно только в десктоп-приложении Amadeus');
    }
    if (op === 'list') {
      const servers = await native.listMcpServers();
      return { servers: Array.isArray(servers) ? servers : [] };
    }
    if (op === 'save') {
      if (!native.saveMcpServer) throw new Error('метод saveMcpServer недоступен в этой сборке');
      const list = await native.saveMcpServer(params.config || {}, String(params.previousName || ''));
      const servers = Array.isArray(list) ? list : [];
      onLocalMcpsChanged?.(servers);
      return { servers };
    }
    if (op === 'delete') {
      if (!native.deleteMcpServer) throw new Error('метод deleteMcpServer недоступен в этой сборке');
      const list = await native.deleteMcpServer(String(params.name || ''));
      const servers = Array.isArray(list) ? list : [];
      onLocalMcpsChanged?.(servers);
      return { servers };
    }
    if (op === 'toggle') {
      if (!native.toggleMcpServer) throw new Error('метод toggleMcpServer недоступен в этой сборке');
      const list = await native.toggleMcpServer(String(params.name || ''), Boolean(params.enabled));
      const servers = Array.isArray(list) ? list : [];
      onLocalMcpsChanged?.(servers);
      return { servers };
    }
    if (op === 'import_json') {
      if (!native.importMcpJson) throw new Error('метод importMcpJson недоступен в этой сборке');
      const list = await native.importMcpJson(String(params.json || ''));
      const servers = Array.isArray(list) ? list : [];
      onLocalMcpsChanged?.(servers);
      return { servers };
    }
    if (op === 'export_json') {
      if (!native.exportMcpJson) throw new Error('метод exportMcpJson недоступен в этой сборке');
      const json = await native.exportMcpJson();
      return { json: typeof json === 'string' ? json : '' };
    }
    if (op === 'test') {
      if (!native.testMcpServer) throw new Error('метод testMcpServer недоступен в этой сборке');
      const result = await native.testMcpServer(params.config || {});
      return result || { ok: false, error: 'пустой ответ проверки' };
    }
    throw new Error(`неизвестная операция mcp-admin: ${op}`);
  }

  async function invokeCall(lease, call) {
    const reply = { key: lease, callId: call.callId };
    try {
      reply.result = await runOp(call.op, call.params || {});
    } catch (err) {
      reply.error = String(err?.message || err || 'ошибка выполнения').slice(0, 2000);
    }
    if (!stopped && key === lease) {
      await request('reply', reply).catch(() => {});
    }
  }

  async function wake() {
    if (stopped) return;
    if (!key) {
      const ok = await ensureRegistered();
      if (!ok) return;
    }
    if (polling) {
      again = true;
      return;
    }
    polling = true;
    const lease = key;
    try {
      const meta = currentMeta();
      lastMeta = JSON.stringify(meta);
      const res = await request('poll', { key: lease, ...meta });
      const calls = Array.isArray(res?.calls) ? res.calls : [];
      for (const call of calls) {
        void invokeCall(lease, call);
      }
    } catch (err) {
      if (err?.status === 410 && key === lease) {
        key = '';
        void ensureRegistered();
      }
    } finally {
      polling = false;
      if (again && !stopped) {
        again = false;
        void wake();
      }
    }
  }

  function handleSseEvent(payload) {
    if (!payload || typeof payload !== 'object') return;
    if (payload.action !== 'wake') return;
    const myClientId = String(getClientId?.() || '');
    if (payload.targetClientId && myClientId && payload.targetClientId !== myClientId) return;
    void wake();
  }

  function sync() {
    if (stopped) return;
    void ensureRegistered();
  }

  function stop(keepalive = false) {
    stopped = true;
    void unregister(keepalive);
  }

  return { sync, wake, handleSseEvent, stop };
}
