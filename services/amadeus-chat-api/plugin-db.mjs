import { execFile } from 'node:child_process';
import { mkdir, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { isValidOwner } from './user-scope.mjs';
import { PLUGIN_ID_RE } from './plugins-registry.mjs';

const worker = fileURLToPath(new URL('./plugin-sqlite.py', import.meta.url));
const MiB = 1024 ** 2;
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

// Select the namespace from the authenticated route, never from the SQL request.
// The shared pool has its own quota and queue, separate from every numeric owner.
export async function pluginDb(root, owner, request, limit = 512 * MiB, totalLimit = 2048 * MiB) {
  return runDatabase(root, owner, request, owner, limit, totalLimit);
}

export async function sharedPluginDb(root, owner, request) {
  return runDatabase(root, owner, request, 'shared', 512 * MiB, 2048 * MiB);
}

async function runDatabase(root, owner, request, namespace, limit, totalLimit) {
  if (!root || !isValidOwner(owner) || request?.owner !== owner) fail('сменился аккаунт', 403);
  const { id, action, sql, params } = request;
  if (typeof id !== 'string' || !PLUGIN_ID_RE.test(id)) fail('неверное имя плагина');
  const dir = path.join(root, namespace);
  const file = path.join(dir, id + '.sqlite');
  if (action === 'revision') return inspect(file);
  if (action !== 'usage' && (action !== 'query' || typeof sql !== 'string' || !sql.trim() ||
      sql.includes('\0') || !Array.isArray(params) || params.some(p => p !== null &&
        !['string', 'number', 'boolean'].includes(typeof p)))) fail('неверные параметры SQL');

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
      result = await query(file, Math.min(limit, totalLimit - other), { sql, params });
    } finally {
      running--;
    }
    const current = await usage();
    if (result.full) fail('недостаточно места, запись отменена', 507, current);
    if (!Array.isArray(result)) fail(result.error, 400, current);
    return { rows: result, usage: current };
  } finally {
    release();
    if (!--queue.pending) queues.delete(dir);
  }
}
