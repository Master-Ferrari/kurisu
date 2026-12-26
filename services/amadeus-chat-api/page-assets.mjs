import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { guessMime } from "./media-store.mjs";
import { isValidOwner } from "./user-scope.mjs";

const MiB = 1024 ** 2;
export const MAX_PAGE_ASSETS_BYTES = 30 * MiB;
export const MAX_PAGE_ASSETS_COUNT = 256;
export const PAGE_ASSET_UPLOAD_CHUNK_BYTES = 3 * MiB;
const STALE_UPLOAD_MS = 30 * 60 * 1000;
const PAGE_ID_RE = /^[a-z0-9]{8,32}$/;
const UPLOAD_ID_RE = /^[a-f0-9]{16,40}$/;
const FORBIDDEN_SEG_CHARS_RE = /[\x00-\x1f\x7f<>:"/\\|?*#%]/;

const EXTRA_MIME_BY_EXT = {
  ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
  ".pptx": "application/vnd.openxmlformats-officedocument.presentationml.presentation",
  ".doc": "application/msword",
  ".xls": "application/vnd.ms-excel",
  ".ppt": "application/vnd.ms-powerpoint",
  ".odt": "application/vnd.oasis.opendocument.text",
  ".ods": "application/vnd.oasis.opendocument.spreadsheet",
  ".odp": "application/vnd.oasis.opendocument.presentation",
  ".epub": "application/epub+zip",
  ".rtf": "application/rtf",
  ".wasm": "application/wasm",
  ".woff": "font/woff",
  ".woff2": "font/woff2",
  ".ttf": "font/ttf",
  ".otf": "font/otf",
  ".aac": "audio/aac",
  ".mid": "audio/midi",
  ".midi": "audio/midi",
  ".glb": "model/gltf-binary",
  ".gltf": "model/gltf+json",
  ".avif": "image/avif",
  ".ico": "image/x-icon",
};

const ACTIVE_DOC_EXTS = new Set([".html", ".htm", ".xhtml", ".svg", ".xml"]);
const ACTIVE_DOC_MIMES = new Set(["text/html", "application/xhtml+xml", "image/svg+xml", "text/xml", "application/xml"]);

const queues = new Map();

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

async function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash("sha256");
    const stream = fs.createReadStream(filePath);
    stream.on("data", (chunk) => hash.update(chunk));
    stream.on("end", () => resolve(hash.digest("hex")));
    stream.on("error", reject);
  });
}

async function atomicWriteFile(filePath, content, mode = 0o600) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  await fsp.writeFile(tmp, content, { mode });
  await fsp.rename(tmp, filePath);
}

async function withQueue(queueKey, fn) {
  const queue = queues.get(queueKey) || { tail: Promise.resolve(), pending: 0 };
  if (queue.pending >= 32) fail(429, "слишком много одновременных операций с файлами страницы");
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

export function validatePageAssetPath(rawPath) {
  if (typeof rawPath !== "string") {
    return { ok: false, error: "путь к файлу должен быть строкой" };
  }
  const normalized = rawPath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.length > 240 || normalized.includes("\0") || normalized.endsWith("/")) {
    return { ok: false, error: "некорректный путь файла (до 240 символов, относительный POSIX-путь)" };
  }
  const parts = normalized.split("/");
  if (parts.length > 8) {
    return { ok: false, error: "слишком глубокая вложенность пути файла (до 8 уровней)" };
  }
  for (const part of parts) {
    if (
      !part ||
      part === "." ||
      part === ".." ||
      part.length > 100 ||
      part.startsWith(".") ||
      part.startsWith(" ") ||
      part.endsWith(" ") ||
      part.endsWith(".") ||
      FORBIDDEN_SEG_CHARS_RE.test(part)
    ) {
      return { ok: false, error: `недопустимый сегмент пути файла «${part}»` };
    }
  }
  return { ok: true, path: parts.join("/") };
}

export function encodePageAssetUrlPath(relPath) {
  return String(relPath || "")
    .split("/")
    .map((seg) => encodeURIComponent(seg))
    .join("/");
}

export function decodePageAssetUrlPath(encodedTail) {
  try {
    const raw = String(encodedTail || "")
      .split("/")
      .map((seg) => decodeURIComponent(seg))
      .join("/");
    const check = validatePageAssetPath(raw);
    return check.ok ? check.path : "";
  } catch {
    return "";
  }
}

export function guessPageAssetMime(relPath, explicitMime = "") {
  const cleanExplicit =
    typeof explicitMime === "string" ? explicitMime.split(";")[0].trim().toLowerCase() : "";
  if (
    cleanExplicit &&
    /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(cleanExplicit) &&
    cleanExplicit !== "application/octet-stream"
  ) {
    return cleanExplicit;
  }
  const ext = path.extname(String(relPath || "")).toLowerCase();
  if (EXTRA_MIME_BY_EXT[ext]) return EXTRA_MIME_BY_EXT[ext];
  return guessMime(relPath, "");
}

export function isActiveHtmlLikeAsset(relPath, mime = "") {
  const ext = path.extname(String(relPath || "")).toLowerCase();
  const baseMime = String(mime || "").split(";")[0].trim().toLowerCase();
  return ACTIVE_DOC_EXTS.has(ext) || ACTIVE_DOC_MIMES.has(baseMime);
}

function resolvePageDir(root, owner, pageId) {
  if (!root) fail(503, "хранилище файлов страницы не настроено");
  if (!isValidOwner(owner) || !PAGE_ID_RE.test(String(pageId || ""))) {
    fail(400, "неверный идентификатор страницы");
  }
  return path.join(root, String(owner), String(pageId));
}

function fileSlotPath(pageDir, relPath) {
  return path.join(pageDir, "files", `${sha256Hex(relPath)}.bin`);
}

function uploadsDirPath(pageDir) {
  return path.join(pageDir, ".uploads");
}

async function readIndex(pageDir) {
  try {
    const raw = await fsp.readFile(path.join(pageDir, "index.json"), "utf8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object" && parsed.files && typeof parsed.files === "object") {
      return parsed.files;
    }
  } catch {}
  return {};
}

async function writeIndex(pageDir, filesMap) {
  await atomicWriteFile(
    path.join(pageDir, "index.json"),
    JSON.stringify({ version: 1, files: filesMap }, null, 2),
    0o600
  );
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

function checkQuota(filesMap, relPath, incomingSize, maxTotalBytes = MAX_PAGE_ASSETS_BYTES) {
  if (!Number.isFinite(incomingSize) || incomingSize < 1) {
    fail(400, "файл не может быть пустым");
  }
  if (incomingSize > maxTotalBytes) {
    fail(413, `размер файла превышает лимит страницы (${Math.round(maxTotalBytes / MiB)} МиБ)`);
  }
  const existing = filesMap[relPath];
  const { bytes, count } = sumFiles(filesMap);
  const nextCount = existing ? count : count + 1;
  if (nextCount > MAX_PAGE_ASSETS_COUNT) {
    fail(409, `достигнут лимит в ${MAX_PAGE_ASSETS_COUNT} файлов на страницу`);
  }
  const nextBytes = bytes - (existing ? Math.max(0, Number(existing.size || 0)) : 0) + incomingSize;
  if (nextBytes > maxTotalBytes) {
    const freeBytes = Math.max(0, maxTotalBytes - (bytes - (existing ? Math.max(0, Number(existing.size || 0)) : 0)));
    fail(
      413,
      `превышен лимит файлов страницы (${Math.round(maxTotalBytes / MiB)} МиБ; свободно ${(freeBytes / MiB).toFixed(2)} МиБ)`
    );
  }
  return { nextBytes, nextCount };
}

async function cleanupStaleUploads(pageDir, now) {
  const dir = uploadsDirPath(pageDir);
  let entries = [];
  try {
    entries = await fsp.readdir(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const fp = path.join(dir, entry.name);
    try {
      const st = await fsp.stat(fp);
      if (now - st.mtimeMs > STALE_UPLOAD_MS) {
        await fsp.rm(fp, { force: true }).catch(() => {});
      }
    } catch {}
  }
}

export async function pageAssetsInspect(root, owner, pageId, { maxTotalBytes = MAX_PAGE_ASSETS_BYTES } = {}) {
  if (!root || !isValidOwner(owner) || !PAGE_ID_RE.test(String(pageId || ""))) {
    return { count: 0, bytes: 0, limit: maxTotalBytes };
  }
  const pageDir = path.join(root, String(owner), String(pageId));
  const filesMap = await readIndex(pageDir);
  const { bytes, count } = sumFiles(filesMap);
  return { count, bytes, limit: maxTotalBytes };
}

export async function pageAssetsList(root, owner, pageId, { maxTotalBytes = MAX_PAGE_ASSETS_BYTES } = {}) {
  if (!root || !isValidOwner(owner) || !PAGE_ID_RE.test(String(pageId || ""))) {
    return {
      assets: [],
      count: 0,
      totalBytes: 0,
      maxTotalBytes,
      maxCount: MAX_PAGE_ASSETS_COUNT,
    };
  }
  const pageDir = path.join(root, String(owner), String(pageId));
  const filesMap = await readIndex(pageDir);
  const assets = Object.entries(filesMap)
    .map(([relPath, meta]) => ({
      path: relPath,
      size: Math.max(0, Number(meta?.size || 0)),
      mime: String(meta?.mime || guessPageAssetMime(relPath)),
      sha256: String(meta?.sha256 || ""),
      updatedAt: Number(meta?.updatedAt || 0),
    }))
    .sort((a, b) => a.path.localeCompare(b.path));
  const totalBytes = assets.reduce((acc, item) => acc + item.size, 0);
  return {
    assets,
    count: assets.length,
    totalBytes,
    maxTotalBytes,
    maxCount: MAX_PAGE_ASSETS_COUNT,
  };
}

export async function pageAssetsGet(root, owner, pageId, assetPath) {
  if (!root || !isValidOwner(owner) || !PAGE_ID_RE.test(String(pageId || ""))) return null;
  const check = validatePageAssetPath(assetPath);
  if (!check.ok) return null;
  const pageDir = path.join(root, String(owner), String(pageId));
  const filesMap = await readIndex(pageDir);
  const meta = filesMap[check.path];
  if (!meta) return null;
  const fp = fileSlotPath(pageDir, check.path);
  try {
    const st = await fsp.stat(fp);
    if (!st.isFile()) return null;
    return {
      path: check.path,
      filePath: fp,
      size: Number(st.size),
      mime: String(meta.mime || guessPageAssetMime(check.path)),
      sha256: String(meta.sha256 || ""),
      updatedAt: Number(meta.updatedAt || Math.floor(st.mtimeMs || Date.now())),
    };
  } catch {
    return null;
  }
}

export async function pageAssetsPut(
  root,
  { owner, pageId, assetPath, bytes, mime = "", now = Date.now(), maxTotalBytes = MAX_PAGE_ASSETS_BYTES } = {}
) {
  const pageDir = resolvePageDir(root, owner, pageId);
  const check = validatePageAssetPath(assetPath);
  if (!check.ok) fail(400, check.error);
  const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  const resolvedMime = guessPageAssetMime(check.path, mime);

  return withQueue(pageDir, async () => {
    const filesMap = await readIndex(pageDir);
    const { nextBytes, nextCount } = checkQuota(filesMap, check.path, buf.length, maxTotalBytes);
    const hash = sha256Hex(buf);
    const slot = fileSlotPath(pageDir, check.path);
    await atomicWriteFile(slot, buf, 0o600);
    const entry = {
      size: buf.length,
      mime: resolvedMime,
      sha256: hash,
      updatedAt: Number(now) || Date.now(),
    };
    filesMap[check.path] = entry;
    await writeIndex(pageDir, filesMap);
    return {
      asset: { path: check.path, ...entry },
      usage: {
        count: nextCount,
        totalBytes: nextBytes,
        maxTotalBytes,
        maxCount: MAX_PAGE_ASSETS_COUNT,
      },
    };
  });
}

export async function pageAssetsUploadInit(
  root,
  { owner, pageId, assetPath, mime = "", totalBytes, now = Date.now(), maxTotalBytes = MAX_PAGE_ASSETS_BYTES } = {}
) {
  const pageDir = resolvePageDir(root, owner, pageId);
  const check = validatePageAssetPath(assetPath);
  if (!check.ok) fail(400, check.error);
  const expectedSize = Math.floor(Number(totalBytes));
  if (!Number.isFinite(expectedSize) || expectedSize < 1) {
    fail(400, "укажите корректный размер файла totalBytes");
  }
  const resolvedMime = guessPageAssetMime(check.path, mime);

  return withQueue(pageDir, async () => {
    await cleanupStaleUploads(pageDir, Number(now) || Date.now());
    const filesMap = await readIndex(pageDir);
    checkQuota(filesMap, check.path, expectedSize, maxTotalBytes);

    const uploadId = crypto.randomBytes(12).toString("hex");
    const upDir = uploadsDirPath(pageDir);
    await fsp.mkdir(upDir, { recursive: true, mode: 0o700 });
    const partPath = path.join(upDir, `${uploadId}.part`);
    const metaPath = path.join(upDir, `${uploadId}.json`);
    await fsp.writeFile(partPath, Buffer.alloc(0), { mode: 0o600 });
    await atomicWriteFile(
      metaPath,
      JSON.stringify({
        uploadId,
        owner: String(owner),
        pageId: String(pageId),
        path: check.path,
        mime: resolvedMime,
        totalBytes: expectedSize,
        receivedBytes: 0,
        createdAt: Number(now) || Date.now(),
      }),
      0o600
    );
    return {
      uploadId,
      path: check.path,
      mime: resolvedMime,
      totalBytes: expectedSize,
      chunkBytes: PAGE_ASSET_UPLOAD_CHUNK_BYTES,
    };
  });
}

export async function pageAssetsUploadChunk(
  root,
  { owner, pageId, uploadId, offset, bytes, maxTotalBytes = MAX_PAGE_ASSETS_BYTES } = {}
) {
  const pageDir = resolvePageDir(root, owner, pageId);
  const cleanId = String(uploadId || "").trim().toLowerCase();
  if (!UPLOAD_ID_RE.test(cleanId)) fail(400, "неверный uploadId");
  const chunk = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
  if (chunk.length < 1) fail(400, "пустой чанк");
  const expectedOffset = Math.floor(Number(offset));
  if (!Number.isFinite(expectedOffset) || expectedOffset < 0) fail(400, "неверный offset");

  return withQueue(pageDir, async () => {
    const upDir = uploadsDirPath(pageDir);
    const metaPath = path.join(upDir, `${cleanId}.json`);
    const partPath = path.join(upDir, `${cleanId}.part`);
    let meta;
    try {
      meta = JSON.parse(await fsp.readFile(metaPath, "utf8"));
    } catch {
      fail(404, "сессия загрузки файла не найдена или истекла");
    }
    if (meta.owner !== String(owner) || meta.pageId !== String(pageId)) {
      fail(403, "доступ к загрузке запрещён");
    }
    if (expectedOffset !== Number(meta.receivedBytes)) {
      fail(409, `ожидался offset ${meta.receivedBytes}, получено ${expectedOffset}`);
    }
    const nextReceived = expectedOffset + chunk.length;
    if (nextReceived > Number(meta.totalBytes) || nextReceived > maxTotalBytes) {
      fail(413, "размер чанков превышает заявленный размер файла");
    }
    await fsp.appendFile(partPath, chunk, { mode: 0o600 });
    meta.receivedBytes = nextReceived;
    await atomicWriteFile(metaPath, JSON.stringify(meta), 0o600);
    return {
      uploadId: cleanId,
      receivedBytes: nextReceived,
      totalBytes: Number(meta.totalBytes),
    };
  });
}

export async function pageAssetsUploadFinish(
  root,
  { owner, pageId, uploadId, sha256 = "", now = Date.now(), maxTotalBytes = MAX_PAGE_ASSETS_BYTES } = {}
) {
  const pageDir = resolvePageDir(root, owner, pageId);
  const cleanId = String(uploadId || "").trim().toLowerCase();
  if (!UPLOAD_ID_RE.test(cleanId)) fail(400, "неверный uploadId");
  const expectedSha = String(sha256 || "").trim().toLowerCase();

  return withQueue(pageDir, async () => {
    const upDir = uploadsDirPath(pageDir);
    const metaPath = path.join(upDir, `${cleanId}.json`);
    const partPath = path.join(upDir, `${cleanId}.part`);
    let meta;
    try {
      meta = JSON.parse(await fsp.readFile(metaPath, "utf8"));
    } catch {
      fail(404, "сессия загрузки файла не найдена или истекла");
    }
    if (meta.owner !== String(owner) || meta.pageId !== String(pageId)) {
      fail(403, "доступ к загрузке запрещён");
    }
    const cleanup = async () => {
      await fsp.rm(metaPath, { force: true }).catch(() => {});
      await fsp.rm(partPath, { force: true }).catch(() => {});
    };
    try {
      const st = await fsp.stat(partPath);
      if (Number(st.size) !== Number(meta.totalBytes)) {
        fail(400, `загрузка не завершена: получено ${st.size} из ${meta.totalBytes} байт`);
      }
      const actualSha = await sha256File(partPath);
      if (expectedSha && actualSha !== expectedSha) {
        fail(400, "контрольная сумма sha256 загруженного файла не совпадает");
      }
      const filesMap = await readIndex(pageDir);
      const { nextBytes, nextCount } = checkQuota(filesMap, meta.path, Number(st.size), maxTotalBytes);
      const slot = fileSlotPath(pageDir, meta.path);
      await fsp.mkdir(path.dirname(slot), { recursive: true, mode: 0o700 });
      await fsp.rename(partPath, slot);
      await fsp.rm(metaPath, { force: true }).catch(() => {});
      const entry = {
        size: Number(st.size),
        mime: String(meta.mime || guessPageAssetMime(meta.path)),
        sha256: actualSha,
        updatedAt: Number(now) || Date.now(),
      };
      filesMap[meta.path] = entry;
      await writeIndex(pageDir, filesMap);
      return {
        asset: { path: meta.path, ...entry },
        usage: {
          count: nextCount,
          totalBytes: nextBytes,
          maxTotalBytes,
          maxCount: MAX_PAGE_ASSETS_COUNT,
        },
      };
    } catch (err) {
      await cleanup();
      throw err;
    }
  });
}

export async function pageAssetsDelete(
  root,
  owner,
  pageId,
  assetPath,
  { maxTotalBytes = MAX_PAGE_ASSETS_BYTES } = {}
) {
  const pageDir = resolvePageDir(root, owner, pageId);
  const check = validatePageAssetPath(assetPath);
  if (!check.ok) fail(400, check.error);

  return withQueue(pageDir, async () => {
    const filesMap = await readIndex(pageDir);
    const existed = Boolean(filesMap[check.path]);
    if (existed) {
      delete filesMap[check.path];
      await fsp.rm(fileSlotPath(pageDir, check.path), { force: true }).catch(() => {});
      await writeIndex(pageDir, filesMap);
    }
    const { bytes, count } = sumFiles(filesMap);
    return {
      deleted: existed,
      path: check.path,
      usage: {
        count,
        totalBytes: bytes,
        maxTotalBytes,
        maxCount: MAX_PAGE_ASSETS_COUNT,
      },
    };
  });
}

export async function pageAssetsDeleteAll(root, owner, pageId) {
  if (!root || !isValidOwner(owner) || !PAGE_ID_RE.test(String(pageId || ""))) return;
  const pageDir = path.join(root, String(owner), String(pageId));
  await withQueue(pageDir, async () => {
    await fsp.rm(pageDir, { recursive: true, force: true }).catch(() => {});
  });
}
