import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import {
  PLUGIN_ID_RE,
  PLUGIN_NATIVE_TARGETS,
  parsePluginManifest,
  sanitizeNativeBinaries,
  serializeManifestMeta,
  validatePluginIcon,
  validatePluginManifest,
} from "./public/modules/plugin-manifest.js";
import { guessMime } from "./media-store.mjs";
import { isValidOwner } from "./user-scope.mjs";

export const MAX_PLUGIN_CODE_BYTES = 5 * 1024 * 1024;
export const MAX_PLUGIN_AGENTS_MD_BYTES = 64 * 1024;
export const MIN_PLUGIN_AGENTS_MD_CHARS = 40;
export const MAX_NATIVE_BIN_BYTES = 32 * 1024 * 1024;
export const MAX_PLUGIN_ASSET_BYTES = 32 * 1024 * 1024;
export const MAX_PLUGIN_ASSETS_TOTAL_BYTES = 128 * 1024 * 1024;
export const MAX_PLUGIN_ASSETS_COUNT = 256;
export const PLUGIN_HIDDEN_TAGS = Object.freeze(["preinstalled", "recommended"]);
export { PLUGIN_ID_RE, PLUGIN_NATIVE_TARGETS, validatePluginIcon };

const ASSET_SEGMENT_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

export function validatePluginAssetPath(rawPath) {
  if (typeof rawPath !== "string") {
    return { ok: false, error: "путь к ассету должен быть строкой" };
  }
  const normalized = rawPath.trim().replace(/\\/g, "/").replace(/^\/+/, "");
  if (!normalized || normalized.length > 200 || normalized.includes("\0") || normalized.endsWith("/")) {
    return { ok: false, error: "некорректный путь ассета (до 200 символов, относительный POSIX-путь)" };
  }
  const parts = normalized.split("/");
  if (parts.length > 8) {
    return { ok: false, error: "слишком глубокая вложенность пути ассета (до 8 уровней)" };
  }
  for (const part of parts) {
    if (!part || part === "." || part === ".." || !ASSET_SEGMENT_RE.test(part)) {
      return { ok: false, error: `недопустимый сегмент пути ассета «${part}»` };
    }
  }
  return { ok: true, path: parts.join("/") };
}

export function guessPluginAssetMime(relPath, explicitMime = "") {
  const cleanExplicit = typeof explicitMime === "string" ? explicitMime.split(";")[0].trim().toLowerCase() : "";
  if (cleanExplicit && /^[a-z0-9.+-]+\/[a-z0-9.+-]+$/.test(cleanExplicit) && cleanExplicit !== "application/octet-stream") {
    return cleanExplicit;
  }
  const ext = path.extname(String(relPath || "")).toLowerCase();
  const extra = {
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
  if (extra[ext]) return extra[ext];
  return guessMime(relPath, "");
}

const ALLOWED_PROPER_WORDS = new Set(["Amadeus", "Kurisu"]);
const VALID_NATIVE_TARGETS = new Set(PLUGIN_NATIVE_TARGETS);
const VALID_HIDDEN_TAGS = new Set(PLUGIN_HIDDEN_TAGS);
const LEGACY_SETTINGS_LISTENER_RE = /\baddEventListener\s*\([^)]*['"`]amadeus:open-plugin-settings['"`]/;

export function validatePluginSettingsPolicy(code = "") {
  const text = String(code || "");
  if (LEGACY_SETTINGS_LISTENER_RE.test(text)) {
    return {
      ok: false,
      error:
        "устаревший формат настроек через событие amadeus:open-plugin-settings больше не принимается: оформляй настройки во вкладке общего окна через amadeus.settings.setTab({ title?, render | controls, footer? }) (подробнее в read_plugin_guide, раздел 7.4)",
    };
  }
  return { ok: true };
}

export function sanitizePluginTags(raw) {
  if (!Array.isArray(raw)) return [];
  const found = new Set();
  for (const entry of raw) {
    const tag = String(entry || "").trim().toLowerCase();
    if (VALID_HIDDEN_TAGS.has(tag)) found.add(tag);
  }
  return PLUGIN_HIDDEN_TAGS.filter((tag) => found.has(tag));
}

export function validatePluginName(rawName) {
  const name = typeof rawName === "string" ? rawName.trim() : "";
  if (name.length < 2 || name.length > 48) {
    return { ok: false, error: "название плагина должно быть от 2 до 48 символов" };
  }
  return validatePluginText(name, "название") || { ok: true, name };
}

export function validatePluginDescription(raw = "") {
  if (typeof raw !== "string" || raw.length > 2000) {
    return { ok: false, error: "описание плагина должно быть текстом до 2000 символов" };
  }
  const description = raw.replace(/\r\n?/g, "\n").trim();
  return validatePluginText(description, "описание") || { ok: true, description };
}

export function validatePluginAgentsMd(raw) {
  if (typeof raw !== "string") {
    return {
      ok: false,
      error: `обязателен внутренний AGENTS.md плагина (параметр agentsMd, от ${MIN_PLUGIN_AGENTS_MD_CHARS} символов до 64 КБ): опиши устройство плагина, точки интеграции для зависимых плагинов и мотивацию пользователя`,
    };
  }
  const agentsMd = raw.replace(/\r\n?/g, "\n").trim();
  if (agentsMd.length < MIN_PLUGIN_AGENTS_MD_CHARS) {
    return {
      ok: false,
      error: `внутренний AGENTS.md плагина слишком короткий (нужно минимум ${MIN_PLUGIN_AGENTS_MD_CHARS} символов): опиши устройство плагина, точки интеграции для зависимых плагинов и мотивацию пользователя`,
    };
  }
  if (Buffer.byteLength(agentsMd, "utf8") > MAX_PLUGIN_AGENTS_MD_BYTES) {
    return {
      ok: false,
      error: "размер внутреннего AGENTS.md плагина превышает 64 КБ",
    };
  }
  return { ok: true, agentsMd };
}

function storedDescription(item) {
  // Only backfill the original browser release, never a different plugin reusing its id.
  const text = item.description ?? item.manifest?.description;
  if (text === undefined && item.id === "browser" &&
      item.sha256 === "e930e0491fb46f687e45fd96b17a334dbbd655bb5b654d37279264dfeb5ff015") {
    return "открывает сайты в панели Amadeus и сохраняет закладки на устройстве. введите адрес в верхней строке. сайты, которые запрещают встраивание, могут не открыться.";
  }
  return validatePluginDescription(text).description || "";
}

function validatePluginText(name, field) {
  if (/[()[\]]/.test(name)) {
    return { ok: false, error: `поле «${field}» не должно содержать скобки` };
  }
  if (/@kurisu\b/i.test(name)) {
    return { ok: false, error: "имя Kurisu пишется без символа @" };
  }
  const words = name.match(/[A-Za-zА-ЯЁа-яё]+/g) || [];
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

export function sha256Hex(data) {
  return crypto.createHash("sha256").update(Buffer.isBuffer(data) || ArrayBuffer.isView(data) ? data : String(data), "utf8").digest("hex");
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

export function createPluginsRegistry({ pluginsDir = null, clock = Date.now } = {}) {
  /** @type {Map<string, object>} */
  const records = new Map();
  /** @type {Map<string, string>} */
  const memoryCode = new Map();
  /** @type {Map<string, string>} */
  const memoryAgents = new Map();
  /** @type {Map<string, Map<string, object>>} */
  const draftRecords = new Map();
  /** @type {Map<string, string>} */
  const memoryDraftCode = new Map();
  /** @type {Map<string, string>} */
  const memoryDraftAgents = new Map();
  /** @type {Map<string, { bytes: Buffer, sha256: string, size: number, updatedAt: number }>} */
  const memoryNative = new Map();
  /** @type {Map<string, Map<string, { bytes: Buffer, sha256: string, size: number, mime: string, updatedAt: number }>>} */
  const memoryAssets = new Map();

  const indexFile = pluginsDir ? path.join(pluginsDir, "registry.json") : null;
  const modulesDir = pluginsDir ? path.join(pluginsDir, "modules") : null;
  const agentsDir = pluginsDir ? path.join(pluginsDir, "agents") : null;
  const draftsDir = pluginsDir ? path.join(pluginsDir, "drafts") : null;
  const nativeCatalogDir = pluginsDir ? path.join(pluginsDir, "native", "catalog") : null;
  const nativeOwnersDir = pluginsDir ? path.join(pluginsDir, "native", "owners") : null;
  const assetsCatalogDir = pluginsDir ? path.join(pluginsDir, "assets", "catalog") : null;
  const assetsOwnersDir = pluginsDir ? path.join(pluginsDir, "assets", "owners") : null;

  function memKey(scope, owner, id, target) {
    return scope === "catalog" ? `catalog:${id}:${target}` : `owner:${owner}:${id}:${target}`;
  }

  function nativeFilePath(scope, owner, id, target) {
    if (scope === "catalog") {
      return nativeCatalogDir ? path.join(nativeCatalogDir, id, `${target}.bin`) : null;
    }
    return nativeOwnersDir ? path.join(nativeOwnersDir, String(owner), id, `${target}.bin`) : null;
  }

  function readNativeSlot(scope, owner, id, target) {
    const fp = nativeFilePath(scope, owner, id, target);
    if (fp) {
      try {
        const bytes = fs.readFileSync(fp);
        const st = fs.statSync(fp);
        return {
          bytes,
          sha256: sha256Hex(bytes),
          size: bytes.length,
          updatedAt: Math.floor(st.mtimeMs || clock()),
        };
      } catch {
        return null;
      }
    }
    const mem = memoryNative.get(memKey(scope, owner, id, target));
    return mem ? { ...mem } : null;
  }

  function writeNativeSlot(scope, owner, id, target, bytes) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const sha256 = sha256Hex(buf);
    const updatedAt = clock();
    const fp = nativeFilePath(scope, owner, id, target);
    if (fp) {
      atomicWriteFile(fp, buf, 0o600);
    } else {
      memoryNative.set(memKey(scope, owner, id, target), { bytes: buf, sha256, size: buf.length, updatedAt });
    }
    return { sha256, size: buf.length, updatedAt };
  }

  function scanNativeBinaries(scope, owner, id) {
    const out = {};
    for (const target of PLUGIN_NATIVE_TARGETS) {
      const slot = readNativeSlot(scope, owner, id, target);
      if (slot) {
        out[target] = { sha256: slot.sha256, size: slot.size, updatedAt: slot.updatedAt };
      }
    }
    return out;
  }

  function removeNativeDir(scope, owner, id) {
    if (pluginsDir) {
      const dir = scope === "catalog"
        ? path.join(nativeCatalogDir, id)
        : path.join(nativeOwnersDir, String(owner), id);
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    } else {
      for (const target of PLUGIN_NATIVE_TARGETS) {
        memoryNative.delete(memKey(scope, owner, id, target));
      }
    }
  }

  function promoteOwnerNativeBinaries(owner, id) {
    let promoted = 0;
    for (const target of PLUGIN_NATIVE_TARGETS) {
      const slot = readNativeSlot("local", owner, id, target);
      if (!slot) continue;
      writeNativeSlot("catalog", null, id, target, slot.bytes);
      promoted++;
    }
    return promoted;
  }

  function assetBucketKey(scope, owner, id) {
    return scope === "catalog" ? `catalog:${id}` : `owner:${owner}:${id}`;
  }

  function assetDirPath(scope, owner, id) {
    if (!pluginsDir) return null;
    return scope === "catalog"
      ? path.join(assetsCatalogDir, id)
      : path.join(assetsOwnersDir, String(owner), id);
  }

  function assetDiskFile(dir, relPath) {
    return path.join(dir, "files", `${sha256Hex(relPath)}.bin`);
  }

  function readAssetIndex(scope, owner, id) {
    const dir = assetDirPath(scope, owner, id);
    if (dir) {
      try {
        const raw = fs.readFileSync(path.join(dir, "index.json"), "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === "object" && parsed.files && typeof parsed.files === "object") {
          return parsed.files;
        }
      } catch {}
      return {};
    }
    const bucket = memoryAssets.get(assetBucketKey(scope, owner, id));
    if (!bucket) return {};
    const out = {};
    for (const [k, v] of bucket.entries()) {
      out[k] = { sha256: v.sha256, size: v.size, mime: v.mime, updatedAt: v.updatedAt };
    }
    return out;
  }

  function writeAssetIndex(scope, owner, id, filesMap) {
    const dir = assetDirPath(scope, owner, id);
    if (!dir) return;
    atomicWriteFile(path.join(dir, "index.json"), JSON.stringify({ version: 1, files: filesMap }, null, 2), 0o600);
  }

  function removeAssetDir(scope, owner, id) {
    const dir = assetDirPath(scope, owner, id);
    if (dir) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
      } catch {}
    } else {
      memoryAssets.delete(assetBucketKey(scope, owner, id));
    }
  }

  function writeAssetSlot(scope, owner, id, relPath, bytes, mime) {
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes);
    const sha256 = sha256Hex(buf);
    const updatedAt = clock();
    const resolvedMime = guessPluginAssetMime(relPath, mime);
    const dir = assetDirPath(scope, owner, id);
    if (dir) {
      const filesMap = readAssetIndex(scope, owner, id);
      const existingSize = Number(filesMap[relPath]?.size || 0);
      const totalOther = Object.entries(filesMap).reduce(
        (sum, [k, v]) => sum + (k === relPath ? 0 : Number(v?.size || 0)),
        0
      );
      const nextCount = Object.keys(filesMap).length + (filesMap[relPath] ? 0 : 1);
      if (nextCount > MAX_PLUGIN_ASSETS_COUNT) {
        throw Object.assign(new Error(`превышен лимит количества ассетов плагина (${MAX_PLUGIN_ASSETS_COUNT})`), { status: 400 });
      }
      if (totalOther + buf.length > MAX_PLUGIN_ASSETS_TOTAL_BYTES) {
        throw Object.assign(new Error("суммарный размер ассетов плагина превышает 128 МиБ"), { status: 413 });
      }
      atomicWriteFile(assetDiskFile(dir, relPath), buf, 0o600);
      filesMap[relPath] = { sha256, size: buf.length, mime: resolvedMime, updatedAt };
      writeAssetIndex(scope, owner, id, filesMap);
      return { path: relPath, sha256, size: buf.length, mime: resolvedMime, updatedAt, replacedBytes: existingSize };
    }
    const key = assetBucketKey(scope, owner, id);
    let bucket = memoryAssets.get(key);
    if (!bucket) {
      bucket = new Map();
      memoryAssets.set(key, bucket);
    }
    const existingSize = Number(bucket.get(relPath)?.size || 0);
    let totalOther = 0;
    for (const [k, v] of bucket.entries()) {
      if (k !== relPath) totalOther += Number(v.size || 0);
    }
    const nextCount = bucket.size + (bucket.has(relPath) ? 0 : 1);
    if (nextCount > MAX_PLUGIN_ASSETS_COUNT) {
      throw Object.assign(new Error(`превышен лимит количества ассетов плагина (${MAX_PLUGIN_ASSETS_COUNT})`), { status: 400 });
    }
    if (totalOther + buf.length > MAX_PLUGIN_ASSETS_TOTAL_BYTES) {
      throw Object.assign(new Error("суммарный размер ассетов плагина превышает 128 МиБ"), { status: 413 });
    }
    bucket.set(relPath, { bytes: buf, sha256, size: buf.length, mime: resolvedMime, updatedAt });
    return { path: relPath, sha256, size: buf.length, mime: resolvedMime, updatedAt, replacedBytes: existingSize };
  }

  function readAssetSlot(scope, owner, id, relPath) {
    const dir = assetDirPath(scope, owner, id);
    if (dir) {
      const filesMap = readAssetIndex(scope, owner, id);
      const meta = filesMap[relPath];
      if (!meta) return null;
      const fp = assetDiskFile(dir, relPath);
      try {
        const st = fs.statSync(fp);
        if (!st.isFile()) return null;
        return {
          path: relPath,
          filePath: fp,
          bytes: null,
          sha256: String(meta.sha256 || ""),
          size: Number(st.size),
          mime: String(meta.mime || guessPluginAssetMime(relPath)),
          updatedAt: Number(meta.updatedAt || Math.floor(st.mtimeMs || clock())),
        };
      } catch {
        return null;
      }
    }
    const bucket = memoryAssets.get(assetBucketKey(scope, owner, id));
    const entry = bucket?.get(relPath);
    if (!entry) return null;
    return {
      path: relPath,
      filePath: null,
      bytes: entry.bytes,
      sha256: entry.sha256,
      size: entry.size,
      mime: entry.mime,
      updatedAt: entry.updatedAt,
    };
  }

  function promoteOwnerAssets(owner, id) {
    const localIndex = readAssetIndex("local", owner, id);
    const paths = Object.keys(localIndex);
    if (!paths.length) return 0;
    const catalogIndex = readAssetIndex("catalog", null, id);
    const mergedSizes = new Map();
    for (const [k, v] of Object.entries(catalogIndex)) mergedSizes.set(k, Number(v?.size || 0));
    for (const [k, v] of Object.entries(localIndex)) mergedSizes.set(k, Number(v?.size || 0));
    if (mergedSizes.size > MAX_PLUGIN_ASSETS_COUNT) {
      throw Object.assign(new Error(`превышен лимит количества ассетов плагина (${MAX_PLUGIN_ASSETS_COUNT})`), { status: 400 });
    }
    let totalBytes = 0;
    for (const sz of mergedSizes.values()) totalBytes += sz;
    if (totalBytes > MAX_PLUGIN_ASSETS_TOTAL_BYTES) {
      throw Object.assign(new Error("суммарный размер ассетов плагина превышает 128 МиБ"), { status: 413 });
    }
    let promoted = 0;
    for (const relPath of paths) {
      const slot = readAssetSlot("local", owner, id, relPath);
      if (!slot) continue;
      const bytes = slot.bytes ?? fs.readFileSync(slot.filePath);
      writeAssetSlot("catalog", null, id, relPath, bytes, slot.mime);
      promoted++;
    }
    removeAssetDir("local", owner, id);
    return promoted;
  }

  function persistIndex() {
    if (!indexFile) return;
    const payload = {
      version: 5,
      plugins: [...records.values()].map((rec) => {
        const tags = sanitizePluginTags(rec.tags);
        const rolloutAt = Math.max(0, Number(rec.rolloutAt || 0));
        return {
          id: rec.id,
          name: rec.name,
          description: rec.description,
          ...(rec.icon ? { icon: rec.icon } : {}),
          ...(rec.manifest ? { manifest: serializeManifestMeta(rec.manifest) } : {}),
          ...(tags.length ? { tags } : {}),
          ...(rolloutAt > 0 ? { rolloutAt } : {}),
          hasAgentsMd: Boolean(rec.hasAgentsMd),
          authorOwner: rec.authorOwner,
          authorName: rec.authorName,
          sha256: rec.sha256,
          createdAt: rec.createdAt,
          updatedAt: rec.updatedAt,
        };
      }),
    };
    atomicWriteFile(indexFile, JSON.stringify(payload, null, 2) + "\n");
  }

  function writeCode(id, code) {
    if (modulesDir) {
      atomicWriteFile(path.join(modulesDir, `${id}.mjs`), code);
    } else {
      memoryCode.set(id, code);
    }
  }

  function readCode(id) {
    if (modulesDir) {
      try {
        return fs.readFileSync(path.join(modulesDir, `${id}.mjs`), "utf8");
      } catch {
        return null;
      }
    }
    return memoryCode.get(id) ?? null;
  }

  function deleteCode(id) {
    if (modulesDir) {
      try {
        fs.unlinkSync(path.join(modulesDir, `${id}.mjs`));
      } catch {}
    } else {
      memoryCode.delete(id);
    }
  }

  function writeAgentsMd(id, text) {
    if (agentsDir) {
      atomicWriteFile(path.join(agentsDir, `${id}.md`), text);
    } else {
      memoryAgents.set(id, text);
    }
  }

  function readAgentsMd(id) {
    if (agentsDir) {
      try {
        return fs.readFileSync(path.join(agentsDir, `${id}.md`), "utf8");
      } catch {
        return "";
      }
    }
    return memoryAgents.get(id) ?? "";
  }

  function deleteAgentsMd(id) {
    if (agentsDir) {
      try {
        fs.unlinkSync(path.join(agentsDir, `${id}.md`));
      } catch {}
    } else {
      memoryAgents.delete(id);
    }
  }

  function ownerDraftMap(owner, create = false) {
    const key = String(owner || "");
    if (!key) return null;
    let map = draftRecords.get(key);
    if (!map && create) {
      map = new Map();
      draftRecords.set(key, map);
    }
    return map || null;
  }

  function draftMemKey(owner, id) {
    return `${String(owner)}:${id}`;
  }

  function draftOwnerDir(owner) {
    return draftsDir ? path.join(draftsDir, String(owner)) : null;
  }

  function persistDraftIndex(owner) {
    const dir = draftOwnerDir(owner);
    if (!dir) return;
    const map = ownerDraftMap(owner, false);
    const listEntries = map ? [...map.values()] : [];
    const fp = path.join(dir, "registry.json");
    if (!listEntries.length) {
      try {
        fs.unlinkSync(fp);
      } catch {}
      return;
    }
    const payload = {
      version: 1,
      plugins: listEntries.map((rec) => ({
        id: rec.id,
        name: rec.name,
        description: rec.description,
        ...(rec.icon ? { icon: rec.icon } : {}),
        ...(rec.manifest ? { manifest: serializeManifestMeta(rec.manifest) } : {}),
        hasAgentsMd: Boolean(rec.hasAgentsMd),
        authorOwner: rec.authorOwner,
        authorName: rec.authorName,
        sha256: rec.sha256,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      })),
    };
    atomicWriteFile(fp, JSON.stringify(payload, null, 2) + "\n");
  }

  function writeDraftCode(owner, id, code) {
    const dir = draftOwnerDir(owner);
    if (dir) {
      atomicWriteFile(path.join(dir, "modules", `${id}.mjs`), code);
    } else {
      memoryDraftCode.set(draftMemKey(owner, id), code);
    }
  }

  function readDraftCode(owner, id) {
    const dir = draftOwnerDir(owner);
    if (dir) {
      try {
        return fs.readFileSync(path.join(dir, "modules", `${id}.mjs`), "utf8");
      } catch {
        return null;
      }
    }
    return memoryDraftCode.get(draftMemKey(owner, id)) ?? null;
  }

  function deleteDraftCode(owner, id) {
    const dir = draftOwnerDir(owner);
    if (dir) {
      try {
        fs.unlinkSync(path.join(dir, "modules", `${id}.mjs`));
      } catch {}
    } else {
      memoryDraftCode.delete(draftMemKey(owner, id));
    }
  }

  function writeDraftAgentsMd(owner, id, text) {
    const dir = draftOwnerDir(owner);
    if (dir) {
      atomicWriteFile(path.join(dir, "agents", `${id}.md`), text);
    } else {
      memoryDraftAgents.set(draftMemKey(owner, id), text);
    }
  }

  function readDraftAgentsMd(owner, id) {
    const dir = draftOwnerDir(owner);
    if (dir) {
      try {
        return fs.readFileSync(path.join(dir, "agents", `${id}.md`), "utf8");
      } catch {
        return "";
      }
    }
    return memoryDraftAgents.get(draftMemKey(owner, id)) ?? "";
  }

  function deleteDraftAgentsMd(owner, id) {
    const dir = draftOwnerDir(owner);
    if (dir) {
      try {
        fs.unlinkSync(path.join(dir, "agents", `${id}.md`));
      } catch {}
    } else {
      memoryDraftAgents.delete(draftMemKey(owner, id));
    }
  }

  function buildRecordManifest(id, code, icon, existingNativeBinaries = null, { scope = "catalog", owner = null } = {}) {
    const bins = scanNativeBinaries(scope, owner, id);
    const nativeBinaries = Object.keys(bins).length
      ? bins
      : sanitizeNativeBinaries(existingNativeBinaries);
    const parsed = parsePluginManifest(code || "", {
      id,
      icon: icon !== undefined ? icon : undefined,
      nativeBinaries,
    });
    return serializeManifestMeta(parsed);
  }

  function loadDraftsFromDisk() {
    if (!draftsDir || !fs.existsSync(draftsDir)) return;
    let ownerEntries;
    try {
      ownerEntries = fs.readdirSync(draftsDir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of ownerEntries) {
      if (!entry.isDirectory()) continue;
      const owner = entry.name;
      if (!isValidOwner(owner)) continue;
      const fp = path.join(draftsDir, owner, "registry.json");
      if (!fs.existsSync(fp)) continue;
      try {
        const raw = JSON.parse(fs.readFileSync(fp, "utf8"));
        if (!Array.isArray(raw?.plugins)) continue;
        const map = ownerDraftMap(owner, true);
        for (const item of raw.plugins) {
          if (!item?.id || !PLUGIN_ID_RE.test(item.id)) continue;
          const name = String(item.name || item?.manifest?.name || "").trim();
          if (!name) continue;
          const code = readDraftCode(owner, item.id);
          if (typeof code !== "string") continue;
          const agentsMd = readDraftAgentsMd(owner, item.id);
          const storedIcon = validatePluginIcon(item.icon ?? item.manifest?.icon).icon || "";
          const manifest = buildRecordManifest(
            item.id,
            code,
            storedIcon || undefined,
            item.manifest?.nativeBinaries,
            { scope: "local", owner }
          );
          map.set(item.id, {
            id: item.id,
            name,
            description: storedDescription(item),
            icon: manifest?.icon || storedIcon || "",
            manifest,
            hasAgentsMd: Boolean(agentsMd.trim()),
            authorOwner: owner,
            authorName: String(item.authorName || owner),
            sha256: String(item.sha256 || sha256Hex(code)),
            createdAt: Number(item.createdAt || clock()),
            updatedAt: Number(item.updatedAt || clock()),
          });
        }
      } catch {}
    }
  }

  function loadFromDisk() {
    if (indexFile && fs.existsSync(indexFile)) {
      try {
        const raw = JSON.parse(fs.readFileSync(indexFile, "utf8"));
        if (Array.isArray(raw?.plugins)) {
          for (const item of raw.plugins) {
            if (!item?.id || !PLUGIN_ID_RE.test(item.id)) continue;
            if (item.isBuiltin) continue;
            const name = String(item.name || item?.manifest?.name || "").trim();
            if (!name) continue;
            if (modulesDir && !fs.existsSync(path.join(modulesDir, `${item.id}.mjs`))) continue;
            const code = readCode(item.id) || "";
            const agentsMd = readAgentsMd(item.id);
            const storedIcon = validatePluginIcon(item.icon ?? item.manifest?.icon).icon || "";
            const manifest = buildRecordManifest(item.id, code, storedIcon || undefined, item.manifest?.nativeBinaries);
            records.set(item.id, {
              id: item.id,
              name,
              description: storedDescription(item),
              icon: manifest?.icon || storedIcon || "",
              manifest,
              tags: sanitizePluginTags(item.tags),
              rolloutAt: Math.max(0, Number(item.rolloutAt || 0)),
              hasAgentsMd: Boolean(agentsMd.trim()),
              authorOwner: String(item.authorOwner || ""),
              authorName: String(item.authorName || item.authorOwner || ""),
              sha256: String(item.sha256 || ""),
              createdAt: Number(item.createdAt || clock()),
              updatedAt: Number(item.updatedAt || clock()),
            });
          }
        }
      } catch {}
    }
    loadDraftsFromDisk();
  }

  loadFromDisk();

  function serializeMeta(
    rec,
    { viewerOwner = null, source = null, hasLocalDraft = false, publishedInCatalog = false } = {}
  ) {
    const rolloutAt = Math.max(0, Number(rec.rolloutAt || 0));
    return {
      id: rec.id,
      name: rec.name,
      description: rec.description,
      ...(rec.icon ? { icon: rec.icon } : {}),
      manifest: serializeManifestMeta(rec.manifest),
      ...(source !== "draft" ? { tags: sanitizePluginTags(rec.tags) } : {}),
      ...(source !== "draft" && rolloutAt > 0 ? { rolloutAt } : {}),
      hasAgentsMd: Boolean(rec.hasAgentsMd),
      authorOwner: rec.authorOwner,
      authorName: rec.authorName,
      sha256: rec.sha256,
      createdAt: rec.createdAt,
      updatedAt: rec.updatedAt,
      ...(viewerOwner !== null && viewerOwner !== undefined
        ? { isMine: Boolean(rec.authorOwner && rec.authorOwner === String(viewerOwner)) }
        : {}),
      ...(source ? { source } : {}),
      ...(source === "draft" ? { localDraft: true } : {}),
      ...(hasLocalDraft ? { hasLocalDraft: true } : {}),
      ...(publishedInCatalog ? { publishedInCatalog: true } : {}),
    };
  }

  function list() {
    return [...records.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      .map((rec) => serializeMeta(rec));
  }

  function get(id) {
    const cleanId = String(id || "").trim().toLowerCase();
    const rec = records.get(cleanId);
    if (!rec) return null;
    const code = readCode(cleanId);
    if (typeof code !== "string") return null;
    const agentsMd = readAgentsMd(cleanId);
    return { ...serializeMeta(rec), code, agentsMd };
  }

  function listDrafts(owner) {
    const cleanOwner = String(owner || "");
    if (!isValidOwner(cleanOwner)) return [];
    const map = ownerDraftMap(cleanOwner, false);
    if (!map) return [];
    return [...map.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      .map((rec) =>
        serializeMeta(rec, {
          viewerOwner: cleanOwner,
          source: "draft",
          publishedInCatalog: records.has(rec.id),
        })
      );
  }

  function getDraft(owner, id) {
    const cleanOwner = String(owner || "");
    if (!isValidOwner(cleanOwner)) return null;
    const cleanId = String(id || "").trim().toLowerCase();
    const map = ownerDraftMap(cleanOwner, false);
    const rec = map?.get(cleanId);
    if (!rec) return null;
    const code = readDraftCode(cleanOwner, cleanId);
    if (typeof code !== "string") return null;
    const agentsMd = readDraftAgentsMd(cleanOwner, cleanId);
    return {
      ...serializeMeta(rec, {
        viewerOwner: cleanOwner,
        source: "draft",
        publishedInCatalog: records.has(cleanId),
      }),
      code,
      agentsMd,
    };
  }

  function removeDraft(owner, id) {
    const cleanOwner = String(owner || "");
    if (!isValidOwner(cleanOwner)) return null;
    const cleanId = String(id || "").trim().toLowerCase();
    if (!PLUGIN_ID_RE.test(cleanId)) return null;
    const map = ownerDraftMap(cleanOwner, false);
    const existed = Boolean(map?.delete(cleanId));
    deleteDraftCode(cleanOwner, cleanId);
    deleteDraftAgentsMd(cleanOwner, cleanId);
    if (existed) persistDraftIndex(cleanOwner);
    return existed ? { deletedId: cleanId } : null;
  }

  function listForOwner(owner, { mine = false, scope = "all" } = {}) {
    const cleanOwner = String(owner || "");
    const cleanScope = ["all", "catalog", "drafts"].includes(scope) ? scope : "all";
    const draftMap = isValidOwner(cleanOwner) ? ownerDraftMap(cleanOwner, false) : null;
    const draftIds = new Set(draftMap ? draftMap.keys() : []);
    const out = [];

    if (cleanScope !== "drafts") {
      const sortedCatalog = [...records.values()].sort(
        (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)
      );
      for (const rec of sortedCatalog) {
        const isMine = Boolean(cleanOwner && rec.authorOwner && rec.authorOwner === cleanOwner);
        if (mine && !isMine) continue;
        out.push(
          serializeMeta(rec, {
            viewerOwner: cleanOwner,
            source: "catalog",
            hasLocalDraft: draftIds.has(rec.id),
          })
        );
      }
    }

    if (cleanScope !== "catalog" && draftMap) {
      const sortedDrafts = [...draftMap.values()].sort(
        (a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id)
      );
      for (const rec of sortedDrafts) {
        out.push(
          serializeMeta(rec, {
            viewerOwner: cleanOwner,
            source: "draft",
            publishedInCatalog: records.has(rec.id),
          })
        );
      }
    }

    return out;
  }

  function getForOwner(owner, id, { scope = "all", includeCode = true } = {}) {
    const cleanOwner = String(owner || "");
    const cleanId = String(id || "").trim().toLowerCase();
    if (!cleanId) return null;
    const cleanScope = ["all", "catalog", "drafts"].includes(scope) ? scope : "all";

    const shape = (entry) => {
      if (!entry) return null;
      if (includeCode === false) {
        const { code: _omitted, ...rest } = entry;
        return rest;
      }
      return entry;
    };

    if (cleanScope === "drafts") {
      return shape(getDraft(cleanOwner, cleanId));
    }

    const fromCatalog = () => {
      const rec = records.get(cleanId);
      if (!rec) return null;
      const code = readCode(cleanId);
      if (typeof code !== "string") return null;
      const agentsMd = readAgentsMd(cleanId);
      const hasLocalDraft = Boolean(ownerDraftMap(cleanOwner, false)?.has(cleanId));
      return {
        ...serializeMeta(rec, {
          viewerOwner: cleanOwner,
          source: "catalog",
          hasLocalDraft,
        }),
        code,
        agentsMd,
      };
    };

    if (cleanScope === "catalog") {
      return shape(fromCatalog());
    }

    return shape(getDraft(cleanOwner, cleanId) || fromCatalog());
  }

  function saveDraft({
    id,
    name,
    description,
    icon,
    code,
    agentsMd,
    owner,
    authorName,
  }) {
    const cleanOwner = String(owner || "");
    if (!isValidOwner(cleanOwner)) {
      throw Object.assign(new Error("некорректный автор"), { status: 401 });
    }
    const cleanId = String(id || "").trim().toLowerCase();
    if (!PLUGIN_ID_RE.test(cleanId)) {
      throw Object.assign(
        new Error("id плагина должен состоять из 2..40 символов a-z, 0-9, - или _"),
        { status: 400 }
      );
    }
    const map = ownerDraftMap(cleanOwner, true);
    const existingDraft = map.get(cleanId) || null;
    const catalogRec = records.get(cleanId) || null;
    const ownCatalogRec = catalogRec && catalogRec.authorOwner === cleanOwner ? catalogRec : null;

    const effectiveNameInput =
      name !== undefined && String(name).trim()
        ? name
        : existingDraft?.name || ownCatalogRec?.name || cleanId;
    const nameCheck = validatePluginName(effectiveNameInput);
    if (!nameCheck.ok) {
      throw Object.assign(new Error(nameCheck.error), { status: 400 });
    }
    if (typeof code !== "string" || !code.trim()) {
      throw Object.assign(new Error("код плагина (code) не может быть пустым"), { status: 400 });
    }
    const normalizedCode = code.replace(/\r\n/g, "\n");
    const sizeBytes = Buffer.byteLength(normalizedCode, "utf8");
    if (sizeBytes > MAX_PLUGIN_CODE_BYTES) {
      throw Object.assign(new Error("размер js-файла плагина превышает 5 МиБ"), { status: 400 });
    }

    const effectiveDesc =
      description === undefined ? (existingDraft?.description ?? ownCatalogRec?.description ?? "") : description;
    const checked = validatePluginDescription(effectiveDesc);
    if (!checked.ok) throw Object.assign(new Error(checked.error), { status: 400 });

    const fallbackAgentsMd =
      readDraftAgentsMd(cleanOwner, cleanId) || (ownCatalogRec ? readAgentsMd(cleanId) : "");
    const agentsCheck = validatePluginAgentsMd(agentsMd !== undefined ? agentsMd : fallbackAgentsMd);
    if (!agentsCheck.ok) {
      throw Object.assign(new Error(agentsCheck.error), { status: 400 });
    }

    const manifestCheck = validatePluginManifest(normalizedCode, {
      id: cleanId,
      icon: icon === undefined ? undefined : icon,
    });
    if (!manifestCheck.ok) {
      throw Object.assign(new Error(manifestCheck.error), { status: 400 });
    }
    const settingsPolicyCheck = validatePluginSettingsPolicy(normalizedCode);
    if (!settingsPolicyCheck.ok) {
      throw Object.assign(new Error(settingsPolicyCheck.error), { status: 400 });
    }

    const effectiveIcon =
      icon !== undefined
        ? manifestCheck.manifest.icon
        : manifestCheck.manifest.icon || existingDraft?.icon || ownCatalogRec?.icon || "";

    const localBins = listNativeBinaries(cleanId, { owner: cleanOwner, source: "local" });
    const manifest = serializeManifestMeta({
      ...manifestCheck.manifest,
      icon: effectiveIcon,
      nativeBinaries: localBins,
    });

    const now = clock();
    const hash = sha256Hex(normalizedCode);
    const cleanAuthor = String(authorName || cleanOwner).trim() || cleanOwner;
    const nextRec = {
      id: cleanId,
      name: nameCheck.name,
      description: checked.description,
      icon: effectiveIcon,
      manifest,
      hasAgentsMd: true,
      authorOwner: cleanOwner,
      authorName: cleanAuthor,
      sha256: hash,
      createdAt: existingDraft?.createdAt || now,
      updatedAt: now,
    };

    writeDraftCode(cleanOwner, cleanId, normalizedCode);
    writeDraftAgentsMd(cleanOwner, cleanId, agentsCheck.agentsMd);
    map.set(cleanId, nextRec);
    persistDraftIndex(cleanOwner);

    return {
      plugin: serializeMeta(nextRec, {
        viewerOwner: cleanOwner,
        source: "draft",
        publishedInCatalog: records.has(cleanId),
      }),
      code: normalizedCode,
      agentsMd: agentsCheck.agentsMd,
    };
  }

  function publish({
    id,
    name,
    description,
    icon,
    code,
    agentsMd,
    owner,
    authorName,
    isAdmin = false,
    createOnly = false,
    expectedVersion = null,
    expectedSha256,
  }) {
    if (!isValidOwner(String(owner || ""))) {
      throw Object.assign(new Error("некорректный автор"), { status: 401 });
    }
    const cleanId = String(id || "").trim().toLowerCase();
    if (!PLUGIN_ID_RE.test(cleanId)) {
      throw Object.assign(
        new Error("id плагина должен состоять из 2..40 символов a-z, 0-9, - или _"),
        { status: 400 }
      );
    }
    const existing = records.get(cleanId);
    if (existing && createOnly) {
      throw Object.assign(new Error("этот id уже занят в общем списке"), { status: 409 });
    }
    if (existing && expectedVersion) {
      const currentVersion = `${existing.updatedAt}:${existing.sha256}`;
      if (currentVersion !== expectedVersion) {
        throw Object.assign(new Error("общая версия изменилась, обнови список"), { status: 409 });
      }
    }
    const effectiveNameInput = name !== undefined && String(name).trim() ? name : existing?.name || "";
    const nameCheck = validatePluginName(effectiveNameInput);
    if (!nameCheck.ok) {
      throw Object.assign(new Error(nameCheck.error), { status: 400 });
    }
    if (typeof code !== "string" || !code.trim()) {
      throw Object.assign(new Error("код плагина (code) не может быть пустым"), { status: 400 });
    }
    const normalizedCode = code.replace(/\r\n/g, "\n");
    const sizeBytes = Buffer.byteLength(normalizedCode, "utf8");
    if (sizeBytes > MAX_PLUGIN_CODE_BYTES) {
      throw Object.assign(new Error("размер js-файла плагина превышает 5 МиБ"), { status: 400 });
    }

    if (existing) {
      const isAuthor = Boolean(existing.authorOwner && existing.authorOwner === String(owner));
      if (!isAuthor && !isAdmin) {
        throw Object.assign(
          new Error(`плагин «${cleanId}» уже опубликован автором ${existing.authorName}`),
          { status: 403 }
        );
      }
    }

    const now = clock();
    const hash = sha256Hex(normalizedCode);
    if (expectedSha256 && expectedSha256 !== hash) {
      throw Object.assign(new Error("локальный код изменился, перезагрузи страницу"), { status: 409 });
    }

    const checked = validatePluginDescription(description === undefined ? existing?.description : description);
    if (!checked.ok) throw Object.assign(new Error(checked.error), { status: 400 });

    const fallbackAgentsMd =
      readDraftAgentsMd(String(owner), cleanId) || (existing ? readAgentsMd(cleanId) : "");
    const agentsCheck = validatePluginAgentsMd(agentsMd !== undefined ? agentsMd : fallbackAgentsMd);
    if (!agentsCheck.ok) {
      throw Object.assign(new Error(agentsCheck.error), { status: 400 });
    }

    const manifestCheck = validatePluginManifest(normalizedCode, {
      id: cleanId,
      icon: icon === undefined ? undefined : icon,
    });
    if (!manifestCheck.ok) {
      throw Object.assign(new Error(manifestCheck.error), { status: 400 });
    }
    const settingsPolicyCheck = validatePluginSettingsPolicy(normalizedCode);
    if (!settingsPolicyCheck.ok) {
      throw Object.assign(new Error(settingsPolicyCheck.error), { status: 400 });
    }

    const effectiveIcon =
      icon !== undefined
        ? manifestCheck.manifest.icon
        : manifestCheck.manifest.icon || existing?.icon || "";

    // Automatically promote any author-uploaded local native binaries & assets into the published catalog.
    promoteOwnerNativeBinaries(String(owner), cleanId);
    promoteOwnerAssets(String(owner), cleanId);
    const catalogBins = scanNativeBinaries("catalog", null, cleanId);
    const manifest = serializeManifestMeta({
      ...manifestCheck.manifest,
      icon: effectiveIcon,
      nativeBinaries: catalogBins,
    });

    const cleanAuthor = String(authorName || owner).trim() || String(owner);
    const nextRec = existing
      ? {
          ...existing,
          name: nameCheck.name,
          description: checked.description,
          icon: effectiveIcon,
          manifest,
          tags: sanitizePluginTags(existing.tags),
          rolloutAt: Math.max(0, Number(existing.rolloutAt || 0)),
          hasAgentsMd: true,
          authorOwner: existing.authorOwner || String(owner),
          authorName: existing.authorName || cleanAuthor,
          sha256: hash,
          updatedAt: now,
        }
      : {
          id: cleanId,
          name: nameCheck.name,
          description: checked.description,
          icon: effectiveIcon,
          manifest,
          tags: [],
          rolloutAt: 0,
          hasAgentsMd: true,
          authorOwner: String(owner),
          authorName: cleanAuthor,
          sha256: hash,
          createdAt: now,
          updatedAt: now,
        };

    writeCode(cleanId, normalizedCode);
    writeAgentsMd(cleanId, agentsCheck.agentsMd);
    records.set(cleanId, nextRec);
    persistIndex();
    removeDraft(String(owner), cleanId);

    return {
      isUpdate: Boolean(existing),
      plugin: serializeMeta(nextRec, { viewerOwner: String(owner), source: "catalog" }),
      agentsMd: agentsCheck.agentsMd,
    };
  }

  function saveNativeBinary({ id, target, bytes, owner, scope = "local", isAdmin = false }) {
    if (!isValidOwner(String(owner || ""))) {
      throw Object.assign(new Error("некорректный автор"), { status: 401 });
    }
    const cleanId = String(id || "").trim().toLowerCase();
    if (!PLUGIN_ID_RE.test(cleanId)) {
      throw Object.assign(new Error("неверный id плагина"), { status: 400 });
    }
    const cleanTarget = String(target || "").trim().toLowerCase();
    if (!VALID_NATIVE_TARGETS.has(cleanTarget)) {
      throw Object.assign(
        new Error(`неизвестная платформа сборки «${target}» (допустимы: ${PLUGIN_NATIVE_TARGETS.join(", ")})`),
        { status: 400 }
      );
    }
    const cleanScope = scope === "catalog" ? "catalog" : "local";
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
    if (buf.length < 1 || buf.length > MAX_NATIVE_BIN_BYTES) {
      throw Object.assign(new Error("размер нативного файла должен быть от 1 байта до 32 МиБ"), { status: 400 });
    }

    if (cleanScope === "catalog") {
      const rec = records.get(cleanId);
      if (!rec) {
        throw Object.assign(new Error(`плагин «${cleanId}» ещё не опубликован в каталоге`), { status: 404 });
      }
      const isAuthor = Boolean(rec.authorOwner && rec.authorOwner === String(owner));
      if (!isAuthor && !isAdmin) {
        throw Object.assign(
          new Error(`обновлять бинарник плагина «${cleanId}» может только его автор или админ`),
          { status: 403 }
        );
      }
      const saved = writeNativeSlot("catalog", null, cleanId, cleanTarget, buf);
      const catalogBins = scanNativeBinaries("catalog", null, cleanId);
      rec.manifest = serializeManifestMeta({
        ...(rec.manifest || {}),
        nativeBinaries: catalogBins,
      });
      rec.updatedAt = saved.updatedAt;
      persistIndex();
      return { id: cleanId, target: cleanTarget, scope: "catalog", ...saved };
    }

    const saved = writeNativeSlot("local", String(owner), cleanId, cleanTarget, buf);
    return { id: cleanId, target: cleanTarget, scope: "local", ...saved };
  }

  function listNativeBinaries(id, { owner = null, source = "auto", distRoot = null } = {}) {
    const cleanId = String(id || "").trim().toLowerCase();
    if (!PLUGIN_ID_RE.test(cleanId)) return {};
    const out = {};
    for (const target of PLUGIN_NATIVE_TARGETS) {
      const found = readNativeBinary({ id: cleanId, target, owner, source, distRoot });
      if (found) {
        out[target] = { sha256: found.sha256, size: found.bytes.length, updatedAt: found.updatedAt, source: found.source };
      }
    }
    return out;
  }

  function readNativeBinary({ id, target, owner = null, source = "auto", distRoot = null }) {
    const cleanId = String(id || "").trim().toLowerCase();
    const cleanTarget = String(target || "").trim().toLowerCase();
    if (!PLUGIN_ID_RE.test(cleanId) || !VALID_NATIVE_TARGETS.has(cleanTarget)) return null;

    const tryCatalog = () => {
      const slot = readNativeSlot("catalog", null, cleanId, cleanTarget);
      return slot ? { ...slot, source: "catalog" } : null;
    };
    const tryLocal = () => {
      if (!owner || !isValidOwner(String(owner))) return null;
      const slot = readNativeSlot("local", String(owner), cleanId, cleanTarget);
      return slot ? { ...slot, source: "local" } : null;
    };
    const tryDist = () => {
      if (!distRoot) return null;
      const fp = path.join(distRoot, "native", `${cleanId}-v1-${cleanTarget}.bin`);
      try {
        const bytes = fs.readFileSync(fp);
        const st = fs.statSync(fp);
        return {
          bytes,
          sha256: sha256Hex(bytes),
          size: bytes.length,
          updatedAt: Math.floor(st.mtimeMs || clock()),
          source: "dist",
        };
      } catch {
        return null;
      }
    };

    if (source === "local") return tryLocal() || tryCatalog() || tryDist();
    if (source === "catalog") return tryCatalog() || tryDist();
    return tryCatalog() || tryLocal() || tryDist();
  }

  function deleteOwnerNativeBinaries(owner, id) {
    const cleanId = String(id || "").trim().toLowerCase();
    if (!PLUGIN_ID_RE.test(cleanId) || !owner) return;
    removeNativeDir("local", String(owner), cleanId);
  }

  function saveAsset({ id, assetPath, bytes, mime = "", owner, scope = "local", isAdmin = false }) {
    if (!isValidOwner(String(owner || ""))) {
      throw Object.assign(new Error("некорректный автор"), { status: 401 });
    }
    const cleanId = String(id || "").trim().toLowerCase();
    if (!PLUGIN_ID_RE.test(cleanId)) {
      throw Object.assign(new Error("неверный id плагина"), { status: 400 });
    }
    const pathCheck = validatePluginAssetPath(assetPath);
    if (!pathCheck.ok) {
      throw Object.assign(new Error(pathCheck.error), { status: 400 });
    }
    const cleanScope = scope === "catalog" ? "catalog" : "local";
    const buf = Buffer.isBuffer(bytes) ? bytes : Buffer.from(bytes || []);
    if (buf.length < 1 || buf.length > MAX_PLUGIN_ASSET_BYTES) {
      throw Object.assign(new Error("размер ассета должен быть от 1 байта до 32 МиБ"), { status: 413 });
    }

    if (cleanScope === "catalog") {
      const rec = records.get(cleanId);
      if (!rec) {
        throw Object.assign(new Error(`плагин «${cleanId}» ещё не опубликован в каталоге`), { status: 404 });
      }
      const isAuthor = Boolean(rec.authorOwner && rec.authorOwner === String(owner));
      if (!isAuthor && !isAdmin) {
        throw Object.assign(
          new Error(`обновлять ассеты плагина «${cleanId}» может только его автор или админ`),
          { status: 403 }
        );
      }
      const saved = writeAssetSlot("catalog", null, cleanId, pathCheck.path, buf, mime);
      rec.updatedAt = saved.updatedAt;
      persistIndex();
      return { id: cleanId, scope: "catalog", path: saved.path, sha256: saved.sha256, size: saved.size, mime: saved.mime, updatedAt: saved.updatedAt };
    }

    const saved = writeAssetSlot("local", String(owner), cleanId, pathCheck.path, buf, mime);
    return { id: cleanId, scope: "local", path: saved.path, sha256: saved.sha256, size: saved.size, mime: saved.mime, updatedAt: saved.updatedAt };
  }

  function listAssets(id, { owner = null, source = "auto" } = {}) {
    const cleanId = String(id || "").trim().toLowerCase();
    if (!PLUGIN_ID_RE.test(cleanId)) return { assets: [], totalBytes: 0, maxTotalBytes: MAX_PLUGIN_ASSETS_TOTAL_BYTES, maxCount: MAX_PLUGIN_ASSETS_COUNT };
    const cleanSource = ["local", "catalog", "auto"].includes(source) ? source : "auto";
    const merged = new Map();
    if (cleanSource !== "local") {
      const cat = readAssetIndex("catalog", null, cleanId);
      for (const [p, meta] of Object.entries(cat)) {
        merged.set(p, { path: p, sha256: meta.sha256, size: Number(meta.size || 0), mime: meta.mime, updatedAt: Number(meta.updatedAt || 0), source: "catalog" });
      }
    }
    if (cleanSource !== "catalog" && owner && isValidOwner(String(owner))) {
      const loc = readAssetIndex("local", String(owner), cleanId);
      for (const [p, meta] of Object.entries(loc)) {
        merged.set(p, { path: p, sha256: meta.sha256, size: Number(meta.size || 0), mime: meta.mime, updatedAt: Number(meta.updatedAt || 0), source: "local" });
      }
    }
    const assets = [...merged.values()].sort((a, b) => a.path.localeCompare(b.path));
    const totalBytes = assets.reduce((sum, item) => sum + item.size, 0);
    return {
      assets,
      totalBytes,
      maxTotalBytes: MAX_PLUGIN_ASSETS_TOTAL_BYTES,
      maxCount: MAX_PLUGIN_ASSETS_COUNT,
    };
  }

  function readAsset({ id, assetPath, owner = null, source = "auto" }) {
    const cleanId = String(id || "").trim().toLowerCase();
    const pathCheck = validatePluginAssetPath(assetPath);
    if (!PLUGIN_ID_RE.test(cleanId) || !pathCheck.ok) return null;
    const relPath = pathCheck.path;
    const cleanSource = ["local", "catalog", "auto"].includes(source) ? source : "auto";

    const tryCatalog = () => {
      const slot = readAssetSlot("catalog", null, cleanId, relPath);
      return slot ? { ...slot, source: "catalog" } : null;
    };
    const tryLocal = () => {
      if (!owner || !isValidOwner(String(owner))) return null;
      const slot = readAssetSlot("local", String(owner), cleanId, relPath);
      return slot ? { ...slot, source: "local" } : null;
    };

    if (cleanSource === "local") return tryLocal() || tryCatalog();
    if (cleanSource === "catalog") return tryCatalog();
    return tryCatalog() || tryLocal();
  }

  function deleteAsset({ id, assetPath, owner, scope = "local", isAdmin = false }) {
    if (!isValidOwner(String(owner || ""))) {
      throw Object.assign(new Error("некорректный автор"), { status: 401 });
    }
    const cleanId = String(id || "").trim().toLowerCase();
    if (!PLUGIN_ID_RE.test(cleanId)) {
      throw Object.assign(new Error("неверный id плагина"), { status: 400 });
    }
    const pathCheck = validatePluginAssetPath(assetPath);
    if (!pathCheck.ok) {
      throw Object.assign(new Error(pathCheck.error), { status: 400 });
    }
    const relPath = pathCheck.path;
    const cleanScope = scope === "catalog" ? "catalog" : "local";

    if (cleanScope === "catalog") {
      const rec = records.get(cleanId);
      if (!rec) {
        throw Object.assign(new Error(`плагин «${cleanId}» не найден в каталоге`), { status: 404 });
      }
      const isAuthor = Boolean(rec.authorOwner && rec.authorOwner === String(owner));
      if (!isAuthor && !isAdmin) {
        throw Object.assign(
          new Error(`удалять ассеты плагина «${cleanId}» может только его автор или админ`),
          { status: 403 }
        );
      }
    }

    const dir = assetDirPath(cleanScope, cleanScope === "catalog" ? null : String(owner), cleanId);
    if (dir) {
      const filesMap = readAssetIndex(cleanScope, cleanScope === "catalog" ? null : String(owner), cleanId);
      const existed = Boolean(filesMap[relPath]);
      delete filesMap[relPath];
      try { fs.rmSync(assetDiskFile(dir, relPath), { force: true }); } catch {}
      writeAssetIndex(cleanScope, cleanScope === "catalog" ? null : String(owner), cleanId, filesMap);
      return { deleted: existed, id: cleanId, path: relPath, scope: cleanScope };
    }
    const bucket = memoryAssets.get(assetBucketKey(cleanScope, cleanScope === "catalog" ? null : String(owner), cleanId));
    const existed = Boolean(bucket?.delete(relPath));
    return { deleted: existed, id: cleanId, path: relPath, scope: cleanScope };
  }

  function deleteOwnerAssets(owner, id) {
    const cleanId = String(id || "").trim().toLowerCase();
    if (!PLUGIN_ID_RE.test(cleanId) || !owner) return;
    removeAssetDir("local", String(owner), cleanId);
  }

  function remove(id, { owner, isAdmin = false, expectedVersion }) {
    const cleanId = String(id || "").trim().toLowerCase();
    const rec = records.get(cleanId);
    if (!rec) {
      throw Object.assign(new Error(`плагин «${cleanId}» не найден в каталоге`), { status: 404 });
    }
    const isAuthor = Boolean(owner && rec.authorOwner && rec.authorOwner === String(owner));
    if (!isAuthor && !isAdmin) {
      throw Object.assign(
        new Error("убрать плагин из общего каталога может только его автор или админ"),
        { status: 403 }
      );
    }
    if (expectedVersion !== undefined && expectedVersion !== rec.updatedAt + ":" + rec.sha256) {
      throw Object.assign(new Error("публикация изменилась, проверь список ещё раз"), { status: 409 });
    }
    records.delete(cleanId);
    deleteCode(cleanId);
    deleteAgentsMd(cleanId);
    removeNativeDir("catalog", null, cleanId);
    removeAssetDir("catalog", null, cleanId);
    persistIndex();
    return { deletedId: cleanId };
  }

  function setTags(id, { tags, isAdmin = false } = {}) {
    if (!isAdmin) {
      throw Object.assign(new Error("изменять категории плагинов может только админ"), { status: 403 });
    }
    const cleanId = String(id || "").trim().toLowerCase();
    const rec = records.get(cleanId);
    if (!rec) {
      throw Object.assign(new Error(`плагин «${cleanId}» не найден в каталоге`), { status: 404 });
    }
    if (!Array.isArray(tags)) {
      throw Object.assign(new Error("ожидается список категорий tags"), { status: 400 });
    }
    for (const entry of tags) {
      const cleanTag = String(entry || "").trim().toLowerCase();
      if (!VALID_HIDDEN_TAGS.has(cleanTag)) {
        throw Object.assign(new Error(`неизвестная категория «${entry}»`), { status: 400 });
      }
    }
    rec.tags = sanitizePluginTags(tags);
    persistIndex();
    return { plugin: serializeMeta(rec) };
  }

  function triggerRollout(id, { isAdmin = false } = {}) {
    if (!isAdmin) {
      throw Object.assign(new Error("устанавливать плагин всем может только админ"), { status: 403 });
    }
    const cleanId = String(id || "").trim().toLowerCase();
    const rec = records.get(cleanId);
    if (!rec) {
      throw Object.assign(new Error(`плагин «${cleanId}» не найден в каталоге`), { status: 404 });
    }
    const now = Math.max(Number(clock()), Number(rec.rolloutAt || 0) + 1);
    rec.rolloutAt = now;
    persistIndex();
    return { plugin: serializeMeta(rec), rolloutAt: now };
  }

  return {
    list,
    get,
    listDrafts,
    getDraft,
    saveDraft,
    removeDraft,
    listForOwner,
    getForOwner,
    publish,
    setTags,
    triggerRollout,
    remove,
    saveNativeBinary,
    listNativeBinaries,
    readNativeBinary,
    deleteOwnerNativeBinaries,
    saveAsset,
    listAssets,
    readAsset,
    deleteAsset,
    deleteOwnerAssets,
  };
}
