import { createNodeUpdates } from "./node-updates.mjs";
import { createNodeAccess } from "./node-access.mjs";
import { createEnrollment } from "./node-enrollment.mjs";
import tls from "node:tls";
import { workspaceItems } from "./sandbox.mjs";
import { channel, credentials, protocol } from "./node-wire.mjs";
import { remoteEngine, forwardTool, forwardMcpOpen, forwardMcpData, forwardMcpClose } from "./remote-engine.mjs";

function fail(status, message) { throw Object.assign(new Error(message), { status }); }

const KNOWN_ENGINES = ["agy", "codex", "claude"];

export function createNodeRegistry({ codexEngine, agyEngine, claudeEngine = null, adminService, config, onTitle, db, baseOwner }) {
  const coreOnly = process.env.AMADEUS_CORE_ONLY === "1";
  const localEngines = claudeEngine ? ["codex", "agy", "claude"] : ["codex", "agy"];
  const localMap = claudeEngine ? { codex: codexEngine, agy: agyEngine, claude: claudeEngine } : { codex: codexEngine, agy: agyEngine };
  const routes = new Map(coreOnly ? [] : [["nd1", { engines: localEngines, local: localMap }]]);
  const updates = createNodeUpdates(routes);
  const peers = new Map();
  const sockets = new Set();
  const linkListeners = new Set();
  const notifyLinkChange = (id) => {
    for (const fn of linkListeners) {
      try { fn(id); } catch {}
    }
  };
  let listener;
  if (config) {
    const listenHost = config.host ?? "127.0.0.1";
    const isLoopback = listenHost === "127.0.0.1" || listenHost === "::1";
    for (const entry of config.nodes) {
      const { id, fingerprint, owners, engines, trustedNative } = entry;
      const isTrustedNd1 = id === "nd1" && trustedNative === true && !routes.has("nd1") && isLoopback;
      const ownersValid = isTrustedNd1 && (owners === undefined || owners === null)
        ? true
        : Array.isArray(owners) && owners.length > 0 && !owners.some(o => typeof o !== "string" || !o);
      if (!/^nd[1-9]\d{0,5}$/.test(id) || (id === "nd1" && !isTrustedNd1) || routes.has(id) || peers.has(fingerprint) ||
          (trustedNative && !isTrustedNd1) ||
          !/^(?:[A-F0-9]{2}:){31}[A-F0-9]{2}$/.test(fingerprint) ||
          !ownersValid ||
          !Array.isArray(engines) || !engines.length || engines.some(e => !KNOWN_ENGINES.includes(e))) {
        throw new Error("invalid Amadeus node config: " + id);
      }
      const route = {
        engines,
        ...(Array.isArray(owners) && owners.length ? { owners } : {}),
        id,
        ...(isTrustedNd1 ? { trustedNative: true } : {}),
      };
      routes.set(id, route);
      peers.set(fingerprint, route);
    }
    listener = tls.createServer({ ...credentials(config), requestCert: true }, socket => {
      const route = peers.get(socket.getPeerCertificate().fingerprint256);
      if (!route || route.socket || socket.alpnProtocol !== protocol) return socket.destroy();
      attach(route, socket);
    });
    listener.listen(config.port ?? 24786, listenHost);
  }
  function attach(route, socket) {
    route.socket = socket;
    sockets.add(socket);
    const grants = new Map();
    const streams = new Map();
    const link = channel(socket, (method, args, notify) => {
      if (method === "hello" && !route.link) {
        if (!Array.isArray(args?.engines) || socket.destroyed) return socket.destroy();
        if (route.trustedNative ? args.trustedNative !== true : (args.trustedNative || args.sharedStorage)) {
          return socket.destroy();
        }
        const available = (route.onHello ? KNOWN_ENGINES : route.engines).filter(e => args.engines.includes(e));
        if (!available.length || args.id !== route.id) return socket.destroy();
        route.onHello?.(available);
        const nodeVersion = Number.isSafeInteger(args.version) && args.version >= 0 ? args.version : null;
        route.link = { ...link, available, grants, onTitle, models: new Map(),
          version: nodeVersion,
          supportsStage: nodeVersion !== null,
          shared: args.shared === true, legacy: args.shared === undefined,
          trustedNative: Boolean(route.trustedNative),
          sharedStorage: Boolean(route.trustedNative && args.sharedStorage === true),
          flexibleAgy: args.flexibleAgy === true,
          capacity: Math.max(1, Number(args.capacity) || 1) };
        notifyLinkChange(route.id);
        return true;
      }
      if (method === "tool" && route.link?.grants === grants) return forwardTool(grants, args);
      if (method === "mcp-open" && route.link?.grants === grants) return forwardMcpOpen(grants, streams, args, notify);
      if (method === "mcp-data" && route.link?.grants === grants) return forwardMcpData(streams, args);
      if (method === "mcp-close" && route.link?.grants === grants) return forwardMcpClose(streams, args);
      fail(403, "доступ запрещён");
    }, () => {
      sockets.delete(socket);
      if (route.socket === socket) route.socket = null;
      for (const s of [...streams.values()]) s.close();
      streams.clear();
      grants.clear();
      if (route.link?.grants === grants) {
        route.link = null;
        notifyLinkChange(route.id);
      }
    });
  }
  const access = db && createNodeAccess({ db, routes, adminService, baseOwner, updates });
  const enrollment = db && createEnrollment({ db, routes, attach, adminService, access });
  function inspect(owner, id) {
    const route = routes.get(id);
    if (!route) return null;
    const holder = access?.holder(id);
    const available = route.link?.available || route.engines;
    if (holder) {
      if (!access.active(owner) || (route.holder && !access.active(holder))) return null;
      const engines = available.filter(engine => access.permits(owner, id, engine));
      if (!engines.length && owner !== holder && id !== "nd1") return null;
      const online = !!(route.local || (route.link && (owner === holder || route.link.shared)));
      const name = access.nameOf(id);
      return name ? { id, name, online, engines } : { id, online, engines };
    }
    if (route.owners && !route.owners.includes(owner)) return null;
    const engines = available.filter(engine =>
      engine === "agy"
        ? adminService.hasAgyAccess(owner)
        : engine === "claude"
          ? Boolean(adminService.hasClaudeAccess?.(owner))
          : (adminService.hasCodexAccess?.(owner) ?? true));
    return { id, online: Boolean(route.local || route.link), engines };
  }
  function lookup(owner, id) {
    const node = inspect(String(owner), id);
    if (!node) fail(403, "нет доступа к ноде");
    return node;
  }
  function resolve({ owner, nodeId, engine }) {
    const node = lookup(owner, nodeId);
    if (!node.engines.includes(engine)) fail(403, "движок недоступен на этой ноде");
    if (!node.online) fail(503, "нода " + (node.name || nodeId) + " недоступна");
    const route = routes.get(nodeId);
    return route.local ? route.local[engine] : remoteEngine(route.link, engine, owner);
  }
  function listOnlineRoutes() {
    const out = [];
    for (const [id, route] of routes.entries()) {
      if (route.local) {
        out.push({ id, engines: [...route.engines] });
      } else if (route.link) {
        out.push({ id, engines: [...(route.link.available || route.engines)] });
      }
    }
    return out;
  }
  function engineForLimits(nodeId, engine) {
    const route = routes.get(String(nodeId || ""));
    if (!route) return null;
    if (route.local) return route.engines.includes(engine) ? route.local[engine] || null : null;
    if (route.link && (route.link.available || route.engines).includes(engine)) {
      return remoteEngine(route.link, engine, null);
    }
    return null;
  }
  return {
    listener, lookup, inspect, resolve, enrollment, access, updates, listOnlineRoutes, engineForLimits,
    onLinkChange(fn) {
      if (typeof fn !== "function") return () => {};
      linkListeners.add(fn);
      return () => linkListeners.delete(fn);
    },
    agyCeiling(id) {
      const route = routes.get(id);
      const engine = route?.local ? agyEngine : route?.link;
      if (engine?.flexibleAgy) return Infinity;
      return engine?.capacity || engine?.maxConcurrency || (engine?.reserveTurn ? 1 : Infinity);
    },
    isTrustedNative(id) {
      return Boolean(routes.get(String(id || ""))?.trustedNative);
    },
    list(owner) {
      return [...routes.keys()].map(id => inspect(String(owner), id)).filter(n => n?.engines.length);
    },
    async models(session) { return resolve(session).listModels(); },
    checkWorkspace(id, workspace) {
      const route = routes.get(id);
      const allowHost = id === "nd1" && Boolean(route?.local || route?.trustedNative);
      if (!allowHost && workspaceItems(workspace).some(w => w.mode === "host")) {
        fail(400, "прямой доступ к хосту недоступен на удалённой ноде");
      }
    },
    close() {
      updates.close();
      for (const socket of sockets) socket.destroy();
      listener?.close();
    },
  };
}
