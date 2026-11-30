import fs from "node:fs";
import path from "node:path";

/**
 * Lightweight atomic JSON store for Amadeus per-session ownership (forks) and workspace bindings.
 */
export class StateStore {
  constructor(filePath) {
    this.filePath = filePath;
    this.data = { sessions: {} };
    this.#load();
  }

  #load() {
    if (!this.filePath) return;
    try {
      const raw = fs.readFileSync(this.filePath, "utf8");
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object" && parsed.sessions && typeof parsed.sessions === "object") {
        this.data = parsed;
      }
    } catch {
      // fresh store
    }
  }

  #save() {
    if (!this.filePath) return;
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.filePath}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.data, null, 2) + "\n", { mode: 0o600 });
    fs.renameSync(tmp, this.filePath);
  }

  getSession(sessionKey) {
    return this.data.sessions[sessionKey] || null;
  }

  upsertSession(sessionKey, patch) {
    const prev = this.data.sessions[sessionKey] || {};
    const next = { ...prev, ...patch, updatedAt: Date.now() };
    this.data.sessions[sessionKey] = next;
    this.#save();
    return next;
  }

  deleteSession(sessionKey) {
    if (this.data.sessions[sessionKey]) {
      delete this.data.sessions[sessionKey];
      this.#save();
      return true;
    }
    return false;
  }

  listOwnedKeys(owner) {
    const out = [];
    for (const [k, v] of Object.entries(this.data.sessions)) {
      if (v && v.owner === owner) out.push(k);
    }
    return out;
  }
}
