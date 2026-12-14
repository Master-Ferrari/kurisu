// Only the host owns credentials, constructs URLs and asks for permissions.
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
  const grants = new Map();
  async function allow(scope, detail = '') {
    check();
    if (enforcedPermissions && !enforcedPermissions.has(scope)) {
      throw new Error('нет разрешения плагина: ' + scope);
    }
    if (approvedPermissions) {
      if (!approvedPermissions.has(scope)) throw new Error('доступ плагина запрещён');
      return;
    }
    // Concurrent calls share one prompt, except sends which always need fresh consent.
    let pending = grants.get(scope);
    if (!pending) {
      pending = Promise.resolve(host.requestPluginAccess?.(id, scope, detail, signal));
      if (scope !== 'dialogs.send') grants.set(scope, pending);
    }
    const accepted = await pending;
    check();
    if (accepted !== true) throw new Error('доступ плагина запрещён');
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
    return typeof key === 'string' && /^v3:(agy|codex):[1-9]\d{0,18}:[a-z0-9_-]+$/.test(key)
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
      if (engine !== undefined && engine !== 'agy' && engine !== 'codex') throw new TypeError('неизвестный движок');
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
      const session = await find(key);
      await allow('dialogs.send', session.title + '\n' + key + '\n\n' + message);
      await find(key);
      const { runId, queued, entryId } = await request('sessions/send', {
        sessionKey: key, message, clearDraft: false,
      });
      return { runId, queued, entryId };
    },
  });

  const limits = Object.freeze({
    async get(source = 'all') {
      if (!['all', 'personal', 'codex', 'agy', 'whisper'].includes(source)) throw new TypeError('неизвестный источник');
      await allow('limits');
      return request(source === 'all' ? 'limits' : 'limits?source=' + source);
    },
  });
  return { files, dialogs, limits };
}
