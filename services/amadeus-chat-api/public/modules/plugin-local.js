const limit = 128 * 1024 ** 2;
let storage;

function open() {
  if (!storage) storage = new Promise((resolve, reject) => {
    const req = indexedDB.open('amadeus.plugin.sqlite.v1', 1);
    req.onupgradeneeded = () => {
      req.result.createObjectStore('data');
      req.result.createObjectStore('info');
    };
    req.onerror = () => { storage = null; reject(req.error); };
    req.onsuccess = () => resolve(req.result);
  });
  return storage;
}

// Compare the revision in the same transaction as the write. Two tabs must
// never silently overwrite one another's updates.
async function access(key, { read = false, snapshot, expected } = {}) {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(['data', 'info'], snapshot ? 'readwrite' : 'readonly');
    const info = tx.objectStore('info');
    const data = tx.objectStore('data');
    const get = info.get(key);
    const content = read && data.get(key);
    let usage;
    get.onsuccess = () => {
      usage = get.result || { bytes: 0, revision: 0, limit };
      if (!snapshot) return;
      if (usage.revision !== expected) {
        reject(new Error('база изменена в другой вкладке, повторите запрос'));
        tx.abort();
        return;
      }
      usage = { bytes: snapshot.byteLength, revision: expected + 1, limit };
      data.put(snapshot, key);
      info.put(usage, key);
    };
    tx.onabort = () => reject(tx.error || new Error('запись отменена'));
    tx.oncomplete = () => resolve({ usage, bytes: content ? content.result : undefined });
  });
}

export function createLocalDb(key, cleanups, check) {
  let tail = Promise.resolve();
  let worker, cancel;
  cleanups.add(() => {
    cancel?.(new Error('плагин отключён'));
    worker?.terminate();
  });
  async function execute({ action, sql, params }) {
    check();
    if (action !== 'query') return (await access(key)).usage;
    const { usage, bytes } = await access(key, { read: true });
    check();
    worker ??= new Worker(new URL('./plugin-sql-worker.js', import.meta.url));
    let timer;
    try {
      const { rows, error, snapshot } = await new Promise((resolve, reject) => {
        cancel = reject;
        worker.onmessage = e => resolve(e.data);
        worker.onerror = () => reject(new Error('ошибка загрузки SQLite'));
        timer = setTimeout(() => reject(new Error('превышено время запроса SQLite')), 30000);
        worker.postMessage({ sql, params, bytes, limit }, bytes ? [bytes.buffer] : []);
      });
      if (error) throw new Error(error);
      check();
      if (snapshot) {
        if (snapshot.byteLength > limit) throw new Error('достигнут лимит локальной базы');
        return { rows, ...(await access(key, { snapshot, expected: usage.revision })) };
      }
      return { rows, usage };
    } catch (err) {
      worker.terminate();
      worker = null;
      if (err.name === 'QuotaExceededError' || /disk is full/i.test(err.message)) {
        throw new Error('недостаточно места на устройстве или в базе, запись отменена');
      }
      throw err;
    } finally {
      cancel = null;
      clearTimeout(timer);
    }
  }
  return request => {
    const pending = tail.then(() => execute(request));
    tail = pending.catch(() => {});
    return pending;
  };
}
