// Only the host owns credentials, constructs URLs and enforces manifest permissions.
function splitPath(path) {
  if (typeof path !== 'string' || !path || /[\\:\x00-\x1f]/.test(path) ||
      path.split('/').some(part => !part || part === '.' || part === '..' || part === '.uploading')) {
    throw new TypeError('нужен относительный путь в личном хранилище');
  }
  const pos = path.lastIndexOf('/');
  return [pos < 0 ? '.' : path.slice(0, pos), path.slice(pos + 1)];
}

function fileInfo({ name, relPath, size, mime, kind, mtime }) {
  return { name, relPath, size, mime, kind, mtime };
}

function dialogInfo({ key, title, engine, model, createdAt, updatedAt, pinned, unread, hasActiveRun }) {
  return { key, title, engine, model, createdAt, updatedAt, pinned, unread, hasActiveRun };
}

export function pluginAccount(id, owner, host, check, signal, { enforcedPermissions = null, approvedPermissions = null } = {}) {
  async function allow(scope) {
    check();
    if (enforcedPermissions && !enforcedPermissions.has(scope)) {
      throw new Error('нет разрешения плагина: ' + scope);
    }
    if (approvedPermissions && !approvedPermissions.has(scope)) {
      throw new Error('доступ плагина запрещён');
    }
  }

  async function request(path, body) {
    check();
    const result = await host.api('/app/api/' + path, body === undefined
      ? { signal } : { method: 'POST', body: JSON.stringify(body), signal });
    check();
    return result;
  }

  async function directory(path) {
    if (path !== '.') splitPath(path);
    const data = await request('storage/list?root=cloud&path=' + encodeURIComponent(path));
    if (data.currentRel !== path) throw new Error('папка недоступна');
    return data;
  }

  const files = Object.freeze({
    async list(path = '.') {
      await allow('files.read');
      const { currentRel, parentRel, dirs, files, usage } = await directory(path);
      return { currentRel, parentRel, dirs, files: files.map(fileInfo), usage };
    },
    async read(path) {
      const [parent] = splitPath(path);
      await allow('files.read');
      const file = (await directory(parent)).files.find(item => item.relPath === path);
      if (!file || !/^\/app\/api\/media\/[a-f0-9]+$/i.test(file.url)) throw new Error('файл недоступен');
      check();
      const response = await fetch(file.url, { credentials: 'include', signal, redirect: 'error' });
      if (!response.ok) throw new Error('не удалось прочитать файл');
      const bytes = await response.arrayBuffer();
      check();
      return bytes;
    },
    async mkdir(path) {
      const [parentRel, name] = splitPath(path);
      await allow('files.write');
      return request('storage/mkdir', { parentRel, name });
    },
    async upload(path, data) {
      const [parent, name] = splitPath(path);
      if (typeof data !== 'string' && !(data instanceof Blob) &&
          !(data instanceof ArrayBuffer) && !ArrayBuffer.isView(data)) throw new TypeError('нужен текст или байты');
      await allow('files.write');
      if (parent !== '.') await directory(parent);
      check();
      const file = new File([data], name, { type: data instanceof Blob ? data.type : '' });
      // "." selects the default dated uploads folder, "./" selects the account root.
      const result = await host.uploadFileChunked(file, {
        targetDir: parent === '.' ? './' : parent, recordArtifact: false, signal,
      });
      check();
      return fileInfo(result.file);
    },
  });

  function validKey(key) {
    return typeof key === 'string' && /^v3:(agy|codex|claude):[1-9]\d{0,18}:[a-z0-9_-]+$/.test(key)
      && key.split(':')[2] === owner;
  }
  function required(value, max) {
    if (typeof value !== 'string' || !value.trim() || value.length > max) throw new TypeError('некорректный текст');
    return value;
  }
  async function sessions() {
    const { sessions } = await request('sessions');
    return sessions.filter(s => validKey(s.key) && !s.tgLinked && !s.tgThreadId);
  }
  async function find(key) {
    if (validKey(key)) {
      const session = (await sessions()).find(s => s.key === key);
      if (session) return session;
    }
    throw new Error('диалог недоступен');
  }

  const dialogs = Object.freeze({
    async list() {
      await allow('dialogs.read');
      return (await sessions()).map(dialogInfo);
    },
    async history(key, limit = 100) {
      if (!Number.isInteger(limit) || limit < 1 || limit > 600) throw new RangeError('нужно от 1 до 600 сообщений');
      await allow('dialogs.read');
      await find(key);
      const { messages } = await request('sessions/history?key=' + encodeURIComponent(key) + '&limit=' + limit);
      return messages.map(({ entryId, role, text, timestamp, status }) => ({ entryId, role, text, timestamp, status }));
    },
    async create({ title = '', engine } = {}) {
      if (engine !== undefined && engine !== 'agy' && engine !== 'codex' && engine !== 'claude') throw new TypeError('неизвестный движок');
      if (title !== '') required(title, 120);
      await allow('dialogs.create');
      const { session } = await request('sessions', {
        title, engine, mirrorTelegram: false, autoApprove: false, workspace: { mode: 'none' }, mcps: [],
      });
      return dialogInfo(session);
    },
    async send(key, message) {
      required(message, 32768);
      await allow('dialogs.read');
      await allow('dialogs.send');
      await find(key);
      const { runId, queued, entryId } = await request('sessions/send', {
        sessionKey: key, message, clearDraft: false,
      });
      return { runId, queued, entryId };
    },
  });

  const limits = Object.freeze({
    async get(source = 'all', options = null) {
      if (!['all', 'personal', 'codex', 'agy', 'claude', 'whisper', 'groq'].includes(source)) throw new TypeError('неизвестный источник');
      let nodeQuery = '';
      if (options && typeof options === 'object' && options.nodeId !== undefined && options.nodeId !== null && options.nodeId !== '') {
        const nid = String(options.nodeId);
        if (!/^[a-z0-9_-]{1,24}$/i.test(nid)) throw new TypeError('некорректный идентификатор ноды');
        nodeQuery = 'nodeId=' + encodeURIComponent(nid);
      }
      await allow('limits');
      const params = [];
      if (source !== 'all') params.push('source=' + source);
      if (nodeQuery) params.push(nodeQuery);
      return request(params.length ? 'limits?' + params.join('&') : 'limits');
    },
  });
  function combineSignals(userSignal) {
    if (!userSignal) return signal;
    if (typeof AbortSignal !== 'undefined' && typeof AbortSignal.any === 'function') {
      return AbortSignal.any([signal, userSignal]);
    }
    const controller = new AbortController();
    const abort = () => controller.abort();
    if (signal.aborted || userSignal.aborted) {
      controller.abort();
    } else {
      signal.addEventListener('abort', abort, { once: true });
      userSignal.addEventListener('abort', abort, { once: true });
    }
    return controller.signal;
  }

  function cleanLlmOptions(options) {
    if (!options || typeof options !== 'object' || Array.isArray(options)) {
      throw new TypeError('ожидается объект параметров llm');
    }
    const { onDelta, onEvent, signal: userSignal, ...payload } = options;
    return { payload, onDelta, onEvent, userSignal };
  }

  function stripOk(data) {
    if (!data || typeof data !== 'object') return data;
    const { ok, ...rest } = data;
    return rest;
  }

  const llm = Object.freeze({
    async models({ refresh = false, signal: userSignal } = {}) {
      await allow('llm');
      check();
      const url = refresh ? '/app/api/plugins/llm/models?refresh=1' : '/app/api/plugins/llm/models';
      const data = await host.api(url, { signal: combineSignals(userSignal) });
      check();
      return stripOk(data);
    },
    async chat(options = {}) {
      const { payload, userSignal } = cleanLlmOptions(options);
      await allow('llm');
      check();
      const data = await host.api('/app/api/plugins/llm/chat', {
        method: 'POST',
        body: JSON.stringify(payload),
        signal: combineSignals(userSignal),
      });
      check();
      return stripOk(data);
    },
    async stream(options = {}, onDeltaArg = null) {
      const { payload, onDelta, onEvent, userSignal } = cleanLlmOptions(options);
      const handleDelta = typeof onDeltaArg === 'function' ? onDeltaArg : (typeof onDelta === 'function' ? onDelta : null);
      const handleEvent = typeof onEvent === 'function' ? onEvent : null;
      await allow('llm');
      check();
      const reqSignal = combineSignals(userSignal);
      const fetchFn = host.fetch || globalThis.fetch;
      const response = await fetchFn('/app/api/plugins/llm/stream', {
        method: 'POST',
        credentials: 'include',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload),
        signal: reqSignal,
        redirect: 'error',
      });
      check();
      if (!response.ok) {
        const data = await response.json().catch(() => ({}));
        const err = new Error(data.error || `HTTP ${response.status}`);
        err.status = response.status;
        err.data = data;
        throw err;
      }
      if (!response.body) throw new Error('пустой поток ответа llm');
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = '';
      let finalResult = null;
      const processLine = (rawLine) => {
        const line = rawLine.trim();
        if (!line || line.startsWith(':') || !line.startsWith('data:')) return;
        const raw = line.slice(5).trim();
        if (!raw) return;
        let ev;
        try {
          ev = JSON.parse(raw);
        } catch {
          return;
        }
        check();
        if (ev.type === 'error') {
          const err = new Error(ev.error || 'ошибка потока llm');
          err.status = ev.status || 502;
          err.data = ev;
          throw err;
        }
        handleEvent?.(ev);
        if (ev.type === 'delta') {
          handleDelta?.(ev);
        } else if (ev.type === 'done') {
          const { type, ...rest } = ev;
          finalResult = rest;
        }
      };
      try {
        while (true) {
          const { value, done } = await reader.read();
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const lines = buffer.split(/\r?\n/);
          buffer = lines.pop() || '';
          for (const line of lines) processLine(line);
        }
        buffer += decoder.decode();
        if (buffer.trim()) {
          for (const line of buffer.split(/\r?\n/)) processLine(line);
        }
      } finally {
        try {
          reader.releaseLock();
        } catch {}
      }
      check();
      if (!finalResult) throw new Error('поток llm завершился без результата');
      return finalResult;
    },
  });

  return { files, dialogs, limits, llm };
}
