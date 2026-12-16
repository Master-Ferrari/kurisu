import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { validatePluginIcon } from "./public/modules/plugin-manifest.js";
import { OFFICIAL_CLIENT_VERSION, WEB_VERSION } from "./public/sdk/version.js";
import { isValidOwner } from "./user-scope.mjs";

export const CLIENT_ID_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;
export const SEMVER_RE = /^\d+\.\d+\.\d+$/;
export const WEB_VERSION_RE = /^\d+$/;
export const MAX_CLIENT_FILES = 32;
export const MAX_CLIENT_TOTAL_BYTES = 2 * 1024 * 1024;
export const MAX_CLIENT_FILE_BYTES = 1024 * 1024;
export const MAX_CLIENT_BUILD_BYTES = 128 * 1024 * 1024;

export const CLIENT_KINDS = Object.freeze(["web", "standalone"]);

export const CLIENT_BUILD_TARGETS = Object.freeze({
  windows: Object.freeze({ ext: ".exe", label: "windows .exe", mime: "application/octet-stream" }),
  "darwin-arm64": Object.freeze({ ext: ".dmg", label: "macos apple silicon .dmg", mime: "application/octet-stream" }),
  "darwin-x64": Object.freeze({ ext: ".dmg", label: "macos intel .dmg", mime: "application/octet-stream" }),
  android: Object.freeze({ ext: ".apk", label: "android .apk", mime: "application/vnd.android.package-archive" }),
  ios: Object.freeze({ ext: ".ipa", label: "ios .ipa", mime: "application/octet-stream" }),
});

export const CLIENT_BUILD_TARGET_LIST = Object.freeze(Object.keys(CLIENT_BUILD_TARGETS));

export function normalizeClientKind(raw, fallback = "web") {
  const v = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  if (v === "standalone" || v === "rework" || v === "native" || v === "global") return "standalone";
  if (v === "web" || v === "official" || v === "sdk") return "web";
  return fallback === "standalone" ? "standalone" : "web";
}

export const RESERVED_CLIENT_IDS = new Set([
  "default",
  "official",
  "amadeus",
  "draft",
  "local",
  "sdk",
  "api",
  "assets",
  "modules",
  "framemono",
  "console",
  "admin",
]);

export const CLIENT_FILE_MIME = new Map([
  [".html", "text/html; charset=utf-8"],
  [".js", "application/javascript; charset=utf-8"],
  [".mjs", "application/javascript; charset=utf-8"],
  [".css", "text/css; charset=utf-8"],
  [".json", "application/json; charset=utf-8"],
  [".svg", "image/svg+xml; charset=utf-8"],
]);

const ALLOWED_PROPER_WORDS = new Set(["Amadeus", "Kurisu"]);

function fail(message, status = 400) {
  throw Object.assign(new Error(message), { status });
}

export function compareSemver(a, b) {
  const pa = String(a || "0.0.0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "0.0.0").replace(/^v/i, "").split(".").map((n) => parseInt(n, 10) || 0);
  for (let i = 0; i < 3; i++) {
    if ((pa[i] || 0) !== (pb[i] || 0)) return (pa[i] || 0) - (pb[i] || 0);
  }
  return 0;
}

export function compareCoreVersion(a, b) {
  const sa = String(a ?? "").trim().replace(/^[v/]+/i, "");
  const sb = String(b ?? "").trim().replace(/^[v/]+/i, "");
  const aInt = WEB_VERSION_RE.test(sa);
  const bInt = WEB_VERSION_RE.test(sb);
  if (aInt && bInt) return Number(sa) - Number(sb);
  if (aInt !== bInt) return aInt ? 1 : -1;
  return compareSemver(sa, sb);
}

export function validateClientId(rawId) {
  const id = typeof rawId === "string" ? rawId.trim().toLowerCase() : "";
  if (!CLIENT_ID_RE.test(id)) {
    return { ok: false, error: "id клиента должен состоять из 2..40 символов a-z, 0-9, - или _" };
  }
  if (RESERVED_CLIENT_IDS.has(id)) {
    return { ok: false, error: `id «${id}» зарезервирован системой` };
  }
  return { ok: true, id };
}

function validateAmadeusText(text, field) {
  if (/[()[\]]/.test(text)) {
    return { ok: false, error: `поле «${field}» не должно содержать скобки` };
  }
  if (/@kurisu\b/i.test(text)) {
    return { ok: false, error: "имя Kurisu пишется без символа @" };
  }
  const words = text.match(/[A-Za-zА-ЯЁа-яё]+/g) || [];
  for (const w of words) {
    if (ALLOWED_PROPER_WORDS.has(w)) continue;
    if (w !== w.toLowerCase() && w !== w.toUpperCase()) {
      return {
        ok: false,
        error: `слово «${w}» нарушает стиль Amadeus — поле «${field}» должно быть в нижнем регистре или КАПСОМ (исключения только Amadeus и Kurisu)`,
      };
    }
  }
  return null;
}

export function validateClientName(rawName) {
  const name = typeof rawName === "string" ? rawName.trim() : "";
  if (name.length < 2 || name.length > 48) {
    return { ok: false, error: "название клиента должно быть от 2 до 48 символов" };
  }
  return validateAmadeusText(name, "название") || { ok: true, name };
}

export function validateClientDescription(raw = "") {
  if (typeof raw !== "string" || raw.length > 2000) {
    return { ok: false, error: "описание клиента должно быть текстом до 2000 символов" };
  }
  const description = raw.replace(/\r\n?/g, "\n").trim();
  return validateAmadeusText(description, "описание") || { ok: true, description };
}

export function validateClientChangelog(raw = "") {
  if (typeof raw !== "string" || raw.length > 2000) {
    return { ok: false, error: "описание изменений должно быть текстом до 2000 символов" };
  }
  const changelog = raw.replace(/\r\n?/g, "\n").trim();
  return { ok: true, changelog };
}

export function validateSemver(raw, field = "версия") {
  const v = typeof raw === "string" ? raw.trim().replace(/^v/i, "") : "";
  if (!SEMVER_RE.test(v)) {
    return { ok: false, error: `поле «${field}» должно быть в формате X.Y.Z` };
  }
  return { ok: true, version: v };
}

export function validateCoreVersion(raw, field = "версия веба") {
  const v = (typeof raw === "number" ? String(raw) : typeof raw === "string" ? raw : "")
    .trim()
    .replace(/^[v/]+/i, "");
  if (WEB_VERSION_RE.test(v) && Number(v) > 0) {
    return { ok: true, version: String(Number(v)) };
  }
  if (SEMVER_RE.test(v)) {
    return { ok: true, version: v };
  }
  return { ok: false, error: `поле «${field}» должно быть целым номером веб-версии (например, ${WEB_VERSION})` };
}

export function normalizeClientFilePath(rawPath) {
  if (typeof rawPath !== "string") return null;
  let cleaned = rawPath.trim().replace(/\\/g, "/");
  if (cleaned.startsWith("./")) cleaned = cleaned.slice(2);
  if (!cleaned || cleaned.startsWith("/") || cleaned.endsWith("/")) return null;
  const parts = cleaned.split("/");
  if (parts.length > 6) return null;
  for (const part of parts) {
    if (!part || part === "." || part === ".." || !/^[A-Za-z0-9._-]+$/.test(part)) {
      return null;
    }
  }
  const ext = path.posix.extname(cleaned).toLowerCase();
  if (!CLIENT_FILE_MIME.has(ext)) return null;
  return cleaned;
}

export function validateClientFiles(rawFiles, { name = "Amadeus", allowEmpty = false } = {}) {
  if (rawFiles === undefined || rawFiles === null) {
    if (allowEmpty) return { ok: true, files: {}, totalBytes: 0, fileCount: 0 };
    return { ok: false, error: "передай объект files вида { 'index.html': '...', 'app.js': '...' }" };
  }
  if (typeof rawFiles !== "object" || Array.isArray(rawFiles)) {
    return { ok: false, error: "передай объект files вида { 'index.html': '...', 'app.js': '...' }" };
  }
  const entries = Object.entries(rawFiles);
  if (!entries.length) {
    if (allowEmpty) return { ok: true, files: {}, totalBytes: 0, fileCount: 0 };
    return { ok: false, error: "бандл клиента не может быть пустым" };
  }
  if (entries.length > MAX_CLIENT_FILES) {
    return { ok: false, error: `слишком много файлов в бандле (максимум ${MAX_CLIENT_FILES})` };
  }
  const files = {};
  let totalBytes = 0;
  for (const [rawKey, rawVal] of entries) {
    const rel = normalizeClientFilePath(rawKey);
    if (!rel) {
      return { ok: false, error: `недопустимый путь или расширение файла «${rawKey}» (разрешены .html, .js, .mjs, .css, .json, .svg)` };
    }
    if (typeof rawVal !== "string") {
      return { ok: false, error: `содержимое файла «${rel}» должно быть UTF-8 строкой` };
    }
    const content = rawVal.replace(/\r\n/g, "\n");
    const size = Buffer.byteLength(content, "utf8");
    if (size > MAX_CLIENT_FILE_BYTES) {
      return { ok: false, error: `файл «${rel}» превышает 1 МиБ` };
    }
    totalBytes += size;
    if (totalBytes > MAX_CLIENT_TOTAL_BYTES) {
      return { ok: false, error: "суммарный размер файлов клиента превышает 2 МиБ" };
    }
    files[rel] = content;
  }

  if (!files["index.html"]) {
    if (files["app.js"]) {
      const hasCss = Boolean(files["styles.css"]);
      files["index.html"] = [
        "<!doctype html>",
        "<html lang=\"ru\">",
        "<head>",
        "  <meta charset=\"utf-8\" />",
        "  <meta name=\"viewport\" content=\"width=device-width, initial-scale=1, viewport-fit=cover\" />",
        `  <title>${String(name).replace(/[<>&"]/g, "")}</title>`,
        ...(hasCss ? ["  <link rel=\"stylesheet\" href=\"./styles.css\" />"] : []),
        "</head>",
        "<body>",
        "  <div id=\"app\"></div>",
        "  <script type=\"module\" src=\"./app.js\"></script>",
        "</body>",
        "</html>",
        "",
      ].join("\n");
      totalBytes += Buffer.byteLength(files["index.html"], "utf8");
    } else {
      return { ok: false, error: "бандл клиента должен содержать index.html (или app.js)" };
    }
  }

  return { ok: true, files, totalBytes, fileCount: Object.keys(files).length };
}

export function hashClientFiles(files = {}, builds = {}) {
  const hash = crypto.createHash("sha256");
  const keys = Object.keys(files || {}).sort();
  for (const key of keys) {
    hash.update(key, "utf8");
    hash.update("\0", "utf8");
    hash.update(files[key], "utf8");
    hash.update("\0", "utf8");
  }
  const buildKeys = Object.keys(builds || {}).sort();
  for (const bk of buildKeys) {
    const info = builds[bk];
    if (!info?.sha256) continue;
    hash.update("build:", "utf8");
    hash.update(bk, "utf8");
    hash.update("\0", "utf8");
    hash.update(String(info.sha256), "utf8");
    hash.update("\0", "utf8");
  }
  return hash.digest("hex");
}

export function parseClientChangelog(markdown, sinceVersion = "") {
  const text = String(markdown || "").replace(/\r\n?/g, "\n").trim();
  if (!text) return { entries: [], markdown: "" };
  const lines = text.split("\n");
  const entries = [];
  let current = null;
  for (const line of lines) {
    const m = /^##\s+(?:v|web\s+|\/)?(\d+(?:\.\d+\.\d+)?)(?:\s*[·—-]\s*(.+))?$/i.exec(line.trim());
    if (m) {
      if (current) entries.push(current);
      current = {
        version: m[1],
        meta: (m[2] || "").trim(),
        lines: [],
      };
    } else if (current) {
      current.lines.push(line);
    }
  }
  if (current) entries.push(current);

  const normalized = entries.map((e) => ({
    version: e.version,
    meta: e.meta,
    body: e.lines.join("\n").trim(),
  }));

  const since = String(sinceVersion ?? "").trim().replace(/^[v/]+/i, "");
  const hasSince = WEB_VERSION_RE.test(since) || SEMVER_RE.test(since);
  const filtered = hasSince
    ? normalized.filter((e) => compareCoreVersion(e.version, since) > 0)
    : normalized;

  const filteredMd = filtered
    .map((e) => {
      const heading = WEB_VERSION_RE.test(e.version) ? `/${e.version}` : `v${e.version}`;
      return `## ${heading}${e.meta ? ` · ${e.meta}` : ""}\n\n${e.body}`;
    })
    .join("\n\n");

  return { entries: filtered, markdown: filteredMd };
}

function sha256Buf(buf) {
  return crypto.createHash("sha256").update(buf).digest("hex");
}

function atomicWriteFile(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  if (Buffer.isBuffer(content) || ArrayBuffer.isView(content)) {
    fs.writeFileSync(tmp, content, { mode });
  } else {
    fs.writeFileSync(tmp, content, { encoding: "utf8", mode });
  }
  fs.renameSync(tmp, filePath);
}

function writeBundleDir(dir, files) {
  if (!files || !Object.keys(files).length) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    return;
  }
  const tmpDir = `${dir}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  fs.mkdirSync(tmpDir, { recursive: true });
  for (const [rel, content] of Object.entries(files)) {
    const target = path.join(tmpDir, ...rel.split("/"));
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, content, { encoding: "utf8", mode: 0o600 });
  }
  fs.rmSync(dir, { recursive: true, force: true });
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  fs.renameSync(tmpDir, dir);
}

function readBundleDir(dir) {
  if (!dir || !fs.existsSync(dir)) return null;
  const out = {};
  const walk = (absDir, relPrefix) => {
    for (const entry of fs.readdirSync(absDir, { withFileTypes: true })) {
      const abs = path.join(absDir, entry.name);
      const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        walk(abs, rel);
      } else if (entry.isFile()) {
        const clean = normalizeClientFilePath(rel);
        if (clean) out[clean] = fs.readFileSync(abs, "utf8");
      }
    }
  };
  walk(dir, "");
  return Object.keys(out).length ? out : null;
}

export function createClientsRegistry({ clientsDir = null, clock = Date.now } = {}) {
  /** @type {Map<string, object>} */
  const records = new Map();
  /** @type {Map<string, Record<string, string>>} */
  const memoryBundles = new Map();
  /** @type {Map<string, Map<string, { meta: object, files: Record<string, string> }>>} */
  const memoryDrafts = new Map();
  /** @type {Map<string, { bytes: Buffer, sha256: string, size: number, updatedAt: number }>} */
  const memoryBuilds = new Map();

  const indexFile = clientsDir ? path.join(clientsDir, "registry.json") : null;
  const bundlesDir = clientsDir ? path.join(clientsDir, "bundles") : null;
  const draftsDir = clientsDir ? path.join(clientsDir, "drafts") : null;
  const buildsCatalogDir = clientsDir ? path.join(clientsDir, "builds", "catalog") : null;
  const buildsDraftsDir = clientsDir ? path.join(clientsDir, "builds", "drafts") : null;

  function buildMemKey(scope, owner, id, target) {
    return scope === "catalog" ? `catalog:${id}:${target}` : `draft:${owner}:${id}:${target}`;
  }

  function buildFilePath(scope, owner, id, target) {
    if (scope === "catalog") {
      return buildsCatalogDir ? path.join(buildsCatalogDir, id, `${target}.bin`) : null;
    }
    return buildsDraftsDir ? path.join(buildsDraftsDir, String(owner), id, `${target}.bin`) : null;
  }

  function readBuildSlot(scope, owner, id, target) {
    const fp = buildFilePath(scope, owner, id, target);
    if (fp) {
      try {
        const bytes = fs.readFileSync(fp);
        const st = fs.statSync(fp);
        return {
          bytes,
          sha256: sha256Buf(bytes),
          size: bytes.length,
          updatedAt: Math.floor(st.mtimeMs || clock()),
        };
      } catch {
        return null;
      }
    }
    const mem = memoryBuilds.get(buildMemKey(scope, owner, id, target));
    return mem ? { ...mem } : null;
  }

  function writeBuildSlot(scope, owner, id, target, bytes) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const sha256 = sha256Buf(buf);
    const updatedAt = clock();
    const fp = buildFilePath(scope, owner, id, target);
    if (fp) {
      atomicWriteFile(fp, buf, 0o600);
    } else {
      memoryBuilds.set(buildMemKey(scope, owner, id, target), {
        bytes: buf,
        sha256,
        size: buf.length,
        updatedAt,
      });
    }
    return { sha256, size: buf.length, updatedAt };
  }

  function scanBuilds(scope, owner, id) {
    const out = {};
    for (const target of CLIENT_BUILD_TARGET_LIST) {
      const slot = readBuildSlot(scope, owner, id, target);
      if (slot) {
        const info = CLIENT_BUILD_TARGETS[target];
        out[target] = {
          sha256: slot.sha256,
          size: slot.size,
          updatedAt: slot.updatedAt,
          ext: info.ext,
          label: info.label,
        };
      }
    }
    return out;
  }

  function removeBuildsDir(scope, owner, id) {
    if (clientsDir) {
      const dir = scope === "catalog"
        ? path.join(buildsCatalogDir, id)
        : path.join(buildsDraftsDir, String(owner), id);
      try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
    } else {
      for (const target of CLIENT_BUILD_TARGET_LIST) {
        memoryBuilds.delete(buildMemKey(scope, owner, id, target));
      }
    }
  }

  function promoteDraftBuildsToCatalog(owner, id) {
    let promoted = 0;
    for (const target of CLIENT_BUILD_TARGET_LIST) {
      const slot = readBuildSlot("draft", owner, id, target);
      if (slot) {
        writeBuildSlot("catalog", owner, id, target, slot.bytes);
        promoted++;
      }
    }
    return promoted;
  }

  function loadCatalogFromDisk() {
    if (!indexFile || !fs.existsSync(indexFile)) return;
    try {
      const parsed = JSON.parse(fs.readFileSync(indexFile, "utf8"));
      const items = Array.isArray(parsed?.clients) ? parsed.clients : [];
      for (const item of items) {
        if (!item?.id || !CLIENT_ID_RE.test(item.id) || RESERVED_CLIENT_IDS.has(item.id)) continue;
        records.set(item.id, { ...item });
      }
    } catch {}
  }

  function saveCatalogToDisk() {
    if (!indexFile) return;
    const payload = {
      version: 1,
      clients: [...records.values()].sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)),
    };
    atomicWriteFile(indexFile, JSON.stringify(payload, null, 2) + "\n", 0o600);
  }

  function ownerDraftIndexPath(owner) {
    return draftsDir ? path.join(draftsDir, String(owner), "index.json") : null;
  }

  function ownerDraftBundleDir(owner, id) {
    return draftsDir ? path.join(draftsDir, String(owner), "bundles", id) : null;
  }

  function loadOwnerDraftMap(owner) {
    const key = String(owner || "");
    if (!isValidOwner(key)) return new Map();
    if (!draftsDir) {
      return memoryDrafts.get(key) || new Map();
    }
    const idxFile = ownerDraftIndexPath(key);
    const map = new Map();
    if (!idxFile || !fs.existsSync(idxFile)) return map;
    try {
      const parsed = JSON.parse(fs.readFileSync(idxFile, "utf8"));
      const items = Array.isArray(parsed?.drafts) ? parsed.drafts : [];
      for (const item of items) {
        if (!item?.id || !CLIENT_ID_RE.test(item.id)) continue;
        map.set(item.id, { meta: item, files: null });
      }
    } catch {}
    return map;
  }

  function saveOwnerDraftIndex(owner, map) {
    if (!draftsDir) {
      memoryDrafts.set(String(owner), map);
      return;
    }
    const idxFile = ownerDraftIndexPath(owner);
    const payload = {
      version: 1,
      drafts: [...map.values()].map((v) => v.meta).sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0)),
    };
    atomicWriteFile(idxFile, JSON.stringify(payload, null, 2) + "\n", 0o600);
  }

  loadCatalogFromDisk();

  function formatMeta(item, { source = "catalog", owner = null } = {}) {
    const builds = scanBuilds(source, owner || item.authorOwner, item.id);
    const kind = normalizeClientKind(item.kind, Object.keys(builds).length && !(item.fileCount > 0) ? "standalone" : "web");
    const fileCount = item.fileCount || 0;
    return {
      id: item.id,
      name: item.name,
      kind,
      hasWebBundle: fileCount > 0,
      version: item.version || "1.0.0",
      targetCoreVersion: item.targetCoreVersion || OFFICIAL_CLIENT_VERSION,
      description: item.description || "",
      changelog: item.changelog || "",
      ...(item.icon ? { icon: item.icon } : {}),
      builds,
      authorOwner: item.authorOwner,
      authorName: item.authorName || item.authorOwner,
      sha256: item.sha256,
      size: item.size || 0,
      fileCount,
      filesList: Array.isArray(item.filesList) ? [...item.filesList] : [],
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    };
  }

  function list() {
    return [...records.values()]
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
      .map((item) => formatMeta(item, { source: "catalog" }));
  }

  function readPublishedFiles(id) {
    if (bundlesDir) {
      return readBundleDir(path.join(bundlesDir, id)) || {};
    }
    const mem = memoryBundles.get(id);
    return mem ? { ...mem } : {};
  }

  function get(rawId) {
    const id = typeof rawId === "string" ? rawId.trim().toLowerCase() : "";
    const rec = records.get(id);
    if (!rec) return null;
    const files = readPublishedFiles(id);
    return { ...formatMeta(rec, { source: "catalog" }), files };
  }

  function readPublishedFile(rawId, rawRelPath) {
    const id = typeof rawId === "string" ? rawId.trim().toLowerCase() : "";
    const rec = records.get(id);
    if (!rec) return null;
    const rel = normalizeClientFilePath(rawRelPath || "index.html");
    if (!rel) return null;
    let content = null;
    if (bundlesDir) {
      const full = path.join(bundlesDir, id, ...rel.split("/"));
      try { content = fs.readFileSync(full, "utf8"); } catch { return null; }
    } else {
      const mem = memoryBundles.get(id);
      if (!mem || !(rel in mem)) return null;
      content = mem[rel];
    }
    const ext = path.posix.extname(rel).toLowerCase();
    return {
      meta: formatMeta(rec, { source: "catalog" }),
      relPath: rel,
      content,
      contentType: CLIENT_FILE_MIME.get(ext) || "application/octet-stream",
    };
  }

  function listDrafts(owner) {
    if (!isValidOwner(String(owner || ""))) return [];
    const map = loadOwnerDraftMap(owner);
    return [...map.values()]
      .map((entry) => formatMeta(entry.meta, { source: "draft", owner }))
      .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));
  }

  function getDraft(owner, rawId) {
    if (!isValidOwner(String(owner || ""))) return null;
    const id = typeof rawId === "string" ? rawId.trim().toLowerCase() : "";
    const map = loadOwnerDraftMap(owner);
    const entry = map.get(id);
    if (!entry) return null;
    const files = draftsDir
      ? readBundleDir(ownerDraftBundleDir(owner, id)) || {}
      : entry.files ? { ...entry.files } : {};
    return { ...formatMeta(entry.meta, { source: "draft", owner }), files };
  }

  function readDraftFile(owner, rawId, rawRelPath) {
    if (!isValidOwner(String(owner || ""))) return null;
    const id = typeof rawId === "string" ? rawId.trim().toLowerCase() : "";
    const map = loadOwnerDraftMap(owner);
    const entry = map.get(id);
    if (!entry) return null;
    const rel = normalizeClientFilePath(rawRelPath || "index.html");
    if (!rel) return null;
    let content = null;
    if (draftsDir) {
      const full = path.join(ownerDraftBundleDir(owner, id), ...rel.split("/"));
      try { content = fs.readFileSync(full, "utf8"); } catch { return null; }
    } else {
      if (!entry.files || !(rel in entry.files)) return null;
      content = entry.files[rel];
    }
    const ext = path.posix.extname(rel).toLowerCase();
    return {
      meta: formatMeta(entry.meta, { source: "draft", owner }),
      relPath: rel,
      content,
      contentType: CLIENT_FILE_MIME.get(ext) || "application/octet-stream",
    };
  }

  function saveBuild({ id: rawId, target: rawTarget, bytes, owner, scope = "draft", isAdmin = false }) {
    const cleanOwner = String(owner || "");
    if (!isValidOwner(cleanOwner)) fail("неверный владелец", 403);
    const idCheck = validateClientId(rawId);
    if (!idCheck.ok) fail(idCheck.error, 400);
    const target = typeof rawTarget === "string" ? rawTarget.trim().toLowerCase() : "";
    const targetInfo = CLIENT_BUILD_TARGETS[target];
    if (!targetInfo) {
      fail(`неизвестная платформа «${target}» (доступны: ${CLIENT_BUILD_TARGET_LIST.join(", ")})`, 400);
    }
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || "");
    if (buf.length < 1 || buf.length > MAX_CLIENT_BUILD_BYTES) {
      fail("размер файла сборки должен быть от 1 байта до 128 МиБ", 400);
    }
    const cleanScope = scope === "catalog" ? "catalog" : "draft";
    if (cleanScope === "catalog") {
      const rec = records.get(idCheck.id);
      if (!rec) fail(`клиент «${idCheck.id}» ещё не опубликован в витрине — сначала загрузи сборку в draft или опубликуй клиент`, 404);
      if (rec.authorOwner !== cleanOwner && !isAdmin) {
        fail(`клиент «${idCheck.id}» принадлежит другому автору`, 403);
      }
      const saved = writeBuildSlot("catalog", cleanOwner, idCheck.id, target, buf);
      const builds = scanBuilds("catalog", cleanOwner, idCheck.id);
      const files = readPublishedFiles(idCheck.id);
      rec.sha256 = hashClientFiles(files, builds);
      rec.updatedAt = saved.updatedAt;
      saveCatalogToDisk();
      return { id: idCheck.id, target, scope: "catalog", ...saved, ext: targetInfo.ext, label: targetInfo.label };
    }
    const saved = writeBuildSlot("draft", cleanOwner, idCheck.id, target, buf);
    const map = loadOwnerDraftMap(cleanOwner);
    const existing = map.get(idCheck.id);
    if (existing) {
      const builds = scanBuilds("draft", cleanOwner, idCheck.id);
      const files = draftsDir ? readBundleDir(ownerDraftBundleDir(cleanOwner, idCheck.id)) || {} : existing.files || {};
      existing.meta.sha256 = hashClientFiles(files, builds);
      existing.meta.updatedAt = saved.updatedAt;
      saveOwnerDraftIndex(cleanOwner, map);
    }
    return { id: idCheck.id, target, scope: "draft", ...saved, ext: targetInfo.ext, label: targetInfo.label };
  }

  function readBuild({ id: rawId, target: rawTarget, owner = null, source = "catalog" }) {
    const idCheck = validateClientId(rawId);
    if (!idCheck.ok) return null;
    const target = typeof rawTarget === "string" ? rawTarget.trim().toLowerCase() : "";
    const targetInfo = CLIENT_BUILD_TARGETS[target];
    if (!targetInfo) return null;
    const cleanSource = source === "draft" ? "draft" : "catalog";
    if (cleanSource === "draft" && !isValidOwner(String(owner || ""))) return null;
    const slot = readBuildSlot(cleanSource, owner, idCheck.id, target);
    if (!slot) return null;
    return {
      ...slot,
      id: idCheck.id,
      target,
      ext: targetInfo.ext,
      label: targetInfo.label,
      mime: targetInfo.mime,
      filename: `${idCheck.id}-${target}${targetInfo.ext}`,
    };
  }

  function listBuilds(rawId, { owner = null, source = "catalog" } = {}) {
    const idCheck = validateClientId(rawId);
    if (!idCheck.ok) return {};
    return scanBuilds(source === "draft" ? "draft" : "catalog", owner, idCheck.id);
  }

  function saveDraft({
    owner,
    authorName,
    id: rawId,
    kind: rawKind,
    name: rawName,
    version: rawVersion,
    targetCoreVersion: rawTarget,
    description: rawDesc,
    changelog: rawChangelog,
    icon: rawIcon,
    files: rawFiles,
  }) {
    const cleanOwner = String(owner || "");
    if (!isValidOwner(cleanOwner)) fail("неверный владелец", 403);
    const idCheck = validateClientId(rawId);
    if (!idCheck.ok) fail(idCheck.error, 400);
    const map = loadOwnerDraftMap(cleanOwner);
    const prev = map.get(idCheck.id)?.meta || records.get(idCheck.id) || null;

    const kind = normalizeClientKind(rawKind, prev?.kind || "web");
    const nameVal = rawName !== undefined && String(rawName).trim() ? rawName : prev?.name || idCheck.id;
    const nameCheck = validateClientName(nameVal);
    if (!nameCheck.ok) fail(nameCheck.error, 400);

    const verCheck = validateSemver(rawVersion || prev?.version || "1.0.0", "версия");
    if (!verCheck.ok) fail(verCheck.error, 400);

    const targetCheck = validateCoreVersion(rawTarget || prev?.targetCoreVersion || OFFICIAL_CLIENT_VERSION, "версия веба");
    if (!targetCheck.ok) fail(targetCheck.error, 400);

    const descCheck = rawDesc !== undefined
      ? validateClientDescription(rawDesc)
      : { ok: true, description: prev?.description || "" };
    if (!descCheck.ok) fail(descCheck.error, 400);

    const chCheck = rawChangelog !== undefined
      ? validateClientChangelog(rawChangelog)
      : { ok: true, changelog: prev?.changelog || "" };
    if (!chCheck.ok) fail(chCheck.error, 400);

    let icon = prev?.icon || "";
    if (rawIcon !== undefined) {
      if (rawIcon === "" || rawIcon === null) {
        icon = "";
      } else {
        const iconCheck = validatePluginIcon(rawIcon);
        if (!iconCheck.ok) fail(iconCheck.error, 400);
        icon = iconCheck.icon || "";
      }
    }

    const filesCheck = validateClientFiles(rawFiles, {
      name: nameCheck.name,
      allowEmpty: kind === "standalone",
    });
    if (!filesCheck.ok) fail(filesCheck.error, 400);

    const builds = scanBuilds("draft", cleanOwner, idCheck.id);
    const now = clock();
    const sha256 = hashClientFiles(filesCheck.files, builds);
    const meta = {
      id: idCheck.id,
      kind,
      name: nameCheck.name,
      version: verCheck.version,
      targetCoreVersion: targetCheck.version,
      description: descCheck.description,
      changelog: chCheck.changelog,
      ...(icon ? { icon } : {}),
      authorOwner: cleanOwner,
      authorName: authorName || cleanOwner,
      sha256,
      size: filesCheck.totalBytes,
      fileCount: filesCheck.fileCount,
      filesList: Object.keys(filesCheck.files).sort(),
      createdAt: prev?.createdAt || now,
      updatedAt: now,
    };

    if (draftsDir) {
      writeBundleDir(ownerDraftBundleDir(cleanOwner, idCheck.id), filesCheck.files);
    }
    map.set(idCheck.id, { meta, files: draftsDir ? null : { ...filesCheck.files } });
    saveOwnerDraftIndex(cleanOwner, map);

    return { draft: formatMeta(meta, { source: "draft", owner: cleanOwner }), isUpdate: Boolean(prev) };
  }

  function removeDraft(owner, rawId) {
    const cleanOwner = String(owner || "");
    if (!isValidOwner(cleanOwner)) fail("неверный владелец", 403);
    const id = typeof rawId === "string" ? rawId.trim().toLowerCase() : "";
    const map = loadOwnerDraftMap(cleanOwner);
    const hadMeta = map.has(id);
    map.delete(id);
    if (draftsDir) {
      try { fs.rmSync(ownerDraftBundleDir(cleanOwner, id), { recursive: true, force: true }); } catch {}
    }
    removeBuildsDir("draft", cleanOwner, id);
    if (hadMeta) saveOwnerDraftIndex(cleanOwner, map);
    return { removed: hadMeta, id };
  }

  function publish({
    id: rawId,
    kind: rawKind,
    name: rawName,
    version: rawVersion,
    targetCoreVersion: rawTarget,
    description: rawDesc,
    changelog: rawChangelog,
    icon: rawIcon,
    files: rawFiles,
    fromDraft = false,
    owner,
    authorName,
    isAdmin = false,
    createOnly = false,
    expectedSha256 = null,
  }) {
    const cleanOwner = String(owner || "");
    if (!isValidOwner(cleanOwner)) fail("неверный владелец", 403);
    const idCheck = validateClientId(rawId);
    if (!idCheck.ok) fail(idCheck.error, 400);

    const existing = records.get(idCheck.id) || null;
    if (existing) {
      if (createOnly) fail(`клиент «${idCheck.id}» уже опубликован в витрине`, 409);
      if (existing.authorOwner !== cleanOwner && !isAdmin) {
        fail(`клиент «${idCheck.id}» принадлежит другому автору`, 403);
      }
    }

    const draft = (!rawFiles || fromDraft) ? getDraft(cleanOwner, idCheck.id) : null;
    if (expectedSha256 && draft && draft.sha256 !== expectedSha256) {
      fail("черновик изменился, обнови список и повтори публикацию", 409);
    }

    const kind = normalizeClientKind(rawKind, draft?.kind || existing?.kind || "web");
    const sourceFiles = rawFiles !== undefined ? rawFiles : draft?.files;

    const nameVal = rawName !== undefined && String(rawName).trim()
      ? rawName
      : draft?.name || existing?.name || "";
    const nameCheck = validateClientName(nameVal);
    if (!nameCheck.ok) fail(nameCheck.error, 400);

    const verCheck = validateSemver(
      rawVersion || draft?.version || existing?.version || "1.0.0",
      "версия"
    );
    if (!verCheck.ok) fail(verCheck.error, 400);

    const targetCheck = validateCoreVersion(
      rawTarget || draft?.targetCoreVersion || existing?.targetCoreVersion || OFFICIAL_CLIENT_VERSION,
      "версия веба"
    );
    if (!targetCheck.ok) fail(targetCheck.error, 400);

    const descVal = rawDesc !== undefined ? rawDesc : draft?.description ?? existing?.description ?? "";
    const descCheck = validateClientDescription(descVal);
    if (!descCheck.ok) fail(descCheck.error, 400);

    const chVal = rawChangelog !== undefined ? rawChangelog : draft?.changelog ?? existing?.changelog ?? "";
    const chCheck = validateClientChangelog(chVal);
    if (!chCheck.ok) fail(chCheck.error, 400);

    let icon = draft?.icon ?? existing?.icon ?? "";
    if (rawIcon !== undefined) {
      if (rawIcon === "" || rawIcon === null) icon = "";
      else {
        const iconCheck = validatePluginIcon(rawIcon);
        if (!iconCheck.ok) fail(iconCheck.error, 400);
        icon = iconCheck.icon || "";
      }
    }

    const filesCheck = validateClientFiles(sourceFiles, {
      name: nameCheck.name,
      allowEmpty: kind === "standalone",
    });
    if (!filesCheck.ok) fail(filesCheck.error, 400);

    // Promote any draft builds uploaded by the author to the catalog
    promoteDraftBuildsToCatalog(cleanOwner, idCheck.id);
    const builds = scanBuilds("catalog", cleanOwner, idCheck.id);
    if (kind === "standalone" && filesCheck.fileCount === 0 && Object.keys(builds).length === 0) {
      fail("для глобального реворка загрузи хотя бы одну сборку через upload_client_build (или передай files)", 400);
    }

    const sha256 = hashClientFiles(filesCheck.files, builds);
    if (expectedSha256 && !draft && sha256 !== expectedSha256) {
      fail("содержимое клиента не совпадает с ожидаемым sha256", 409);
    }

    const now = clock();
    const record = {
      id: idCheck.id,
      kind,
      name: nameCheck.name,
      version: verCheck.version,
      targetCoreVersion: targetCheck.version,
      description: descCheck.description,
      changelog: chCheck.changelog,
      ...(icon ? { icon } : {}),
      authorOwner: existing ? existing.authorOwner : cleanOwner,
      authorName: existing ? existing.authorName : authorName || cleanOwner,
      sha256,
      size: filesCheck.totalBytes,
      fileCount: filesCheck.fileCount,
      filesList: Object.keys(filesCheck.files).sort(),
      createdAt: existing ? existing.createdAt : now,
      updatedAt: now,
    };

    if (bundlesDir) {
      writeBundleDir(path.join(bundlesDir, idCheck.id), filesCheck.files);
    } else if (filesCheck.fileCount > 0) {
      memoryBundles.set(idCheck.id, { ...filesCheck.files });
    } else {
      memoryBundles.delete(idCheck.id);
    }
    records.set(idCheck.id, record);
    saveCatalogToDisk();

    return {
      client: formatMeta(record, { source: "catalog" }),
      isUpdate: Boolean(existing),
    };
  }

  function remove(rawId, { owner, isAdmin = false, expectedVersion = null } = {}) {
    const id = typeof rawId === "string" ? rawId.trim().toLowerCase() : "";
    const existing = records.get(id);
    if (!existing) fail(`клиент «${id}» не найден в витрине`, 404);
    if (existing.authorOwner !== String(owner || "") && !isAdmin) {
      fail("удалить клиент из витрины может только автор или администратор", 403);
    }
    const currentVersion = `${existing.updatedAt}:${existing.sha256}`;
    if (expectedVersion && expectedVersion !== currentVersion) {
      fail("клиент обновился, проверь новую версию перед удалением", 409);
    }
    records.delete(id);
    if (bundlesDir) {
      try { fs.rmSync(path.join(bundlesDir, id), { recursive: true, force: true }); } catch {}
    } else {
      memoryBundles.delete(id);
    }
    removeBuildsDir("catalog", existing.authorOwner, id);
    saveCatalogToDisk();
    return { removed: true, id };
  }

  return {
    list,
    get,
    readPublishedFile,
    listDrafts,
    getDraft,
    readDraftFile,
    saveBuild,
    readBuild,
    listBuilds,
    saveDraft,
    removeDraft,
    publish,
    remove,
  };
}
