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
import { isValidOwner } from "./user-scope.mjs";

export const MAX_PLUGIN_CODE_BYTES = 512 * 1024;
export const MAX_NATIVE_BIN_BYTES = 32 * 1024 * 1024;
export { PLUGIN_ID_RE, PLUGIN_NATIVE_TARGETS, validatePluginIcon };

const ALLOWED_PROPER_WORDS = new Set(["Amadeus", "Kurisu"]);
const VALID_NATIVE_TARGETS = new Set(PLUGIN_NATIVE_TARGETS);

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
  /** @type {Map<string, { bytes: Buffer, sha256: string, size: number, updatedAt: number }>} */
  const memoryNative = new Map();

  const indexFile = pluginsDir ? path.join(pluginsDir, "registry.json") : null;
  const modulesDir = pluginsDir ? path.join(pluginsDir, "modules") : null;
  const nativeCatalogDir = pluginsDir ? path.join(pluginsDir, "native", "catalog") : null;
  const nativeOwnersDir = pluginsDir ? path.join(pluginsDir, "native", "owners") : null;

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

  function persistIndex() {
    if (!indexFile) return;
    const payload = {
      version: 3,
      plugins: [...records.values()].map((rec) => ({
        id: rec.id,
        name: rec.name,
        description: rec.description,
        ...(rec.icon ? { icon: rec.icon } : {}),
        ...(rec.manifest ? { manifest: serializeManifestMeta(rec.manifest) } : {}),
        authorOwner: rec.authorOwner,
        authorName: rec.authorName,
        sha256: rec.sha256,
        createdAt: rec.createdAt,
        updatedAt: rec.updatedAt,
      })),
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

  function buildRecordManifest(id, code, icon, existingNativeBinaries = null) {
    const catalogBins = scanNativeBinaries("catalog", null, id);
    const nativeBinaries = Object.keys(catalogBins).length
      ? catalogBins
      : sanitizeNativeBinaries(existingNativeBinaries);
    const parsed = parsePluginManifest(code || "", {
      id,
      icon: icon !== undefined ? icon : undefined,
      nativeBinaries,
    });
    return serializeManifestMeta(parsed);
  }

  function loadFromDisk() {
    if (!indexFile || !fs.existsSync(indexFile)) return;
    try {
      const raw = JSON.parse(fs.readFileSync(indexFile, "utf8"));
      if (!Array.isArray(raw?.plugins)) return;
      for (const item of raw.plugins) {
        if (!item?.id || !PLUGIN_ID_RE.test(item.id)) continue;
        if (item.isBuiltin) continue;
        const name = String(item.name || item?.manifest?.name || "").trim();
        if (!name) continue;
        if (modulesDir && !fs.existsSync(path.join(modulesDir, `${item.id}.mjs`))) continue;
        const code = readCode(item.id) || "";
        const storedIcon = validatePluginIcon(item.icon ?? item.manifest?.icon).icon || "";
        const manifest = buildRecordManifest(item.id, code, storedIcon || undefined, item.manifest?.nativeBinaries);
        records.set(item.id, {
          id: item.id,
          name,
          description: storedDescription(item),
          icon: manifest?.icon || storedIcon || "",
          manifest,
          authorOwner: String(item.authorOwner || ""),
          authorName: String(item.authorName || item.authorOwner || ""),
          sha256: String(item.sha256 || ""),
          createdAt: Number(item.createdAt || clock()),
          updatedAt: Number(item.updatedAt || clock()),
        });
      }
    } catch {}
  }

  loadFromDisk();

  function serializeMeta(rec) {
    return {
      id: rec.id,
      name: rec.name,
      description: rec.description,
      ...(rec.icon ? { icon: rec.icon } : {}),
      manifest: serializeManifestMeta(rec.manifest),
      authorOwner: rec.authorOwner,
      authorName: rec.authorName,
      sha256: rec.sha256,
      updatedAt: rec.updatedAt,
    };
  }

  function list() {
    return [...records.values()]
      .sort((a, b) => b.updatedAt - a.updatedAt || a.id.localeCompare(b.id))
      .map(serializeMeta);
  }

  function get(id) {
    const cleanId = String(id || "").trim().toLowerCase();
    const rec = records.get(cleanId);
    if (!rec) return null;
    const code = readCode(cleanId);
    if (typeof code !== "string") return null;
    return { ...serializeMeta(rec), code };
  }

  function publish({
    id,
    name,
    description,
    icon,
    code,
    owner,
    authorName,
    isAdmin = false,
    createOnly = false,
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
      throw Object.assign(new Error("размер js-файла плагина превышает 512 КБ"), { status: 400 });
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

    const checked = validatePluginDescription(description === undefined ? existing?.description : description);
    if (!checked.ok) throw Object.assign(new Error(checked.error), { status: 400 });

    const manifestCheck = validatePluginManifest(normalizedCode, {
      id: cleanId,
      icon: icon === undefined ? undefined : icon,
    });
    if (!manifestCheck.ok) {
      throw Object.assign(new Error(manifestCheck.error), { status: 400 });
    }

    const effectiveIcon =
      icon !== undefined
        ? manifestCheck.manifest.icon
        : manifestCheck.manifest.icon || existing?.icon || "";

    const now = clock();
    const hash = sha256Hex(normalizedCode);
    if (expectedSha256 && expectedSha256 !== hash) {
      throw Object.assign(new Error("локальный код изменился, перезагрузи страницу"), { status: 409 });
    }

    // Automatically promote any author-uploaded local native binaries into the published catalog.
    promoteOwnerNativeBinaries(String(owner), cleanId);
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
          authorOwner: String(owner),
          authorName: cleanAuthor,
          sha256: hash,
          createdAt: now,
          updatedAt: now,
        };

    writeCode(cleanId, normalizedCode);
    records.set(cleanId, nextRec);
    persistIndex();

    return {
      isUpdate: Boolean(existing),
      plugin: serializeMeta(nextRec),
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
    removeNativeDir("catalog", null, cleanId);
    persistIndex();
    return { deletedId: cleanId };
  }

  return {
    list,
    get,
    publish,
    remove,
    saveNativeBinary,
    listNativeBinaries,
    readNativeBinary,
    deleteOwnerNativeBinaries,
  };
}
