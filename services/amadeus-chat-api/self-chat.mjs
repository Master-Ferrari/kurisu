import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { isValidOwner } from "./user-scope.mjs";

export function selfChatKeyForOwner(owner) {
  return `self:${String(owner || "")}`;
}

export function isSelfChatKey(key) {
  return typeof key === "string" && /^self:[1-9]\d{0,18}$/.test(key);
}

export function isSelfChatKeyForOwner(key, owner) {
  return isSelfChatKey(key) && key === selfChatKeyForOwner(owner);
}

export function createSelfChatStore({ filePath = null, maxMessagesPerOwner = 1000 } = {}) {
  /** @type {Map<string, Array<{ id: string, role: string, text: string, filePaths: Array<object>, timestamp: number }>>} */
  const byOwner = new Map();

  if (filePath && fs.existsSync(filePath)) {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (raw && typeof raw.owners === "object") {
        for (const [owner, list] of Object.entries(raw.owners)) {
          if (isValidOwner(owner) && Array.isArray(list)) {
            byOwner.set(owner, list.filter((m) => m && typeof m === "object"));
          }
        }
      }
    } catch {}
  }

  function persist() {
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const owners = {};
      for (const [k, v] of byOwner) owners[k] = v;
      const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify({ owners }, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, filePath);
    } catch {}
  }

  function formatMessage(m, resolveFile) {
    const files = [];
    if (Array.isArray(m.filePaths) && typeof resolveFile === "function") {
      for (const fp of m.filePaths) {
        if (!fp?.absPath) continue;
        const f = resolveFile(fp.absPath, { filename: fp.name, mime: fp.mime });
        if (f) files.push(f);
      }
    }
    return {
      role: "user",
      text: String(m.text || ""),
      entryId: m.id,
      ...(files.length ? { files } : {}),
      ...(m.origin && m.origin.sessionKey ? { origin: m.origin } : {}),
      timestamp: Number(m.timestamp || 0),
      ...(m.editedAt ? { editedAt: Number(m.editedAt) } : {}),
    };
  }

  function getHistory(owner, { resolveFile = null } = {}) {
    const list = byOwner.get(String(owner || "")) || [];
    return list.map((m) => formatMessage(m, resolveFile));
  }

  function appendMessage(owner, { text = "", filePaths = [], origin = null, resolveFile = null } = {}) {
    const ownerStr = String(owner || "");
    if (!isValidOwner(ownerStr)) throw Object.assign(new Error("Invalid owner"), { status: 400 });
    const cleanText = String(text || "").trim();
    const cleanFiles = Array.isArray(filePaths)
      ? filePaths
          .filter((f) => f && typeof f.absPath === "string" && f.absPath)
          .map((f) => ({ absPath: f.absPath, name: f.name || "", mime: f.mime || "" }))
      : [];
    if (!cleanText && !cleanFiles.length) {
      throw Object.assign(new Error("Message cannot be empty"), { status: 400 });
    }
    const cleanOrigin =
      origin && typeof origin === "object" && typeof origin.sessionKey === "string" && origin.sessionKey.trim()
        ? {
            sessionKey: origin.sessionKey.trim().slice(0, 200),
            sessionTitle: String(origin.sessionTitle || "").trim().slice(0, 120),
            entryId: String(origin.entryId || "").trim().slice(0, 120),
            role: origin.role === "assistant" ? "assistant" : "user",
            timestamp: Number(origin.timestamp || 0),
          }
        : null;
    const rec = {
      id: "sc_" + crypto.randomBytes(6).toString("hex"),
      role: "user",
      text: cleanText,
      filePaths: cleanFiles,
      ...(cleanOrigin ? { origin: cleanOrigin } : {}),
      timestamp: Date.now(),
    };
    let list = byOwner.get(ownerStr);
    if (!list) {
      list = [];
      byOwner.set(ownerStr, list);
    }
    list.push(rec);
    if (list.length > maxMessagesPerOwner) {
      list.splice(0, list.length - maxMessagesPerOwner);
    }
    persist();
    return formatMessage(rec, resolveFile);
  }

  function editMessage(owner, entryId, text, { resolveFile = null } = {}) {
    const ownerStr = String(owner || "");
    const list = byOwner.get(ownerStr);
    if (!list || !entryId) return null;
    const rec = list.find((m) => m.id === String(entryId));
    if (!rec) return null;
    const cleanText = String(text ?? "").trim();
    const hasFiles = Array.isArray(rec.filePaths) && rec.filePaths.length > 0;
    if (!cleanText && !hasFiles) {
      throw Object.assign(new Error("Message cannot be empty"), { status: 400 });
    }
    rec.text = cleanText;
    rec.editedAt = Date.now();
    persist();
    return formatMessage(rec, resolveFile);
  }

  function deleteMessage(owner, entryId) {
    const ownerStr = String(owner || "");
    const list = byOwner.get(ownerStr);
    if (!list || !entryId) return false;
    const idx = list.findIndex((m) => m.id === String(entryId));
    if (idx < 0) return false;
    list.splice(idx, 1);
    persist();
    return true;
  }

  return {
    getHistory,
    appendMessage,
    editMessage,
    deleteMessage,
  };
}
