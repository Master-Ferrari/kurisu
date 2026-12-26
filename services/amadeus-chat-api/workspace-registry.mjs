import { createHash, randomBytes, randomUUID } from "node:crypto";
import { Duplex } from "node:stream";
import { createNodeUpdates } from "./node-updates.mjs";
import { channel } from "./node-wire.mjs";
import {
  allowedOrigins,
  isLanNodesEnabled,
  isPrivateOrLocalHost,
  lanOrigin,
  normalizeOrigin,
  publicOrigin,
} from "./public-origin.mjs";
import { readJsonBody, sendJson } from "./routes/helpers.mjs";
import { isValidOwner } from "./user-scope.mjs";

const hash = (value) => createHash("sha256").update(value).digest("hex");
const random = () => randomBytes(32).toString("base64url");
const INVITE_TTL_MS = 15 * 60_000;
const WS_ID_RE = /^ws[1-9]\d{0,5}$/;

function fail(status, message) {
  throw Object.assign(new Error(message), { status });
}

function wsNumber(id) {
  if (typeof id !== "string" || !WS_ID_RE.test(id)) return 0;
  return Number(id.slice(2)) || 0;
}

export function createWorkspaceAccess({ db, routes, adminService, updates = null }) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS workspace_names (
      ws TEXT PRIMARY KEY, name TEXT NOT NULL UNIQUE
    );
    CREATE TABLE IF NOT EXISTS workspace_delegates (
      ws TEXT PRIMARY KEY, owner TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS workspace_grants (
      ws TEXT NOT NULL, account TEXT NOT NULL,
      PRIMARY KEY(ws, account)
    );
    CREATE TABLE IF NOT EXISTS workspace_default_grants (
      ws TEXT PRIMARY KEY
    );
    CREATE TABLE IF NOT EXISTS workspace_update_settings (
      ws TEXT PRIMARY KEY, auto_update INTEGER NOT NULL DEFAULT 1
    );
  `);

  const readName = db.prepare("SELECT name FROM workspace_names WHERE ws=?");
  const clearName = db.prepare("DELETE FROM workspace_names WHERE ws=?");
  const writeName = db.prepare(`
    INSERT INTO workspace_names(ws, name)
    SELECT ?, ? WHERE NOT EXISTS (SELECT 1 FROM workspace_names WHERE name=? AND ws<>?)
    ON CONFLICT(ws) DO UPDATE SET name=excluded.name
  `);
  const delegatedStmt = db.prepare("SELECT 1 FROM workspace_delegates WHERE ws=? AND owner=?");
  const grantedStmt = db.prepare("SELECT 1 FROM workspace_grants WHERE ws=? AND account=?");
  const readDefaultGrant = db.prepare("SELECT 1 FROM workspace_default_grants WHERE ws=?");
  const readAutoUpdate = db.prepare("SELECT auto_update FROM workspace_update_settings WHERE ws=?");

  const nameOf = (id) => readName.get(id)?.name;
  const active = (account) => adminService.getAllowList().includes(String(account));
  const holder = (id) => routes.get(id)?.holder;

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

  function owns(actor) {
    const actorStr = String(actor || "");
    return active(actorStr) && [...routes.keys()].some((id) => holder(id) === actorStr);
  }

  function canManage(actor, id) {
    const actorStr = String(actor || "");
    const owner = holder(id);
    if (!owner || !active(owner) || !active(actorStr)) return false;
    return owner === actorStr || (adminService.isAdmin(actorStr) && Boolean(delegatedStmt.get(id, owner)));
  }

  function hasGrant(account, id) {
    const accStr = String(account || "");
    const owner = holder(id);
    if (!owner || !active(owner) || !active(accStr)) return false;
    if (accStr === owner) return true;
    return Boolean(grantedStmt.get(id, accStr));
  }

  function permits(account, id) {
    const accStr = String(account || "");
    const owner = holder(id);
    if (!owner || !active(owner) || !active(accStr)) return false;
    if (accStr === owner) return true;
    if (!grantedStmt.get(id, accStr)) return false;
    const route = routes.get(id);
    if (route?.link && !route.link.shared) return false;
    return true;
  }

  function autoUpdateEnabled(id) {
    const row = readAutoUpdate.get(id);
    return row ? Boolean(row.auto_update) : true;
  }

  function describe(actor, id) {
    const actorStr = String(actor || "");
    const route = routes.get(id);
    const owner = holder(id);
    return {
      id,
      name: nameOf(id),
      owner,
      mine: actorStr === owner,
      delegated: Boolean(delegatedStmt.get(id, owner)),
      online: Boolean(route?.link),
      defaultGrant: Boolean(readDefaultGrant.get(id)),
      ownerOnly: Boolean(route?.link && !route.link.shared),
      autoUpdate: autoUpdateEnabled(id),
      updateStatus: updates ? updates.status(id) : null,
    };
  }

  function applyDefaultsForUser(account) {
    const accStr = String(account || "");
    if (!active(accStr)) return;
    const rows = db.prepare("SELECT ws FROM workspace_default_grants").all();
    for (const { ws: wsId } of rows) {
      if (!routes.has(wsId)) continue;
      const owner = holder(wsId);
      if (!owner || !active(owner) || accStr === owner) continue;
      db.prepare("INSERT OR IGNORE INTO workspace_grants (ws, account) VALUES (?, ?)").run(wsId, accStr);
    }
  }

  function panel(actor, { action, id, target, enabled, name, mode } = {}) {
    const actorStr = String(actor || "");
    if (!active(actorStr)) fail(403, "нет доступа");
    if (action === "list") {
      const sortedIds = [...routes.keys()].sort((a, b) => wsNumber(a) - wsNumber(b));
      return {
        workspaces: sortedIds.filter((key) => canManage(actorStr, key)).map((key) => describe(actorStr, key)),
      };
    }
    if (typeof id !== "string" || !routes.has(id) || !canManage(actorStr, id)) {
      fail(403, "управление средой недоступно");
    }
    const owner = holder(id);
    if (action === "rename") {
      if (actorStr !== owner) fail(403, "имя меняет только владелец");
      rename(id, name);
    } else if (action === "delegate") {
      if (actorStr !== owner) fail(403, "только владелец может менять делегирование");
      if (typeof enabled !== "boolean") fail(400, "неверное значение");
      if (enabled) db.prepare("INSERT OR REPLACE INTO workspace_delegates (ws, owner) VALUES (?, ?)").run(id, owner);
      else db.prepare("DELETE FROM workspace_delegates WHERE ws=?").run(id);
    } else if (action === "default-grant") {
      if (typeof enabled !== "boolean") fail(400, "неверный доступ");
      if (enabled) db.prepare("INSERT OR IGNORE INTO workspace_default_grants (ws) VALUES (?)").run(id);
      else db.prepare("DELETE FROM workspace_default_grants WHERE ws=?").run(id);
    } else if (action === "auto-update") {
      if (typeof enabled !== "boolean") fail(400, "неверное значение");
      db.prepare("INSERT OR REPLACE INTO workspace_update_settings (ws, auto_update) VALUES (?, ?)").run(
        id,
        enabled ? 1 : 0
      );
      if (updates) {
        if (!enabled) updates.cancel(id);
        void updates.syncFromHub();
      }
    } else if (action === "update-now") {
      if (!updates) fail(503, "обновление сред недоступно");
      if (mode !== undefined && mode !== null && !["normal", "fast", "hard"].includes(mode)) {
        fail(400, "неверный режим обновления");
      }
      updates.request(id, mode ?? undefined, { manual: true });
    } else if (action === "update-cancel") {
      if (!updates) fail(503, "обновление сред недоступно");
      updates.cancel(id);
    } else if (action === "grant") {
      if (
        typeof target !== "string" ||
        !active(target) ||
        target === owner ||
        typeof enabled !== "boolean"
      ) {
        fail(400, "неверный доступ");
      }
      if (enabled) db.prepare("INSERT OR IGNORE INTO workspace_grants (ws, account) VALUES (?, ?)").run(id, target);
      else db.prepare("DELETE FROM workspace_grants WHERE ws=? AND account=?").run(id, target);
    } else if (action !== "get") {
      fail(400, "неизвестное действие");
    }
    const workspace = describe(actorStr, id);
    const users = adminService.nodeContacts().map(({ id: account, username }) => ({
      id: account,
      username,
      granted: account === owner || Boolean(grantedStmt.get(id, account)),
    }));
    return { workspace, users };
  }

  function forgetWorkspace(id) {
    clearName.run(id);
    db.prepare("DELETE FROM workspace_grants WHERE ws=?").run(id);
    db.prepare("DELETE FROM workspace_default_grants WHERE ws=?").run(id);
    db.prepare("DELETE FROM workspace_delegates WHERE ws=?").run(id);
    db.prepare("DELETE FROM workspace_update_settings WHERE ws=?").run(id);
  }

  function forgetAccount(id) {
    db.prepare("DELETE FROM workspace_grants WHERE account=?").run(id);
    db.prepare("DELETE FROM workspace_delegates WHERE owner=?").run(id);
  }

  return {
    autoUpdateEnabled,
    owns,
    panel,
    nameOf,
    hasGrant,
    permits,
    active,
    holder,
    canManage,
    applyDefaultsForUser,
    forgetWorkspace,
    forgetAccount,
  };
}

export function createWorkspaceEnrollment({ db, routes, attach, adminService, access, onRevoke = null }) {
  const sessions = new Map();
  db.exec(
    "CREATE TABLE IF NOT EXISTS workspace_enrollments (" +
      "num INTEGER PRIMARY KEY, owner TEXT NOT NULL, invite TEXT UNIQUE, expires INTEGER NOT NULL, " +
      "credential TEXT UNIQUE, revoked INTEGER)"
  );
  const allowed = (owner) => adminService.getAllowList().includes(String(owner));

  function register(row) {
    const id = "ws" + row.num;
    if (row.num < 1 || routes.has(id)) throw new Error("duplicate workspace " + id);
    const route = { id, num: Number(row.num), holder: String(row.owner) };
    routes.set(id, route);
    return route;
  }

  for (const row of db.prepare("SELECT * FROM workspace_enrollments WHERE revoked IS NULL").all()) {
    const id = "ws" + row.num;
    if (row.num < 1 || routes.has(id)) throw new Error("reserved workspace id " + id);
    if (row.credential) register(row);
  }

  function mapEnrollmentRow({ num, owner: rowOwner, expires, paired }) {
    const id = "ws" + num;
    return {
      id,
      number: Number(num),
      owner: String(rowOwner),
      name: access.nameOf(id),
      expires,
      paired: Boolean(paired),
      online: Boolean(routes.get(id)?.link),
    };
  }

  function list(owner, { allOwners = false } = {}) {
    if (allOwners) {
      return db
        .prepare(
          "SELECT num, owner, expires, credential IS NOT NULL AS paired FROM workspace_enrollments " +
            "WHERE revoked IS NULL AND (credential IS NOT NULL OR expires>?) ORDER BY num DESC"
        )
        .all(Date.now())
        .map(mapEnrollmentRow);
    }
    return db
      .prepare(
        "SELECT num, owner, expires, credential IS NOT NULL AS paired FROM workspace_enrollments " +
          "WHERE owner=? AND revoked IS NULL AND (credential IS NOT NULL OR expires>?) ORDER BY num DESC"
      )
      .all(String(owner), Date.now())
      .map(mapEnrollmentRow);
  }

  function counts() {
    const out = new Map();
    for (const row of db
      .prepare(
        "SELECT owner, COUNT(*) AS cnt FROM workspace_enrollments " +
          "WHERE revoked IS NULL AND (credential IS NOT NULL OR expires>?) GROUP BY owner"
      )
      .all(Date.now())) {
      out.set(String(row.owner), Number(row.cnt) || 0);
    }
    return out;
  }

  function revoke(owner, id, { allOwners = false } = {}) {
    const row = allOwners
      ? db
          .prepare(
            "UPDATE workspace_enrollments SET revoked=?, invite=NULL, credential=NULL " +
              "WHERE 'ws'||num=? AND revoked IS NULL RETURNING num"
          )
          .get(Date.now(), id)
      : db
          .prepare(
            "UPDATE workspace_enrollments SET revoked=?, invite=NULL, credential=NULL " +
              "WHERE owner=? AND 'ws'||num=? AND revoked IS NULL RETURNING num"
          )
          .get(Date.now(), String(owner), id);
    if (!row) fail(404, "среда не найдена");
    const route = routes.get(id);
    onRevoke?.(id);
    access.forgetWorkspace(id);
    routes.delete(id);
    route?.socket?.destroy();
  }

  function getAvailableOrigins() {
    const lanNodes = isLanNodesEnabled();
    const out = [];
    const seen = new Set();
    const push = (raw) => {
      if (!raw) return;
      try {
        const u = new URL(raw);
        if (u.protocol === "https:") {
          if (!seen.has(u.origin)) {
            seen.add(u.origin);
            out.push(u.origin);
          }
        } else if (u.protocol === "http:" && lanNodes && isPrivateOrLocalHost(u.hostname)) {
          if (!seen.has(u.origin)) {
            seen.add(u.origin);
            out.push(u.origin);
          }
        }
      } catch {}
    };
    for (const orig of allowedOrigins()) push(orig);
    if (lanNodes) push(lanOrigin());
    return out;
  }

  function resolveInviteOrigin(requestedOrigin, availableOrigins, lanNodes) {
    const hasRequested =
      requestedOrigin !== undefined &&
      requestedOrigin !== null &&
      String(requestedOrigin).trim() !== "";
    if (hasRequested) {
      if (typeof requestedOrigin !== "string") {
        fail(400, "неверный адрес приглашения");
      }
      const rawReq = requestedOrigin.trim();
      let reqUrl;
      try {
        reqUrl = new URL(rawReq);
      } catch {
        fail(400, "неверный адрес приглашения");
      }
      if (reqUrl.protocol === "http:") {
        if (!isPrivateOrLocalHost(reqUrl.hostname)) {
          fail(400, "для внешнего подключения нужен https");
        }
        if (!lanNodes) {
          fail(400, "подключение нод по http отключено в настройках core");
        }
      } else if (reqUrl.protocol !== "https:") {
        fail(400, "неверный адрес приглашения");
      }
      let normalized;
      try {
        normalized = normalizeOrigin(rawReq, { allowLocalHttp: lanNodes });
      } catch {
        fail(400, "неверный адрес приглашения");
      }
      const normUrl = new URL(normalized);
      const inAvailable = availableOrigins.includes(normalized);
      const isCustomLan =
        lanNodes && normUrl.protocol === "http:" && isPrivateOrLocalHost(normUrl.hostname);
      if (!inAvailable && !isCustomLan) {
        fail(400, "адрес не входит в разрешённые адреса core");
      }
      return normalized;
    }
    let pubUrl;
    try {
      pubUrl = new URL(publicOrigin());
    } catch {
      fail(500, "неверный адрес core");
    }
    if (pubUrl.protocol === "http:") {
      if (!isPrivateOrLocalHost(pubUrl.hostname)) {
        fail(400, "для внешнего подключения нужен https");
      }
      if (!lanNodes) {
        fail(400, "подключение нод по http отключено в настройках core");
      }
    } else if (pubUrl.protocol !== "https:") {
      fail(400, "для внешнего подключения нужен https");
    }
    return pubUrl.origin;
  }

  function admin({ owner, action, id, origin: requestedOrigin, allOwners = false } = {}) {
    owner = String(owner || "");
    if (!allowed(owner)) fail(400, "аккаунт недоступен");
    const lanNodes = isLanNodesEnabled();
    const availableOrigins = getAvailableOrigins();
    let invitation;
    if (action === "issue") {
      const targetOrigin = resolveInviteOrigin(requestedOrigin, availableOrigins, lanNodes);
      const token = "ws_" + random();
      let num = db.prepare("SELECT coalesce(max(num),0)+1 AS next FROM workspace_enrollments").get().next;
      while (routes.has("ws" + num)) num++;
      if (num > 999999) fail(409, "исчерпаны номера сред");
      db.prepare("INSERT INTO workspace_enrollments (num,owner,invite,expires) VALUES (?,?,?,?)").run(
        num,
        owner,
        hash(token),
        Date.now() + INVITE_TTL_MS
      );
      invitation = targetOrigin + "/#" + token;
    } else if (action === "revoke") {
      revoke(owner, String(id || ""), { allOwners });
    } else if (action !== "list") {
      fail(400, "неизвестное действие");
    }
    return {
      workspaces: list(owner, { allOwners }),
      invitation,
      availableOrigins,
      lanNodesEnabled: lanNodes,
    };
  }

  async function http(req, res, pathname) {
    if (pathname === "/app/workspace/v1/pair") {
      const { token, key } = (await readJsonBody(req, 2048)) || {};
      if (
        typeof token !== "string" ||
        typeof key !== "string" ||
        !/^ws_[\w-]{43}$/.test(token) ||
        !/^[\w-]{43}$/.test(key)
      ) {
        fail(400, "неверный формат приглашения");
      }
      const row = db
        .prepare("SELECT * FROM workspace_enrollments WHERE invite=? AND expires>? AND revoked IS NULL")
        .get(hash(token), Date.now());
      if (!row || !allowed(row.owner)) fail(403, "приглашение недействительно или истекло");
      const credential = hash(key);
      if (row.credential && row.credential !== credential) fail(403, "приглашение уже использовано");
      if (!row.credential) {
        if (db.prepare("SELECT 1 FROM workspace_enrollments WHERE credential=?").get(credential)) {
          fail(409, "ключ уже используется");
        }
        db.prepare("UPDATE workspace_enrollments SET credential=? WHERE num=?").run(credential, row.num);
        register(row);
      }
      return sendJson(res, 200, { id: "ws" + row.num, owner: String(row.owner) });
    }
    const key = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization || "")?.[1];
    if (!key) fail(403, "нужен ключ среды");
    if (pathname === "/app/workspace/v1/connect") {
      const row = db
        .prepare("SELECT num, owner FROM workspace_enrollments WHERE credential=? AND revoked IS NULL")
        .get(hash(key));
      const route = row && routes.get("ws" + row.num);
      if (!route || !allowed(row.owner)) fail(403, "доступ к среде закрыт");
      if (route.socket) fail(409, "среда уже подключена");
      const session = random();
      let timer;
      const socket = new Duplex({
        read() {},
        write(bytes, _encoding, cb) {
          res.write(bytes, cb);
        },
        destroy(error, cb) {
          sessions.delete(session);
          clearTimeout(timer);
          res.end();
          cb(error);
        },
      });
      socket.setTimeout = (ms, close) => {
        timer = setTimeout(close, ms);
      };
      sessions.set(session, { socket, touch: () => timer?.refresh?.(), sequence: 0 });
      res.on("close", () => socket.destroy());
      res.on("error", () => socket.destroy());
      res.writeHead(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no",
        "X-Workspace-Session": session,
      });
      res.write("\n");
      attach(route, socket);
      return;
    }
    if (pathname !== "/app/workspace/v1/data") fail(404, "неизвестный маршрут");
    const session = sessions.get(key);
    if (!session) fail(403, "соединение закрыто");
    const size = Number(req.headers["content-length"]);
    if (!Number.isInteger(size) || size < 1 || size > 1024 * 1024) fail(413, "неверный размер пакета");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (session.socket.destroyed || String(session.sequence) !== req.headers["x-workspace-sequence"]) {
      fail(409, "неверный порядок пакетов");
    }
    session.sequence++;
    session.touch();
    session.socket.push(Buffer.concat(chunks));
    res.writeHead(204).end();
  }

  return {
    http,
    admin,
    counts,
    suspend(owner) {
      access.forgetAccount(owner);
      for (const { id } of list(owner)) routes.get(id)?.socket?.destroy();
    },
    revokeOwner(owner) {
      access.forgetAccount(owner);
      for (const { id } of list(owner)) revoke(owner, id);
    },
  };
}

export function createWorkspaceRegistry({ adminService, db, sleep = undefined, updateOpts = {} }) {
  const routes = new Map();
  const sockets = new Set();
  const linkListeners = new Set();
  const busyCounts = new Map();
  const activePtys = new Map(); // sessionId -> { sessionId, owner, wsId, link, onEvent, closed, released }
  const activeExecs = new Map(); // execId -> { execId, wsId, link }

  const notifyLinkChange = (id) => {
    for (const fn of linkListeners) {
      try {
        fn(id);
      } catch {}
    }
  };

  function beginBusy(wsId) {
    busyCounts.set(wsId, (busyCounts.get(wsId) || 0) + 1);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      const next = (busyCounts.get(wsId) || 1) - 1;
      if (next <= 0) busyCounts.delete(wsId);
      else busyCounts.set(wsId, next);
    };
  }

  function releasePtyEntry(entry) {
    if (!entry || entry.released) return;
    entry.released = true;
    entry.closed = true;
    activePtys.delete(entry.sessionId);
    entry.endBusy?.();
  }

  function abortActive(wsId) {
    let count = 0;
    for (const entry of [...activePtys.values()]) {
      if (entry.wsId !== wsId) continue;
      count++;
      releasePtyEntry(entry);
      if (routes.get(wsId)?.link === entry.link) {
        entry.link.call("pty", { action: "close", owner: entry.owner, sessionId: entry.sessionId }, undefined, 5000).catch(() => {});
      }
      try {
        entry.onEvent?.({ sessionId: entry.sessionId, data: "", closed: true, exitCode: null });
      } catch {}
    }
    for (const ex of [...activeExecs.values()]) {
      if (ex.wsId !== wsId) continue;
      count++;
      activeExecs.delete(ex.execId);
      if (routes.get(wsId)?.link === ex.link) {
        ex.link.call("execAbort", { execId: ex.execId }, undefined, 5000).catch(() => {});
      }
    }
    return count;
  }

  const formatUpdateLog = (msg) => String(msg).replace("[node-update]", "[workspace-update]");
  const updates = createNodeUpdates(routes, sleep, {
    ...updateOpts,
    log:
      updateOpts?.log !== undefined
        ? typeof updateOpts.log === "function"
          ? (msg) => updateOpts.log(formatUpdateLog(msg))
          : updateOpts.log
        : (msg) => console.log(formatUpdateLog(msg)),
  });
  const rawConfigureUpdates = updates.configure.bind(updates);
  updates.configure = (cfg = {}) => {
    const next = { ...cfg };
    if (typeof next.log === "function") {
      const fn = next.log;
      next.log = (msg) => fn(formatUpdateLog(msg));
    }
    return rawConfigureUpdates(next);
  };

  function attach(route, socket) {
    route.socket = socket;
    sockets.add(socket);
    let currentLink = null;
    const link = channel(
      socket,
      (method, args) => {
        if (method === "hello" && !route.link) {
          if (socket.destroyed || !args || typeof args !== "object" || args.id !== route.id) {
            socket.destroy();
            return;
          }
          const version =
            Number.isSafeInteger(args.version) && args.version >= 0 ? args.version : null;
          currentLink = {
            ...link,
            version,
            shared: args.shared === true,
            supportsStage: true,
          };
          route.link = currentLink;
          notifyLinkChange(route.id);
          return true;
        }
        if (method === "ptyEvent" && currentLink && route.link === currentLink) {
          const sid = typeof args?.sessionId === "string" ? args.sessionId : "";
          const entry = sid ? activePtys.get(sid) : null;
          if (entry && entry.wsId === route.id && entry.link === currentLink) {
            const isClosed = Boolean(args.closed);
            if (isClosed) {
              releasePtyEntry(entry);
            }
            try {
              entry.onEvent?.({
                sessionId: sid,
                data: typeof args.data === "string" ? args.data : "",
                closed: isClosed,
                exitCode: args.exitCode ?? null,
              });
            } catch {}
          }
          return true;
        }
        fail(403, "доступ запрещён");
      },
      () => {
        sockets.delete(socket);
        if (route.socket === socket) route.socket = null;
        if (currentLink) {
          for (const entry of [...activePtys.values()]) {
            if (entry.link !== currentLink) continue;
            releasePtyEntry(entry);
            try {
              entry.onEvent?.({
                sessionId: entry.sessionId,
                data: "",
                closed: true,
                exitCode: null,
                error: "соединение со средой прервано",
              });
            } catch {}
          }
          for (const ex of [...activeExecs.values()]) {
            if (ex.link === currentLink) activeExecs.delete(ex.execId);
          }
          if (route.link === currentLink) {
            route.link = null;
            notifyLinkChange(route.id);
          }
        }
      }
    );
  }

  const access = db && createWorkspaceAccess({ db, routes, adminService, updates });
  const enrollment =
    db &&
    createWorkspaceEnrollment({
      db,
      routes,
      attach,
      adminService,
      access,
      onRevoke: (wsId) => abortActive(wsId),
    });

  updates.configure({
    isNodeAutoUpdateEnabled: (id) => access?.autoUpdateEnabled?.(id) ?? true,
    abortNodeRuns: (id) => abortActive(id),
  });
  updates.bind(
    {
      busy: (id) => busyCounts.get(id) || 0,
      dispatch: () => {},
    },
    (id) => notifyLinkChange(id)
  );

  function inspect(owner, wsId) {
    const ownerStr = String(owner || "");
    const id = String(wsId || "");
    const route = routes.get(id);
    if (!route || !access) return null;
    if (!access.permits(ownerStr, id)) return null;
    const holder = access.holder(id);
    const online = Boolean(route.link && (ownerStr === holder || route.link.shared));
    const name = access.nameOf(id);
    const number = route.num || wsNumber(id);
    const label = name ? `${name} · ${id}` : id;
    return {
      id,
      number,
      ...(name ? { name } : {}),
      label,
      online,
    };
  }

  function lookup(owner, wsId) {
    const ws = inspect(String(owner || ""), wsId);
    if (!ws) fail(403, "нет доступа к среде");
    return ws;
  }

  function resolve(owner, wsId) {
    const ws = lookup(owner, wsId);
    const route = routes.get(ws.id);
    if (!ws.online || !route?.link) {
      fail(503, "среда " + ws.id + " недоступна");
    }
    return { ...ws, link: route.link };
  }

  function list(owner) {
    const ownerStr = String(owner || "");
    return [...routes.keys()]
      .sort((a, b) => wsNumber(a) - wsNumber(b))
      .map((id) => inspect(ownerStr, id))
      .filter(Boolean);
  }

  function assertVerifiedOwner(owner) {
    const ownerStr = String(owner || "").trim();
    if (!isValidOwner(ownerStr)) fail(400, "некорректный идентификатор пользователя");
    return ownerStr;
  }

  function checkNotUpdating(wsId) {
    if (updates.blocked(wsId) && updates.status(wsId).phase !== "offline") {
      fail(503, "среда " + wsId + " обновляется");
    }
  }

  async function callProjects(owner, wsId, args = {}) {
    const ownerStr = assertVerifiedOwner(owner);
    const { id, link } = resolve(ownerStr, wsId);
    const endBusy = beginBusy(id);
    try {
      return await link.call("projects", { ...(args || {}), owner: ownerStr }, undefined, 25_000);
    } finally {
      endBusy();
    }
  }

  async function callFs(owner, wsId, args = {}, timeoutMs = 35_000) {
    const ownerStr = assertVerifiedOwner(owner);
    const { id, link } = resolve(ownerStr, wsId);
    const endBusy = beginBusy(id);
    try {
      return await link.call("fs", { ...(args || {}), owner: ownerStr }, undefined, timeoutMs);
    } finally {
      endBusy();
    }
  }

  async function callExec(owner, wsId, args = {}, timeoutMs = 60_000, { signal = null } = {}) {
    const ownerStr = assertVerifiedOwner(owner);
    checkNotUpdating(String(wsId || ""));
    const { id, link } = resolve(ownerStr, wsId);
    const clampedTimeout = Math.min(
      Math.max(Number(args?.timeoutMs ?? timeoutMs) || 60_000, 1000),
      132_000
    );
    const execId = typeof args?.execId === "string" && args.execId ? args.execId : randomUUID();
    const endBusy = beginBusy(id);
    activeExecs.set(execId, { execId, wsId: id, link });
    const onAbort = () => {
      if (routes.get(id)?.link === link) {
        link.call("execAbort", { execId }, undefined, 5000).catch(() => {});
      }
    };
    if (signal) {
      if (signal.aborted) {
        activeExecs.delete(execId);
        endBusy();
        fail(499, "выполнение отменено");
      }
      signal.addEventListener("abort", onAbort, { once: true });
    }
    try {
      return await link.call(
        "exec",
        {
          ...(args || {}),
          owner: ownerStr,
          execId,
          timeoutMs: clampedTimeout,
        },
        undefined,
        clampedTimeout + 10_000
      );
    } finally {
      if (signal) signal.removeEventListener("abort", onAbort);
      activeExecs.delete(execId);
      endBusy();
    }
  }

  async function openPty(owner, wsId, args = {}, onEvent = null) {
    const ownerStr = assertVerifiedOwner(owner);
    checkNotUpdating(String(wsId || ""));
    const { id, link } = resolve(ownerStr, wsId);
    const sessionId =
      typeof args?.sessionId === "string" && args.sessionId.trim()
        ? args.sessionId.trim()
        : randomUUID();
    if (activePtys.has(sessionId)) fail(409, "сессия pty уже существует");
    const endBusy = beginBusy(id);
    const entry = {
      sessionId,
      owner: ownerStr,
      wsId: id,
      link,
      onEvent,
      closed: false,
      released: false,
      endBusy,
    };
    activePtys.set(sessionId, entry);
    try {
      await link.call(
        "pty",
        {
          action: "open",
          owner: ownerStr,
          sessionId,
          target: args?.target === "project" ? "project" : "home",
          project: String(args?.project || ""),
          cols: Math.max(2, Math.min(500, Number(args?.cols) || 80)),
          rows: Math.max(1, Math.min(300, Number(args?.rows) || 24)),
        },
        undefined,
        20_000
      );
      return { ok: true, sessionId };
    } catch (err) {
      releasePtyEntry(entry);
      throw err;
    }
  }

  async function writePty(owner, wsId, { sessionId, data } = {}) {
    const ownerStr = assertVerifiedOwner(owner);
    const entry = activePtys.get(String(sessionId || ""));
    if (!entry || entry.owner !== ownerStr || entry.wsId !== String(wsId || "") || entry.closed) {
      fail(409, "консоль не подключена");
    }
    if (routes.get(entry.wsId)?.link !== entry.link) {
      releasePtyEntry(entry);
      fail(409, "консоль не подключена");
    }
    return await entry.link.call(
      "pty",
      {
        action: "write",
        owner: ownerStr,
        sessionId: entry.sessionId,
        data: String(data || ""),
      },
      undefined,
      15_000
    );
  }

  async function resizePty(owner, wsId, { sessionId, cols, rows } = {}) {
    const ownerStr = assertVerifiedOwner(owner);
    const entry = activePtys.get(String(sessionId || ""));
    if (!entry || entry.owner !== ownerStr || entry.wsId !== String(wsId || "") || entry.closed) {
      fail(409, "консоль не подключена");
    }
    if (routes.get(entry.wsId)?.link !== entry.link) {
      releasePtyEntry(entry);
      fail(409, "консоль не подключена");
    }
    return await entry.link.call(
      "pty",
      {
        action: "resize",
        owner: ownerStr,
        sessionId: entry.sessionId,
        cols: Number(cols) || 80,
        rows: Number(rows) || 24,
      },
      undefined,
      15_000
    );
  }

  async function closePty(owner, wsId, { sessionId } = {}) {
    const ownerStr = owner ? assertVerifiedOwner(owner) : "";
    const entry = activePtys.get(String(sessionId || ""));
    if (!entry) return { ok: true };
    if (ownerStr && entry.owner !== ownerStr) fail(403, "нет доступа к сессии консоли");
    if (wsId && entry.wsId !== String(wsId)) fail(400, "неверная среда консоли");
    releasePtyEntry(entry);
    if (routes.get(entry.wsId)?.link === entry.link) {
      await entry.link
        .call(
          "pty",
          {
            action: "close",
            owner: entry.owner,
            sessionId: entry.sessionId,
          },
          undefined,
          10_000
        )
        .catch(() => {});
    }
    return { ok: true };
  }

  return {
    routes,
    access,
    enrollment,
    updates,
    list,
    inspect,
    lookup,
    resolve,
    callProjects,
    callFs,
    callExec,
    openPty,
    writePty,
    resizePty,
    closePty,
    abortActive,
    attach,
    busyCount(wsId) {
      return busyCounts.get(String(wsId || "")) || 0;
    },
    onLinkChange(fn) {
      if (typeof fn !== "function") return () => {};
      linkListeners.add(fn);
      return () => linkListeners.delete(fn);
    },
    close() {
      updates.close();
      for (const entry of [...activePtys.values()]) releasePtyEntry(entry);
      activeExecs.clear();
      for (const socket of sockets) socket.destroy();
      sockets.clear();
    },
  };
}
