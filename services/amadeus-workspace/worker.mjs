import crypto from "node:crypto";
import { once } from "node:events";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { channel } from "../amadeus-chat-api/node-wire.mjs";
import { isValidOwner } from "../amadeus-chat-api/user-scope.mjs";
import {
  DEFAULT_BWRAP_BIN,
  DEFAULT_USERS_ROOT,
  canIsolate,
  ensureOwnerDirs,
  isInsideRoot,
  openSandboxedPty,
  runSandboxedExec,
  safeResolvePath,
} from "./sandbox-exec.mjs";

const BLOCKED_BASENAME_RE = /^(openclaw\.json.*|\.env.*|id_rsa.*|id_ed25519.*|.*\.(key|pem|p12|pfx)|authorized_keys|shadow|passwd)$/i;
const BLOCKED_SEGMENT_RE = /(?:^|\/)(\.ssh|\.gnupg|credentials)(?:\/|$)/i;
const STAGED_NAME_RE = /^\.amadeus-upload-[a-f0-9]{32}$/;
const PROJECT_DIR_NAME_RE = /^[A-Za-z0-9._-]{1,64}$/;
const SESSION_ID_RE = /^[\w:-]{1,128}$/;

const SKIP_SEARCH_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  "dist",
  "build",
  "target",
  ".next",
  ".cache",
]);

const STAGED_FS_OPS = new Set(["stageChunk", "commitFile", "abortFile"]);
const MUTATING_FS_OPS = new Set(["write", "edit", "mkdir", "delete", "writeChunk", ...STAGED_FS_OPS]);
const MAX_STAGED_FILES = 64;
const STAGE_IDLE_MS = 15 * 60_000;
const MAX_WRITE_CHUNK_BYTES = 4 * 1024 * 1024;

const MAX_LIST_ENTRIES = 500;
const MAX_READ_BYTES = 128 * 1024;
const MAX_READ_LINES = 400;
const MAX_WRITE_BYTES = 512 * 1024;
const MAX_DIFF_SNAPSHOT_BYTES = 128 * 1024;
const MAX_SEARCH_MATCHES = 50;
const MAX_SEARCH_FILES = 500;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_CHUNK_BYTES = 2 * 1024 * 1024;
const DEFAULT_CHUNK_BYTES = 262_144;
const MAX_PTY_SESSIONS = 32;
const PTY_RAW_BATCH_BYTES = 24 * 1024; // 24 KB raw -> 32 KB base64
const PTY_HIGH_WATER_BYTES = 256 * 1024;

function sha256Hex(data) {
  return crypto.createHash("sha256").update(data).digest("hex");
}

function isAgentBlockedRelPath(relPath) {
  const clean = String(relPath || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean || clean === ".") return false;
  if (BLOCKED_SEGMENT_RE.test(clean)) return true;
  const parts = clean.split("/");
  return parts.some((seg) => BLOCKED_BASENAME_RE.test(seg) || STAGED_NAME_RE.test(seg));
}

function normalizeProjectArg(rawProject) {
  const raw = typeof rawProject === "string" ? rawProject.trim() : "";
  if (!raw || raw === ".") return ".";
  const clean = raw.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (!clean || clean === ".") return ".";
  if (clean.includes("\0") || path.isAbsolute(clean) || /^[A-Za-z]:/.test(clean)) {
    throw new Error("Некорректное имя проекта");
  }
  const segs = clean.split("/");
  if (segs.some((s) => !s || s === "." || s === "..")) {
    throw new Error("Некорректный путь проекта");
  }
  return clean;
}

async function resolveProjectRoot(projectsRootReal, rawProject, { createIfMissing = false } = {}) {
  const cleanProject = normalizeProjectArg(rawProject);
  if (cleanProject === ".") {
    return { cleanProject: ".", exists: true, projectRootReal: projectsRootReal };
  }
  const candidate = await safeResolvePath(projectsRootReal, cleanProject, { allowMissing: true });
  let exists = false;
  try {
    const st = await fsp.stat(candidate);
    if (!st.isDirectory()) throw new Error(`"${cleanProject}" не является папкой проекта`);
    exists = true;
  } catch (err) {
    if (err?.code !== "ENOENT") throw err;
    if (createIfMissing) {
      await fsp.mkdir(candidate, { recursive: true, mode: 0o700 });
      exists = true;
    }
  }
  if (!exists) {
    return { cleanProject, exists: false, projectRootReal: null };
  }
  const projectRootReal = await fsp.realpath(candidate);
  if (!isInsideRoot(projectsRootReal, projectRootReal)) {
    throw new Error("Project path escapes owner storage");
  }
  return { cleanProject, exists: true, projectRootReal };
}

async function resolveCheckedFsPath(rootReal, rawRelPath = ".", { allowMissing = false, agentMode = false } = {}) {
  const cleanInput = typeof rawRelPath === "string" && rawRelPath.trim() ? rawRelPath.trim() : ".";
  const normRel = cleanInput.replace(/\\/g, "/");
  if (agentMode && isAgentBlockedRelPath(normRel)) {
    throw new Error(`Access to sensitive file is blocked: ${normRel}`);
  }
  const resolved = await safeResolvePath(rootReal, normRel, { allowMissing });
  const rel = path.relative(rootReal, resolved).replace(/\\/g, "/") || ".";
  if (agentMode && isAgentBlockedRelPath(rel)) {
    throw new Error(`Access to sensitive file is blocked: ${rel}`);
  }
  return { resolved, cleanRel: rel };
}

// Transfer paths must not go through safeResolvePath: it resolves in-tree links.
function transferPath(raw, agentMode) {
  if (typeof raw !== "string" || !raw.trim() || raw.includes("\0")) throw new Error("Invalid path.");
  const rel = raw.replace(/\\/g, "/");
  if (path.isAbsolute(rel) || /^[A-Za-z]:/.test(rel) || rel.split("/").includes("..")) {
    throw new Error("Path escapes project root.");
  }
  const clean = path.posix.normalize(rel).replace(/\/$/, "");
  if (agentMode && isAgentBlockedRelPath(clean)) throw new Error("Access to sensitive file is blocked.");
  return clean;
}

// On Linux keep each parent pinned while opening its child, including during mkdir.
async function openTransferDir(root, rel, create) {
  const flags = fs.constants.O_DIRECTORY | fs.constants.O_NOFOLLOW | fs.constants.O_RDONLY;
  let handle = await fsp.open(root, flags);
  let dir = root;
  const pinned = () => process.platform === "linux" ? "/proc/self/fd/" + handle.fd : dir;
  try {
    for (const name of rel.split("/")) {
      if (!name || name === ".") continue;
      const child = path.join(pinned(), name);
      if (create) {
        try {
          await fsp.mkdir(child, { mode: 0o700 });
        } catch (err) {
          if (err.code !== "EEXIST") throw err;
        }
      }
      const parent = handle;
      handle = await fsp.open(child, flags);
      await parent.close();
      dir = path.join(dir, name);
    }
    return { handle, dir: pinned() };
  } catch (err) {
    await handle.close();
    throw err;
  }
}

function entryType(st) {
  if (st.isDirectory()) return "dir";
  if (st.isFile()) return "file";
  return st.isSymbolicLink() ? "symlink" : "other";
}

async function listDirectory(rootReal, dir, cleanRel, {
  offset = 0, limit = MAX_LIST_ENTRIES, revision, transfer = false, agentMode = false,
}) {
  if (!Number.isSafeInteger(offset) || offset < 0 ||
      !Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIST_ENTRIES ||
      (revision !== undefined && (typeof revision !== "string" || !revision.trim()))) {
    throw new Error("Invalid list offset, limit or revision.");
  }

  const stamp = async () => {
    const st = await fsp.stat(dir, { bigint: true });
    if (!st.isDirectory()) throw new Error("Path is not a directory.");
    return [st.dev, st.ino, st.mtimeNs, st.ctimeNs].join("/");
  };
  const before = await stamp();
  const items = [];
  let blockedCount = 0;
  for (const d of await fsp.readdir(dir, { withFileTypes: true })) {
    if ((agentMode || transfer) && isAgentBlockedRelPath(d.name)) {
      blockedCount++;
      continue;
    }
    let type = entryType(d);
    let linkStat;
    if (!transfer && type === "symlink") {
      // Preserve the browser's view of links to regular files and folders.
      try {
        const real = await fsp.realpath(path.join(dir, d.name));
        if (!isInsideRoot(rootReal, real)) continue;
        linkStat = await fsp.stat(real);
        type = entryType(linkStat);
      } catch {
        continue;
      }
    }
    if (!transfer && type !== "dir" && type !== "file") continue;
    items.push({ name: d.name, type, linkStat });
  }
  items.sort((a, b) => Number(b.type === "dir") - Number(a.type === "dir") || a.name.localeCompare(b.name));

  // The revision describes the ordered directory membership, not file contents.
  const current = sha256Hex(JSON.stringify([
    cleanRel, before, transfer, agentMode, blockedCount, items.map(({ name, type }) => [name, type]),
  ]));
  const changed = () => new Error("Directory changed. Restart listing from offset 0.");
  if (revision !== undefined && revision !== current) throw changed();

  const entries = [];
  for (const { name, type, linkStat } of items.slice(offset, offset + limit)) {
    const st = linkStat ?? await fsp.lstat(path.join(dir, name));
    if (entryType(st) !== type) throw changed();
    entries.push({ name, type, size: type === "file" ? st.size : 0, mtimeMs: st.mtimeMs });
  }
  if (before !== await stamp()) throw changed();
  const total = items.length;
  const truncated = offset + entries.length < total;
  return {
    ok: true, path: cleanRel, entries, truncated, offset, total,
    nextOffset: truncated ? offset + entries.length : null,
    revision: current,
    ...(transfer ? { blockedCount } : {}),
  };
}

async function snapshotFile(targetPath, prefixLimit = 0) {
  const hash = crypto.createHash("sha256");
  const parts = [];
  let size = 0;
  for await (const chunk of fs.createReadStream(targetPath)) {
    hash.update(chunk);
    if (prefixLimit > 0 && size < prefixLimit) {
      parts.push(chunk.subarray(0, prefixLimit - size));
    }
    size += chunk.length;
  }
  return {
    sha256: hash.digest("hex"),
    prefix: prefixLimit > 0 ? Buffer.concat(parts) : Buffer.alloc(0),
    size,
  };
}

async function readSmallUtf8Safe(filePath, maxBytes = MAX_DIFF_SNAPSHOT_BYTES) {
  try {
    const st = await fsp.stat(filePath);
    if (!st.isFile()) return { existed: false, content: null };
    if (st.size > maxBytes) return { existed: true, content: null };
    const buf = await fsp.readFile(filePath);
    if (buf.subarray(0, 1024).includes(0)) return { existed: true, content: null };
    return { existed: true, content: buf.toString("utf8") };
  } catch {
    return { existed: false, content: null };
  }
}

async function writeAll(handle, bytes) {
  for (let done = 0; done < bytes.length;) {
    const { bytesWritten } = await handle.write(bytes, done, bytes.length - done);
    if (!bytesWritten) throw new Error("Short write: no progress.");
    done += bytesWritten;
  }
}

async function checkDestination(target) {
  try {
    if (!(await fsp.lstat(target)).isFile()) {
      throw new Error("Destination must be a regular file, not a directory or symbolic link.");
    }
  } catch (err) {
    if (err.code !== "ENOENT") throw err;
  }
}

// Keep the descriptor open until publication or abort. A reused temp name
// must never let a request claim or clean up somebody else's file.
function ownsTemp(stage) {
  const named = fs.lstatSync(stage.temp, { bigint: true, throwIfNoEntry: false });
  if (!named?.isFile()) return false;
  const opened = fs.fstatSync(stage.file.fd, { bigint: true });
  return opened.dev === named.dev && opened.ino === named.ino;
}

function createStagedWrites() {
  const stages = new Map();

  async function release(stage) {
    clearTimeout(stage.timer);
    stages.delete(stage.key);
    try {
      if (stage.file && ownsTemp(stage)) fs.unlinkSync(stage.temp);
    } finally {
      await Promise.all([stage.file?.close(), stage.parent?.close()]);
    }
  }

  async function run(root, args) {
    const { owner, project, op, path: rawPath, transferId, offset, data, size, overwrite, agentMode } = args;
    if (typeof project !== "string" || typeof agentMode !== "boolean" || args.readOnly !== false ||
        typeof transferId !== "string" || !/^[a-f0-9]{32}$/i.test(transferId)) {
      throw new Error("Invalid project, access flags or transferId.");
    }
    const cleanProject = transferPath(normalizeProjectArg(project), agentMode);
    const rel = transferPath(rawPath, agentMode);
    if (rel === "." || /[\\/]\.?$/.test(rawPath) || STAGED_NAME_RE.test(path.basename(rel))) {
      throw new Error("Invalid destination file path.");
    }
    const key = owner + "/" + transferId;
    const binding = JSON.stringify([cleanProject, rel, agentMode]);
    let stage = stages.get(key);
    if (stage && (stage.binding !== binding || stage.busy)) throw new Error("Transfer mismatch or busy.");
    if (op === "abortFile") {
      if (stage) await release(stage);
      return { ok: true };
    }

    let bytes;
    if (op === "stageChunk") {
      if (!Number.isSafeInteger(offset) || offset < 0 || (stage ? offset === 0 || offset !== stage.size : offset !== 0)) {
        throw new Error("Invalid stage offset.");
      }
      if (typeof data !== "string" || data.length > Math.ceil(MAX_WRITE_CHUNK_BYTES / 3) * 4) {
        throw new Error("Invalid chunk or chunk exceeds 4 MB limit.");
      }
      bytes = Buffer.from(data, "base64");
      if (bytes.length > MAX_WRITE_CHUNK_BYTES || bytes.toString("base64") !== data) {
        throw new Error("Invalid base64 chunk.");
      }
    } else if (!stage || !Number.isSafeInteger(size) || size !== stage.size || typeof overwrite !== "boolean") {
      throw new Error("Unknown transfer, size mismatch or invalid overwrite flag.");
    }

    // Reserve before the first await so concurrent chunks cannot share an offset.
    const first = !stage;
    if (first) {
      if (stages.size >= MAX_STAGED_FILES) throw new Error("Too many pending transfers.");
      stage = { key, binding, size: 0 };
      stages.set(key, stage);
    }
    stage.busy = true;
    clearTimeout(stage.timer);
    try {
      if (first) {
        const parentRel = path.join(cleanProject, path.dirname(rel));
        const { handle, dir } = await openTransferDir(root, parentRel, true);
        stage.parent = handle;
        stage.dir = dir;
        stage.expectedDir = path.resolve(root, parentRel);
        stage.target = path.join(dir, path.basename(rel));
        stage.temp = path.join(dir, ".amadeus-upload-" + crypto.randomBytes(16).toString("hex"));
        await checkDestination(stage.target);
        stage.file = await fsp.open(stage.temp,
          fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_NOFOLLOW, 0o600);
      } else {
        if (await fsp.realpath(stage.dir) !== stage.expectedDir) throw new Error("Transfer directory changed.");
        const st = await stage.file.stat({ bigint: true });
        if (st.nlink !== 1n || st.size !== BigInt(stage.size) || st.ctimeNs !== stage.ctimeNs || !ownsTemp(stage)) {
          throw new Error("Staged file changed.");
        }
      }
      if (op === "stageChunk") {
        await writeAll(stage.file, bytes);
        const st = await stage.file.stat({ bigint: true });
        if (st.size !== BigInt(offset + bytes.length) || st.nlink !== 1n) throw new Error("Staged size mismatch.");
        stage.size = Number(st.size);
        stage.ctimeNs = st.ctimeNs;
        return { ok: true, size: stage.size };
      }

      await stage.file.sync();
      await checkDestination(stage.target);
      if (!ownsTemp(stage)) throw new Error("Staged file changed.");
      if (overwrite) fs.renameSync(stage.temp, stage.target);
      else fs.linkSync(stage.temp, stage.target); // Atomic create-if-absent.
      // Once published, a cleanup error must not prompt the sender to retry.
      await release(stage).catch((err) => console.warn("Upload cleanup failed", err.code));
      return { ok: true, size };
    } catch (err) {
      if (first) await release(stage);
      throw err;
    } finally {
      stage.busy = false;
      if (stages.get(key) === stage) {
        stage.timer = setTimeout(() => release(stage).catch(() => {}), STAGE_IDLE_MS);
        stage.timer.unref();
      }
    }
  }

  return {
    run,
    isBusy: () => stages.size > 0,
    abortAll() {
      for (const stage of stages.values()) void release(stage).catch(() => {});
    },
  };
}

export function createWorkspaceHandler({
  usersRoot = DEFAULT_USERS_ROOT,
  bwrapBin = DEFAULT_BWRAP_BIN,
  isolated = false,
  getWire = () => null,
} = {}) {
  /** @type {Map<string, { kill: () => void }>} */
  const activeExecs = new Map();
  /** @type {Map<string, { sessionId: string, owner: string, handle: object, close: (immediate?: boolean) => void }>} */
  const activePtys = new Map();
  const stagedWrites = createStagedWrites();
  let activeOps = 0;

  async function withOp(fn) {
    activeOps++;
    try {
      return await fn();
    } finally {
      activeOps--;
    }
  }

  function isBusy() {
    return activeExecs.size > 0 || activePtys.size > 0 || activeOps > 0 || stagedWrites.isBusy();
  }

  function abortAllActivity() {
    stagedWrites.abortAll();
    for (const item of activeExecs.values()) {
      try { item.kill(); } catch {}
    }
    activeExecs.clear();
    for (const pty of activePtys.values()) {
      try { pty.close(true); } catch {}
    }
    activePtys.clear();
  }

  function closeAllPtys() {
    for (const pty of activePtys.values()) {
      try { pty.close(true); } catch {}
    }
    activePtys.clear();
  }

  async function handleProjects(args = {}) {
    const { owner, action, relPath = ".", name } = args || {};
    if (!isValidOwner(String(owner ?? ""))) throw new Error("Некорректный владелец");
    return withOp(async () => {
      const { projectsRootReal } = await ensureOwnerDirs(owner, usersRoot);
      const cleanRelInput = typeof relPath === "string" && relPath.trim() ? relPath.trim() : ".";

      if (action === "list") {
        const targetDir = await safeResolvePath(projectsRootReal, cleanRelInput);
        const st = await fsp.stat(targetDir);
        if (!st.isDirectory()) throw new Error("Указанный путь не является папкой");
        const currentRel = path.relative(projectsRootReal, targetDir).replace(/\\/g, "/") || ".";
        const parentRel = currentRel === "."
          ? null
          : (path.posix.dirname(currentRel) === "." ? "." : path.posix.dirname(currentRel));
        const dirents = await fsp.readdir(targetDir, { withFileTypes: true });
        const dirs = [];
        for (const d of dirents) {
          if (!d.name || d.name === "." || d.name === ".." || d.isSymbolicLink() || !d.isDirectory()) continue;
          const full = path.join(targetDir, d.name);
          const dst = await fsp.stat(full).catch(() => null);
          if (!dst?.isDirectory()) continue;
          const childRel = currentRel === "." ? d.name : `${currentRel}/${d.name}`;
          dirs.push({ name: d.name, relPath: childRel, mtimeMs: dst.mtimeMs });
        }
        dirs.sort((a, b) => a.name.localeCompare(b.name));
        return { ok: true, currentRel, parentRel, dirs };
      }

      if (action === "mkdir") {
        const cleanName = typeof name === "string" ? name.trim() : "";
        if (!PROJECT_DIR_NAME_RE.test(cleanName) || cleanName === "." || cleanName === "..") {
          throw new Error("Некорректное имя папки проекта");
        }
        const parentDir = await safeResolvePath(projectsRootReal, cleanRelInput);
        const pst = await fsp.stat(parentDir);
        if (!pst.isDirectory()) throw new Error("Родительский путь не является папкой");
        const parentRel = path.relative(projectsRootReal, parentDir).replace(/\\/g, "/") || ".";
        const targetRel = parentRel === "." ? cleanName : `${parentRel}/${cleanName}`;
        const newDir = await safeResolvePath(projectsRootReal, targetRel, { allowMissing: true });
        await fsp.mkdir(newDir, { recursive: true, mode: 0o700 });
        const realCreated = await fsp.realpath(newDir);
        if (!isInsideRoot(projectsRootReal, realCreated)) {
          throw new Error("Путь выходит за пределы хранилища проектов");
        }
        const createdRel = path.relative(projectsRootReal, realCreated).replace(/\\/g, "/");
        return { ok: true, created: { name: cleanName, relPath: createdRel } };
      }

      if (action === "delete") {
        const norm = cleanRelInput.replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
        if (!norm || norm === ".") {
          throw new Error("Нельзя удалить корневую папку проектов");
        }
        const parentRel = path.posix.dirname(norm) || ".";
        const base = path.posix.basename(norm);
        if (!base || base === "." || base === "..") {
          throw new Error("Некорректный путь папки");
        }
        const realParent = await safeResolvePath(projectsRootReal, parentRel);
        const target = path.join(realParent, base);
        if (!isInsideRoot(projectsRootReal, target) || target === projectsRootReal) {
          throw new Error("Путь выходит за пределы хранилища проектов");
        }
        const lst = await fsp.lstat(target);
        if (!lst.isDirectory() && !lst.isSymbolicLink()) {
          throw new Error("Указанный путь не является папкой");
        }
        await fsp.rm(target, { recursive: true, force: false });
        return { ok: true };
      }

      throw new Error(`Неизвестное действие projects: ${action}`);
    });
  }

  async function handleFs(args = {}) {
    const {
      owner,
      project = ".",
      op,
      path: relPath = ".",
      startLine,
      endLine,
      content,
      target: rawTarget,
      replacement: rawReplacement,
      replaceAll = false,
      expectedSha256,
      query,
      offset = 0,
      length = DEFAULT_CHUNK_BYTES,
      data,
      append = false,
      readOnly = false,
      agentMode = false,
    } = args || {};

    if (!isValidOwner(String(owner ?? ""))) throw new Error("Некорректный владелец");
    if (typeof op !== "string" || !op) return { ok: false, error: "Operation 'op' is required." };

    if (readOnly && MUTATING_FS_OPS.has(op)) {
      return { ok: false, readOnlyBlocked: true, error: "режим «только чтение» включён для этого чата" };
    }

    return withOp(async () => {
      try {
        const { projectsRootReal } = await ensureOwnerDirs(owner, usersRoot);
        if (STAGED_FS_OPS.has(op)) return await stagedWrites.run(projectsRootReal, args);
        if (op === "list" && args.transfer !== undefined && typeof args.transfer !== "boolean") {
          throw new Error("Invalid list transfer flag.");
        }
        if (op === "list" && args.transfer === true) {
          const cleanProject = transferPath(normalizeProjectArg(project), true);
          const cleanRel = transferPath(relPath, true);
          const { handle, dir } = await openTransferDir(projectsRootReal, path.join(cleanProject, cleanRel), false);
          try {
            return await listDirectory(projectsRootReal, dir, cleanRel, args);
          } finally {
            await handle.close();
          }
        }
        const projInfo = await resolveProjectRoot(projectsRootReal, project, {
          createIfMissing: !readOnly && op !== "stat",
        });

        if (op === "status") {
          return {
            ok: true,
            connected: true,
            stagedWrites: true,
            project: projInfo.cleanProject,
            exists: projInfo.exists,
          };
        }

        if (!projInfo.exists || !projInfo.projectRootReal) {
          if (op === "stat") {
            return { ok: true, exists: false, type: "missing", size: 0, mtimeMs: 0 };
          }
          return { ok: false, error: `Папка проекта "${projInfo.cleanProject}" не существует.` };
        }

        const rootReal = projInfo.projectRootReal;

        if (op === "list") {
          const { resolved, cleanRel } = await resolveCheckedFsPath(rootReal, relPath, { agentMode });
          return await listDirectory(rootReal, resolved, cleanRel, args);
        }

        if (op === "stat") {
          const { resolved } = await resolveCheckedFsPath(rootReal, relPath, {
            allowMissing: true,
            agentMode,
          });
          let realTarget;
          try {
            realTarget = await fsp.realpath(resolved);
          } catch (err) {
            if (err?.code === "ENOENT") {
              return { ok: true, exists: false, type: "missing", size: 0, mtimeMs: 0 };
            }
            throw err;
          }
          if (!isInsideRoot(rootReal, realTarget)) {
            return { ok: false, error: "Symlink escapes project root" };
          }
          const st = await fsp.stat(realTarget);
          if (st.isDirectory()) {
            return { ok: true, exists: true, type: "dir", size: 0, mtimeMs: st.mtimeMs };
          }
          if (st.isFile()) {
            let sha256;
            if (st.size <= 32 * 1024 * 1024) {
              sha256 = (await snapshotFile(realTarget, 0)).sha256;
            }
            return {
              ok: true,
              exists: true,
              type: "file",
              size: st.size,
              mtimeMs: st.mtimeMs,
              ...(sha256 ? { sha256 } : {}),
            };
          }
          return { ok: true, exists: false, type: "missing", size: 0, mtimeMs: 0 };
        }

        if (op === "read") {
          if (typeof relPath !== "string" || !relPath.trim() || relPath.trim() === ".") {
            return { ok: false, error: "Parameter 'path' is required." };
          }
          const { resolved, cleanRel } = await resolveCheckedFsPath(rootReal, relPath, { agentMode });
          const st = await fsp.stat(resolved);
          if (!st.isFile()) return { ok: false, error: "Path is not a regular file." };
          const snap = await snapshotFile(resolved, MAX_READ_BYTES);
          const allLines = snap.prefix.toString("utf8").split(/\r?\n/);
          const start = Math.max(1, Math.floor(Number(startLine || 1) || 1));
          const requestedEnd = endLine !== undefined && endLine !== null
            ? Math.floor(Number(endLine) || (start + MAX_READ_LINES - 1))
            : (start + MAX_READ_LINES - 1);
          const clampedEnd = Math.min(
            allLines.length,
            start + MAX_READ_LINES - 1,
            Math.max(start, requestedEnd)
          );
          const lines = allLines.slice(start - 1, clampedEnd);
          return {
            ok: true,
            path: cleanRel,
            startLine: start,
            endLine: lines.length > 0 ? start + lines.length - 1 : start,
            totalLines: allLines.length,
            truncated: snap.size > MAX_READ_BYTES || clampedEnd < allLines.length,
            sha256: snap.sha256,
            content: lines.join("\n"),
          };
        }

        if (op === "write") {
          if (typeof relPath !== "string" || !relPath.trim() || relPath.trim() === ".") {
            return { ok: false, error: "Parameter 'path' is required." };
          }
          if (typeof content !== "string") {
            return { ok: false, error: "Parameter 'content' must be a string." };
          }
          const bytes = Buffer.byteLength(content, "utf8");
          if (bytes > MAX_WRITE_BYTES) {
            return { ok: false, error: `Content exceeds ${MAX_WRITE_BYTES} bytes.` };
          }
          const { resolved, cleanRel } = await resolveCheckedFsPath(rootReal, relPath, {
            allowMissing: true,
            agentMode,
          });
          if (expectedSha256 !== undefined && expectedSha256 !== null && expectedSha256 !== "") {
            let current = "missing";
            try {
              current = (await snapshotFile(resolved, 0)).sha256;
            } catch (err) {
              if (err?.code !== "ENOENT") throw err;
            }
            if (current !== expectedSha256) {
              return { ok: false, conflict: true, error: "File changed. Read again before editing." };
            }
          }
          const beforeSnap = await readSmallUtf8Safe(resolved, MAX_DIFF_SNAPSHOT_BYTES);
          await fsp.mkdir(path.dirname(resolved), { recursive: true, mode: 0o700 });
          const realParent = await fsp.realpath(path.dirname(resolved));
          if (!isInsideRoot(rootReal, realParent)) {
            return { ok: false, error: "Parent escapes project root" };
          }
          try {
            await fsp.writeFile(resolved, content, {
              encoding: "utf8",
              flag: expectedSha256 === "missing" ? "wx" : "w",
            });
          } catch (err) {
            if (err?.code === "EEXIST") {
              return { ok: false, conflict: true, error: "File changed. Read again before editing." };
            }
            throw err;
          }
          return {
            ok: true,
            path: cleanRel,
            bytes,
            sha256: sha256Hex(content),
            beforeContent: beforeSnap.existed ? beforeSnap.content : null,
            afterContent: bytes <= MAX_DIFF_SNAPSHOT_BYTES ? content : null,
            existedBefore: beforeSnap.existed,
          };
        }

        if (op === "edit") {
          if (typeof relPath !== "string" || !relPath.trim() || relPath.trim() === ".") {
            return { ok: false, error: "Parameter 'path' is required." };
          }
          const targetText = typeof rawTarget === "string"
            ? rawTarget
            : (typeof args.old_string === "string" ? args.old_string : (typeof args.oldText === "string" ? args.oldText : null));
          const replacementText = typeof rawReplacement === "string"
            ? rawReplacement
            : (typeof args.new_string === "string" ? args.new_string : (typeof args.newText === "string" ? args.newText : null));
          if (targetText === null || !targetText.length) {
            return { ok: false, error: "Parameter 'target' must be a non-empty string." };
          }
          if (replacementText === null) {
            return { ok: false, error: "Parameter 'replacement' must be a string." };
          }
          const { resolved, cleanRel } = await resolveCheckedFsPath(rootReal, relPath, {
            allowMissing: false,
            agentMode,
          });
          const originalBuf = await fsp.readFile(resolved);
          const origSha = sha256Hex(originalBuf);
          if (expectedSha256 !== undefined && expectedSha256 !== null && expectedSha256 !== "" && expectedSha256 !== origSha) {
            return { ok: false, conflict: true, error: "File changed. Read again before editing." };
          }
          const raw = originalBuf.toString("utf8");
          let occurrences = 0;
          let pos = 0;
          while ((pos = raw.indexOf(targetText, pos)) !== -1) {
            occurrences++;
            pos += targetText.length;
          }
          if (occurrences === 0) {
            return { ok: false, error: "Target text not found in file." };
          }
          if (occurrences > 1 && !replaceAll) {
            return {
              ok: false,
              error: `Target text matched ${occurrences} times. Provide more surrounding context or set replaceAll=true.`,
            };
          }
          const next = replaceAll
            ? raw.split(targetText).join(replacementText)
            : raw.replace(targetText, () => replacementText);
          const bytes = Buffer.byteLength(next, "utf8");
          if (bytes > MAX_WRITE_BYTES) {
            return { ok: false, error: `Resulting file exceeds ${MAX_WRITE_BYTES} bytes.` };
          }
          await fsp.writeFile(resolved, next, "utf8");
          return {
            ok: true,
            path: cleanRel,
            replacements: replaceAll ? occurrences : 1,
            bytes,
            sha256: sha256Hex(next),
            beforeContent: originalBuf.length <= MAX_DIFF_SNAPSHOT_BYTES ? raw : null,
            afterContent: bytes <= MAX_DIFF_SNAPSHOT_BYTES ? next : null,
          };
        }

        if (op === "search") {
          const cleanQuery = typeof query === "string" ? query.trim() : "";
          if (!cleanQuery) return { ok: false, error: "Parameter 'query' is required." };
          const { resolved: startDir } = await resolveCheckedFsPath(rootReal, relPath, { agentMode });
          const qLower = cleanQuery.toLowerCase();
          const matches = [];
          let truncated = false;
          let filesScanned = 0;
          const deadline = Date.now() + 14_000;

          async function walk(dir, depth = 0) {
            if (depth > 10 || matches.length >= MAX_SEARCH_MATCHES || filesScanned >= MAX_SEARCH_FILES || Date.now() > deadline) {
              truncated = true;
              return;
            }
            let items;
            try {
              items = await fsp.readdir(dir, { withFileTypes: true });
            } catch {
              return;
            }
            for (const item of items) {
              if (matches.length >= MAX_SEARCH_MATCHES || filesScanned >= MAX_SEARCH_FILES || Date.now() > deadline) {
                truncated = true;
                return;
              }
              if (!item.name || item.name === "." || item.name === ".." || item.isSymbolicLink()) continue;
              const full = path.join(dir, item.name);
              const rel = path.relative(rootReal, full).replace(/\\/g, "/");
              if (agentMode && isAgentBlockedRelPath(rel)) continue;
              if (item.isDirectory()) {
                if (!SKIP_SEARCH_DIRS.has(item.name)) {
                  await walk(full, depth + 1);
                }
                continue;
              }
              if (!item.isFile()) continue;
              if (rel.toLowerCase().includes(qLower)) {
                matches.push({ path: rel, line: 0, text: "[filename match]" });
                if (matches.length >= MAX_SEARCH_MATCHES) {
                  truncated = true;
                  return;
                }
              }
              filesScanned++;
              const st = await fsp.stat(full).catch(() => null);
              if (!st || st.size === 0 || st.size > MAX_SEARCH_FILE_BYTES) continue;
              const buf = await fsp.readFile(full).catch(() => null);
              if (!buf || buf.subarray(0, 2048).includes(0)) continue;
              const lines = buf.toString("utf8").split(/\r?\n/);
              for (let i = 0; i < lines.length; i++) {
                if (lines[i].toLowerCase().includes(qLower)) {
                  matches.push({ path: rel, line: i + 1, text: lines[i].slice(0, 200) });
                  if (matches.length >= MAX_SEARCH_MATCHES) {
                    truncated = true;
                    return;
                  }
                }
              }
            }
          }

          await walk(startDir, 0);
          return { ok: true, query: cleanQuery, matches, truncated };
        }

        if (op === "mkdir") {
          const { resolved } = await resolveCheckedFsPath(rootReal, relPath, {
            allowMissing: true,
            agentMode,
          });
          await fsp.mkdir(resolved, { recursive: true, mode: 0o700 });
          const realCreated = await fsp.realpath(resolved);
          if (!isInsideRoot(rootReal, realCreated)) {
            return { ok: false, error: "Directory escapes project root" };
          }
          return { ok: true };
        }

        if (op === "delete") {
          const norm = String(relPath ?? "").trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
          if (!norm || norm === ".") {
            return { ok: false, error: "Cannot delete project root." };
          }
          if (agentMode && isAgentBlockedRelPath(norm)) {
            return { ok: false, error: `Access to sensitive file is blocked: ${norm}` };
          }
          const parentRel = path.posix.dirname(norm) || ".";
          const base = path.posix.basename(norm);
          if (!base || base === "." || base === "..") {
            return { ok: false, error: "Invalid delete path." };
          }
          const { resolved: realParent } = await resolveCheckedFsPath(rootReal, parentRel, {
            allowMissing: false,
            agentMode,
          });
          const target = path.join(realParent, base);
          if (!isInsideRoot(rootReal, target) || target === rootReal) {
            return { ok: false, error: "Path escapes project root." };
          }
          await fsp.lstat(target);
          await fsp.rm(target, { recursive: true, force: false });
          return { ok: true };
        }

        if (op === "readChunk") {
          if (typeof relPath !== "string" || !relPath.trim() || relPath.trim() === ".") {
            return { ok: false, error: "Parameter 'path' is required." };
          }
          const { resolved } = await resolveCheckedFsPath(rootReal, relPath, {
            allowMissing: false,
            agentMode,
          });
          const off = Math.max(0, Math.floor(Number(offset) || 0));
          const len = Math.min(Math.max(1, Math.floor(Number(length) || DEFAULT_CHUNK_BYTES)), MAX_CHUNK_BYTES);
          const fh = await fsp.open(resolved, "r");
          try {
            const st = await fh.stat();
            if (!st.isFile()) return { ok: false, error: "Path is not a regular file." };
            if (off >= st.size) {
              return { ok: true, size: st.size, mtimeMs: st.mtimeMs, data: "", eof: true };
            }
            const toRead = Math.min(len, st.size - off);
            const buf = Buffer.allocUnsafe(toRead);
            const { bytesRead } = await fh.read(buf, 0, toRead, off);
            return {
              ok: true,
              size: st.size,
              mtimeMs: st.mtimeMs,
              data: buf.subarray(0, bytesRead).toString("base64"),
              eof: off + bytesRead >= st.size,
            };
          } finally {
            await fh.close();
          }
        }

        if (op === "writeChunk") {
          if (typeof relPath !== "string" || !relPath.trim() || relPath.trim() === ".") {
            return { ok: false, error: "Parameter 'path' is required." };
          }
          if (typeof data !== "string") {
            return { ok: false, error: "Parameter 'data' (base64) is required." };
          }
          const buf = Buffer.from(data, "base64");
          if (buf.length > MAX_WRITE_CHUNK_BYTES) {
            return { ok: false, error: "Chunk size exceeds 4 MB limit." };
          }
          const { resolved } = await resolveCheckedFsPath(rootReal, relPath, {
            allowMissing: true,
            agentMode,
          });
          await fsp.mkdir(path.dirname(resolved), { recursive: true, mode: 0o700 });
          const realParent = await fsp.realpath(path.dirname(resolved));
          if (!isInsideRoot(rootReal, realParent)) {
            return { ok: false, error: "Parent escapes project root" };
          }
          const existingLstat = await fsp.lstat(resolved).catch(() => null);
          if (existingLstat?.isSymbolicLink()) {
            return { ok: false, error: "Refusing to write through symbolic link." };
          }
          const fh = await fsp.open(resolved, append ? "a" : "w", 0o600);
          try {
            await writeAll(fh, buf);
            const st = await fh.stat();
            return { ok: true, size: st.size };
          } finally {
            await fh.close();
          }
        }

        return { ok: false, error: `Unknown fs operation: ${op}` };
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  async function handleExec(args = {}) {
    const {
      owner,
      project = ".",
      command,
      timeoutMs = 60_000,
      readOnly = false,
      execId,
    } = args || {};

    if (!isValidOwner(String(owner ?? ""))) throw new Error("Некорректный владелец");
    if (!isolated) {
      return {
        ok: false,
        exitCode: 126,
        stdout: "",
        stderr: "Изоляция bubblewrap недоступна в контейнере amadeus-workspace",
        timedOut: false,
        error: "Изоляция bubblewrap недоступна в контейнере amadeus-workspace",
      };
    }
    if (typeof command !== "string" || !command.trim()) {
      return { ok: false, exitCode: 2, stdout: "", stderr: "Parameter 'command' is required.", timedOut: false, error: "Parameter 'command' is required." };
    }
    if (Buffer.byteLength(command, "utf8") > 64 * 1024) {
      return { ok: false, exitCode: 2, stdout: "", stderr: "Command exceeds 65536 bytes.", timedOut: false, error: "Command exceeds 65536 bytes." };
    }

    const { homeRootReal, projectsRootReal } = await ensureOwnerDirs(owner, usersRoot);
    const projInfo = await resolveProjectRoot(projectsRootReal, project, {
      createIfMissing: !readOnly,
    });
    if (!projInfo.exists || !projInfo.projectRootReal) {
      const msg = `Папка проекта "${projInfo.cleanProject}" не существует.`;
      return { ok: false, exitCode: 1, stdout: "", stderr: msg, timedOut: false, error: msg };
    }

    const trackId = typeof execId === "string" && execId.trim() ? execId.trim() : crypto.randomUUID();
    try {
      return await runSandboxedExec({
        homeRootReal,
        projectDirReal: projInfo.projectRootReal,
        command,
        timeoutMs,
        readOnly: Boolean(readOnly),
        bwrapBin,
        onSpawn(handle) {
          activeExecs.set(trackId, handle);
        },
      });
    } finally {
      activeExecs.delete(trackId);
    }
  }

  function handleExecAbort(args = {}) {
    const id = typeof args?.execId === "string" ? args.execId.trim() : "";
    if (!id) return { ok: false, aborted: false };
    const running = activeExecs.get(id);
    if (!running) return { ok: true, aborted: false };
    activeExecs.delete(id);
    try { running.kill(); } catch {}
    return { ok: true, aborted: true };
  }

  async function handlePty(args = {}) {
    const {
      action,
      owner,
      sessionId,
      target = "home",
      project = "",
      data = "",
      cols = 80,
      rows = 24,
    } = args || {};

    const sid = typeof sessionId === "string" ? sessionId.trim() : "";
    if (!SESSION_ID_RE.test(sid)) {
      throw new Error("Некорректный идентификатор PTY-сессии");
    }

    if (action === "open") {
      if (!isValidOwner(String(owner ?? ""))) throw new Error("Некорректный владелец");
      if (!isolated) {
        throw new Error("Изоляция bubblewrap недоступна в контейнере amadeus-workspace");
      }
      if (activePtys.has(sid)) {
        const prev = activePtys.get(sid);
        activePtys.delete(sid);
        try { prev.close(true); } catch {}
      }
      if (activePtys.size >= MAX_PTY_SESSIONS) {
        throw new Error("Достигнут лимит открытых терминалов в контейнере");
      }

      const { homeRootReal, projectsRootReal } = await ensureOwnerDirs(owner, usersRoot);
      const normTarget = target === "project" ? "project" : "home";
      let projectRel = "";
      let projectDirReal = null;

      if (normTarget === "project") {
        const projInfo = await resolveProjectRoot(projectsRootReal, project, { createIfMissing: true });
        projectRel = projInfo.cleanProject;
        projectDirReal = projInfo.projectRootReal;
      }

      let pendingChunks = [];
      let pendingBytes = 0;
      let paused = false;
      let exitInfo = null;
      let flushing = false;
      let ptyEntry = null;

      const pump = async () => {
        if (flushing) return;
        flushing = true;
        try {
          while (pendingChunks.length > 0) {
            const wire = getWire();
            if (!wire) {
              pendingChunks = [];
              pendingBytes = 0;
              ptyEntry?.close(true);
              return;
            }
            const outParts = [];
            let taken = 0;
            while (pendingChunks.length > 0 && taken < PTY_RAW_BATCH_BYTES) {
              const head = pendingChunks[0];
              const room = PTY_RAW_BATCH_BYTES - taken;
              if (head.length <= room) {
                outParts.push(head);
                taken += head.length;
                pendingChunks.shift();
              } else {
                outParts.push(head.subarray(0, room));
                pendingChunks[0] = head.subarray(room);
                taken += room;
              }
            }
            pendingBytes -= taken;
            if (paused && pendingBytes < PTY_HIGH_WATER_BYTES / 2) {
              paused = false;
              ptyEntry?.handle.resume();
            }
            const payload = outParts.length === 1 ? outParts[0] : Buffer.concat(outParts, taken);
            try {
              await wire.call("ptyEvent", {
                sessionId: sid,
                data: payload.toString("base64"),
                closed: false,
              });
            } catch {
              pendingChunks = [];
              pendingBytes = 0;
              ptyEntry?.close(true);
              return;
            }
          }

          if (exitInfo !== null) {
            const code = exitInfo;
            exitInfo = null;
            const wire = getWire();
            if (wire) {
              try {
                await wire.call("ptyEvent", {
                  sessionId: sid,
                  data: "",
                  closed: true,
                  exitCode: code,
                });
              } catch {}
            }
          }
        } finally {
          flushing = false;
          if (pendingChunks.length > 0 || exitInfo !== null) {
            void pump();
          }
        }
      };

      const handle = openSandboxedPty({
        homeRootReal,
        projectsRootReal,
        target: normTarget,
        projectRel,
        projectDirReal,
        cols,
        rows,
        bwrapBin,
        onData(chunk) {
          pendingChunks.push(chunk);
          pendingBytes += chunk.length;
          if (!paused && pendingBytes >= PTY_HIGH_WATER_BYTES) {
            paused = true;
            handle.pause();
          }
          void pump();
        },
        onExit(code) {
          if (activePtys.get(sid) === ptyEntry) {
            activePtys.delete(sid);
          }
          exitInfo = code;
          void pump();
        },
      });

      ptyEntry = {
        sessionId: sid,
        owner: String(owner),
        handle,
        close(immediate = false) {
          if (activePtys.get(sid) === ptyEntry) {
            activePtys.delete(sid);
          }
          handle.close(immediate);
        },
      };
      activePtys.set(sid, ptyEntry);
      return { ok: true, sessionId: sid };
    }

    if (action === "write") {
      const entry = activePtys.get(sid);
      if (!entry) return { ok: false, closed: true, error: "PTY session is closed" };
      if (owner !== undefined && String(owner) !== entry.owner) {
        throw new Error("Некорректный владелец PTY-сессии");
      }
      if (typeof data === "string" && data.length > 0) {
        const buf = Buffer.from(data, "base64");
        if (buf.length > 0) entry.handle.write(buf);
      }
      return { ok: true };
    }

    if (action === "resize") {
      const entry = activePtys.get(sid);
      if (!entry) return { ok: false, closed: true, error: "PTY session is closed" };
      if (owner !== undefined && String(owner) !== entry.owner) {
        throw new Error("Некорректный владелец PTY-сессии");
      }
      entry.handle.resize(cols, rows);
      return { ok: true };
    }

    if (action === "close") {
      const entry = activePtys.get(sid);
      if (entry) {
        if (owner !== undefined && String(owner) !== entry.owner) {
          throw new Error("Некорректный владелец PTY-сессии");
        }
        entry.close(false);
      }
      return { ok: true };
    }

    throw new Error(`Неизвестное действие pty: ${action}`);
  }

  async function dispatch(method, args) {
    switch (method) {
      case "projects": return handleProjects(args);
      case "fs": return handleFs(args);
      case "exec": return handleExec(args);
      case "execAbort": return handleExecAbort(args);
      case "pty": return handlePty(args);
      default: throw new Error(`Unknown workspace RPC method: ${method}`);
    }
  }

  return {
    dispatch,
    isBusy,
    abortAllActivity,
    closeAllPtys,
  };
}

export async function start(version, request) {
  process.umask(0o077);
  if (process.getuid?.() === 0) {
    throw new Error("amadeus-workspace worker must run as unprivileged user");
  }

  const probe = canIsolate({ bwrapBin: DEFAULT_BWRAP_BIN });
  const shared = probe.ok;
  if (!shared) {
    if (process.env.AMADEUS_REQUIRE_ISOLATION === "1") {
      throw new Error("bubblewrap isolation required: " + probe.error);
    }
    console.warn("bubblewrap isolation unavailable:", probe.error);
  } else {
    try {
      fs.writeFileSync(path.join(DEFAULT_USERS_ROOT, ".isolated"), "1");
    } catch {}
  }

  let currentWire = null;
  let currentSocket = null;
  let closing = false;
  let switching = false;

  const handler = createWorkspaceHandler({
    usersRoot: DEFAULT_USERS_ROOT,
    bwrapBin: DEFAULT_BWRAP_BIN,
    isolated: shared,
    getWire: () => currentWire,
  });

  async function stageBundle(target, bundle, allowForce) {
    if (allowForce) {
      try {
        return await request("stage-force " + target + " " + bundle);
      } catch {
        // Fallback if bootstrap only supports stage
      }
    }
    return request("stage " + target + " " + bundle);
  }

  async function update({ action, target, bundle, force, forceStage } = {}) {
    if (action === "stage") {
      if (!Number.isSafeInteger(target) || typeof bundle !== "string" || !bundle || switching) {
        throw new Error("invalid stage update");
      }
      return stageBundle(target, bundle, force === true || forceStage === true);
    }
    if (action !== "apply" || !Number.isSafeInteger(target) || switching) {
      throw new Error("invalid update");
    }
    if (handler.isBusy() && force !== true) {
      return "busy";
    }
    switching = true;
    try {
      if (typeof bundle === "string" && bundle) {
        const staged = await stageBundle(target, bundle, force === true || forceStage === true);
        if (staged !== target) throw new Error("stage rejected");
      }
      if (force === true) {
        handler.abortAllActivity();
      }
      await request("apply " + target);
      setTimeout(() => stop(0), 300);
      return "switching";
    } catch (err) {
      switching = false;
      throw err;
    }
  }

  function stop(code) {
    if (closing) return;
    closing = true;
    fs.rmSync("/tmp/registered", { force: true });
    handler.abortAllActivity();
    currentSocket?.destroy();
    process.exit(code);
  }

  process.once("SIGTERM", () => stop(0));
  process.once("SIGINT", () => stop(0));

  let markedReady = false;

  while (!closing) {
    while (!closing && !fs.existsSync("/channel/binding.json")) {
      await delay(500);
    }
    if (closing) break;

    let binding;
    try {
      binding = JSON.parse(fs.readFileSync("/channel/binding.json", "utf8"));
    } catch {
      await delay(500);
      continue;
    }
    const { id, owner } = binding || {};
    if (!/^ws[1-9]\d{0,5}$/.test(String(id || "")) || !isValidOwner(String(owner || ""))) {
      throw new Error("invalid workspace binding");
    }

    const socket = net.connect("/channel/workspace.sock");
    currentSocket = socket;
    let disconnectResolve;
    const disconnected = new Promise((resolve) => { disconnectResolve = resolve; });

    try {
      await once(socket, "connect");
      const wire = channel(
        socket,
        (method, params) => {
          if (method === "update") return update(params);
          if (switching) throw new Error("workspace updating");
          return handler.dispatch(method, params);
        },
        () => {
          if (currentWire === wire) currentWire = null;
          fs.rmSync("/tmp/registered", { force: true });
          handler.closeAllPtys();
          disconnectResolve();
        }
      );
      currentWire = wire;
      await wire.call("hello", { id, version, shared });
      fs.writeFileSync("/tmp/registered", id);
      if (!markedReady) {
        await request("ready " + version);
        markedReady = true;
      }
      console.log("connected", id, shared ? "bwrap" : "unisolated");
      await disconnected;
    } catch (err) {
      currentWire = null;
      fs.rmSync("/tmp/registered", { force: true });
      socket.destroy();
      if (!markedReady && process.env.AMADEUS_EXIT_ON_BOOT_ERROR === "1") {
        stop(1);
      }
    } finally {
      if (currentSocket === socket) currentSocket = null;
    }

    if (!closing) {
      await delay(1200);
    }
  }
}
