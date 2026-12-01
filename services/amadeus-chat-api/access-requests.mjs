import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DEDUPE_WINDOW_MS = 10 * 60 * 1000;
const RETAIN_MS = 14 * 24 * 60 * 60 * 1000;

export function createAccessRequestStore({ filePath = null, clock = Date.now } = {}) {
  /** @type {Array<object>} */
  let requests = [];

  if (filePath) {
    try {
      const raw = JSON.parse(fs.readFileSync(filePath, "utf8"));
      if (Array.isArray(raw?.requests)) {
        requests = raw.requests.filter((r) => r && typeof r.id === "string");
      }
    } catch {}
  }

  function prune(now) {
    const cutoff = now - RETAIN_MS;
    requests = requests.filter((r) => (r.createdAt || 0) >= cutoff || r.status === "pending");
  }

  function persist() {
    if (!filePath) return;
    try {
      fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
      const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify({ requests }, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, filePath);
    } catch {}
  }

  function normKey(scope, { telegramId = "", username = "", rawTarget = "" }) {
    const base = telegramId || username.replace(/^@+/, "").toLowerCase() || String(rawTarget || "").trim().toLowerCase();
    return `${scope}:${base}`;
  }

  function createOrReuse({ scope = "app", rawTarget = "", username = "", telegramId = "", display = "" }) {
    const now = clock();
    prune(now);
    const key = normKey(scope, { telegramId, username, rawTarget });
    const existing = requests.find(
      (r) => r.status === "pending" && r.dedupeKey === key && now - (r.createdAt || 0) < DEDUPE_WINDOW_MS
    );
    if (existing) {
      if (telegramId && !existing.telegramId) {
        existing.telegramId = String(telegramId);
        persist();
      }
      return { request: existing, reused: true };
    }

    const req = {
      id: "req_" + crypto.randomBytes(5).toString("hex"),
      scope: scope === "admin" ? "admin" : "app",
      dedupeKey: key,
      rawTarget: String(rawTarget || ""),
      username: username ? "@" + String(username).replace(/^@+/, "") : "",
      telegramId: telegramId ? String(telegramId) : "",
      display: String(display || rawTarget || ""),
      status: "pending",
      createdAt: now,
      resolvedAt: null,
      resolvedBy: null,
      adminMessages: [],
    };
    requests.push(req);
    persist();
    return { request: req, reused: false };
  }

  function get(id) {
    return requests.find((r) => r.id === String(id || "")) || null;
  }

  function setAdminMessages(id, msgs) {
    const req = get(id);
    if (!req) return;
    req.adminMessages = Array.isArray(msgs) ? msgs : [];
    persist();
  }

  function markResolved(id, { status, resolvedBy, telegramId = "" }) {
    const req = get(id);
    if (!req) return null;
    req.status = status;
    req.resolvedAt = clock();
    req.resolvedBy = String(resolvedBy || "");
    if (telegramId) req.telegramId = String(telegramId);
    persist();
    return req;
  }

  return {
    createOrReuse,
    get,
    setAdminMessages,
    markResolved,
  };
}
