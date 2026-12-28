import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { normalizeSessionMcps, normalizeWorkspaceSpec } from "./sandbox.mjs";
import { isValidOwner } from "./user-scope.mjs";

const VALID_THINKING = new Set(["", "off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);
const VALID_ENGINE = new Set(["", "auto", "codex", "agy", "claude"]);
const VALID_INTRO_CHAT_MODE = new Set(["on", "off"]);
const VALID_INTRO_SUBCHAT_MODE = new Set(["on", "off", "copy"]);

export function normalizeIntroChatMode(raw, fallback = "on") {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return VALID_INTRO_CHAT_MODE.has(s) ? s : fallback;
}

export function normalizeIntroSubchatMode(raw, fallback = "copy") {
  const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
  return VALID_INTRO_SUBCHAT_MODE.has(s) ? s : fallback;
}

export function resolveProjectIntroWords(project, { isSubchat = false } = {}) {
  if (!project || typeof project !== "object") return "";
  const chatMode = normalizeIntroChatMode(project.introChatMode, "on");
  const subchatMode = normalizeIntroSubchatMode(project.introSubchatMode, "copy");
  const chatText = typeof project.introWords === "string" ? project.introWords.trim() : "";
  const subchatText = typeof project.subchatIntroWords === "string" ? project.subchatIntroWords.trim() : "";
  if (isSubchat) {
    if (subchatMode === "off") return "";
    if (subchatMode === "on") return subchatText;
    return chatMode === "on" ? chatText : "";
  }
  return chatMode === "on" ? chatText : "";
}

function normalizeDefaults(raw = {}) {
  const src = raw && typeof raw === "object" ? raw : {};
  const nodeId = typeof src.nodeId === "string" ? src.nodeId.trim().slice(0, 60) : "";
  const rawEngine = typeof src.engine === "string" ? src.engine.trim().toLowerCase() : "";
  const normalizedEngine = rawEngine === "openclaw" ? "codex" : rawEngine;
  const engine = VALID_ENGINE.has(normalizedEngine) ? normalizedEngine : "";
  const model = typeof src.model === "string" ? src.model.trim().slice(0, 120) : "";
  const rawThink = typeof src.thinkingLevel === "string" ? src.thinkingLevel.trim() : "";
  const thinkingLevel = VALID_THINKING.has(rawThink) ? rawThink : "";
  const workspace = normalizeWorkspaceSpec(src.workspace);
  const mcps = normalizeSessionMcps(src.mcps);
  const mirrorTelegram = src.mirrorTelegram !== undefined ? Boolean(src.mirrorTelegram) : true;
  const readIntroWords = src.readIntroWords !== undefined ? Boolean(src.readIntroWords) : true;
  const readOnly = Boolean(src.readOnly);
  const autoApprove = readOnly ? false : Boolean(src.autoApprove);
  return { nodeId, workspace, mcps, engine, model, thinkingLevel, mirrorTelegram, readIntroWords, readOnly, autoApprove };
}

function mergeDefaults(prev, defaults = {}) {
  const readOnly =
    defaults.readOnly !== undefined
      ? Boolean(defaults.readOnly)
      : defaults.autoApprove === true
        ? false
        : Boolean(prev.readOnly);
  const autoApprove = readOnly
    ? false
    : defaults.autoApprove !== undefined
      ? Boolean(defaults.autoApprove)
      : Boolean(prev.autoApprove);
  return normalizeDefaults({
    nodeId: defaults.nodeId !== undefined ? defaults.nodeId : prev.nodeId,
    workspace: defaults.workspace !== undefined ? defaults.workspace : prev.workspace,
    mcps: defaults.mcps !== undefined ? defaults.mcps : prev.mcps,
    engine: defaults.engine !== undefined ? defaults.engine : prev.engine,
    model: defaults.model !== undefined ? defaults.model : prev.model,
    thinkingLevel: defaults.thinkingLevel !== undefined ? defaults.thinkingLevel : prev.thinkingLevel,
    mirrorTelegram: defaults.mirrorTelegram !== undefined ? Boolean(defaults.mirrorTelegram) : prev.mirrorTelegram,
    readIntroWords: defaults.readIntroWords !== undefined ? Boolean(defaults.readIntroWords) : prev.readIntroWords,
    readOnly,
    autoApprove,
  });
}

export function createProjectsStore({ filePath = null } = {}) {
  /** @type {Map<string, object>} id -> project */
  const projects = new Map();
  /** @type {Map<string, object>} owner -> normalized defaults for ungrouped chats */
  const ungroupedDefaults = new Map();
  /** @type {Map<string, string[]>} owner -> ordered group ids (project ids and "__ungrouped__") */
  const projectOrders = new Map();
  /** @type {Map<string, string[]>} owner -> collapsed group ids (project ids and "__ungrouped__") */
  const collapsedProjects = new Map();

  function normalizeOrder(rawOrder, owner) {
    if (!Array.isArray(rawOrder)) return [];
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) return [];
    const validProjectIds = new Set();
    for (const p of projects.values()) {
      if (p.owner === ownerStr) validProjectIds.add(p.id);
    }
    const seen = new Set();
    const out = [];
    for (const item of rawOrder) {
      const id = typeof item === "string" ? item.trim() : "";
      if (!id || seen.has(id)) continue;
      if (id !== "__ungrouped__" && !validProjectIds.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

  function normalizeCollapsed(rawList, owner) {
    if (!Array.isArray(rawList)) return [];
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) return [];
    const validProjectIds = new Set();
    for (const p of projects.values()) {
      if (p.owner === ownerStr) validProjectIds.add(p.id);
    }
    const seen = new Set();
    const out = [];
    for (const item of rawList) {
      const id = typeof item === "string" ? item.trim() : "";
      if (!id || seen.has(id)) continue;
      if (id !== "__ungrouped__" && !validProjectIds.has(id)) continue;
      seen.add(id);
      out.push(id);
    }
    return out;
  }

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
            introWords: String(p.introWords || ""),
            subchatIntroWords: String(p.subchatIntroWords || ""),
            introChatMode: normalizeIntroChatMode(p.introChatMode, "on"),
            introSubchatMode: normalizeIntroSubchatMode(p.introSubchatMode, "copy"),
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
      if (parsed && parsed.projectOrders && typeof parsed.projectOrders === "object") {
        for (const [ow, rawOrder] of Object.entries(parsed.projectOrders)) {
          const ownerStr = String(ow);
          if (!isValidOwner(ownerStr)) continue;
          const normalized = normalizeOrder(rawOrder, ownerStr);
          if (normalized.length) projectOrders.set(ownerStr, normalized);
        }
      }
      if (
        parsed &&
        parsed.collapsedProjects &&
        typeof parsed.collapsedProjects === "object" &&
        !Array.isArray(parsed.collapsedProjects)
      ) {
        for (const [ow, rawCollapsed] of Object.entries(parsed.collapsedProjects)) {
          const ownerStr = String(ow);
          if (!isValidOwner(ownerStr) || !Array.isArray(rawCollapsed)) continue;
          collapsedProjects.set(ownerStr, normalizeCollapsed(rawCollapsed, ownerStr));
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
        projectOrders: Object.fromEntries(projectOrders.entries()),
        collapsedProjects: Object.fromEntries(collapsedProjects.entries()),
      };
      fs.writeFileSync(tmp, JSON.stringify(payload, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, filePath);
    } catch {}
  }

  function getProjectOrder(owner) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) return [];
    return normalizeOrder(projectOrders.get(ownerStr) || [], ownerStr);
  }

  function setProjectOrder(owner, order = []) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) throw Object.assign(new Error("Invalid owner"), { status: 400 });
    if (!Array.isArray(order)) throw Object.assign(new Error("Invalid order"), { status: 400 });
    const normalized = normalizeOrder(order, ownerStr);
    if (normalized.length) projectOrders.set(ownerStr, normalized);
    else projectOrders.delete(ownerStr);
    persist();
    return [...normalized];
  }

  function getCollapsedProjects(owner) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr) || !collapsedProjects.has(ownerStr)) return null;
    return normalizeCollapsed(collapsedProjects.get(ownerStr), ownerStr);
  }

  function setCollapsedProjects(owner, collapsed = []) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) throw Object.assign(new Error("Invalid owner"), { status: 400 });
    if (!Array.isArray(collapsed)) throw Object.assign(new Error("Invalid collapsed"), { status: 400 });
    const normalized = normalizeCollapsed(collapsed, ownerStr);
    collapsedProjects.set(ownerStr, normalized);
    persist();
    return [...normalized];
  }

  function getUngroupedDefaults(owner) {
    const ownerStr = String(owner || "");
    const defs = ungroupedDefaults.get(ownerStr) || normalizeDefaults({});
    const readOnly = Boolean(defs.readOnly);
    return {
      nodeId: defs.nodeId || "",
      workspace: normalizeWorkspaceSpec(defs.workspace),
      mcps: normalizeSessionMcps(defs.mcps),
      engine: defs.engine || "",
      model: defs.model || "",
      thinkingLevel: defs.thinkingLevel || "",
      mirrorTelegram: defs.mirrorTelegram !== undefined ? Boolean(defs.mirrorTelegram) : true,
      readIntroWords: defs.readIntroWords !== undefined ? Boolean(defs.readIntroWords) : true,
      readOnly,
      autoApprove: readOnly ? false : Boolean(defs.autoApprove),
    };
  }

  function setUngroupedDefaults(owner, defaults = {}) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) throw Object.assign(new Error("Invalid owner"), { status: 400 });
    const prev = ungroupedDefaults.get(ownerStr) || normalizeDefaults({});
    const next = mergeDefaults(prev, defaults);
    ungroupedDefaults.set(ownerStr, next);
    persist();
    return getUngroupedDefaults(ownerStr);
  }

  function format(p) {
    const readOnly = Boolean(p.defaults?.readOnly);
    return {
      id: p.id,
      owner: p.owner,
      name: p.name,
      introWords: p.introWords,
      subchatIntroWords: typeof p.subchatIntroWords === "string" ? p.subchatIntroWords : "",
      introChatMode: normalizeIntroChatMode(p.introChatMode, "on"),
      introSubchatMode: normalizeIntroSubchatMode(p.introSubchatMode, "copy"),
      defaults: {
        nodeId: p.defaults?.nodeId || "",
        workspace: normalizeWorkspaceSpec(p.defaults?.workspace),
        mcps: normalizeSessionMcps(p.defaults?.mcps),
        engine: p.defaults?.engine || "",
        model: p.defaults?.model || "",
        thinkingLevel: p.defaults?.thinkingLevel || "",
        mirrorTelegram: p.defaults?.mirrorTelegram !== undefined ? Boolean(p.defaults.mirrorTelegram) : true,
        readIntroWords: p.defaults?.readIntroWords !== undefined ? Boolean(p.defaults.readIntroWords) : true,
        readOnly,
        autoApprove: readOnly ? false : Boolean(p.defaults?.autoApprove),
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

  function create(
    owner,
    {
      name = "",
      defaults = {},
      introWords = "",
      subchatIntroWords = "",
      introChatMode = "on",
      introSubchatMode = "copy",
    } = {}
  ) {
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
      introWords: typeof introWords === "string" ? introWords.trim() : "",
      subchatIntroWords: typeof subchatIntroWords === "string" ? subchatIntroWords.trim() : "",
      introChatMode: normalizeIntroChatMode(introChatMode, "on"),
      introSubchatMode: normalizeIntroSubchatMode(introSubchatMode, "copy"),
      defaults: normalizeDefaults(defaults),
      createdAt: now,
      updatedAt: now,
    };
    projects.set(id, rec);
    persist();
    return format(rec);
  }

  function patch(id, owner, { name, defaults, introWords, subchatIntroWords, introChatMode, introSubchatMode } = {}) {
    const rec = projects.get(String(id || ""));
    if (!rec || rec.owner !== String(owner || "")) {
      throw Object.assign(new Error("проект не найден"), { status: 404 });
    }
    if (typeof name === "string") {
      const cleanName = name.trim().slice(0, 60);
      if (!cleanName) throw Object.assign(new Error("название проекта не может быть пустым"), { status: 400 });
      rec.name = cleanName;
    }
    if (typeof introWords === "string") rec.introWords = introWords.trim();
    if (typeof subchatIntroWords === "string") rec.subchatIntroWords = subchatIntroWords.trim();
    if (introChatMode !== undefined) rec.introChatMode = normalizeIntroChatMode(introChatMode, rec.introChatMode || "on");
    if (introSubchatMode !== undefined) rec.introSubchatMode = normalizeIntroSubchatMode(introSubchatMode, rec.introSubchatMode || "copy");
    if (defaults && typeof defaults === "object") {
      rec.defaults = mergeDefaults(rec.defaults, defaults);
    }
    rec.updatedAt = Date.now();
    persist();
    return format(rec);
  }

  function remove(id, owner) {
    const rec = projects.get(String(id || ""));
    if (!rec || rec.owner !== String(owner || "")) return null;
    projects.delete(rec.id);
    const existingOrder = projectOrders.get(rec.owner);
    if (existingOrder) {
      const filtered = existingOrder.filter((item) => item !== rec.id);
      if (filtered.length) projectOrders.set(rec.owner, filtered);
      else projectOrders.delete(rec.owner);
    }
    if (collapsedProjects.has(rec.owner)) {
      const existingCollapsed = collapsedProjects.get(rec.owner) || [];
      collapsedProjects.set(
        rec.owner,
        existingCollapsed.filter((item) => item !== rec.id)
      );
    }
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
    getProjectOrder,
    setProjectOrder,
    getCollapsedProjects,
    setCollapsedProjects,
  };
}
