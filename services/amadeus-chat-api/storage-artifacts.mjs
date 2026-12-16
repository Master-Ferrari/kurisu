import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { guessMediaKind, guessMime, prettifyFilename } from "./media-store.mjs";

export const DEFAULT_QUOTA_BYTES = 2 * 1024 * 1024 * 1024; // 2 GiB
export const UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024; // 8 MiB per chunk (safe under Cloudflare 100MB limit)
const DEFAULT_USER_BASE = "/home/nv1c56f5f39540/.openclaw/user-repos";
const STALE_UPLOAD_MS = 2 * 60 * 60 * 1000;

const BLOCKED_NAME_RE = /^(openclaw\.json.*|\.env.*|id_rsa.*|id_ed25519.*|authorized_keys|shadow|passwd)$/i;
const EXPLORER_MD_RE = /\[([^\]]+)\]\((explorer:\/\/[^)\s]+)\)/gi;
const EXPLORER_RAW_RE = /\bexplorer:\/\/[^\s<>"'`)\]]+/gi;
const FILE_MD_RE = /\[([^\]]+)\]\((file:\/\/\/[^)\s]+)\)/gi;

function isInside(rootReal, target) {
  const rel = path.relative(rootReal, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export function sanitizeFilename(raw, fallback = "file") {
  let base = path.basename(String(raw || "").replace(/\\/g, "/")).trim();
  base = base.replace(/[\x00-\x1f\x7f<>:"/\\|?*]+/g, "_").replace(/^\.+/, "");
  if (!base || base === "." || base === "..") base = fallback;
  if (base.length > 140) {
    const ext = path.extname(base).slice(0, 16);
    base = base.slice(0, 140 - ext.length) + ext;
  }
  if (BLOCKED_NAME_RE.test(base)) base = "_" + base;
  return base;
}

export function sanitizeDirName(raw) {
  const clean = String(raw || "")
    .trim()
    .replace(/[\x00-\x1f\x7f/\\<>:"|?*]+/g, "");
  if (!clean || clean === "." || clean === ".." || clean.startsWith(".") || clean.length > 80) {
    throw Object.assign(new Error("Некорректное имя папки"), { status: 400 });
  }
  return clean;
}

function todayFolder() {
  const d = new Date();
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

async function ensureUniqueFilePath(dirAbs, baseName) {
  const ext = path.extname(baseName);
  const stem = ext ? baseName.slice(0, -ext.length) : baseName;
  for (let i = 0; i < 500; i++) {
    const candidateName = i === 0 ? baseName : `${stem} (${i + 1})${ext}`;
    const candidate = path.join(dirAbs, candidateName);
    try {
      await fsp.access(candidate);
    } catch {
      return { absPath: candidate, name: candidateName };
    }
  }
  const uniq = `${stem}-${crypto.randomBytes(3).toString("hex")}${ext}`;
  return { absPath: path.join(dirAbs, uniq), name: uniq };
}

async function computeDirStats(dirAbs, rootReal) {
  let bytes = 0;
  let files = 0;
  let dirs = 0;
  let entries;
  try {
    entries = await fsp.readdir(dirAbs, { withFileTypes: true });
  } catch {
    return { bytes: 0, files: 0, dirs: 0 };
  }
  for (const e of entries) {
    if (e.name === ".uploading") continue;
    const full = path.join(dirAbs, e.name);
    if (e.isSymbolicLink()) continue;
    if (e.isDirectory()) {
      dirs++;
      const sub = await computeDirStats(full, rootReal);
      bytes += sub.bytes;
      files += sub.files;
      dirs += sub.dirs;
    } else if (e.isFile()) {
      try {
        const st = await fsp.stat(full);
        bytes += st.size;
        files++;
      } catch {}
    }
  }
  return { bytes, files, dirs };
}

export function extractLocalArtifactPaths(text) {
  if (typeof text !== "string" || !text) return [];
  const found = [];
  const seen = new Set();
  const add = (label, raw) => {
    let clean = String(raw || "").trim();
    if (clean.toLowerCase().startsWith("explorer://")) {
      clean = clean.slice("explorer://".length);
      try {
        clean = decodeURIComponent(clean);
      } catch {}
    }
    clean = clean.replace(/[.,;:!?)'"`]+$/, "").trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    found.push({ path: clean, name: label ? path.basename(label) : path.basename(clean.replace(/\\/g, "/")) || clean });
  };
  let m;
  EXPLORER_MD_RE.lastIndex = 0;
  while ((m = EXPLORER_MD_RE.exec(text)) !== null) {
    add(m[1], m[2]);
  }
  EXPLORER_RAW_RE.lastIndex = 0;
  while ((m = EXPLORER_RAW_RE.exec(text)) !== null) {
    add("", m[0]);
  }
  FILE_MD_RE.lastIndex = 0;
  while ((m = FILE_MD_RE.exec(text)) !== null) {
    let raw = String(m[2] || "").replace(/#.*$/, "");
    raw = raw.replace(/^file:\/\/\/(?=[A-Za-z]:)/i, "").replace(/^file:\/\//i, "");
    try {
      raw = decodeURIComponent(raw);
    } catch {}
    // Ignore VM cloud/system paths — only capture local PC paths (Windows C:/... or /Users/...)
    if (/^\/(?:home|tmp|var|etc|opt|usr)\//i.test(raw)) continue;
    add(m[1], raw);
  }
  return found;
}

export function createStorageArtifactsService({
  userBase = DEFAULT_USER_BASE,
  artifactsPath = null,
  mediaStore,
  getQuotaBytes = () => DEFAULT_QUOTA_BYTES,
} = {}) {
  /** @type {Array<object>} */
  let artifacts = [];
  /** @type {Map<string, { id: string, owner: string, partPath: string, targetDirRel: string, fileName: string, mime: string, totalSize: number, receivedBytes: number, createdAt: number }>} */
  const activeUploads = new Map();

  if (artifactsPath) {
    try {
      const raw = JSON.parse(fs.readFileSync(artifactsPath, "utf8"));
      if (Array.isArray(raw?.items)) {
        artifacts = raw.items.filter((x) => x && typeof x.id === "string" && typeof x.owner === "string");
      }
    } catch {}
  }

  function persist() {
    if (!artifactsPath) return;
    try {
      fs.mkdirSync(path.dirname(artifactsPath), { recursive: true, mode: 0o700 });
      const tmp = `${artifactsPath}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify({ items: artifacts }, null, 2), { mode: 0o600 });
      fs.renameSync(tmp, artifactsPath);
    } catch {}
  }

  async function ensureOwnerRoot(owner) {
    const dir = path.join(userBase, String(owner));
    await fsp.mkdir(dir, { recursive: true, mode: 0o750 });
    return await fsp.realpath(dir);
  }

  async function resolveOwnerPath(owner, relPath = ".", { mustExist = true } = {}) {
    const rootReal = await ensureOwnerRoot(owner);
    const norm = typeof relPath === "string" && relPath.trim() !== "" ? relPath.replace(/\\/g, "/").replace(/^\/+/, "") : ".";
    if (norm.includes("\0") || path.isAbsolute(norm) || /^[A-Za-z]:/.test(norm)) {
      throw Object.assign(new Error("Некорректный относительный путь"), { status: 400 });
    }
    const candidate = path.resolve(rootReal, norm || ".");
    if (!isInside(rootReal, candidate)) {
      throw Object.assign(new Error("Путь выходит за пределы личного хранилища"), { status: 403 });
    }
    if (mustExist) {
      const real = await fsp.realpath(candidate);
      if (!isInside(rootReal, real)) {
        throw Object.assign(new Error("Симлинк выходит за пределы личного хранилища"), { status: 403 });
      }
      const rel = path.relative(rootReal, real).replace(/\\/g, "/") || ".";
      return { rootReal, absPath: real, relPath: rel };
    }
    const rel = path.relative(rootReal, candidate).replace(/\\/g, "/") || ".";
    return { rootReal, absPath: candidate, relPath: rel };
  }

  async function getUsage(owner) {
    const rootReal = await ensureOwnerRoot(owner);
    const st = await computeDirStats(rootReal, rootReal);
    const quotaBytes = Math.max(10 * 1024 * 1024, Number(getQuotaBytes(owner)) || DEFAULT_QUOTA_BYTES);
    return {
      usedBytes: st.bytes,
      quotaBytes,
      fileCount: st.files,
      dirCount: st.dirs,
    };
  }

  function formatSizeShort(bytes) {
    const n = Number(bytes || 0);
    if (n < 1024) return `${n} B`;
    if (n < 1024 * 1024) return `${(n / 1024).toFixed(0)} KB`;
    if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
    return `${(n / (1024 * 1024 * 1024)).toFixed(2)} GB`;
  }

  function cleanupStaleUploads() {
    const now = Date.now();
    for (const [id, up] of activeUploads) {
      if (now - up.createdAt > STALE_UPLOAD_MS) {
        activeUploads.delete(id);
        fsp.unlink(up.partPath).catch(() => {});
      }
    }
  }

  async function initUpload(owner, { filename, totalSize = 0, mime = "", targetDir = "" } = {}) {
    cleanupStaleUploads();
    const ownerStr = String(owner);
    const cleanName = sanitizeFilename(filename, "file");
    const expectedSize = Math.max(0, Number(totalSize || 0));
    const usage = await getUsage(ownerStr);
    if (expectedSize > 0 && usage.usedBytes + expectedSize > usage.quotaBytes) {
      throw Object.assign(
        new Error(
          `Недостаточно места в хранилище (${formatSizeShort(usage.usedBytes)} / ${formatSizeShort(usage.quotaBytes)})`
        ),
        { status: 413 }
      );
    }

    const rootReal = await ensureOwnerRoot(ownerStr);
    const dirRel = targetDir && targetDir !== "." ? targetDir.replace(/\\/g, "/").replace(/^\/+/, "") : `uploads/${todayFolder()}`;
    const resolvedDir = await resolveOwnerPath(ownerStr, dirRel, { mustExist: false });
    await fsp.mkdir(resolvedDir.absPath, { recursive: true, mode: 0o750 });

    const upDir = path.join(rootReal, ".uploading");
    await fsp.mkdir(upDir, { recursive: true, mode: 0o700 });

    const uploadId = crypto.randomBytes(12).toString("hex");
    const partPath = path.join(upDir, `${uploadId}.part`);
    await fsp.writeFile(partPath, Buffer.alloc(0), { mode: 0o600 });

    activeUploads.set(uploadId, {
      id: uploadId,
      owner: ownerStr,
      partPath,
      targetDirRel: resolvedDir.relPath,
      fileName: cleanName,
      mime: guessMime(cleanName, mime),
      totalSize: expectedSize,
      receivedBytes: 0,
      createdAt: Date.now(),
    });
    return {
      uploadId,
      chunkSize: UPLOAD_CHUNK_BYTES,
      supportsBase64: true,
      fileName: cleanName,
      targetDir: resolvedDir.relPath,
      usage,
    };
  }

  async function appendUploadChunk(owner, uploadId, chunkBuf) {
    const up = activeUploads.get(String(uploadId || ""));
    if (!up || up.owner !== String(owner)) {
      throw Object.assign(new Error("Сессия загрузки не найдена"), { status: 404 });
    }
    if (!Buffer.isBuffer(chunkBuf) || chunkBuf.length === 0) {
      return { ok: true, receivedBytes: up.receivedBytes };
    }
    if (chunkBuf.length > UPLOAD_CHUNK_BYTES + 1024 * 1024) {
      throw Object.assign(new Error("Слишком большой чанк"), { status: 413 });
    }
    const usage = await getUsage(up.owner);
    if (usage.usedBytes + up.receivedBytes + chunkBuf.length > usage.quotaBytes) {
      activeUploads.delete(up.id);
      await fsp.unlink(up.partPath).catch(() => {});
      throw Object.assign(
        new Error(
          `Превышена квота хранилища (${formatSizeShort(usage.quotaBytes)})`
        ),
        { status: 413 }
      );
    }
    await fsp.appendFile(up.partPath, chunkBuf);
    up.receivedBytes += chunkBuf.length;
    return { ok: true, receivedBytes: up.receivedBytes };
  }

  async function finishUpload(owner, agentId, uploadId, { sessionKey = "", sessionTitle = "", recordArtifact = true } = {}) {
    const up = activeUploads.get(String(uploadId || ""));
    if (!up || up.owner !== String(owner)) {
      throw Object.assign(new Error("Сессия загрузки не найдена"), { status: 404 });
    }
    activeUploads.delete(up.id);

    if (up.totalSize > 0 && up.receivedBytes !== up.totalSize) {
      await fsp.unlink(up.partPath).catch(() => {});
      throw Object.assign(
        new Error(`файл загружен не полностью: ${up.receivedBytes} из ${up.totalSize} байт`),
        { status: 400 }
      );
    }

    const rootReal = await ensureOwnerRoot(up.owner);
    const resolvedDir = await resolveOwnerPath(up.owner, up.targetDirRel, { mustExist: false });
    await fsp.mkdir(resolvedDir.absPath, { recursive: true, mode: 0o750 });

    const { absPath, name } = await ensureUniqueFilePath(resolvedDir.absPath, up.fileName);
    await fsp.rename(up.partPath, absPath);
    const st = await fsp.stat(absPath);
    const relPath = path.relative(rootReal, absPath).replace(/\\/g, "/");
    const dirRel = path.dirname(relPath) === "." ? "." : path.dirname(relPath).replace(/\\/g, "/");
    const mime = guessMime(name, up.mime);
    const kind = guessMediaKind(name, mime);
    const media = mediaStore.registerFile(up.owner, agentId, absPath, { filename: name, mime });

    let artifact = null;
    if (recordArtifact) {
      artifact = await recordCloudArtifact(up.owner, agentId, {
        absPath,
        name,
        mime,
        size: st.size,
        sessionKey,
        sessionTitle,
        origin: "user",
        copyIntoStorage: false,
      });
    }
    const usage = await getUsage(up.owner);
    return {
      ok: true,
      file: {
        id: artifact?.id || crypto.createHash("sha256").update(`${up.owner}:${absPath}`).digest("hex").slice(0, 16),
        name,
        mime,
        kind,
        size: st.size,
        absPath,
        relPath,
        dirRel,
        token: media?.token || "",
        url: media?.url || "",
        downloadUrl: media?.downloadUrl || "",
      },
      artifact,
      usage,
    };
  }

  async function recordCloudArtifact(
    owner,
    agentId,
    { absPath, name = "", mime = "", size = 0, sessionKey = "", sessionTitle = "", origin = "assistant", createdAt = Date.now(), copyIntoStorage = true }
  ) {
    if (!absPath || typeof absPath !== "string") return null;
    const ownerStr = String(owner);
    let realPath;
    let st;
    try {
      realPath = await fsp.realpath(absPath);
      st = await fsp.stat(realPath);
    } catch {
      return null;
    }
    if (!st.isFile() || st.size <= 0) return null;

    const rootReal = await ensureOwnerRoot(ownerStr);
    let finalAbs = realPath;

    // If file came from OpenClaw temp/media outside user's personal storage, mirror it into user's storage so it stays browsable in Tab 3 & deletable!
    if (copyIntoStorage && !isInside(rootReal, realPath)) {
      const existingByOrigin = artifacts.find(
        (a) => a.owner === ownerStr && a.source === "cloud" && a.originPath === realPath
      );
      if (existingByOrigin && fs.existsSync(existingByOrigin.absPath)) {
        finalAbs = existingByOrigin.absPath;
      } else {
        const usage = await getUsage(ownerStr);
        if (usage.usedBytes + st.size <= usage.quotaBytes) {
          const destDir = path.join(rootReal, "noproject", todayFolder());
          await fsp.mkdir(destDir, { recursive: true, mode: 0o750 });
          const cleanName = sanitizeFilename(prettifyFilename(name || path.basename(realPath)), "artifact");
          const uniq = await ensureUniqueFilePath(destDir, cleanName);
          try {
            await fsp.link(realPath, uniq.absPath);
          } catch {
            await fsp.copyFile(realPath, uniq.absPath);
          }
          finalAbs = uniq.absPath;
        }
      }
    }

    const inPersonal = isInside(rootReal, finalAbs);
    const relPath = inPersonal ? path.relative(rootReal, finalAbs).replace(/\\/g, "/") : "";
    const dirRel = relPath ? (path.dirname(relPath) === "." ? "." : path.dirname(relPath).replace(/\\/g, "/")) : "";
    const cleanDisplayName = prettifyFilename(name || path.basename(finalAbs));
    const resolvedMime = guessMime(cleanDisplayName, mime);
    const kind = guessMediaKind(cleanDisplayName, resolvedMime);

    const existing = artifacts.find(
      (a) => a.owner === ownerStr && a.source === "cloud" && (a.absPath === finalAbs || (realPath !== finalAbs && a.originPath === realPath))
    );
    if (existing) {
      if (sessionKey && !existing.sessionKey) existing.sessionKey = sessionKey;
      if (sessionTitle && !existing.sessionTitle) existing.sessionTitle = sessionTitle;
      existing.size = st.size;
      existing.relPath = relPath;
      existing.dirRel = dirRel;
      persist();
      return existing;
    }

    const rec = {
      id: "art_" + crypto.randomBytes(8).toString("hex"),
      owner: ownerStr,
      source: "cloud",
      origin,
      kind,
      name: cleanDisplayName,
      mime: resolvedMime,
      size: size || st.size,
      sessionKey: String(sessionKey || ""),
      sessionTitle: String(sessionTitle || ""),
      createdAt: Number(createdAt) || Date.now(),
      absPath: finalAbs,
      originPath: realPath !== finalAbs ? realPath : undefined,
      relPath,
      dirRel,
    };
    artifacts.push(rec);
    persist();
    mediaStore.registerFile(ownerStr, agentId, finalAbs, { filename: cleanDisplayName, mime: resolvedMime });
    return rec;
  }

  function recordLocalArtifact(
    owner,
    { localPath, name = "", workspaceRoot = "", workspaceName = "", sessionKey = "", sessionTitle = "", createdAt = Date.now() }
  ) {
    if (!localPath || typeof localPath !== "string") return null;
    const ownerStr = String(owner);
    const cleanPath = localPath.trim();
    const key = cleanPath.toLowerCase();
    const existing = artifacts.find(
      (a) => a.owner === ownerStr && a.source === "local" && String(a.localPath || "").toLowerCase() === key && a.sessionKey === String(sessionKey || "")
    );
    if (existing) {
      if (sessionTitle && !existing.sessionTitle) existing.sessionTitle = sessionTitle;
      persist();
      return existing;
    }
    const baseName = name || path.basename(cleanPath.replace(/\\/g, "/")) || cleanPath;
    const mime = guessMime(baseName);
    const kind = guessMediaKind(baseName, mime);
    const rec = {
      id: "loc_" + crypto.randomBytes(8).toString("hex"),
      owner: ownerStr,
      source: "local",
      origin: "assistant",
      kind,
      name: baseName,
      mime,
      size: 0,
      sessionKey: String(sessionKey || ""),
      sessionTitle: String(sessionTitle || ""),
      createdAt: Number(createdAt) || Date.now(),
      localPath: cleanPath,
      workspaceRoot: String(workspaceRoot || ""),
      workspaceName: String(workspaceName || ""),
    };
    artifacts.push(rec);
    persist();
    return rec;
  }

  async function syncFromHistoryMessages(owner, agentId, { sessionKey, sessionTitle = "", workspace = null, messages = [] }) {
    if (!Array.isArray(messages) || !messages.length) return;
    for (const m of messages) {
      if (!m || typeof m !== "object") continue;
      if (Array.isArray(m.files)) {
        for (const f of m.files) {
          const entry = f?.token ? mediaStore.getForOwner(f.token, owner) : null;
          if (entry?.realPath) {
            await recordCloudArtifact(owner, agentId, {
              absPath: entry.realPath,
              name: f.name || entry.name,
              mime: f.mime || entry.mime,
              size: f.size || entry.size,
              sessionKey,
              sessionTitle,
              origin: m.role === "user" ? "user" : "assistant",
              createdAt: m.timestamp || Date.now(),
              copyIntoStorage: true,
            });
          }
        }
      }
      if (Array.isArray(m.artifacts)) {
        for (const a of m.artifacts) {
          const entry = a?.token ? mediaStore.getForOwner(a.token, owner) : null;
          if (entry?.realPath) {
            await recordCloudArtifact(owner, agentId, {
              absPath: entry.realPath,
              name: a.name || entry.name,
              mime: entry.mime || "text/markdown; charset=utf-8",
              size: a.size || entry.size,
              sessionKey,
              sessionTitle,
              origin: "assistant",
              createdAt: m.timestamp || Date.now(),
              copyIntoStorage: true,
            });
          }
        }
      }
      if (m.role === "assistant" && typeof m.text === "string" && workspace?.mode === "pc") {
        const locals = extractLocalArtifactPaths(m.text);
        for (const loc of locals) {
          recordLocalArtifact(owner, {
            localPath: loc.path,
            name: loc.name,
            workspaceRoot: workspace.localPath || "",
            workspaceName: workspace.name || "",
            sessionKey,
            sessionTitle,
            createdAt: m.timestamp || Date.now(),
          });
        }
      }
    }
  }

  async function listArtifacts(owner, agentId) {
    const ownerStr = String(owner);
    const rootReal = await ensureOwnerRoot(ownerStr);
    const alive = [];
    let dirty = false;

    for (const rec of artifacts) {
      if (rec.owner !== ownerStr) continue;
      if (rec.source === "cloud") {
        let st;
        try {
          st = await fsp.stat(rec.absPath);
        } catch {
          dirty = true;
          continue;
        }
        if (!st.isFile()) {
          dirty = true;
          continue;
        }
        const media = mediaStore.registerFile(ownerStr, agentId, rec.absPath, { filename: rec.name, mime: rec.mime });
        if (!media) continue;
        const inPersonal = isInside(rootReal, rec.absPath);
        const relPath = inPersonal ? path.relative(rootReal, rec.absPath).replace(/\\/g, "/") : "";
        const dirRel = relPath ? (path.dirname(relPath) === "." ? "." : path.dirname(relPath).replace(/\\/g, "/")) : "";
        alive.push({
          ...rec,
          size: st.size,
          relPath,
          dirRel,
          inStorage: inPersonal,
          token: media.token,
          url: media.url,
          downloadUrl: media.downloadUrl,
        });
      } else {
        alive.push({ ...rec });
      }
    }

    if (dirty) {
      const aliveIds = new Set(alive.map((x) => x.id));
      artifacts = artifacts.filter((a) => a.owner !== ownerStr || aliveIds.has(a.id));
      persist();
    }

    alive.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    const usage = await getUsage(ownerStr);
    return { items: alive, usage };
  }

  async function deleteCloudArtifact(owner, artifactId) {
    const ownerStr = String(owner);
    const idx = artifacts.findIndex((a) => a.owner === ownerStr && a.id === String(artifactId || ""));
    if (idx < 0) {
      throw Object.assign(new Error("Артефакт не найден"), { status: 404 });
    }
    const rec = artifacts[idx];
    if (rec.source !== "cloud") {
      throw Object.assign(new Error("Локальные файлы ПК нельзя удалять из облака — открой расположение на ПК"), { status: 400 });
    }
    const rootReal = await ensureOwnerRoot(ownerStr);
    if (rec.absPath && isInside(rootReal, rec.absPath)) {
      await fsp.unlink(rec.absPath).catch(() => {});
    }
    artifacts.splice(idx, 1);
    persist();
    const usage = await getUsage(ownerStr);
    return { ok: true, deletedId: rec.id, usage };
  }

  async function listStorageDirectory(owner, agentId, relPath = ".") {
    const ownerStr = String(owner);
    const resolved = await resolveOwnerPath(ownerStr, relPath, { mustExist: true });
    const entries = await fsp.readdir(resolved.absPath, { withFileTypes: true });
    const dirs = [];
    const files = [];

    for (const e of entries) {
      if (e.name === ".uploading") continue;
      if (e.isSymbolicLink()) continue;
      const full = path.join(resolved.absPath, e.name);
      const childRel = resolved.relPath === "." ? e.name : `${resolved.relPath}/${e.name}`;
      if (e.isDirectory()) {
        const [st, dstats] = await Promise.all([
          fsp.stat(full).catch(() => null),
          computeDirStats(full, resolved.rootReal),
        ]);
        dirs.push({
          type: "dir",
          name: e.name,
          relPath: childRel,
          size: dstats.bytes,
          fileCount: dstats.files,
          mtime: st?.mtimeMs || 0,
        });
      } else if (e.isFile()) {
        const st = await fsp.stat(full).catch(() => null);
        if (!st) continue;
        const mime = guessMime(e.name);
        const kind = guessMediaKind(e.name, mime);
        const media = mediaStore.registerFile(ownerStr, agentId, full, { filename: e.name, mime });
        files.push({
          type: "file",
          name: e.name,
          relPath: childRel,
          dirRel: resolved.relPath,
          size: st.size,
          mime,
          kind,
          mtime: st.mtimeMs || 0,
          url: media?.url || "",
          downloadUrl: media?.downloadUrl || "",
          token: media?.token || "",
        });
      }
    }

    dirs.sort((a, b) => b.size - a.size || a.name.localeCompare(b.name));
    files.sort((a, b) => (b.mtime || 0) - (a.mtime || 0) || a.name.localeCompare(b.name));

    const parentRel =
      resolved.relPath === "."
        ? null
        : path.dirname(resolved.relPath) === "."
          ? "."
          : path.dirname(resolved.relPath).replace(/\\/g, "/");
    const usage = await getUsage(ownerStr);
    return {
      currentRel: resolved.relPath,
      parentRel,
      dirs,
      files,
      usage,
    };
  }

  async function createStorageDir(owner, parentRel, name) {
    const cleanName = sanitizeDirName(name);
    const parent = await resolveOwnerPath(owner, parentRel || ".", { mustExist: true });
    const target = path.join(parent.absPath, cleanName);
    if (!isInside(parent.rootReal, target)) {
      throw Object.assign(new Error("Путь выходит за пределы хранилища"), { status: 403 });
    }
    await fsp.mkdir(target, { recursive: false, mode: 0o750 });
    return { ok: true, name: cleanName, relPath: parent.relPath === "." ? cleanName : `${parent.relPath}/${cleanName}` };
  }

  async function deleteStorageEntry(owner, relPath) {
    const ownerStr = String(owner);
    if (!relPath || relPath === "." || relPath === "/") {
      throw Object.assign(new Error("Нельзя удалить корневую папку хранилища"), { status: 400 });
    }
    const target = await resolveOwnerPath(ownerStr, relPath, { mustExist: true });
    if (target.absPath === target.rootReal) {
      throw Object.assign(new Error("Нельзя удалить корневую папку хранилища"), { status: 400 });
    }
    await fsp.rm(target.absPath, { recursive: true, force: true });

    // Remove matching cloud artifact records inside the deleted file/directory
    const before = artifacts.length;
    artifacts = artifacts.filter((a) => {
      if (a.owner !== ownerStr || a.source !== "cloud" || !a.absPath) return true;
      return a.absPath !== target.absPath && !a.absPath.startsWith(target.absPath + path.sep);
    });
    if (artifacts.length !== before) persist();

    const usage = await getUsage(ownerStr);
    return { ok: true, usage };
  }

  function resolveUploadedFilesForSend(owner, fileRefs) {
    if (!Array.isArray(fileRefs) || !fileRefs.length) return [];
    const ownerStr = String(owner);
    const rootPath = path.join(userBase, ownerStr);
    let rootReal;
    try {
      rootReal = fs.realpathSync(rootPath);
    } catch {
      return [];
    }
    const out = [];
    for (const ref of fileRefs) {
      const rel = typeof ref === "string" ? ref : ref?.relPath;
      if (!rel || typeof rel !== "string") continue;
      const candidate = path.resolve(rootReal, rel.replace(/\\/g, "/").replace(/^\/+/, ""));
      if (!isInside(rootReal, candidate)) continue;
      try {
        const real = fs.realpathSync(candidate);
        if (!isInside(rootReal, real)) continue;
        const st = fs.statSync(real);
        if (!st.isFile() || st.size <= 0) continue;
        const name = path.basename(real);
        const mime = guessMime(name, typeof ref === "object" ? ref.mime : "");
        const kind = guessMediaKind(name, mime);
        out.push({ absPath: real, relPath: path.relative(rootReal, real).replace(/\\/g, "/"), name, mime, kind, size: st.size });
      } catch {}
    }
    return out;
  }

  return {
    getUsage,
    initUpload,
    appendUploadChunk,
    finishUpload,
    recordCloudArtifact,
    recordLocalArtifact,
    syncFromHistoryMessages,
    listArtifacts,
    deleteCloudArtifact,
    listStorageDirectory,
    createStorageDir,
    deleteStorageEntry,
    resolveUploadedFilesForSend,
  };
}
