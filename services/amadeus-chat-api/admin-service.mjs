import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { isValidOwner } from "./user-scope.mjs";
import { normalizeUserLimits } from "./user-limits.mjs";

const DEFAULT_OPENCLAW_DIR =
  process.env.OPENCLAW_STATE_DIR || "/home/nv1c56f5f39540/.openclaw";
const AGENT_IDS = ["admin", "admin_safe", "exec", "main"];
const EXEC_DENY_TOOLS = ["exec", "bash", "process"];
const AMADEUS_ALLOW_TOOLS = [
  "amadeus-bridge",
  "amadeus_status",
  "amadeus_list",
  "amadeus_read",
  "amadeus_write",
  "amadeus_search",
  "amadeus_exec",
];

function atomicWriteJson(filePath, data, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode });
  fs.renameSync(tmp, filePath);
}

export function isAdminOwner(owner, openclawConfig) {
  if (!isValidOwner(owner)) return false;
  const bindings = Array.isArray(openclawConfig?.bindings) ? openclawConfig.bindings : [];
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

export function getOwnerRights(owner, openclawConfig) {
  const bindings = Array.isArray(openclawConfig?.bindings) ? openclawConfig.bindings : [];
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

function targetAgentForRights(admin, exec) {
  if (admin && exec) return "admin";
  if (admin && !exec) return "admin_safe";
  if (!admin && exec) return "exec";
  return "main";
}

function extractOwnerFromSessionKey(sk) {
  if (typeof sk !== "string") return null;
  const m = sk.match(/^agent:(?:main|admin|exec|admin_safe):(?:telegram|amadeus):direct:([1-9]\d{0,18})(?::|$)/);
  return m ? m[1] : null;
}

/**
 * Scan OpenClaw per-agent SQLite databases to compute per-user usage metrics
 * (sessions count, messages count, input/output/total tokens, lastActiveAt, top sessions).
 */
export function collectUserUsageStats(openclawDir = DEFAULT_OPENCLAW_DIR) {
  /** @type {Map<string, { sessionsCount: number, messagesCount: number, inputTokens: number, outputTokens: number, totalTokens: number, lastActiveAt: number, sessions: Array<object> }>} */
  const statsByOwner = new Map();

  const getBucket = (owner) => {
    let b = statsByOwner.get(owner);
    if (!b) {
      b = {
        sessionsCount: 0,
        messagesCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        lastActiveAt: 0,
      };
      statsByOwner.set(owner, b);
    }
    return b;
  };

  for (const ag of AGENT_IDS) {
    const dbPath = path.join(openclawDir, "agents", ag, "agent", "openclaw-agent.sqlite");
    if (!fs.existsSync(dbPath)) continue;
    let db;
    try {
      db = new DatabaseSync(dbPath, { open: true, readOnly: true });
      const rows = db
        .prepare("SELECT session_key, current_session_id, updated_at, entry_json FROM session_nodes")
        .all();

      const msgCountStmt = db.prepare(
        "SELECT COUNT(*) AS cnt FROM transcript_events WHERE session_id = ? AND event_json LIKE '%\"type\":\"message\"%'"
      );

      for (const row of rows) {
        const owner = extractOwnerFromSessionKey(row.session_key);
        if (!owner) continue;
        const b = getBucket(owner);
        let ej = {};
        try {
          ej = row.entry_json ? JSON.parse(row.entry_json) : {};
        } catch {}

        const upd = Math.max(
          Number(row.updated_at || 0),
          Number(ej.lastActivityAt || 0),
          Number(ej.lastInteractionAt || 0),
          Number(ej.updatedAt || 0)
        );
        const inp = Number(ej.inputTokens || 0);
        const out = Number(ej.outputTokens || 0);
        const tot = Math.max(Number(ej.totalTokens || 0), inp + out);

        let msgs = 0;
        if (row.current_session_id) {
          try {
            const c = msgCountStmt.get(row.current_session_id);
            msgs = Number(c?.cnt || 0);
          } catch {}
        }

        b.sessionsCount += 1;
        b.messagesCount += msgs;
        b.inputTokens += inp;
        b.outputTokens += out;
        b.totalTokens += tot;
        if (upd > b.lastActiveAt) b.lastActiveAt = upd;
      }
    } catch {
      // Ignore locked or uninitialized agent DBs gracefully
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }

  return statsByOwner;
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

/** Resolve @username -> Telegram numeric ID from OpenClaw's telegram message cache & ingress events */
export function lookupTelegramIdByUsername(openclawDir, rawHandle) {
  const clean = String(rawHandle || "").trim().replace(/^@+/, "").toLowerCase();
  if (!clean) return null;
  const sqlitePath = path.join(openclawDir, "state", "openclaw.sqlite");
  if (!fs.existsSync(sqlitePath)) return null;
  let db;
  try {
    db = new DatabaseSync(sqlitePath, { open: true, readOnly: true });
    const rows = db
      .prepare(
        `SELECT value_json FROM plugin_state_entries
         WHERE plugin_id = 'telegram'
           AND namespace = 'telegram.message-cache'
           AND lower(value_json) LIKE ?
         ORDER BY created_at DESC LIMIT 20`
      )
      .all(`%"username":"${clean}"%`);
    for (const r of rows) {
      try {
        const parsed = JSON.parse(r.value_json);
        const msg = parsed?.sourceMessage || parsed;
        for (const actor of [msg?.from, msg?.chat]) {
          if (actor && String(actor.username || "").toLowerCase() === clean && isValidOwner(String(actor.id))) {
            return String(actor.id);
          }
        }
      } catch {}
    }
    // Also check channel_ingress_events (captures /start even from not-yet-allowed users)
    try {
      const ingRows = db
        .prepare(
          `SELECT payload_json FROM channel_ingress_events
           WHERE channel_id = 'telegram'
             AND lower(payload_json) LIKE ?
           ORDER BY received_at DESC LIMIT 20`
        )
        .all(`%"username":"${clean}"%`);
      for (const r of ingRows) {
        try {
          const parsed = JSON.parse(r.payload_json);
          const candidates = [
            parsed?.message?.from,
            parsed?.message?.chat,
            parsed?.from,
            parsed?.chat,
            parsed?.sender,
            parsed?.update?.message?.from,
            parsed?.update?.message?.chat,
          ];
          for (const actor of candidates) {
            if (actor && String(actor.username || "").toLowerCase() === clean && isValidOwner(String(actor.id))) {
              return String(actor.id);
            }
          }
        } catch {}
      }
    } catch {}
  } catch {
  } finally {
    try {
      db?.close();
    } catch {}
  }
  return null;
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
  contactUsername = () => "",
  onUserGranted = null,
  openclawConfig,
  openclawConfigPath = null,
  openclawDir = DEFAULT_OPENCLAW_DIR,
  allowedUsersOutPath = null,
  metaPath = null,
  tokensPath = null,
  resolveUsername = async (id) => id,
  lookupUsernameOwner = null,
  getStorageUsage = null,
  getLimitsSnapshot = null,
  gateway = null,
}) {
  const DEFAULT_QUOTA_BYTES = DEFAULT_QUOTA_MB * 1024 * 1024; // 2 GiB
  const loginChallenges = new Map(); // owner -> { codeHash, expiresAt, attempts }
  let memoryDefaults = null;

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
      for (const field of ["codexMax", "agyMax"]) {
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
    meta._defaults = next;
    saveMeta(meta);
    return next;
  }

  function applyBaseEngineDefault(account, engine) {
    if (account === baseOwner || !getAllowList().includes(account) || !["agy", "codex"].includes(engine)) return;
    const meta = loadMeta();
    meta[account] = { ...meta[account], [engine]: true, updatedAt: Date.now() };
    saveMeta(meta);
  }

  function nodeContacts() {
    const meta = loadMeta();
    return getAllowList().map(id => {
      const username = String(contactUsername(id) || meta[id]?.username || "").replace(/^@+/, "");
      return { id, username: username ? "@" + username : "" };
    });
  }

  function setBaseEngine(actor, account, engine, enabled) {
    if (!canManageBase(actor) || account === baseOwner || !getAllowList().includes(account) ||
        !["agy", "codex"].includes(engine) || typeof enabled !== "boolean") {
      throw Object.assign(new Error("нет доступа к настройкам ноды"), { status: 403 });
    }
    const meta = loadMeta();
    meta[account] = { ...meta[account], [engine]: enabled, updatedAt: Date.now() };
    saveMeta(meta);
  }

  function hasAgyAccess(owner) {
    if (baseOwner && owner === baseOwner) return true;
    const meta = loadMeta();
    return Boolean(meta[String(owner)]?.agy);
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
    if (!isValidOwner(id) || !isAdminOwner(id, openclawConfig)) {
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
        if (!isAdminOwner(id, openclawConfig)) {
          throw Object.assign(new Error("Права администратора отозваны"), { status: 403 });
        }
        return id;
      }
    }
    throw Object.assign(new Error("Неверный токен администратора"), { status: 401 });
  }

  function loadMeta() {
    if (!metaPath || !fs.existsSync(metaPath)) return {};
    try {
      return JSON.parse(fs.readFileSync(metaPath, "utf8")) || {};
    } catch {
      return {};
    }
  }

  function saveMeta(meta) {
    if (!metaPath) return;
    atomicWriteJson(metaPath, meta, 0o600);
  }

  function getAllowList() {
    const ch = openclawConfig?.channels?.telegram;
    const raw = Array.isArray(ch?.allowFrom)
      ? ch.allowFrom
      : Array.isArray(ch?.accounts?.default?.allowFrom)
        ? ch.accounts.default.allowFrom
        : [];
    return [...new Set(raw.map((x) => String(x)).filter(isValidOwner))];
  }

  function ensureAgentEntries() {
    if (!openclawConfig.tools) openclawConfig.tools = {};
    const curAlso = Array.isArray(openclawConfig.tools.alsoAllow) ? openclawConfig.tools.alsoAllow : [];
    openclawConfig.tools.alsoAllow = [...new Set([...curAlso, ...AMADEUS_ALLOW_TOOLS])];

    if (!openclawConfig.agents) openclawConfig.agents = {};
    if (!openclawConfig.agents.entries) openclawConfig.agents.entries = {};
    const entries = openclawConfig.agents.entries;
    const baseModel = openclawConfig?.agents?.defaults?.model?.primary || "openai/gpt-6.3-astra";
    const baseWs = openclawConfig?.agents?.defaults?.workspace || path.join(openclawDir, "workspace");
    const adminWs = entries.admin?.workspace || path.join(openclawDir, "workspace-admin");

    if (!entries.main) {
      entries.main = { name: "Users", workspace: baseWs, model: baseModel, thinkingDefault: "medium" };
    }
    entries.main.tools = { ...(entries.main.tools || {}), deny: [...EXEC_DENY_TOOLS] };

    if (!entries.exec) {
      entries.exec = {
        name: "Users (Server Exec)",
        workspace: baseWs,
        model: baseModel,
        thinkingDefault: "medium",
      };
    }

    if (!entries.admin) {
      entries.admin = { name: "Admin", workspace: adminWs, model: baseModel, thinkingDefault: "medium" };
    }

    if (!entries.admin_safe) {
      entries.admin_safe = {
        name: "Admin (No Server Exec)",
        workspace: adminWs,
        model: baseModel,
        thinkingDefault: "medium",
        tools: { deny: [...EXEC_DENY_TOOLS] },
      };
    } else {
      entries.admin_safe.tools = { ...(entries.admin_safe.tools || {}), deny: [...EXEC_DENY_TOOLS] };
    }
  }

  function persistConfigAndAllowlist() {
    const allow = getAllowList();
    if (openclawConfigPath) {
      atomicWriteJson(openclawConfigPath, openclawConfig, 0o600);
    }
    if (allowedUsersOutPath) {
      atomicWriteJson(allowedUsersOutPath, { updatedAt: Date.now(), users: allow }, 0o644);
    }
  }

  function setBindingForUser(owner, { admin, exec, comment }) {
    ensureAgentEntries();
    if (!Array.isArray(openclawConfig.bindings)) openclawConfig.bindings = [];
    const targetAgent = targetAgentForRights(Boolean(admin), Boolean(exec));
    // Remove any existing direct Telegram binding for this owner
    const others = openclawConfig.bindings.filter(
      (b) =>
        !(
          b?.match?.channel === "telegram" &&
          b?.match?.peer?.kind === "direct" &&
          String(b?.match?.peer?.id) === String(owner)
        )
    );
    if (targetAgent !== "main") {
      // Insert before the catch-all default telegram binding
      const catchAllIdx = others.findIndex(
        (b) => b?.match?.channel === "telegram" && !b?.match?.peer
      );
      const rule = {
        type: "route",
        agentId: targetAgent,
        comment: comment || `${admin ? "Admin" : "Exec"}: ${owner}`,
        match: {
          channel: "telegram",
          accountId: "default",
          peer: { kind: "direct", id: String(owner) },
        },
      };
      if (catchAllIdx >= 0) {
        others.splice(catchAllIdx, 0, rule);
      } else {
        others.push(rule);
      }
    }
    openclawConfig.bindings = others;
  }

  function setAllowList(ids) {
    const clean = [...new Set(ids.map((x) => String(x)).filter(isValidOwner))];
    if (!openclawConfig.channels) openclawConfig.channels = {};
    if (!openclawConfig.channels.telegram) openclawConfig.channels.telegram = {};
    openclawConfig.channels.telegram.allowFrom = clean;
    if (Array.isArray(openclawConfig.channels.telegram?.accounts?.default?.allowFrom)) {
      openclawConfig.channels.telegram.accounts.default.allowFrom = clean;
    }
    if (!openclawConfig.commands) openclawConfig.commands = {};
    if (!openclawConfig.commands.allowFrom) openclawConfig.commands.allowFrom = {};
    openclawConfig.commands.allowFrom.telegram = clean;
  }

  async function listUsers() {
    const allow = getAllowList();
    const meta = loadMeta();
    const usageMap = collectUserUsageStats(openclawDir);
    const allIds = new Set([...allow, ...usageMap.keys()]);

    const users = [];
    for (const id of allIds) {
      const allowed = allow.includes(id);
      const rights = getOwnerRights(id, openclawConfig);
      const usage = usageMap.get(id) || {
        sessionsCount: 0,
        messagesCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        lastActiveAt: 0,
      };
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
      users.push({
        id,
        username: username || "",
        note: meta[id]?.note || rights.comment || "",
        allowed,
        admin: rights.admin,
        nodeOwner: ownsNode(id),
        exec: rights.exec,
        codex: id === baseOwner || meta[id]?.codex !== false,
        agy: id === baseOwner || Boolean(meta[id]?.agy),
        limits,
        limitsUsage,
        agentId: rights.agentId,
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
      const found = lookupUsernameOwner?.(handle) || lookupTelegramIdByUsername(openclawDir, handle);
      if (found) id = found;
    }
    if (!isValidOwner(id)) {
      throw Object.assign(
        new Error("Укажи числовой Telegram ID (или @username пользователя, уже писавшего боту)"),
        { status: 400 }
      );
    }

    const allow = getAllowList();
    if ((payload?.codex !== undefined || payload?.agy !== undefined) &&
        (!canManageBase(String(actorOwner)) || id === baseOwner)) {
      throw Object.assign(new Error("нет доступа к настройкам nd1"), { status: 403 });
    }
    const curRights = getOwnerRights(id, openclawConfig);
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
      const otherAdmins = allow.filter((u) => u !== id && isAdminOwner(u, openclawConfig));
      if (!otherAdmins.length) {
        throw Object.assign(new Error("В системе должен оставаться хотя бы один администратор"), { status: 400 });
      }
    }

    const nextAllow = nextAllowed ? [...allow, id] : allow.filter((u) => u !== id);
    setAllowList(nextAllow);

    const meta = loadMeta();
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
    const nextAgy = payload?.agy !== undefined ? Boolean(payload.agy) : Boolean((wasAllowed || !baseOwner) && meta[id]?.agy);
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
      note,
      codex: nextAllowed ? nextCodex : curCodex,
      agy: nextAllowed ? nextAgy : false,
      ...(username ? { username } : {}),
      ...(nextQuotaBytes ? { quotaBytes: nextQuotaBytes } : {}),
      ...(nextLimits ? { limits: nextLimits } : {}),
      updatedAt: Date.now(),
    };
    saveMeta(meta);

    if (nextAllowed) {
      setBindingForUser(id, {
        admin: nextAdmin,
        exec: nextExec,
        comment: note || username || `${nextAdmin ? "Admin" : "Exec"}: ${id}`,
      });
    } else {
      setBindingForUser(id, { admin: false, exec: false });
    }

    persistConfigAndAllowlist();
    if (newlyAllowed && typeof onUserGranted === "function") {
      onUserGranted(id, {
        explicitCodex: payload?.codex !== undefined,
        explicitAgy: payload?.agy !== undefined,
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
    if (isAdminOwner(id, openclawConfig)) {
      const otherAdmins = allow.filter((u) => u !== id && isAdminOwner(u, openclawConfig));
      if (!otherAdmins.length) {
        throw Object.assign(new Error("Нельзя удалить последнего администратора"), { status: 400 });
      }
    }
    setAllowList(allow.filter((u) => u !== id));
    setBindingForUser(id, { admin: false, exec: false });
    persistConfigAndAllowlist();
    return listUsers();
  }

  function getAdminOwners() {
    const allow = getAllowList();
    const admins = new Set();
    for (const id of allow) {
      if (isAdminOwner(id, openclawConfig)) admins.add(id);
    }
    const bindings = Array.isArray(openclawConfig?.bindings) ? openclawConfig.bindings : [];
    for (const b of bindings) {
      const pid = b?.match?.peer?.id;
      if (
        b?.match?.channel === "telegram" &&
        b?.match?.peer?.kind === "direct" &&
        isValidOwner(String(pid)) &&
        (b.agentId === "admin" || b.agentId === "admin_safe")
      ) {
        admins.add(String(pid));
      }
    }
    return [...admins];
  }

  /** Resolve any TG login (@user, user, t.me/user, numeric ID) across allowlist + Telegram getChat + SQLite cache */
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
              // Engine grants may have changed during the network lookup.
              const latest = loadMeta();
              latest[uid] = { ...(latest[uid] || {}), username, updatedAt: Date.now() };
              try {
                saveMeta(latest);
              } catch {}
            }
            break;
          }
        }
      }
      // 3. Fallback to Amadeus tg_users / OpenClaw SQLite message cache (finds non-allowed users who messaged /start!)
      if (!id) {
        const found = lookupUsernameOwner?.(want) || lookupTelegramIdByUsername(openclawDir, want);
        if (found) id = found;
      }
    }

    const allowed = Boolean(id && allow.includes(id));
    const admin = Boolean(id && allowed && isAdminOwner(id, openclawConfig));
    const display = username || id || parsed.display;
    return { parsed, id, username, allowed, admin, display };
  }

  function createLoginChallengeForOwner(ownerId) {
    const id = String(ownerId || "").trim();
    if (!isValidOwner(id) || !(isAdminOwner(id, openclawConfig) || ownsNode(id))) {
      throw Object.assign(new Error("нет доступа к панели"), { status: 403 });
    }
    const code = String(crypto.randomInt(100000, 1000000));
    const codeHash = crypto.createHash("sha256").update(`${id}:${code}`).digest("hex");
    loginChallenges.set(id, { codeHash, expiresAt: Date.now() + 5 * 60 * 1000, attempts: 0 });
    return { owner: id, code };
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
    if (!isAdminOwner(id, openclawConfig) && !ownsNode(id)) {
      throw Object.assign(new Error("доступ к панели отозван"), { status: 403 });
    }
    return id;
  }

  function createLoginChallenge(rawTarget) {
    const parsed = parseTelegramInput(rawTarget);
    let id = parsed.kind === "id" ? parsed.id : "";
    if (!id && parsed.kind === "username") {
      const found = lookupTelegramIdByUsername(openclawDir, parsed.handle);
      if (found) id = found;
    }
    return createLoginChallengeForOwner(id);
  }

  function verifyLoginChallenge(rawTarget, rawCode) {
    const parsed = parseTelegramInput(rawTarget);
    let id = parsed.kind === "id" ? parsed.id : "";
    if (!id && parsed.kind === "username") {
      const found = lookupTelegramIdByUsername(openclawDir, parsed.handle);
      if (found) id = found;
    }
    return verifyLoginChallengeForOwner(id, rawCode);
  }

  // Sync initial allowlist file on startup if path configured
  if (allowedUsersOutPath) {
    try {
      atomicWriteJson(allowedUsersOutPath, { updatedAt: Date.now(), users: getAllowList() }, 0o644);
    } catch {}
  }

  function collectOwnerUsageSince(openclawDirPath, owner, sinceMs) {
  const ownerStr = String(owner || "");
  const out = {
    sessionsCount: 0,
    messagesCount: 0,
    inputTokens: 0,
    outputTokens: 0,
    totalTokens: 0,
    lastActiveAt: 0,
  };
  if (!ownerStr) return out;
  const activeSessionKeys = new Set();

  for (const ag of AGENT_IDS) {
    const dbPath = path.join(openclawDirPath, "agents", ag, "agent", "openclaw-agent.sqlite");
    if (!fs.existsSync(dbPath)) continue;
    let db;
    try {
      db = new DatabaseSync(dbPath, { open: true, readOnly: true });
      const sidToKey = new Map();
      try {
        const wRows = db.prepare("SELECT session_id, session_key FROM session_windows").all();
        for (const r of wRows) {
          if (r.session_id && extractOwnerFromSessionKey(r.session_key) === ownerStr) {
            sidToKey.set(r.session_id, r.session_key);
          }
        }
      } catch {}
      try {
        const nRows = db.prepare("SELECT current_session_id, session_key FROM session_nodes").all();
        for (const r of nRows) {
          if (r.current_session_id && extractOwnerFromSessionKey(r.session_key) === ownerStr) {
            sidToKey.set(r.current_session_id, r.session_key);
          }
        }
      } catch {}

      if (sidToKey.size === 0) continue;

      const evRows = db
        .prepare("SELECT session_id, created_at, event_json FROM transcript_events WHERE created_at >= ? AND event_json IS NOT NULL")
        .all(sinceMs);
      for (const r of evRows) {
        const sk = sidToKey.get(r.session_id);
        if (!sk) continue;
        activeSessionKeys.add(sk);
        const ts = Number(r.created_at || 0);
        if (ts > out.lastActiveAt) out.lastActiveAt = ts;
        let ej;
        try {
          ej = JSON.parse(r.event_json);
        } catch {
          continue;
        }
        if (ej?.type === "message") out.messagesCount += 1;
        const u = ej?.message?.usage || ej?.usage;
        if (u && typeof u === "object") {
          const inp = Number(u.input || u.inputTokens || 0);
          const outTok = Number(u.output || u.outputTokens || 0);
          const tot = Number(u.totalTokens || 0);
          out.inputTokens += inp;
          out.outputTokens += outTok;
          out.totalTokens += Math.max(tot, inp + outTok);
        }
      }
    } catch {
      // Ignore locked or uninitialized DBs
    } finally {
      try {
        db?.close();
      } catch {}
    }
  }

  out.sessionsCount = activeSessionKeys.size;
  return out;
}

  function getOwnerUsage(owner, { sinceMs = 0 } = {}) {
    const ownerStr = String(owner || "");
    if (sinceMs > 0) {
      return collectOwnerUsageSince(openclawDir, ownerStr, sinceMs);
    }
    const map = collectUserUsageStats(openclawDir);
    return (
      map.get(ownerStr) || {
        sessionsCount: 0,
        messagesCount: 0,
        inputTokens: 0,
        outputTokens: 0,
        totalTokens: 0,
        lastActiveAt: 0,
        sessions: [],
      }
    );
  }

  return {
    isAdmin: (owner) => isAdminOwner(owner, openclawConfig),
    nodeContacts, setBaseEngine, applyBaseEngineDefault, baseOwner, canManageBase,
    getUserDefaults, updateUserDefaults,
    hasCodexAccess,
    hasAgyAccess,
    getAdminOwners,
    getAllowList,
    getRights: (owner) => getOwnerRights(owner, openclawConfig),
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
    issueAdminToken,
    verifyAdminToken,
  };
}
