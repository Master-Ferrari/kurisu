import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { isValidOwner } from "./user-scope.mjs";

export const MAX_PLUGIN_CODE_BYTES = 512 * 1024;
export const PLUGIN_ID_RE = /^[a-z0-9][a-z0-9_-]{1,39}$/;
const ALLOWED_PROPER_WORDS = new Set(["Amadeus", "Kurisu"]);

export function validatePluginName(rawName) {
  const name = typeof rawName === "string" ? rawName.trim() : "";
  if (name.length < 2 || name.length > 48) {
    return { ok: false, error: "название плагина должно быть от 2 до 48 символов" };
  }
  if (/[()[\]]/.test(name)) {
    return { ok: false, error: "в названии плагина нельзя использовать скобки () и [] — они только для кнопок" };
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
        error: `слово «${w}» нарушает стиль Amadeus — название должно быть в нижнем регистре или КАПСОМ (исключения только Amadeus и Kurisu)`,
      };
    }
  }
  return { ok: true, name };
}

export function sha256Hex(text) {
  return crypto.createHash("sha256").update(String(text), "utf8").digest("hex");
}

function atomicWriteFile(filePath, content, mode = 0o600) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  fs.writeFileSync(tmp, content, { encoding: "utf8", mode });
  fs.renameSync(tmp, filePath);
}

export function createPluginsRegistry({ pluginsDir = null, clock = Date.now } = {}) {
  /** @type {Map<string, object>} */
  const records = new Map();
  /** @type {Map<string, string>} */
  const memoryCode = new Map();

  const indexFile = pluginsDir ? path.join(pluginsDir, "registry.json") : null;
  const modulesDir = pluginsDir ? path.join(pluginsDir, "modules") : null;

  function persistIndex() {
    if (!indexFile) return;
    const payload = {
      version: 2,
      plugins: [...records.values()].map((rec) => ({
        id: rec.id,
        name: rec.name,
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
        records.set(item.id, {
          id: item.id,
          name,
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

  function publish({ id, name, code, owner, authorName, isAdmin = false }) {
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

    const now = clock();
    const hash = sha256Hex(normalizedCode);
    const cleanAuthor = String(authorName || owner).trim() || String(owner);
    const nextRec = existing
      ? {
          ...existing,
          name: nameCheck.name,
          authorOwner: existing.authorOwner || String(owner),
          authorName: existing.authorName || cleanAuthor,
          sha256: hash,
          updatedAt: now,
        }
      : {
          id: cleanId,
          name: nameCheck.name,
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

  function remove(id, { owner, isAdmin = false }) {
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
    records.delete(cleanId);
    deleteCode(cleanId);
    persistIndex();
    return { deletedId: cleanId };
  }

  return {
    list,
    get,
    publish,
    remove,
  };
}
