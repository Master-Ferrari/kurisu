import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

const DEDUPE_WINDOW_MS = 10 * 60 * 1000;
const RETAIN_MS = 14 * 24 * 60 * 60 * 1000;
const PENDING_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const DEFAULT_MAX_PENDING = 64;

export function createAccessRequestStore({
  filePath = null,
  maxPending = DEFAULT_MAX_PENDING,
  clock = Date.now,
} = {}) {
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
    const pendingCutoff = now - PENDING_TTL_MS;
    requests = requests.filter((r) => {
      const ts = r.createdAt || 0;
      if (r.status === "pending") return ts >= pendingCutoff;
      return ts >= cutoff;
    });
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

  function normHandle(username) {
    return String(username || "").trim().replace(/^@+/, "").toLowerCase();
  }

  function matchesIdentity(req, { telegramId = "", username = "", rawTarget = "" }) {
    const tid = String(telegramId || "").trim();
    if (tid && req.telegramId && String(req.telegramId) === tid) return true;
    const u = normHandle(username);
    if (u && req.username && normHandle(req.username) === u) return true;
    const raw = String(rawTarget || "").trim().toLowerCase();
    if (raw && req.rawTarget && String(req.rawTarget).trim().toLowerCase() === raw) return true;
    return false;
  }

  function findPending({ scope = "app", telegramId = "", username = "", rawTarget = "" } = {}) {
    const now = clock();
    prune(now);
    const sc = scope === "admin" ? "admin" : "app";
    const key = normKey(sc, { telegramId, username, rawTarget });
    return (
      requests.find(
        (r) =>
          r.status === "pending" &&
          r.scope === sc &&
          (r.dedupeKey === key || matchesIdentity(r, { telegramId, username, rawTarget }))
      ) || null
    );
  }

  function createOrReuse({ scope = "app", rawTarget = "", username = "", telegramId = "", display = "" }) {
    const now = clock();
    prune(now);
    const sc = scope === "admin" ? "admin" : "app";
    const key = normKey(sc, { telegramId, username, rawTarget });
    const existing = requests.find(
      (r) =>
        r.status === "pending" &&
        r.scope === sc &&
        (r.dedupeKey === key || matchesIdentity(r, { telegramId, username, rawTarget }))
    );
    if (existing) {
      let changed = false;
      if (telegramId && !existing.telegramId) {
        existing.telegramId = String(telegramId);
        existing.dedupeKey = normKey(sc, { telegramId: existing.telegramId, username: existing.username, rawTarget: existing.rawTarget });
        changed = true;
      }
      if (username && !existing.username) {
        existing.username = "@" + String(username).replace(/^@+/, "");
        changed = true;
      }
      if (display && existing.display !== String(display)) {
        existing.display = String(display);
        changed = true;
      }
      const withinWindow = now - (existing.createdAt || 0) < DEDUPE_WINDOW_MS;
      if (!withinWindow) {
        existing.createdAt = now;
        changed = true;
      }
      if (changed) persist();
      return { request: existing, reused: withinWindow };
    }

    const pendingCount = requests.reduce((n, r) => n + (r.status === "pending" ? 1 : 0), 0);
    if (pendingCount >= maxPending) {
      throw Object.assign(new Error("Слишком много ожидающих заявок — попробуй позже"), { status: 429 });
    }

    const req = {
      id: "req_" + crypto.randomBytes(5).toString("hex"),
      scope: sc,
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

  function list({ status = null } = {}) {
    prune(clock());
    return requests
      .filter((r) => !status || r.status === status)
      .slice()
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0))
      .map((r) => ({
        id: r.id,
        scope: r.scope,
        rawTarget: r.rawTarget,
        username: r.username,
        telegramId: r.telegramId,
        display: r.display,
        status: r.status,
        createdAt: r.createdAt,
        resolvedAt: r.resolvedAt,
        resolvedBy: r.resolvedBy,
      }));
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

  function resolveMatchingPending({ scope = "app", telegramId = "", username = "", status = "approved", resolvedBy = "" } = {}) {
    const now = clock();
    prune(now);
    const sc = scope === "admin" ? "admin" : "app";
    const matched = [];
    for (const req of requests) {
      if (req.status !== "pending" || req.scope !== sc) continue;
      if (!matchesIdentity(req, { telegramId, username })) continue;
      req.status = status;
      req.resolvedAt = now;
      req.resolvedBy = String(resolvedBy || "");
      if (telegramId && !req.telegramId) req.telegramId = String(telegramId);
      matched.push(req);
    }
    if (matched.length) persist();
    return matched;
  }

  return {
    createOrReuse,
    findPending,
    get,
    list,
    setAdminMessages,
    markResolved,
    resolveMatchingPending,
  };
}
