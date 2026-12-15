import { createEnrollment } from "./node-enrollment.mjs";
import tls from "node:tls";
import { workspaceItems } from "./sandbox.mjs";
import { channel, credentials, protocol } from "./node-wire.mjs";
import { remoteEngine, forwardTool } from "./remote-engine.mjs";

function fail(status, message) { throw Object.assign(new Error(message), { status }); }

export function createNodeRegistry({ codexEngine, agyEngine, adminService, config, onTitle, db }) {
  const routes = new Map([["nd1", { engines: ["codex", "agy"], local: { codex: codexEngine, agy: agyEngine } }]]);
  const peers = new Map();
  const sockets = new Set();
  let listener;
  if (config) {
    for (const entry of config.nodes) {
      const { id, fingerprint, owners, engines } = entry;
      if (!/^nd[1-9]\d{0,5}$/.test(id) || routes.has(id) || peers.has(fingerprint) ||
          !/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(fingerprint) ||
          !Array.isArray(owners) || !owners.length || owners.some(o => typeof o !== "string" || !o) ||
          !Array.isArray(engines) || !engines.length || engines.some(e => !["agy","codex"].includes(e))) {
        throw new Error("invalid Amadeus node config: " + id);
      }
      const route = { engines, owners, id };
      routes.set(id, route);
      peers.set(fingerprint, route);
    }
    listener = tls.createServer({ ...credentials(config), requestCert: true }, socket => {
      const route = peers.get(socket.getPeerCertificate().fingerprint256);
      if (!route || route.socket || socket.alpnProtocol !== protocol) return socket.destroy();
      attach(route, socket);
    });
    listener.listen(config.port ?? 24786, config.host ?? "127.0.0.1");
  }
  function attach(route, socket) {
    route.socket = socket;
    sockets.add(socket);
    const grants = new Map();
    const link = channel(socket, (method, args) => {
      if (method === "hello" && !route.link) {
        if (!Array.isArray(args?.engines) || socket.destroyed) return socket.destroy();
        const available = (route.onHello ? ["agy", "codex"] : route.engines).filter(e => args.engines.includes(e));
        if (!available.length || args.id !== route.id) return socket.destroy();
        route.onHello?.(available);
        route.link = { ...link, available, grants, onTitle, models: new Map(),
          capacity: Math.max(1, Number(args.capacity) || 1) };
        return true;
      }
      if (method === "tool" && route.link?.grants === grants) return forwardTool(grants, args);
      fail(403, "доступ запрещён");
    }, () => {
      sockets.delete(socket);
      if (route.socket === socket) route.socket = null;
      grants.clear();
      if (route.link?.grants === grants) route.link = null;
    });
  }
  const enrollment = db && createEnrollment({ db, routes, attach, adminService });
  function lookup(owner, id) {
    const route = routes.get(id);
    if (!route || (route.owners && !route.owners.includes(String(owner)))) fail(403, "нет доступа к ноде");
    const engines = (route.link?.available || route.engines).filter(engine =>
      engine === "agy" ? adminService.hasAgyAccess(owner) : (adminService.hasCodexAccess?.(owner) ?? true));
    return { id, online: Boolean(route.local || route.link), engines };
  }
  function resolve({ owner, nodeId, engine }) {
    const node = lookup(owner, nodeId);
    if (!node.engines.includes(engine)) fail(403, "движок недоступен на этой ноде");
    if (!node.online) fail(503, "нода " + nodeId + " недоступна");
    const route = routes.get(nodeId);
    return route.local ? route.local[engine] : remoteEngine(route.link, engine);
  }
  return {
    listener, lookup, resolve, enrollment,
    list(owner) {
      return [...routes].filter(([, r]) => !r.owners || r.owners.includes(String(owner)))
        .map(([id]) => lookup(owner, id)).filter(n => n.engines.length);
    },
    async models(session) { return resolve(session).listModels(); },
    checkWorkspace(id, workspace) {
      if (id !== "nd1" && workspaceItems(workspace).some(w => w.mode === "host")) {
        fail(400, "прямой доступ к хосту недоступен на удалённой ноде");
      }
    },
    close() {
      for (const socket of sockets) socket.destroy();
      listener?.close();
    },
  };
}
