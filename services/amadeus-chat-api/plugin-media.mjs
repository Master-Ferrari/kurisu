import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";

import {
  PLUGIN_ID_RE,
  guessPluginAssetMime,
  validatePluginAssetPath,
} from "./plugins-registry.mjs";
import { isValidOwner } from "./user-scope.mjs";

const MiB = 1024 ** 2;
const AUDIT_MAX_BYTES = 2 * MiB;
export const MAX_PLUGIN_MEDIA_FILE_BYTES = 32 * MiB;
export const DEFAULT_PLUGIN_MEDIA_LIMIT = 512 * MiB;
export const DEFAULT_PLUGIN_MEDIA_TOTAL_LIMIT = 2048 * MiB;
export const MAX_PLUGIN_MEDIA_FILES_PER_PLUGIN = 1024;
export const MAX_PLUGIN_MEDIA_PLUGINS_PER_NS = 512;

const queues = new Map();

function fail(message, status = 400, usage) {
  throw Object.assign(new Error(message), { status, ...(usage ? { usage } : {}) });
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

async function atomicWriteFile(filePath, content, mode = 0o600) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  await fsp.writeFile(tmp, content, { mode });
  await fsp.rename(tmp, filePath);
}

async function appendMediaAudit(nsDir, id, entry) {
  try {
    const auditDir = path.join(nsDir, "_audit");
    await fsp.mkdir(auditDir, { recursive: true, mode: 0o700 });
    const logPath = path.join(auditDir, `${id}.jsonl`);
    try {
      const st = await fsp.stat(logPath);
      if (st.size >= AUDIT_MAX_BYTES) {
        await fsp.rename(logPath, `${logPath}.1`);
      }
    } catch {}
    await fsp.appendFile(logPath, JSON.stringify(entry) + "\n", { mode: 0o600 });
  } catch {
    // Audit failure must not break an already committed media write.
  }
}

export async function readSharedPluginMediaAudit(root, id, { limit = 100 } = {}) {
  const cleanId = String(id || "").trim().toLowerCase();
  if (!root || !PLUGIN_ID_RE.test(cleanId)) fail("неверное имя плагина", 400);
  const cap = Math.max(1, Math.min(500, Math.floor(Number(limit) || 100)));
  const logPath = path.join(root, "shared", "_audit", `${cleanId}.jsonl`);
  let raw = "";
  try {
    raw = await fsp.readFile(logPath, "utf8");
  } catch (err) {
    if (err.code === "ENOENT") return [];
    throw err;
  }
  const lines = raw.trim().split("\n").filter(Boolean);
  const out = [];
  for (let i = lines.length - 1; i >= 0 && out.length < cap; i--) {
    try {
      out.push(JSON.parse(lines[i]));
    } catch {}
  }
  return out;
}

async function readIndex(pluginDir) {
  try {
    const raw = await fsp.readFile(path.join(pluginDir, "index.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.files && typeof parsed.files === "object") {
      return parsed.files;
    }
  } catch {}
  return {};
}

async function writeIndex(pluginDir, filesMap) {
  await atomicWriteFile(
    path.join(pluginDir, "index.json"),
    JSON.stringify({ version: 1, files: filesMap }, null, 2),
    0o600
  );
}

function fileSlotPath(pluginDir, key) {
  return path.join(pluginDir, "files", `${sha256Hex(key)}.bin`);
}

function sumFiles(filesMap) {
  let bytes = 0;
  let count = 0;
  for (const meta of Object.values(filesMap)) {
    bytes += Math.max(0, Number(meta?.size || 0));
    count++;
  }
  return { bytes, count };
}

async function scanNamespace(nsDir, currentId) {
  let entries = [];
  try {
    entries = await fsp.readdir(nsDir, { withFileTypes: true });
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
  let otherBytes = 0;
  let pluginDirs = 0;
  let hasCurrent = false;
  for (const entry of entries) {
    if (!entry.isDirectory() || !PLUGIN_ID_RE.test(entry.name)) continue;
    pluginDirs++;
    if (entry.name === currentId) {
      hasCurrent = true;
      continue;
    }
    const idx = await readIndex(path.join(nsDir, entry.name));
    otherBytes += sumFiles(idx).bytes;
  }
  return { otherBytes, pluginDirs, hasCurrent };
}

async function withQueue(queueKey, fn) {
  const queue = queues.get(queueKey) || { tail: Promise.resolve(), pending: 0 };
  if (queue.pending >= 32) fail("слишком много одновременных запросов к медиа", 429);
  queues.set(queueKey, queue);
  queue.pending++;
  const previous = queue.tail;
  let release;
  queue.tail = new Promise((resolve) => {
    release = resolve;
  });
  await previous;
  try {
    return await fn();
  } finally {
    release();
    if (!--queue.pending) queues.delete(queueKey);
  }
}

async function runMediaOp(
  root,
  owner,
  namespace,
  request,
  {
    limit = DEFAULT_PLUGIN_MEDIA_LIMIT,
    totalLimit = DEFAULT_PLUGIN_MEDIA_TOTAL_LIMIT,
    maxFiles = MAX_PLUGIN_MEDIA_FILES_PER_PLUGIN,
    maxFileBytes = MAX_PLUGIN_MEDIA_FILE_BYTES,
    actor = null,
  } = {}
) {
  if (!root || !isValidOwner(owner)) fail("хранилище медиа недоступно", 403);
  if (request?.expectedOwner !== undefined && String(request.expectedOwner) !== String(owner)) {
    fail("сменился аккаунт", 403);
  }
  const id = String(request?.id || "").trim().toLowerCase();
  if (!PLUGIN_ID_RE.test(id)) fail("неверное имя плагина", 400);

  const resolvedActor = {
    owner: String(owner),
    username: actor?.username ? String(actor.username) : null,
  };
  const action = String(request?.action || "").trim().toLowerCase();
  const nsDir = path.join(root, namespace);
  const pluginDir = path.join(nsDir, id);

  if (action === "get") {
    const keyCheck = validatePluginAssetPath(request?.key);
    if (!keyCheck.ok) fail(keyCheck.error, 400);
    const filesMap = await readIndex(pluginDir);
    const meta = filesMap[keyCheck.path];
    if (!meta) return null;
    const fp = fileSlotPath(pluginDir, keyCheck.path);
    try {
      const st = await fsp.stat(fp);
      if (!st.isFile()) return null;
      return {
        key: keyCheck.path,
        filePath: fp,
        size: Number(st.size),
        mime: String(meta.mime || guessPluginAssetMime(keyCheck.path)),
        sha256: String(meta.sha256 || ""),
        updatedAt: Number(meta.updatedAt || Math.floor(st.mtimeMs || Date.now())),
        ...(meta.updatedBy ? { updatedBy: String(meta.updatedBy) } : {}),
        ...(meta.updatedByName ? { updatedByName: String(meta.updatedByName) } : {}),
      };
    } catch {
      return null;
    }
  }

  return withQueue(nsDir, async () => {
    const { otherBytes, pluginDirs, hasCurrent } = await scanNamespace(nsDir, id);
    const filesMap = await readIndex(pluginDir);

    const buildUsage = () => {
      const { bytes, count } = sumFiles(filesMap);
      return {
        bytes,
        limit,
        count,
        maxCount: maxFiles,
        totalBytes: otherBytes + bytes,
        totalLimit,
      };
    };

    if (action === "usage") {
      return { usage: buildUsage() };
    }

    if (action === "list") {
      const rawPrefix = typeof request?.prefix === "string" ? request.prefix.trim().replace(/\\/g, "/").replace(/^\/+/, "") : "";
      const items = Object.entries(filesMap)
        .filter(([k]) => !rawPrefix || k.startsWith(rawPrefix))
        .map(([k, meta]) => ({
          key: k,
          size: Number(meta?.size || 0),
          mime: String(meta?.mime || guessPluginAssetMime(k)),
          sha256: String(meta?.sha256 || ""),
          updatedAt: Number(meta?.updatedAt || 0),
          ...(meta?.updatedBy ? { updatedBy: String(meta.updatedBy) } : {}),
          ...(meta?.updatedByName ? { updatedByName: String(meta.updatedByName) } : {}),
        }))
        .sort((a, b) => a.key.localeCompare(b.key));
      return { items, usage: buildUsage() };
    }

    if (action === "put") {
      const keyCheck = validatePluginAssetPath(request?.key);
      if (!keyCheck.ok) fail(keyCheck.error, 400);
      const key = keyCheck.path;
      const buf = Buffer.isBuffer(request?.bytes) ? request.bytes : Buffer.from(request?.bytes || []);
      if (buf.length < 1 || buf.length > maxFileBytes) {
        fail(`размер медиафайла должен быть от 1 байта до ${Math.round(maxFileBytes / MiB)} МиБ`, 413, buildUsage());
      }
      if (!hasCurrent && pluginDirs >= MAX_PLUGIN_MEDIA_PLUGINS_PER_NS) {
        fail("превышен лимит числа плагинов в хранилище медиа", 507, buildUsage());
      }
      const existingSize = Number(filesMap[key]?.size || 0);
      const cur = sumFiles(filesMap);
      const nextCount = cur.count + (filesMap[key] ? 0 : 1);
      const nextPluginBytes = cur.bytes - existingSize + buf.length;
      const nextTotalBytes = otherBytes + nextPluginBytes;
      if (nextCount > maxFiles) {
        fail(`превышен лимит количества файлов плагина (${maxFiles})`, 507, buildUsage());
      }
      if (nextPluginBytes > limit) {
        fail("превышен лимит хранилища медиа плагина", 507, buildUsage());
      }
      if (nextTotalBytes > totalLimit) {
        fail("превышена общая квота хранилища медиа", 507, buildUsage());
      }
      const mime = guessPluginAssetMime(key, request?.mime || "");
      const sha256 = sha256Hex(buf);
      const updatedAt = Date.now();
      await atomicWriteFile(fileSlotPath(pluginDir, key), buf, 0o600);
      const metaEntry = {
        size: buf.length,
        mime,
        sha256,
        updatedAt,
        updatedBy: resolvedActor.owner,
        ...(resolvedActor.username ? { updatedByName: resolvedActor.username } : {}),
      };
      filesMap[key] = metaEntry;
      await writeIndex(pluginDir, filesMap);
      if (namespace === "shared") {
        await appendMediaAudit(nsDir, id, {
          ts: updatedAt,
          action: "put",
          owner: resolvedActor.owner,
          username: resolvedActor.username,
          key,
          size: buf.length,
          mime,
        });
      }
      return {
        item: { key, ...metaEntry },
        usage: buildUsage(),
      };
    }

    if (action === "delete") {
      const keyCheck = validatePluginAssetPath(request?.key);
      if (!keyCheck.ok) fail(keyCheck.error, 400);
      const key = keyCheck.path;
      const existed = Boolean(filesMap[key]);
      delete filesMap[key];
      try {
        await fsp.rm(fileSlotPath(pluginDir, key), { force: true });
      } catch {}
      if (fs.existsSync(pluginDir)) {
        await writeIndex(pluginDir, filesMap);
      }
      if (namespace === "shared" && existed) {
        await appendMediaAudit(nsDir, id, {
          ts: Date.now(),
          action: "delete",
          owner: resolvedActor.owner,
          username: resolvedActor.username,
          key,
        });
      }
      return { deleted: existed, key, usage: buildUsage() };
    }

    fail("неизвестная операция медиа", 400);
  });
}

export function pluginMedia(root, owner, request, opts) {
  return runMediaOp(root, owner, String(owner), request, opts);
}

export function sharedPluginMedia(root, owner, request, opts) {
  return runMediaOp(root, owner, "shared", request, opts);
}
