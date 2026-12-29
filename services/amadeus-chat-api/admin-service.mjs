import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";

import { isValidOwner } from "./user-scope.mjs";
import { normalizeUserLimits } from "./user-limits.mjs";

const EMPTY_USAGE = Object.freeze({
  sessionsCount: 0,
  messagesCount: 0,
  inputTokens: 0,
  outputTokens: 0,
  totalTokens: 0,
  lastActiveAt: 0,
});

function atomicWriteJson(filePath, data, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode });
  fs.renameSync(tmp, filePath);
}

function targetAgentForRights(admin, exec) {
  if (admin && exec) return "admin";
  if (admin && !exec) return "admin_safe";
  if (!admin && exec) return "exec";
  return "main";
}

export function isAdminOwner(owner, legacyConfig) {
  if (!isValidOwner(owner)) return false;
  const bindings = Array.isArray(legacyConfig?.bindings) ? legacyConfig.bindings : [];
  for (const b of bindings) {
    if (
      b?.match?.channel === "telegram" &&
      b?.match?.peer?.kind === "direct" &&
      String(b?.match?.peer?.id) === String(owner) &&
      (b.agentId === "admin" || b.agentId === "admin_safe")
    ) {
      return true;
    }
  }
  return false;
}

export function getOwnerRights(owner, legacyConfig) {
  const bindings = Array.isArray(legacyConfig?.bindings) ? legacyConfig.bindings : [];
  let agentId = "main";
  let comment = "";
  for (const b of bindings) {
    if (
      b?.match?.channel === "telegram" &&
      b?.match?.peer?.kind === "direct" &&
      String(b?.match?.peer?.id) === String(owner) &&
      typeof b.agentId === "string"
    ) {
      agentId = b.agentId;
      comment = typeof b.comment === "string" ? b.comment : "";
      break;
    }
  }
  return {
    agentId,
    admin: agentId === "admin" || agentId === "admin_safe",
    exec: agentId === "admin" || agentId === "exec",
    comment,
  };
}

/** Extract allowlist and admin/exec rights from a one-time legacy config or test fixture. */
export function extractLegacyAcl(rawConfig) {
  if (!rawConfig || typeof rawConfig !== "object") {
    return { allowed: [], rights: {} };
  }
  if (Array.isArray(rawConfig.allowed)) {
    const allowed = [...new Set(rawConfig.allowed.map(String).filter(isValidOwner))];
    const rights = rawConfig.rights && typeof rawConfig.rights === "object" ? rawConfig.rights : {};
    return { allowed, rights };
  }
  const ch = rawConfig?.channels?.telegram;
  const rawAllow = Array.isArray(ch?.allowFrom)
    ? ch.allowFrom
    : Array.isArray(ch?.accounts?.default?.allowFrom)
      ? ch.accounts.default.allowFrom
      : [];
  const allowed = [...new Set(rawAllow.map((x) => String(x)).filter(isValidOwner))];
  const rights = {};
  const bindings = Array.isArray(rawConfig?.bindings) ? rawConfig.bindings : [];
  for (const b of bindings) {
    const pid = b?.match?.peer?.id;
    if (
      b?.match?.channel === "telegram" &&
      b?.match?.peer?.kind === "direct" &&
      isValidOwner(String(pid)) &&
      typeof b.agentId === "string"
    ) {
      const id = String(pid);
      if (!rights[id]) {
        rights[id] = {
          admin: b.agentId === "admin" || b.agentId === "admin_safe",
          exec: b.agentId === "admin" || b.agentId === "exec",
          comment: typeof b.comment === "string" ? b.comment : "",
        };
      }
    }
  }
  return { allowed, rights };
}

/** Parse any user-supplied Telegram identifier: @user, user, t.me/user, https://t.me/user, or numeric ID */
export function parseTelegramInput(raw) {
  let s = String(raw || "").trim();
  if (!s) {
    return { kind: "invalid", error: "Введи логин Telegram (@username) или числовой ID" };
  }
  // Strip common Telegram URL prefixes: https://t.me/foo, t.me/foo, telegram.me/foo
  s = s.replace(/^(?:https?:\/\/)?(?:www\.)?(?:t\.me|telegram\.me|telegram\.dog)\//i, "");
  s = s.split(/[?#]/)[0].replace(/\/+$/, "").trim();
  s = s.replace(/^@+/, "").trim();
  if (!s) {
    return { kind: "invalid", error: "Введи логин Telegram (@username) или числовой ID" };
  }
  if (/^[1-9]\d{4,18}$/.test(s)) {
    return { kind: "id", id: s, username: "", handle: "", display: s };
  }
  if (/^[a-zA-Z0-9_]{3,32}$/.test(s)) {
    return { kind: "username", id: "", username: `@${s}`, handle: s.toLowerCase(), display: `@${s}` };
  }
  return { kind: "invalid", error: "Некорректный логин Telegram — укажи @username или числовой ID" };
}

const DEFAULT_QUOTA_MB = 2048;

export function normalizeCoreUserDefaults(raw) {
  const exec = Boolean(raw?.exec);
  const rawQuota = Number(raw?.quotaMb);
  const quotaMb =
    Number.isFinite(rawQuota) && rawQuota >= 10 && rawQuota <= 102400
      ? Math.round(rawQuota)
      : DEFAULT_QUOTA_MB;
  const limits = normalizeUserLimits(raw?.limits);
  return { exec, quotaMb, limits };
}

export function createAdminService({
  baseOwner = null,
  canManageBase = () => true,
  ownsNode = () => false,
  getNodeCounts = null,
  contactUsername = () => "",
  onUserGranted = null,
  initialAcl = null,
  openclawConfig = null,
  allowedUsersOutPath = null,
  metaPath = null,
  tokensPath = null,
  resolveUsername = async (id) => id,
  lookupUsernameOwner = null,
  getAllUsage = null,
  getOwnerUsageSince = null,
  getStorageUsage = null,
  getLimitsSnapshot = null,
}) {
  const DEFAULT_QUOTA_BYTES = DEFAULT_QUOTA_MB * 1024 * 1024; // 2 GiB
  const loginChallenges = new Map(); // owner -> { codeHash, expiresAt, attempts }
  let memoryMeta = null;
  let memoryDefaults = null;

  function loadMeta() {
    if (metaPath) {
      if (!fs.existsSync(metaPath)) return memoryMeta ? { ...memoryMeta } : {};
      try {
        return JSON.parse(fs.readFileSync(metaPath, "utf8")) || {};
      } catch {
        return {};
      }
    }
    return memoryMeta || {};
  }

  function saveMeta(meta) {
    if (metaPath) {
      atomicWriteJson(metaPath, meta, 0o600);
    } else {
      memoryMeta = meta;
    }
  }

  // Bootstrap native Amadeus ACL in admin-users.json once (from initialAcl or legacy fixture)
  function ensureAclInitialized() {
    const meta = loadMeta();
    if (Number(meta._aclVersion) >= 1) {
      if (!metaPath) memoryMeta = meta;
      return;
    }
    const seed = extractLegacyAcl(initialAcl || openclawConfig);
    const allowSet = new Set(seed.allowed);
    const allSeedIds = new Set([...seed.allowed, ...Object.keys(seed.rights || {})]);
    const next = { ...meta, _aclVersion: 1 };
    for (const id of allSeedIds) {
      if (!isValidOwner(id)) continue;
      const prev = next[id] && typeof next[id] === "object" ? next[id] : {};
      const r = seed.rights?.[id] || {};
      const allowed = allowSet.has(id);
      const admin = prev.admin !== undefined ? Boolean(prev.admin) : Boolean(r.admin);
      const exec = prev.exec !== undefined ? Boolean(prev.exec) : Boolean(r.exec);
      const note = prev.note || (typeof r.comment === "string" ? r.comment : "");
      next[id] = {
        ...prev,
        allowed,
        admin: allowed ? admin : Boolean(r.admin),
        exec: allowed ? exec : Boolean(r.exec),
        ...(note ? { note } : {}),
      };
    }
    if (metaPath) {
      if (allSeedIds.size > 0 || fs.existsSync(metaPath)) {
        saveMeta(next);
      } else {
        memoryMeta = next;
      }
    } else {
      memoryMeta = next;
    }
  }

  ensureAclInitialized();

  function getAllowList() {
    const meta = loadMeta();
    const out = [];
    for (const [id, entry] of Object.entries(meta)) {
      if (isValidOwner(id) && entry && typeof entry === "object" && entry.allowed === true) {
        out.push(id);
      }
    }
    return out;
  }

  function isAdmin(owner) {
    const id = String(owner || "");
    if (!isValidOwner(id)) return false;
    const meta = loadMeta();
    return Boolean(meta[id]?.admin);
  }

  function getRights(owner) {
    const id = String(owner || "");
    const meta = loadMeta();
    const entry = isValidOwner(id) && meta[id] && typeof meta[id] === "object" ? meta[id] : null;
    const admin = Boolean(entry?.admin);
    const exec = Boolean(entry?.exec);
    return {
      agentId: targetAgentForRights(admin, exec),
      admin,
      exec,
      comment: typeof entry?.note === "string" ? entry.note : "",
    };
  }

  function getUserDefaults() {
    const meta = loadMeta();
    return normalizeCoreUserDefaults(meta._defaults || memoryDefaults);
  }

  function updateUserDefaults(patch) {
    const cur = getUserDefaults();
    const nextExec = patch?.exec !== undefined ? Boolean(patch.exec) : cur.exec;
    let nextQuotaMb = cur.quotaMb;
    if (patch?.quotaMb !== undefined) {
      const mb = Number(patch.quotaMb);
      if (!Number.isFinite(mb) || mb < 10 || mb > 102400) {
        throw Object.assign(new Error("квота должна быть от 10 до 102400 МБ"), { status: 400 });
      }
      nextQuotaMb = Math.round(mb);
    }
    let nextLimits = cur.limits;
    if (patch?.limits && typeof patch.limits === "object") {
      for (const field of ["codexMax", "agyMax", "claudeMax"]) {
        if (patch.limits[field] !== undefined) {
          const v = Number(patch.limits[field]);
          if (!Number.isFinite(v) || v < 0 || v > 1_000_000) {
            throw Object.assign(new Error("максимум должен быть числом от 0 до 1000000"), { status: 400 });
          }
        }
      }
      const merged = { ...cur.limits, ...patch.limits };
      if (patch.limits.restrictModels !== undefined) {
        merged.restrictModels = Boolean(patch.limits.restrictModels);
        merged.allowExpensive = !merged.restrictModels;
      } else if (patch.limits.allowExpensive !== undefined) {
        merged.allowExpensive = Boolean(patch.limits.allowExpensive);
        merged.restrictModels = !merged.allowExpensive;
      }
      nextLimits = normalizeUserLimits(merged);
    }
    const next = normalizeCoreUserDefaults({ exec: nextExec, quotaMb: nextQuotaMb, limits: nextLimits });
    memoryDefaults = next;
    const meta = loadMeta();
    meta._aclVersion = 1;
    meta._defaults = next;
    saveMeta(meta);
    return next;
  }

  function applyBaseEngineDefault(account, engine) {
    if (account === baseOwner || !getAllowList().includes(account) || !["agy", "codex", "claude"].includes(engine)) return;
    const meta = loadMeta();
    meta._aclVersion = 1;
    meta[account] = { ...meta[account], [engine]: true, updatedAt: Date.now() };
    saveMeta(meta);
  }

  function nodeContacts() {
    const meta = loadMeta();
    return getAllowList().map((id) => {
      const username = String(contactUsername(id) || meta[id]?.username || "").replace(/^@+/, "");
      return { id, username: username ? "@" + username : "" };
    });
  }

  function setBaseEngine(actor, account, engine, enabled) {
    if (
      !canManageBase(actor) ||
      account === baseOwner ||
      !getAllowList().includes(account) ||
      !["agy", "codex", "claude"].includes(engine) ||
      typeof enabled !== "boolean"
    ) {
      throw Object.assign(new Error("нет доступа к настройкам ноды"), { status: 403 });
    }
    const meta = loadMeta();
    meta._aclVersion = 1;
    meta[account] = { ...meta[account], [engine]: enabled, updatedAt: Date.now() };
    saveMeta(meta);
  }

  function hasAgyAccess(owner) {
    if (baseOwner && owner === baseOwner) return true;
    const meta = loadMeta();
    return Boolean(meta[String(owner)]?.agy);
  }

  function hasClaudeAccess(owner) {
    if (baseOwner && owner === baseOwner) return true;
    const meta = loadMeta();
    return Boolean(meta[String(owner)]?.claude);
  }

  function hasCodexAccess(owner) {
    if (baseOwner && owner === baseOwner) return true;
    const meta = loadMeta();
    return meta[String(owner)]?.codex !== false;
  }

  function getUserLimits(owner) {
    const meta = loadMeta();
    return normalizeUserLimits(meta[String(owner)]?.limits);
  }

  function getStorageQuotaBytes(owner) {
    const meta = loadMeta();
    const q = Number(meta[String(owner)]?.quotaBytes);
    if (Number.isFinite(q) && q >= 10 * 1024 * 1024 && q <= 100 * 1024 * 1024 * 1024) {
      return Math.round(q);
    }
    return DEFAULT_QUOTA_BYTES;
  }

  function loadTokensFile() {
    if (!tokensPath || !fs.existsSync(tokensPath)) return {};
    try {
      return JSON.parse(fs.readFileSync(tokensPath, "utf8")) || {};
    } catch {
      return {};
    }
  }

  function saveTokensFile(map) {
    if (!tokensPath) return;
    atomicWriteJson(tokensPath, map, 0o600);
  }

  function hashAdminToken(salt, token) {
    return crypto.createHash("sha256").update(`${salt}:${token}`).digest("hex");
  }

  function issueAdminToken(owner) {
    const id = String(owner || "").trim();
    if (!isValidOwner(id) || !isAdmin(id)) {
      throw Object.assign(new Error("Токен можно выдать только администратору"), { status: 400 });
    }
    const token = "ka_" + crypto.randomBytes(20).toString("hex");
    const salt = crypto.randomBytes(16).toString("hex");
    const hash = hashAdminToken(salt, token);
    const map = loadTokensFile();
    map[id] = { salt, hash, updatedAt: Date.now() };
    saveTokensFile(map);
    return { owner: id, token };
  }

  function verifyAdminToken(rawToken) {
    const token = String(rawToken || "").trim();
    if (!token || token.length < 12) {
      throw Object.assign(new Error("Неверный токен администратора"), { status: 401 });
    }
    const map = loadTokensFile();
    for (const [id, entry] of Object.entries(map)) {
      if (!entry?.salt || !entry?.hash) continue;
      const got = hashAdminToken(entry.salt, token);
      const a = Buffer.from(got, "hex");
      const b = Buffer.from(String(entry.hash), "hex");
      if (a.length === b.length && crypto.timingSafeEqual(a, b)) {
        if (!isAdmin(id)) {
          throw Object.assign(new Error("Права администратора отозваны"), { status: 403 });
        }
        return id;
      }
    }
    throw Object.assign(new Error("Неверный токен администратора"), { status: 401 });
  }

  function syncAllowedUsersOut() {
    if (allowedUsersOutPath) {
      atomicWriteJson(allowedUsersOutPath, { updatedAt: Date.now(), users: getAllowList() }, 0o644);
    }
  }

  function collectUsageMap() {
    if (typeof getAllUsage !== "function") return new Map();
    try {
      const res = getAllUsage();
      return res instanceof Map ? res : new Map();
    } catch {
      return new Map();
    }
  }

  async function listUsers() {
    const allow = getAllowList();
    const meta = loadMeta();
    const usageMap = collectUsageMap();
    const nodeCounts = typeof getNodeCounts === "function" ? getNodeCounts() : null;
    const allIds = new Set([...allow, ...usageMap.keys()]);

    const users = [];
    for (const id of allIds) {
      const allowed = allow.includes(id);
      const rights = getRights(id);
      const usage = usageMap.get(id) || { ...EMPTY_USAGE };
      let username = meta[id]?.username || "";
      if (!username) {
        try {
          const resolved = await resolveUsername(id);
          if (resolved && resolved !== id) username = resolved;
        } catch {}
      }
      const quotaBytes = getStorageQuotaBytes(id);
      let storage = { usedBytes: 0, quotaBytes };
      if (typeof getStorageUsage === "function") {
        try {
          storage = await getStorageUsage(id);
        } catch {}
      }
      const limits = normalizeUserLimits(meta[id]?.limits);
      let limitsUsage = null;
      if (typeof getLimitsSnapshot === "function") {
        try {
          limitsUsage = getLimitsSnapshot(id);
        } catch {}
      }
      const enrolledNodes =
        nodeCounts instanceof Map ? nodeCounts.get(id) || 0 : Number(nodeCounts?.[id] || 0);
      const nodesCount = enrolledNodes + (baseOwner && id === baseOwner ? 1 : 0);
      users.push({
        id,
        username: username || "",
        note: meta[id]?.note || rights.comment || "",
        allowed,
        admin: rights.admin,
        nodeOwner: ownsNode(id),
        nodesCount,
        exec: rights.exec,
        codex: id === baseOwner || meta[id]?.codex !== false,
        agy: id === baseOwner || Boolean(meta[id]?.agy),
        claude: id === baseOwner || Boolean(meta[id]?.claude),
        limits,
        limitsUsage,
        usage,
        storage,
      });
    }

    users.sort(
      (a, b) =>
        Number(b.allowed) - Number(a.allowed) ||
        Number(b.admin) - Number(a.admin) ||
        Number(b.exec) - Number(a.exec) ||
        (b.usage.lastActiveAt || 0) - (a.usage.lastActiveAt || 0)
    );

    const summary = {
      totalAllowed: users.filter((u) => u.allowed).length,
      totalAdmins: users.filter((u) => u.allowed && u.admin).length,
      totalExec: users.filter((u) => u.allowed && u.exec).length,
      totalCodex: users.filter((u) => u.allowed && u.codex).length,
      totalAgy: users.filter((u) => u.allowed && u.agy).length,
      totalClaude: users.filter((u) => u.allowed && u.claude).length,
      totalLimited: users.filter((u) => u.allowed && (u.limits?.enabled || u.limits?.restrictModels)).length,
      totalTokens: users.reduce((s, u) => s + (u.usage.totalTokens || 0), 0),
      totalMessages: users.reduce((s, u) => s + (u.usage.messagesCount || 0), 0),
      totalSessions: users.reduce((s, u) => s + (u.usage.sessionsCount || 0), 0),
    };
    return { users, summary };
  }

  async function addOrUpdateUser(actorOwner, payload) {
    let id = String(payload?.id || "").trim();
    const rawUsername = String(payload?.username || "").trim();
    if (!isValidOwner(id) && (id.startsWith("@") || rawUsername)) {
      const handle = id.startsWith("@") ? id : rawUsername;
      const found = lookupUsernameOwner?.(handle);
      if (found) id = found;
    }
    if (!isValidOwner(id)) {
      throw Object.assign(
        new Error("Укажи числовой Telegram ID (или @username пользователя, уже писавшего боту)"),
        { status: 400 }
      );
    }

    const allow = getAllowList();
    if (
      (payload?.codex !== undefined || payload?.agy !== undefined || payload?.claude !== undefined) &&
      (!canManageBase(String(actorOwner)) || id === baseOwner)
    ) {
      throw Object.assign(new Error("нет доступа к настройкам nd1"), { status: 403 });
    }
    const curRights = getRights(id);
    const wasAllowed = allow.includes(id);
    const nextAllowed = payload?.allowed !== undefined ? Boolean(payload.allowed) : true;
    const newlyAllowed = !wasAllowed && nextAllowed;
    const defaults = newlyAllowed ? getUserDefaults() : null;
    const nextAdmin = payload?.admin !== undefined ? Boolean(payload.admin) : curRights.admin;
    const nextExec =
      payload?.exec !== undefined
        ? Boolean(payload.exec)
        : newlyAllowed
          ? Boolean(curRights.exec || defaults.exec)
          : curRights.exec;

    // Prevent removing admin rights from the last admin (or self-lockout)
    if (String(actorOwner) === id && (!nextAdmin || !nextAllowed)) {
      throw Object.assign(new Error("Нельзя снять права администратора с самого себя"), { status: 400 });
    }
    if (curRights.admin && (!nextAdmin || !nextAllowed)) {
      const otherAdmins = allow.filter((u) => u !== id && isAdmin(u));
      if (!otherAdmins.length) {
        throw Object.assign(new Error("В системе должен оставаться хотя бы один администратор"), { status: 400 });
      }
    }

    const meta = loadMeta();
    meta._aclVersion = 1;
    const note = typeof payload?.note === "string" ? payload.note.trim().slice(0, 80) : meta[id]?.note || "";
    const username = rawUsername
      ? "@" + rawUsername.replace(/^@+/, "")
      : meta[id]?.username || "";
    let nextQuotaBytes = meta[id]?.quotaBytes;
    if (payload?.quotaBytes !== undefined) {
      const qb = Number(payload.quotaBytes);
      if (Number.isFinite(qb) && qb >= 10 * 1024 * 1024 && qb <= 100 * 1024 * 1024 * 1024) {
        nextQuotaBytes = Math.round(qb);
      }
    } else if (payload?.quotaMb !== undefined) {
      const mb = Number(payload.quotaMb);
      if (Number.isFinite(mb) && mb >= 10 && mb <= 102400) {
        nextQuotaBytes = Math.round(mb * 1024 * 1024);
      }
    } else if (newlyAllowed && !nextQuotaBytes) {
      nextQuotaBytes = defaults.quotaMb * 1024 * 1024;
    }
    const curCodex = meta[id]?.codex !== undefined ? Boolean(meta[id].codex) : true;
    const nextCodex =
      payload?.codex !== undefined
        ? Boolean(payload.codex)
        : newlyAllowed
          ? !baseOwner
          : curCodex;
    const nextAgy =
      payload?.agy !== undefined
        ? Boolean(payload.agy)
        : Boolean((wasAllowed || !baseOwner) && meta[id]?.agy);
    const nextClaude =
      payload?.claude !== undefined
        ? Boolean(payload.claude)
        : Boolean((wasAllowed || !baseOwner) && meta[id]?.claude);
    let nextLimits = meta[id]?.limits ? normalizeUserLimits(meta[id].limits) : null;
    if (payload?.limits && typeof payload.limits === "object") {
      const merged = {
        ...(nextLimits || {}),
        ...payload.limits,
      };
      if (payload.limits.restrictModels !== undefined) {
        merged.restrictModels = Boolean(payload.limits.restrictModels);
        merged.allowExpensive = !merged.restrictModels;
      } else if (payload.limits.allowExpensive !== undefined) {
        merged.allowExpensive = Boolean(payload.limits.allowExpensive);
        merged.restrictModels = !merged.allowExpensive;
      }
      nextLimits = normalizeUserLimits(merged);
    } else if (newlyAllowed && !nextLimits) {
      nextLimits = normalizeUserLimits(defaults.limits);
    }
    meta[id] = {
      ...(meta[id] || {}),
      allowed: nextAllowed,
      admin: nextAllowed ? nextAdmin : false,
      exec: nextAllowed ? nextExec : false,
      note,
      codex: nextAllowed ? nextCodex : curCodex,
      agy: nextAllowed ? nextAgy : false,
      claude: nextAllowed ? nextClaude : false,
      ...(username ? { username } : {}),
      ...(nextQuotaBytes ? { quotaBytes: nextQuotaBytes } : {}),
      ...(nextLimits ? { limits: nextLimits } : {}),
      updatedAt: Date.now(),
    };
    saveMeta(meta);
    syncAllowedUsersOut();
    if (newlyAllowed && typeof onUserGranted === "function") {
      onUserGranted(id, {
        explicitCodex: payload?.codex !== undefined,
        explicitAgy: payload?.agy !== undefined,
        explicitClaude: payload?.claude !== undefined,
      });
    }
    return listUsers();
  }

  async function removeUser(actorOwner, rawId) {
    const id = String(rawId || "").trim();
    if (!isValidOwner(id)) {
      throw Object.assign(new Error("Некорректный Telegram ID"), { status: 400 });
    }
    if (String(actorOwner) === id) {
      throw Object.assign(new Error("Нельзя удалить самого себя"), { status: 400 });
    }
    const allow = getAllowList();
    if (isAdmin(id)) {
      const otherAdmins = allow.filter((u) => u !== id && isAdmin(u));
      if (!otherAdmins.length) {
        throw Object.assign(new Error("Нельзя удалить последнего администратора"), { status: 400 });
      }
    }
    const meta = loadMeta();
    meta._aclVersion = 1;
    if (meta[id] && typeof meta[id] === "object") {
      meta[id] = {
        ...meta[id],
        allowed: false,
        admin: false,
        exec: false,
        updatedAt: Date.now(),
      };
      saveMeta(meta);
    }
    syncAllowedUsersOut();
    return listUsers();
  }

  function getAdminOwners() {
    const meta = loadMeta();
    const admins = new Set();
    for (const [id, entry] of Object.entries(meta)) {
      if (isValidOwner(id) && entry && typeof entry === "object" && entry.admin === true) {
        admins.add(id);
      }
    }
    return [...admins];
  }

  /** Resolve any TG login (@user, user, t.me/user, numeric ID) across allowlist + Telegram getChat + Amadeus tg_users */
  async function resolveTargetIdentity(rawTarget) {
    const parsed = parseTelegramInput(rawTarget);
    if (parsed.kind === "invalid") {
      return { parsed, id: "", username: "", allowed: false, admin: false, display: String(rawTarget || "").trim() };
    }
    const allow = getAllowList();
    const meta = loadMeta();
    let id = "";
    let username = parsed.username || "";

    if (parsed.kind === "id") {
      id = parsed.id;
      if (meta[id]?.username) {
        username = meta[id].username;
      } else {
        try {
          const resolved = await resolveUsername(id);
          if (resolved && resolved !== id && resolved.startsWith("@")) username = resolved;
        } catch {}
      }
    } else {
      const want = parsed.handle;
      // 1. Check saved admin-users.json metadata first
      for (const [uid, entry] of Object.entries(meta)) {
        const saved = String(entry?.username || "").trim().replace(/^@+/, "").toLowerCase();
        if (saved && saved === want && isValidOwner(uid)) {
          id = uid;
          username = entry.username.startsWith("@") ? entry.username : `@${entry.username}`;
          break;
        }
      }
      // 2. Resolve live Telegram usernames for all allowed users (cached by resolveUsername)
      if (!id) {
        const results = await Promise.all(
          allow.map(async (uid) => {
            try {
              const resolved = await resolveUsername(uid);
              return { uid, resolved: String(resolved || "") };
            } catch {
              return { uid, resolved: "" };
            }
          })
        );
        for (const { uid, resolved } of results) {
          const clean = resolved.trim().replace(/^@+/, "").toLowerCase();
          if (clean && clean === want) {
            id = uid;
            username = resolved.startsWith("@") ? resolved : `@${resolved}`;
            // Persist discovered username into meta for faster lookups
            if (metaPath && meta[uid]?.username !== username) {
              const latest = loadMeta();
              latest._aclVersion = 1;
              latest[uid] = { ...(latest[uid] || {}), username, updatedAt: Date.now() };
              try {
                saveMeta(latest);
              } catch {}
            }
            break;
          }
        }
      }
      // 3. Fallback to Amadeus tg_users table (finds non-allowed users who messaged /start!)
      if (!id) {
        const found = lookupUsernameOwner?.(want);
        if (found) id = found;
      }
    }

    const allowed = Boolean(id && allow.includes(id));
    const admin = Boolean(id && allowed && isAdmin(id));
    const display = username || id || parsed.display;
    return { parsed, id, username, allowed, admin, display };
  }

  function createLoginChallengeForOwner(ownerId, { cooldownMs = 30_000 } = {}) {
    const id = String(ownerId || "").trim();
    if (!isValidOwner(id) || !(isAdmin(id) || ownsNode(id))) {
      throw Object.assign(new Error("нет доступа к панели"), { status: 403 });
    }
    const now = Date.now();
    const prev = loginChallenges.get(id);
    if (
      prev &&
      prev.expiresAt > now &&
      prev.attempts < 5 &&
      prev.issuedAt &&
      now - prev.issuedAt < cooldownMs
    ) {
      return { owner: id, code: null, reused: true };
    }
    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = crypto.createHash("sha256").update(`${id}:${code}`).digest("hex");
    loginChallenges.set(id, { codeHash, issuedAt: now, expiresAt: now + 5 * 60 * 1000, attempts: 0 });
    return { owner: id, code, reused: false };
  }

  function getSavedUsername(ownerId) {
    const id = String(ownerId || "").trim();
    if (!isValidOwner(id)) return "";
    const meta = loadMeta();
    return typeof meta[id]?.username === "string" ? meta[id].username : "";
  }

  function setSavedUsername(ownerId, handle) {
    const id = String(ownerId || "").trim();
    if (!isValidOwner(id)) return;
    const clean = String(handle || "").trim().replace(/^@+/, "");
    const meta = loadMeta();
    if (!meta[id] || typeof meta[id] !== "object") return;
    meta._aclVersion = 1;
    meta[id] = {
      ...meta[id],
      username: clean ? `@${clean}` : "",
      updatedAt: Date.now(),
    };
    saveMeta(meta);
  }

  function registerInvitedUser(ownerId, { handle = "", preset = {} } = {}) {
    const id = String(ownerId || "").trim();
    if (!isValidOwner(id)) {
      throw Object.assign(new Error("Некорректный идентификатор пользователя"), { status: 400 });
    }
    const defaults = getUserDefaults();
    const meta = loadMeta();
    const prev = meta[id] && typeof meta[id] === "object" ? meta[id] : {};
    const wasAllowed = Boolean(prev.allowed);
    const nextAdmin = preset?.admin !== undefined ? Boolean(preset.admin) : Boolean(prev.admin);
    const nextExec =
      preset?.exec !== undefined
        ? Boolean(preset.exec)
        : nextAdmin || Boolean(prev.exec || defaults.exec);
    const quotaMb =
      Number.isFinite(Number(preset?.quotaMb)) && Number(preset.quotaMb) >= 10 && Number(preset.quotaMb) <= 102400
        ? Math.round(Number(preset.quotaMb))
        : defaults.quotaMb;
    const quotaBytes = prev.quotaBytes || quotaMb * 1024 * 1024;
    const limits = normalizeUserLimits(preset?.limits || prev.limits || defaults.limits);
    const cleanHandle = String(handle || "").trim().replace(/^@+/, "");
    const username = cleanHandle ? `@${cleanHandle}` : prev.username || "";
    const note = typeof preset?.note === "string" && preset.note.trim()
      ? preset.note.trim().slice(0, 80)
      : prev.note || "";
    const nextCodex = preset?.codex !== undefined ? Boolean(preset.codex) : (prev.codex !== undefined ? Boolean(prev.codex) : !baseOwner);
    const nextAgy = preset?.agy !== undefined ? Boolean(preset.agy) : Boolean(prev.agy || !baseOwner);
    const nextClaude = preset?.claude !== undefined ? Boolean(preset.claude) : Boolean(prev.claude || !baseOwner);

    meta._aclVersion = 1;
    meta[id] = {
      ...prev,
      allowed: true,
      admin: nextAdmin,
      exec: nextExec,
      codex: nextCodex,
      agy: nextAgy,
      claude: nextClaude,
      note,
      ...(username ? { username } : {}),
      quotaBytes,
      limits,
      updatedAt: Date.now(),
    };
    saveMeta(meta);
    syncAllowedUsersOut();
    if (!wasAllowed && typeof onUserGranted === "function") {
      onUserGranted(id, {
        explicitCodex: preset?.codex !== undefined,
        explicitAgy: preset?.agy !== undefined,
        explicitClaude: preset?.claude !== undefined,
      });
    }
    return { id, admin: nextAdmin, exec: nextExec };
  }

  function verifyLoginChallengeForOwner(ownerId, rawCode) {
    const id = String(ownerId || "").trim();
    const entry = loginChallenges.get(id);
    if (!entry || Date.now() > entry.expiresAt) {
      loginChallenges.delete(id);
      throw Object.assign(new Error("Код устарел"), { status: 410 });
    }
    entry.attempts += 1;
    if (entry.attempts > 5) {
      loginChallenges.delete(id);
      throw Object.assign(new Error("Код устарел"), { status: 429 });
    }
    const cleanCode = String(rawCode || "").replace(/\s+/g, "");
    const gotHash = crypto.createHash("sha256").update(`${id}:${cleanCode}`).digest("hex");
    if (!crypto.timingSafeEqual(Buffer.from(gotHash), Buffer.from(entry.codeHash))) {
      throw Object.assign(new Error("Код устарел"), { status: 410 });
    }
    loginChallenges.delete(id);
    if (!isAdmin(id) && !ownsNode(id)) {
      throw Object.assign(new Error("доступ к панели отозван"), { status: 403 });
    }
    return id;
  }

  function createLoginChallenge(rawTarget) {
    const parsed = parseTelegramInput(rawTarget);
    let id = parsed.kind === "id" ? parsed.id : "";
    if (!id && parsed.kind === "username") {
      const found = lookupUsernameOwner?.(parsed.handle);
      if (found) id = found;
    }
    return createLoginChallengeForOwner(id);
  }

  function verifyLoginChallenge(rawTarget, rawCode) {
    const parsed = parseTelegramInput(rawTarget);
    let id = parsed.kind === "id" ? parsed.id : "";
    if (!id && parsed.kind === "username") {
      const found = lookupUsernameOwner?.(parsed.handle);
      if (found) id = found;
    }
    return verifyLoginChallengeForOwner(id, rawCode);
  }

  if (allowedUsersOutPath) {
    try {
      syncAllowedUsersOut();
    } catch {}
  }

  function getOwnerUsage(owner, { sinceMs = 0 } = {}) {
    const ownerStr = String(owner || "");
    if (sinceMs > 0 && typeof getOwnerUsageSince === "function") {
      try {
        return getOwnerUsageSince(ownerStr, sinceMs) || { ...EMPTY_USAGE };
      } catch {
        return { ...EMPTY_USAGE };
      }
    }
    const map = collectUsageMap();
    return map.get(ownerStr) || { ...EMPTY_USAGE };
  }

  return {
    isAdmin,
    nodeContacts,
    setBaseEngine,
    applyBaseEngineDefault,
    baseOwner,
    canManageBase,
    getUserDefaults,
    updateUserDefaults,
    hasCodexAccess,
    hasAgyAccess,
    hasClaudeAccess,
    getAdminOwners,
    getAllowList,
    getRights,
    getStorageQuotaBytes,
    getUserLimits,
    getOwnerUsage,
    resolveTargetIdentity,
    listUsers,
    addOrUpdateUser,
    removeUser,
    createLoginChallenge,
    verifyLoginChallenge,
    createLoginChallengeForOwner,
    verifyLoginChallengeForOwner,
    getSavedUsername,
    setSavedUsername,
    registerInvitedUser,
    issueAdminToken,
    verifyAdminToken,
  };
}
