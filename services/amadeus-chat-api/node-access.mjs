import { isValidOwner } from "./user-scope.mjs";

function fail(status, message) { throw Object.assign(new Error(message), { status }); }

// Paired container nodes (including nd1 when enrolled) use explicit node_grants.
// Only an in-process local mock nd1 falls back to baseOwner / adminService switches.
export function createNodeAccess({ db, routes, adminService, baseOwner, updates = null }) {
  if (baseOwner && !isValidOwner(baseOwner)) throw new Error("invalid AMADEUS_BASE_NODE_OWNER");
  db.exec(`
    CREATE TABLE IF NOT EXISTS node_concurrency (
      node TEXT NOT NULL, engine TEXT NOT NULL, personal INTEGER NOT NULL, shared INTEGER NOT NULL, total INTEGER,
      PRIMARY KEY(node, engine)
    );
    CREATE TABLE IF NOT EXISTS node_names (
      node TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS node_delegates (
      node TEXT PRIMARY KEY, owner TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS node_grants (
      node TEXT NOT NULL, account TEXT NOT NULL, engine TEXT NOT NULL,
      PRIMARY KEY(node, account, engine)
    );
    CREATE TABLE IF NOT EXISTS node_default_grants (
      node TEXT NOT NULL, engine TEXT NOT NULL,
      PRIMARY KEY(node, engine)
    );
    CREATE TABLE IF NOT EXISTS node_update_settings (
      node TEXT PRIMARY KEY, auto_update INTEGER NOT NULL DEFAULT 1
    );
  `);
  const concurrencyCols = db.prepare("PRAGMA table_info(node_concurrency)").all().map(c => c.name);
  if (!concurrencyCols.includes("total")) {
    db.exec("ALTER TABLE node_concurrency ADD COLUMN total INTEGER");
  }
  const readName = db.prepare("SELECT name FROM node_names WHERE node=?");
  const clearName = db.prepare("DELETE FROM node_names WHERE node=?");
  const writeName = db.prepare(`
    INSERT INTO node_names(node, name)
    SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM node_names WHERE name=? AND node<>?)
    ON CONFLICT(node) DO UPDATE SET name=excluded.name
  `);
  const nameOf = id => readName.get(id)?.name;
  function rename(id, value) {
    if (value === null) {
      clearName.run(id);
      return;
    }
    const letters = typeof value === "string" ? value.trim().normalize("NFC") : "";
    if (!/^(?:[a-zA-Z]{3}|[а-яА-ЯёЁ]{3})$/.test(letters)) {
      fail(400, "три буквы, один алфавит");
    }
    const name = letters.toLowerCase();
    if (!writeName.run(id, name, name, id).changes) fail(409, "это имя уже занято");
  }

  const delegated = db.prepare("SELECT 1 FROM node_delegates WHERE node=? AND owner=?");
  const granted = db.prepare("SELECT 1 FROM node_grants WHERE node=? AND account=? AND engine=?");
  const readDefaultGrant = db.prepare("SELECT 1 FROM node_default_grants WHERE node=? AND engine=?");
  const ALL_ENGINES = ["codex", "agy", "claude"];
  const defaultEngines = id => ALL_ENGINES.filter(e => !!readDefaultGrant.get(id, e));
  const active = account => adminService.getAllowList().includes(account);
  const isLocalBaseNode = id => id === "nd1" && Boolean(routes.get("nd1")?.local) && !routes.get("nd1")?.holder;
  const holder = id => routes.get(id)?.holder ?? (isLocalBaseNode(id) ? baseOwner : undefined);
  function owns(actor) {
    return active(actor) && [...routes.keys()].some(id => holder(id) === actor);
  }
  function canManage(actor, id) {
    const owner = holder(id);
    if (!owner || !active(owner) || !active(actor)) return false;
    return owner === actor || (adminService.isAdmin(actor) && !!delegated.get(id, owner));
  }
  function permits(account, id, engine) {
    const owner = holder(id);
    if (!owner) return false;
    if (account === owner) return true;
    if (isLocalBaseNode(id)) {
      if (engine === "agy") return adminService.hasAgyAccess(account);
      if (engine === "claude") return Boolean(adminService.hasClaudeAccess?.(account));
      return adminService.hasCodexAccess(account);
    }
    return !!granted.get(id, account, engine);
  }
  const readLimit = db.prepare("SELECT personal, shared, total FROM node_concurrency WHERE node=? AND engine=?");
  const readAutoUpdate = db.prepare("SELECT auto_update FROM node_update_settings WHERE node=?");
  function autoUpdateEnabled(id) {
    const row = readAutoUpdate.get(id);
    return row ? Boolean(row.auto_update) : true;
  }
  const listeners = new Set();
  function concurrency(id, engine) {
    const row = readLimit.get(id, engine);
    if (row) {
      return row.total != null
        ? { personal: row.personal, shared: row.shared, total: row.total }
        : { personal: row.personal, shared: row.shared };
    }
    return engine === "agy" ? { personal: 1, shared: 3 } : null;
  }
  function onLimitChange(callback) {
    listeners.add(callback);
  }
  function describe(actor, id) {
    const route = routes.get(id);
    const owner = holder(id);
    return { id, name: nameOf(id), owner, mine: actor === owner, delegated: !!delegated.get(id, owner),
      online: !!(route.local || route.link), engines: route.engines,
      defaultEngines: defaultEngines(id).filter(e => route.engines.includes(e)),
      limits: Object.fromEntries(route.engines.map(engine => [engine, concurrency(id, engine)])),
      fixedAgy: route.link && !route.link.flexibleAgy ? route.link.capacity : undefined,
      upgrade: !!(route.holder && route.link?.legacy),
      ownerOnly: !!(route.holder && route.link && !route.link.shared),
      autoUpdate: autoUpdateEnabled(id),
      updateStatus: updates ? updates.status(id) : null };
  }
  function applyDefaultsForUser(account, { explicitCodex = false, explicitAgy = false, explicitClaude = false } = {}) {
    if (!active(account)) return;
    const rows = db.prepare("SELECT node, engine FROM node_default_grants").all();
    for (const { node: nodeId, engine } of rows) {
      const route = routes.get(nodeId);
      if (!route || !route.engines.includes(engine)) continue;
      const owner = holder(nodeId);
      if (!owner || !active(owner) || account === owner) continue;
      if (isLocalBaseNode(nodeId)) {
        if (
          (engine === "codex" && explicitCodex) ||
          (engine === "agy" && explicitAgy) ||
          (engine === "claude" && explicitClaude)
        ) continue;
        adminService.applyBaseEngineDefault?.(account, engine);
      } else {
        db.prepare("INSERT OR IGNORE INTO node_grants VALUES (?,?,?)").run(nodeId, account, engine);
      }
    }
  }
  function panel(actor, { action, id, target, engine, enabled, name, personal, shared, total, mode }) {
    if (!active(actor)) fail(403, "нет доступа");
    if (action === "list") {
      return { nodes: [...routes.keys()].filter(key => canManage(actor, key)).map(key => describe(actor, key)) };
    }
    if (typeof id !== "string" || !canManage(actor, id)) fail(403, "управление нодой недоступно");
    const owner = holder(id);
    if (action === "rename") {
      if (actor !== owner) fail(403, "имя меняет только владелец");
      rename(id, name);
    } else if (action === "delegate") {
      if (actor !== owner) fail(403, "только владелец может менять делегирование");
      if (typeof enabled !== "boolean") fail(400, "неверное значение");
      if (enabled) db.prepare("INSERT OR REPLACE INTO node_delegates VALUES (?,?)").run(id, owner);
      else db.prepare("DELETE FROM node_delegates WHERE node=?").run(id);
    } else if (action === "limit") {
      if (!ALL_ENGINES.includes(engine) || !routes.get(id).engines.includes(engine)) {
        fail(400, "движок недоступен");
      }
      const cap = total === undefined ? null : total;
      if (engine !== "agy" && personal === null && shared === null && cap === null) {
        db.prepare("DELETE FROM node_concurrency WHERE node=? AND engine=?").run(id, engine);
      } else {
        if (![personal, shared].every(n => Number.isInteger(n) && n >= 0 && n <= 99) || personal + shared === 0) {
          fail(400, "укажи от 0 до 99 мест в каждом поле и хотя бы одно место в сумме");
        }
        if (cap !== null && (!Number.isInteger(cap) || cap < 1 || cap > 99)) {
          fail(400, "общий лимит должен быть от 1 до 99 или пустым");
        }
        db.prepare("INSERT OR REPLACE INTO node_concurrency (node, engine, personal, shared, total) VALUES (?,?,?,?,?)")
          .run(id, engine, personal, shared, cap);
      }
      for (const listener of listeners) listener();
    } else if (action === "default-grant") {
      if (typeof enabled !== "boolean" || !ALL_ENGINES.includes(engine)) fail(400, "неверный доступ");
      if (enabled && !routes.get(id).engines.includes(engine)) fail(400, "движок недоступен");
      if (enabled) db.prepare("INSERT OR IGNORE INTO node_default_grants VALUES (?,?)").run(id, engine);
      else db.prepare("DELETE FROM node_default_grants WHERE node=? AND engine=?").run(id, engine);
    } else if (action === "auto-update") {
      if (typeof enabled !== "boolean") fail(400, "неверное значение");
      db.prepare("INSERT OR REPLACE INTO node_update_settings (node, auto_update) VALUES (?, ?)").run(id, enabled ? 1 : 0);
      if (updates) {
        if (!enabled) updates.cancel(id);
        void updates.syncFromHub();
      }
    } else if (action === "update-now") {
      if (!updates) fail(503, "обновление нод недоступно");
      if (mode !== undefined && mode !== null && !["normal", "fast", "hard"].includes(mode)) {
        fail(400, "неверный режим обновления");
      }
      updates.request(id, mode ?? undefined, { manual: true });
    } else if (action === "update-cancel") {
      if (!updates) fail(503, "обновление нод недоступно");
      updates.cancel(id);
    } else if (action === "grant") {
      if (typeof target !== "string" || !active(target) || target === owner ||
          typeof enabled !== "boolean" || !ALL_ENGINES.includes(engine)) fail(400, "неверный доступ");
      if (enabled && !routes.get(id).engines.includes(engine)) fail(400, "движок недоступен");
      if (isLocalBaseNode(id)) adminService.setBaseEngine(actor, target, engine, enabled);
      else if (enabled) db.prepare("INSERT OR IGNORE INTO node_grants VALUES (?,?,?)").run(id, target, engine);
      else db.prepare("DELETE FROM node_grants WHERE node=? AND account=? AND engine=?").run(id, target, engine);
    } else if (action !== "get") fail(400, "неизвестное действие");
    const node = describe(actor, id);
    const users = adminService.nodeContacts().map(({ id: account, username }) => ({
      id: account, username,
      engines: ALL_ENGINES.filter(e => (node.engines.includes(e) || account !== owner) && permits(account, id, e)),
    }));
    return { node, users };
  }
  function forgetNode(id) {
    clearName.run(id);
    db.prepare("DELETE FROM node_concurrency WHERE node=?").run(id);
    db.prepare("DELETE FROM node_grants WHERE node=?").run(id);
    db.prepare("DELETE FROM node_default_grants WHERE node=?").run(id);
    db.prepare("DELETE FROM node_delegates WHERE node=?").run(id);
    db.prepare("DELETE FROM node_update_settings WHERE node=?").run(id);
  }
  function forgetAccount(id) {
    db.prepare("DELETE FROM node_grants WHERE account=?").run(id);
    db.prepare("DELETE FROM node_delegates WHERE owner=?").run(id);
  }
  return { concurrency, onLimitChange, autoUpdateEnabled, owns, panel, nameOf, permits, active, holder, canManage, applyDefaultsForUser, forgetNode, forgetAccount };
}
