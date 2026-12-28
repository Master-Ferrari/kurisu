import { StringDecoder } from 'node:string_decoder';
import { randomUUID } from 'node:crypto';
import { PLUGIN_ID_RE } from './plugins-registry.mjs';

import { shortDescription } from './public/modules/mcp-descriptions.js';

const NAME = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const TOOL = /^[A-Za-z0-9_.-]{1,64}$/;
const TTL = 60_000;

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

function describe(tools) {
  if (!Array.isArray(tools) || !tools.length || tools.length > 64 ||
      Buffer.byteLength(JSON.stringify(tools)) > 256 * 1024) fail('нужно от 1 до 64 инструментов, до 256 КИБ');
  const names = new Set();
  return tools.map(tool => {
    const { name, description, inputSchema, readOnly } = tool || {};
    if (typeof name !== 'string' || !TOOL.test(name) || names.has(name) ||
        inputSchema?.type !== 'object' || typeof description !== 'string') fail('неверное описание инструмента');
    names.add(name);
    return { name, description, inputSchema, annotations: { readOnlyHint: readOnly === true } };
  });
}

export function createPluginMcps({ db, eventBus, getClientId, clock = Date.now }) {
  // A registration lives only as long as its particular plugin instance.
  // Different devices share the picker entry but a call executes exactly once.
  const providers = new Map();
  function remove(p) {
    providers.delete(p.key);
    for (const call of p.calls.values()) call.finish({ error: 'плагин отключён' });
  }
  function sweep() {
    for (const p of providers.values()) if (clock() - p.seen > TTL) remove(p);
  }
  const interval = setInterval(sweep, TTL);
  interval.unref();
  function forOwner(owner) {
    sweep();
    return [...providers.values()].filter(p => p.owner === owner);
  }
  function list(owner, clientId) {
    const entries = new Map();
    for (const p of forOwner(owner)) {
      if (p.localOnly && p.clientId !== clientId) continue;
      const { bindingId, name, description } = p;
      entries.set(bindingId + '/' + name, { bindingId, name, ...(description && { description }) });
    }
    return [...entries.values()];
  }
  function api(owner, req) {
    if (!owner || req?.owner !== owner) fail('сменился аккаунт', 403);
    const { action, key } = req;
    if (action === 'list') return { servers: list(owner, req.clientId) };
    sweep();
    if (action === 'register') {
      const { id, name, clientId } = req;
      if (typeof id !== 'string' || !PLUGIN_ID_RE.test(id) || typeof name !== 'string' ||
          !NAME.test(name) || ['pc', 'amadeus', 'plugins', 'clients', 'pages', 'mcp'].includes(name) ||
          typeof clientId !== 'string' || !/^[\w-]{1,80}$/.test(clientId)) fail('неверное имя мсп или плагина');
      if (id === 'localhost' && req.localOnly !== true) fail('обнови Amadeus и заверши установку localhost');
      const tools = describe(req.tools);
      const description = shortDescription(req.description);
      if (req.description != null && !description) fail('описание мсп — от 1 до 30 слов (до 240 символов)');
      const bindingId = 'plugin:' + id;
      const all = forOwner(owner);
      const previous = all.find(p => p.bindingId === bindingId && p.clientId === clientId && p.name === name);
      if (previous) remove(previous);
      else if (all.length >= 128) fail('слишком много активных мсп');
      const lease = randomUUID();
      providers.set(lease, { key: lease, owner, bindingId, name, description, clientId, tools,
        localOnly: req.localOnly === true || id === 'localhost', seen: clock(), calls: new Map() });
      return { key: lease };
    }
    const p = providers.get(key);
    if (!p || p.owner !== owner) fail('регистрация мсп истекла', 410);
    if (action === 'remove') {
      remove(p);
      return {};
    }
    p.seen = clock();
    if (action === 'poll') {
      const calls = [];
      for (const call of p.calls.values()) {
        if (!call.sent) {
          call.sent = true;
          calls.push(call.payload);
        }
      }
      return { calls };
    }
    if (action === 'reply') {
      const call = p.calls.get(req.callId);
      if (!call?.sent) fail('вызов завершён', 410);
      call.finish({ result: req.result, error: req.error });
      return {};
    }
    fail('неизвестная команда мсп');
  }

  function provider(scope) {
    const { owner, sessionKey, bindingId, mcpName, deviceId } = scope;
    const session = db.getSession(sessionKey, owner);
    if (!session?.mcps?.some(m => m.bindingId === bindingId && m.name === mcpName)) return null;
    const p = forOwner(owner).find(item => item.bindingId === bindingId && item.name === mcpName &&
      item.clientId === deviceId);
    return p && { p, session };
  }
  function resolve(owner, item, sessionKey) {
    const all = forOwner(owner).filter(p => p.bindingId === item.bindingId && p.name === item.name);
    const clientId = getClientId(sessionKey);
    const p = all.find(entry => entry.clientId === clientId) || all.filter(entry => !entry.localOnly).at(-1);
    return p && { ...item, deviceId: p.clientId, deviceLabel: item.bindingId.slice(7), transport: 'plugin' };
  }

  function serve(scope, socket, head) {
    const inflight = new Map();
    const send = (id, body) => {
      if (!socket.destroyed) socket.write(JSON.stringify({ jsonrpc: '2.0', id, ...body }) + '\n');
    };
    async function handle({ id, method, params }) {
      if (method === 'notifications/cancelled') {
        inflight.get(params?.requestId)?.finish({ cancelled: true });
        return;
      }
      if (id == null) return;
      const error = (code, message) => send(id, { error: { code, message } });
      const result = data => send(id, { result: data });
      const current = provider(scope);
      if (!current) return error(-32000, 'мсп плагина недоступен');
      const { p, session } = current;
      if (method === 'initialize') return result({
        protocolVersion: params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} }, serverInfo: { name: p.name, version: '1.0.0', description: p.description || p.name },
      });
      if (method === 'ping') return result({});
      const tools = p.tools.filter(t => !session.readOnly || t.annotations.readOnlyHint);
      if (method === 'tools/list') return result({ tools });
      if (method !== 'tools/call') return error(-32601, 'метод не поддерживается');
      if (!tools.some(tool => tool.name === params?.name)) return error(-32602, 'инструмент недоступен');
      if (inflight.has(id) || p.calls.size >= 16) return error(-32000, 'мсп занят');
      const callId = randomUUID();
      const reply = await new Promise(resolve => {
        const call = {
          payload: { callId, name: params.name, args: params.arguments ?? {} },
          finish(value) {
            clearTimeout(timer);
            p.calls.delete(callId);
            inflight.delete(id);
            resolve(value);
          },
        };
        const timer = setTimeout(() => call.finish({ error: 'плагин не ответил за 60 секунд' }), 60_000);
        p.calls.set(callId, call);
        inflight.set(id, call);
        // SSE carries no arguments or credentials. Only the registering client
        // can pick up work with its owner-scoped, short-lived registration.
        eventBus.broadcast(p.owner, 'plugins', { action: 'mcp-wake', targetClientId: p.clientId,
          id: p.bindingId.slice(7), name: p.name });
      });
      if (reply.cancelled) return;
      if (reply.error) return result({ isError: true, content: [{ type: 'text', text: String(reply.error) }] });
      if (Array.isArray(reply.result?.content)) return result(reply.result);
      result({ content: [{ type: 'text', text: typeof reply.result === 'string' ?
        reply.result : JSON.stringify(reply.result ?? null) }] });
    }
    let buffer = '';
    socket.setTimeout(0);
    socket.on('error', () => socket.destroy());
    socket.on('close', () => {
      for (const call of inflight.values()) call.finish({ cancelled: true });
    });
    const decoder = new StringDecoder('utf8');
    socket.on('end', () => socket.end());
    socket.on('data', chunk => {
      buffer += decoder.write(chunk);
      if (buffer.length > 1024 * 1024) return socket.destroy();
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end).trim();
        buffer = buffer.slice(end + 1);
        if (!line) continue;
        let req;
        try { req = JSON.parse(line); } catch { socket.destroy(); return; }
        handle(req).catch(() => socket.destroy());
      }
    });
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: amadeus-mcp\r\n\r\n');
    if (head?.length) socket.unshift(head);
    socket.resume();
  }
  return { api, list, resolve, serve, shutdown() {
    clearInterval(interval);
    for (const p of providers.values()) remove(p);
  } };
}
