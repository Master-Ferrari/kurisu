import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { isValidOwner } from "./user-scope.mjs";

const VALID_THINKING = new Set(["", "off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"]);
const VALID_ENGINE = new Set(["", "openclaw", "codex", "agy"]);

function normalizeWorkspace(ws) {
  if (!ws || typeof ws !== "object") return { mode: "none" };
  if (ws.mode === "host") {
    return { mode: "host", name: "vm Amadeus" };
  }
  if (ws.mode === "vm" && typeof ws.absPath === "string" && ws.absPath) {
    return {
      mode: "vm",
      ...(ws.rootId ? { rootId: String(ws.rootId) } : {}),
      relPath: String(ws.relPath || "."),
      absPath: String(ws.absPath),
      ...(ws.name ? { name: String(ws.name).slice(0, 120) } : {}),
    };
  }
  if (ws.mode === "pc") {
    return {
      mode: "pc",
      ...(ws.name ? { name: String(ws.name).slice(0, 120) } : {}),
      ...(ws.deviceId ? { deviceId: String(ws.deviceId).slice(0, 80) } : {}),
      ...(ws.bindingId ? { bindingId: String(ws.bindingId).slice(0, 80) } : {}),
      ...(ws.deviceShortId ? { deviceShortId: String(ws.deviceShortId).slice(0, 24) } : {}),
      ...(ws.deviceLabel ? { deviceLabel: String(ws.deviceLabel).slice(0, 80) } : {}),
      ...(ws.localPath ? { localPath: String(ws.localPath).slice(0, 300) } : {}),
    };
  }
  return { mode: "none" };
}

function normalizeDefaults(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const rawEngine = typeof src.engine === "string" ? src.engine.trim().toLowerCase() : "";
  const engine = VALID_ENGINE.has(rawEngine) ? rawEngine : "";
  const model = typeof src.model === "string" ? src.model.trim().slice(0, 120) : "";
  const rawThink = typeof src.thinkingLevel === "string" ? src.thinkingLevel.trim() : "";
  const thinkingLevel = VALID_THINKING.has(rawThink) ? rawThink : "";
  const workspace = normalizeWorkspace(src.workspace);
  const mirrorTelegram = src.mirrorTelegram !== undefined ? Boolean(src.mirrorTelegram) : true;
  return { workspace, engine, model, thinkingLevel, mirrorTelegram };
}

export function createProjectsStore({ filePath = null } = {}) {
  /** @type {Map<string, object>} id -> project */
  const projects = new Map();
  /** @type {Map<string, object>} owner -> normalized defaults for ungrouped chats */
  const ungroupedDefaults = new Map();

  if (filePath && fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (parsed && Array.isArray(parsed.projects)) {
        for (const p of parsed.projects) {
          if (!p || typeof p !== "object" || !p.id || !isValidOwner(String(p.owner || ""))) continue;
          projects.set(String(p.id), {
            id: String(p.id),
            owner: String(p.owner),
            name: String(p.name || "проект").trim().slice(0, 60) || "проект",
            defaults: normalizeDefaults(p.defaults),
            createdAt: Number(p.createdAt || Date.now()),
            updatedAt: Number(p.updatedAt || p.createdAt || Date.now()),
          });
        }
      }
      if (parsed && parsed.ungroupedDefaults && typeof parsed.ungroupedDefaults === "object") {
        for (const [ow, defs] of Object.entries(parsed.ungroupedDefaults)) {
          if (!isValidOwner(String(ow))) continue;
          ungroupedDefaults.set(String(ow), normalizeDefaults(defs));
        }
      }
    } catch {}
  }

  function persist() {
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
      const payload = {
        projects: [...projects.values()],
        ungroupedDefaults: Object.fromEntries(ungroupedDefaults.entries()),
      };
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, filePath);
    } catch {}
  }

  function getUngroupedDefaults(owner) {
    const ownerStr = String(owner || "");
    const defs = ungroupedDefaults.get(ownerStr) || normalizeDefaults({});
    return {
      workspace: { ...(defs.workspace || { mode: "none" }) },
      engine: defs.engine || "",
      model: defs.model || "",
      thinkingLevel: defs.thinkingLevel || "",
      mirrorTelegram: defs.mirrorTelegram !== undefined ? Boolean(defs.mirrorTelegram) : true,
    };
  }

  function setUngroupedDefaults(owner, defaults = {}) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) throw Object.assign(new Error("Invalid owner"), { status: 400 });
    const prev = ungroupedDefaults.get(ownerStr) || normalizeDefaults({});
    const merged = {
      workspace: defaults.workspace !== undefined ? defaults.workspace : prev.workspace,
      engine: defaults.engine !== undefined ? defaults.engine : prev.engine,
      model: defaults.model !== undefined ? defaults.model : prev.model,
      thinkingLevel: defaults.thinkingLevel !== undefined ? defaults.thinkingLevel : prev.thinkingLevel,
      mirrorTelegram: defaults.mirrorTelegram !== undefined ? Boolean(defaults.mirrorTelegram) : prev.mirrorTelegram,
    };
    const next = normalizeDefaults(merged);
    ungroupedDefaults.set(ownerStr, next);
    persist();
    return getUngroupedDefaults(ownerStr);
  }

  function format(p) {
    return {
      id: p.id,
      owner: p.owner,
      name: p.name,
      defaults: {
        workspace: { ...(p.defaults?.workspace || { mode: "none" }) },
        engine: p.defaults?.engine || "",
        model: p.defaults?.model || "",
        thinkingLevel: p.defaults?.thinkingLevel || "",
        mirrorTelegram: p.defaults?.mirrorTelegram !== undefined ? Boolean(p.defaults.mirrorTelegram) : true,
      },
      createdAt: p.createdAt,
      updatedAt: p.updatedAt,
    };
  }

  function listForOwner(owner) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) return [];
    return [...projects.values()]
      .filter((p) => p.owner === ownerStr)
      .sort((a, b) => Number(a.createdAt || 0) - Number(b.createdAt || 0))
      .map(format);
  }

  function getForOwner(id, owner) {
    const p = projects.get(String(id || ""));
    if (!p || p.owner !== String(owner || "")) return null;
    return format(p);
  }

  function findByNameForOwner(name, owner) {
    const needle = String(name || "").trim().toLowerCase();
    const ownerStr = String(owner || "");
    if (!needle || !isValidOwner(ownerStr)) return null;
    let partial = null;
    for (const p of projects.values()) {
      if (p.owner !== ownerStr) continue;
      const pn = p.name.toLowerCase();
      if (pn === needle) return format(p);
      if (!partial && pn.includes(needle)) partial = p;
    }
    return partial ? format(partial) : null;
  }

  function create(owner, { name = "", defaults = {} } = {}) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) throw Object.assign(new Error("Invalid owner"), { status: 400 });
    const cleanName = String(name || "").trim().slice(0, 60);
    if (!cleanName) throw Object.assign(new Error("название проекта не может быть пустым"), { status: 400 });
    const now = Date.now();
    const id = "prj_" + crypto.randomBytes(5).toString("hex");
    const rec = {
      id,
      owner: ownerStr,
      name: cleanName,
      defaults: normalizeDefaults(defaults),
      createdAt: now,
      updatedAt: now,
    };
    projects.set(id, rec);
    persist();
    return format(rec);
  }

  function patch(id, owner, { name, defaults } = {}) {
    const rec = projects.get(String(id || ""));
    if (!rec || rec.owner !== String(owner || "")) {
      throw Object.assign(new Error("проект не найден"), { status: 404 });
    }
    if (typeof name === "string") {
      const cleanName = name.trim().slice(0, 60);
      if (!cleanName) throw Object.assign(new Error("название проекта не может быть пустым"), { status: 400 });
      rec.name = cleanName;
    }
    if (defaults && typeof defaults === "object") {
      const merged = {
        workspace: defaults.workspace !== undefined ? defaults.workspace : rec.defaults.workspace,
        engine: defaults.engine !== undefined ? defaults.engine : rec.defaults.engine,
        model: defaults.model !== undefined ? defaults.model : rec.defaults.model,
        thinkingLevel: defaults.thinkingLevel !== undefined ? defaults.thinkingLevel : rec.defaults.thinkingLevel,
        mirrorTelegram: defaults.mirrorTelegram !== undefined ? Boolean(defaults.mirrorTelegram) : rec.defaults.mirrorTelegram,
      };
      rec.defaults = normalizeDefaults(merged);
    }
    rec.updatedAt = Date.now();
    persist();
    return format(rec);
  }

  function remove(id, owner) {
    const rec = projects.get(String(id || ""));
    if (!rec || rec.owner !== String(owner || "")) return null;
    projects.delete(rec.id);
    persist();
    return format(rec);
  }

  return {
    listForOwner,
    getForOwner,
    findByNameForOwner,
    create,
    patch,
    remove,
    getUngroupedDefaults,
    setUngroupedDefaults,
  };
}
