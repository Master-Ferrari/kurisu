import fsp from "node:fs/promises";
import path from "node:path";

const DEFAULT_REPOS_ROOT = "/home/nv1c56f5f39540/.openclaw/workspace/repos";
const DEFAULT_USER_REPOS_BASE = "/home/nv1c56f5f39540/.openclaw/user-repos";
// Users allowed to browse the shared workspace/repos directory on minebot (admins + existing pet-project user)
const SHARED_REPOS_OWNERS = new Set(["332387588", "364441410", "1127143625"]);

export function getVmRootsForOwner(owner, opts = {}) {
  const reposRoot = opts.reposRoot || DEFAULT_REPOS_ROOT;
  const userBase = opts.userBase || DEFAULT_USER_REPOS_BASE;
  const roots = [];
  if (SHARED_REPOS_OWNERS.has(String(owner))) {
    roots.push({ id: "repos", label: "workspace/repos", rootPath: reposRoot });
  }
  roots.push({
    id: "personal",
    label: `user-repos/${owner}`,
    rootPath: path.join(userBase, String(owner)),
  });
  return roots;
}

function isInside(rootReal, target) {
  const rel = path.relative(rootReal, target);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

export async function resolveVmPath(owner, rootId, relPath = ".", opts = {}) {
  const roots = getVmRootsForOwner(owner, opts);
  const chosen = roots.find((r) => r.id === rootId) || roots[0];
  await fsp.mkdir(chosen.rootPath, { recursive: true, mode: 0o750 });
  const rootReal = await fsp.realpath(chosen.rootPath);

  const norm = typeof relPath === "string" && relPath.trim() !== "" ? relPath.replace(/\\/g, "/") : ".";
  if (norm.includes("\0") || path.isAbsolute(norm) || /^[A-Za-z]:/.test(norm)) {
    throw Object.assign(new Error("Invalid relative path"), { status: 400 });
  }
  const candidate = path.resolve(rootReal, norm);
  if (!isInside(rootReal, candidate)) {
    throw Object.assign(new Error("Path escapes allowed VM root"), { status: 403 });
  }
  const realTarget = await fsp.realpath(candidate);
  if (!isInside(rootReal, realTarget)) {
    throw Object.assign(new Error("Symlink escapes allowed VM root"), { status: 403 });
  }
  return { root: chosen, rootReal, absPath: realTarget, relPath: path.relative(rootReal, realTarget).replace(/\\/g, "/") || "." };
}

export async function listVmDirectories(owner, rootId = "", relPath = ".", opts = {}) {
  const roots = getVmRootsForOwner(owner, opts);
  const resolved = await resolveVmPath(owner, rootId || roots[0].id, relPath, opts);
  const entries = await fsp.readdir(resolved.absPath, { withFileTypes: true });
  const dirs = entries
    .filter((e) => e.isDirectory() && !e.name.startsWith("."))
    .map((e) => ({
      name: e.name,
      relPath: resolved.relPath === "." ? e.name : `${resolved.relPath}/${e.name}`,
      absPath: path.join(resolved.absPath, e.name),
    }))
    .sort((a, b) => a.name.localeCompare(b.name));

  return {
    roots: roots.map((r) => ({ id: r.id, label: r.label })),
    activeRoot: resolved.root.id,
    currentRel: resolved.relPath,
    currentAbs: resolved.absPath,
    dirs,
  };
}

export async function createVmDirectory(owner, rootId, parentRel, name, opts = {}) {
  if (typeof name !== "string" || !/^[A-Za-z0-9._-]{1,64}$/.test(name.trim())) {
    throw Object.assign(new Error("Имя папки должно содержать только буквы, цифры, ., _, -"), { status: 400 });
  }
  const cleanName = name.trim();
  const resolved = await resolveVmPath(owner, rootId, parentRel || ".", opts);
  const target = path.join(resolved.absPath, cleanName);
  if (!isInside(resolved.rootReal, target)) {
    throw Object.assign(new Error("Path escapes allowed VM root"), { status: 403 });
  }
  await fsp.mkdir(target, { recursive: false, mode: 0o750 });
  const realCreated = await fsp.realpath(target);
  return {
    name: cleanName,
    rootId: resolved.root.id,
    relPath: path.relative(resolved.rootReal, realCreated).replace(/\\/g, "/"),
    absPath: realCreated,
  };
}
