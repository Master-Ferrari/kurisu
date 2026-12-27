import { createHash, randomBytes } from "node:crypto";
import {
  allowedOrigins,
  isLanNodesEnabled,
  isPrivateOrLocalHost,
  lanOrigin,
  normalizeOrigin,
  publicOrigin,
} from "./public-origin.mjs";
import { Duplex } from "node:stream";
import { readJsonBody, sendJson } from "./routes/helpers.mjs";

const hash = value => createHash("sha256").update(value).digest("hex");
const random = () => randomBytes(32).toString("base64url");
const ttl = 15 * 60_000;
function fail(status, message) { throw Object.assign(new Error(message), { status }); }

export function createEnrollment({ db, routes, attach, adminService, access }) {
  const sessions = new Map();
  db.exec("CREATE TABLE IF NOT EXISTS node_enrollments (" +
    "num INTEGER PRIMARY KEY, owner TEXT NOT NULL, invite TEXT UNIQUE, expires INTEGER NOT NULL, " +
    "credential TEXT UNIQUE, engines TEXT, revoked INTEGER)");
  const allowed = owner => adminService.getAllowList().includes(owner);
  function register(row) {
    const id = "nd" + row.num;
    if (!Number.isInteger(row.num) || row.num < 1 || routes.has(id)) throw new Error("duplicate node " + id);
    const route = { id, holder: row.owner, engines: row.engines?.split(",") || ["agy", "codex", "claude"],
      onHello(engines) {
        db.prepare("UPDATE node_enrollments SET engines=? WHERE num=?").run(engines.join(","), row.num);
        route.engines = engines;
      } };
    routes.set(id, route);
    return route;
  }
  for (const row of db.prepare("SELECT * FROM node_enrollments WHERE revoked IS NULL").all()) {
    if (!Number.isInteger(row.num) || row.num < 1 || routes.has("nd" + row.num)) throw new Error("reserved node id nd" + row.num);
    if (row.credential) register(row);
  }

  function list(owner) {
    return db.prepare("SELECT num, expires, credential IS NOT NULL AS paired FROM node_enrollments " +
      "WHERE owner=? AND revoked IS NULL AND (credential IS NOT NULL OR expires>?) ORDER BY num DESC")
      .all(owner, Date.now()).map(({ num, expires, paired }) => {
        const id = "nd" + num;
        return { id, name: access.nameOf(id), expires, paired: !!paired, online: !!routes.get(id)?.link };
      });
  }
  function counts() {
    const out = new Map();
    for (const row of db.prepare("SELECT owner, COUNT(*) AS cnt FROM node_enrollments " +
      "WHERE revoked IS NULL AND (credential IS NOT NULL OR expires>?) GROUP BY owner").all(Date.now())) {
      out.set(String(row.owner), Number(row.cnt) || 0);
    }
    return out;
  }
  function revoke(owner, id) {
    const row = db.prepare("UPDATE node_enrollments SET revoked=?, invite=NULL, credential=NULL " +
      "WHERE owner=? AND 'nd'||num=? AND revoked IS NULL RETURNING num").get(Date.now(), owner, id);
    if (!row) fail(404, "нода не найдена");
    const route = routes.get(id);
    access.forgetNode(id);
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

  function admin({ owner, action, id, origin: requestedOrigin }) {
    owner = String(owner);
    if (!allowed(owner)) fail(400, "аккаунт недоступен");
    const lanNodes = isLanNodesEnabled();
    const availableOrigins = getAvailableOrigins();
    let invitation;
    if (action === "issue") {
      let targetOrigin = "";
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
          lanNodes &&
          normUrl.protocol === "http:" &&
          isPrivateOrLocalHost(normUrl.hostname);
        if (!inAvailable && !isCustomLan) {
          fail(400, "адрес не входит в разрешённые адреса core");
        }
        targetOrigin = normalized;
      } else {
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
        targetOrigin = pubUrl.origin;
      }
      const token = "node_" + random();
      let num = db.prepare("SELECT coalesce(max(num),0)+1 AS next FROM node_enrollments").get().next;
      while (routes.has("nd" + num)) num++;
      if (num > 999999) fail(409, "исчерпаны номера нод");
      db.prepare("INSERT INTO node_enrollments (num,owner,invite,expires) VALUES (?,?,?,?)")
        .run(num, owner, hash(token), Date.now() + ttl);
      // A fragment stays out of HTTP access logs if the invitation is opened in a browser.
      invitation = targetOrigin + "/#" + token;
    } else if (action === "revoke") revoke(owner, String(id));
    else if (action !== "list") fail(400, "неизвестное действие");
    return { nodes: list(owner), invitation, availableOrigins, lanNodesEnabled: lanNodes };
  }

  async function http(req, res, path) {
    if (path === "/app/node/v4/pair") {
      const { token, key } = (await readJsonBody(req, 2048)) || {};
      if (!/^node_[\w-]{43}$/.test(String(token)) || !/^[\w-]{43}$/.test(String(key)) ||
          typeof token !== "string" || typeof key !== "string") fail(400, "неверный формат приглашения");
      const row = db.prepare("SELECT * FROM node_enrollments WHERE invite=? AND expires>? AND revoked IS NULL")
        .get(hash(token), Date.now());
      if (!row || !allowed(row.owner)) fail(403, "приглашение недействительно или истекло");
      // Only a retry from the same installation may recover a lost response.
      const credential = hash(key);
      if (row.credential && row.credential !== credential) fail(403, "приглашение уже использовано");
      if (!row.credential) {
        if (db.prepare("SELECT 1 FROM node_enrollments WHERE credential=?").get(credential)) fail(409, "ключ уже используется");
        db.prepare("UPDATE node_enrollments SET credential=? WHERE num=?").run(credential, row.num);
        register(row);
      }
      return sendJson(res, 200, { id: "nd" + row.num, owner: row.owner });
    }
    const key = /^Bearer ([\w-]{43})$/.exec(req.headers.authorization || "")?.[1];
    if (!key) fail(403, "нужен ключ ноды");
    if (path === "/app/node/v4/connect") {
      const row = db.prepare("SELECT num, owner FROM node_enrollments WHERE credential=? AND revoked IS NULL").get(hash(key));
      const route = row && routes.get("nd" + row.num);
      if (!route || !allowed(row.owner)) fail(403, "доступ к ноде закрыт");
      if (route.socket) fail(409, "нода уже подключена");
      // Stream server packets downstream. A different per-connection key binds
      // ordered uploads to this socket, even after the node reconnects.
      const session = random();
      let timer;
      const socket = new Duplex({
        read() {},
        write(bytes, encoding, cb) { res.write(bytes, cb); },
        destroy(error, cb) {
          sessions.delete(session);
          clearTimeout(timer);
          res.end();
          cb(error);
        },
      });
      socket.setTimeout = (ms, close) => { timer = setTimeout(close, ms); };
      sessions.set(session, { socket, touch: () => timer.refresh(), sequence: 0 });
      res.on("close", () => socket.destroy());
      res.on("error", () => socket.destroy());
      res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no", "X-Node-Session": session });
      res.write("\n");
      attach(route, socket);
      return;
    }
    if (path !== "/app/node/v4/data") fail(404, "неизвестный маршрут");
    const session = sessions.get(key);
    if (!session) fail(403, "соединение закрыто");
    const size = Number(req.headers["content-length"]);
    if (!Number.isInteger(size) || size < 1 || size > 1024 * 1024) fail(413, "неверный размер пакета");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    if (session.socket.destroyed || String(session.sequence) !== req.headers["x-node-sequence"]) {
      fail(409, "неверный порядок пакетов");
    }
    session.sequence++;
    session.touch();
    session.socket.push(Buffer.concat(chunks));
    res.writeHead(204).end();
  }
  return { http, admin, counts, suspend(owner) {
    access.forgetAccount(owner);
    for (const { id } of list(owner)) routes.get(id)?.socket?.destroy();
  }, revokeOwner(owner) {
    access.forgetAccount(owner);
    for (const { id } of list(owner)) revoke(owner, id);
  } };
}
