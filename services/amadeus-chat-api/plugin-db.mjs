import { execFile } from 'node:child_process';
import { appendFile, mkdir, readdir, readFile, rename, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidOwner } from './user-scope.mjs';
import { PLUGIN_ID_RE } from './plugins-registry.mjs';

const worker = fileURLToPath(new URL('./plugin-sqlite.py', import.meta.url));
const MiB = 1024 ** 2;
const AUDIT_MAX_BYTES = 2 * MiB;
const queues = new Map();
let running = 0;

function fail(message, status = 400, usage) {
  throw Object.assign(new Error(message), { status, usage });
}

function query(file, bytes, request) {
  return new Promise((resolve, reject) => {
    const child = execFile('/usr/bin/python3', ['-ISB', worker, file, String(bytes)], {
      timeout: 6000, killSignal: 'SIGKILL', maxBuffer: 5 * MiB, env: { LANG: 'C.UTF-8' },
    }, (err, stdout) => {
      if (!err) {
        try { return resolve(JSON.parse(stdout)); } catch {}
      }
      reject(Object.assign(new Error('не удалось выполнить SQL за отведённое время или память'), { status: 503 }));
    });
    child.stdin.on('error', () => {}); // execFile reports early exit
    child.stdin.end(JSON.stringify(request));
  });
}

async function inspect(file) {
  try {
    const st = await stat(file, { bigint: true });
    return { bytes: Number(st.size), revision: String(st.mtimeNs) };
  } catch (err) {
    if (err.code === 'ENOENT') return { bytes: 0, revision: '0' };
    throw err;
  }
}

async function appendAuditLog(dir, id, entry) {
  try {
    const auditDir = path.join(dir, '_audit');
    await mkdir(auditDir, { recursive: true, mode: 0o700 });
    const logPath = path.join(auditDir, id + '.jsonl');
    try {
      const st = await stat(logPath);
      if (st.size >= AUDIT_MAX_BYTES) {
        await rename(logPath, logPath + '.1');
      }
    } catch {}
    await appendFile(logPath, JSON.stringify(entry) + '\n', { mode: 0o600 });
  } catch {
    // Audit write failure must not break an already committed SQL query.
  }
}

export async function readSharedPluginDbAudit(root, id, { limit = 100 } = {}) {
  const cleanId = String(id || '').trim().toLowerCase();
  if (!root || !PLUGIN_ID_RE.test(cleanId)) fail('неверное имя плагина', 400);
  const cap = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
  const logPath = path.join(root, 'shared', '_audit', cleanId + '.jsonl');
  let raw = '';
  try {
    raw = await readFile(logPath, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return [];
    throw err;
  }
  const lines = raw.trim().split('\n').filter(Boolean);
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < cap; i--) {
    try {
      out.push(JSON.parse(lines[i]));
    } catch {}
  }
  return out;
}

// Select the namespace from the authenticated route, never from the SQL request.
// The shared pool has its own quota and queue, separate from every numeric owner.
export async function pluginDb(root, owner, request, limit = 512 * MiB, totalLimit = 2048 * MiB, actor = null) {
  return runDatabase(root, owner, request, owner, limit, totalLimit, actor);
}

export async function sharedPluginDb(root, owner, request, actor = null) {
  return runDatabase(root, owner, request, 'shared', 512 * MiB, 2048 * MiB, actor);
}

async function runDatabase(root, owner, request, namespace, limit, totalLimit, actor = null) {
  if (!root || !isValidOwner(owner) || request?.owner !== owner) fail('сменился аккаунт', 403);
  const { id, action, sql, params } = request;
  if (typeof id !== 'string' || !PLUGIN_ID_RE.test(id)) fail('неверное имя плагина');
  const dir = path.join(root, namespace);
  const file = path.join(dir, id + '.sqlite');
  if (action === 'revision') return inspect(file);
  if (action !== 'usage' && (action !== 'query' || typeof sql !== 'string' || !sql.trim() ||
      sql.includes('\0') || !Array.isArray(params) || params.some(p => p !== null &&
        !['string', 'number', 'boolean'].includes(typeof p)))) fail('неверные параметры SQL');

  const resolvedActor = {
    owner: String(owner),
    username: actor?.username ? String(actor.username) : null,
    isAdmin: Boolean(actor?.isAdmin),
  };

  const queue = queues.get(dir) || { tail: Promise.resolve(), pending: 0 };
  if (queue.pending >= 32) fail('слишком много одновременных запросов', 429);
  queues.set(dir, queue);
  queue.pending++;
  const previous = queue.tail;
  let release;
  queue.tail = new Promise(resolve => { release = resolve; });
  await previous;
  try {
    await mkdir(dir, { recursive: true, mode: 0o700 });
    const entries = (await readdir(dir)).filter(name => name.endsWith('.sqlite'));
    let other = 0;
    for (const name of entries) {
      if (name !== id + '.sqlite') other += (await inspect(path.join(dir, name))).bytes;
    }
    const usage = async () => {
      const { bytes, revision } = await inspect(file);
      return { bytes, revision, limit, totalBytes: other + bytes, totalLimit };
    };
    if (action === 'usage') return { usage: await usage() };
    if (!entries.includes(id + '.sqlite') && (entries.length >= 512 || totalLimit - other < 8192)) {
      fail('нет места для новой базы плагина', 507, await usage());
    }
    if (running >= 6) fail('сервер занят, повторите запрос', 429);
    running++;
    let result;
    try {
      result = await query(file, Math.min(limit, totalLimit - other), { sql, params, actor: resolvedActor });
    } finally {
      running--;
    }
    const current = await usage();
    if (result.full) fail('недостаточно места, запись отменена', 507, current);
    const rows = Array.isArray(result) ? result : (Array.isArray(result?.rows) ? result.rows : null);
    if (!rows) fail(result?.error || 'ошибка SQL', 400, current);
    if (namespace === 'shared' && result?.mutated) {
      await appendAuditLog(dir, id, {
        ts: Date.now(),
        owner: resolvedActor.owner,
        username: resolvedActor.username,
        changes: Number(result.changes || 0),
        sql: sql.trim().replace(/\s+/g, ' ').slice(0, 500),
        paramsCount: params.length,
      });
    }
    return { rows, usage: current };
  } finally {
    release();
    if (!--queue.pending) queues.delete(dir);
  }
}
