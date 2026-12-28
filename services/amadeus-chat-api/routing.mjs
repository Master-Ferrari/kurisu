import fs from "node:fs";
import path from "node:path";

import {
  defaultRoutingConfig,
  evaluateRouting,
  normalizeRoutingConfig,
  ROUTING_ENGINES,
} from "./public/modules/routing-engine.js";

function atomicWriteJson(filePath, data, mode = 0o600) {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", { mode });
  fs.renameSync(tmp, filePath);
}

export function createRoutingStore({ filePath = null, clock = Date.now } = {}) {
  let config = defaultRoutingConfig(0);

  if (filePath && fs.existsSync(filePath)) {
    try {
      const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
      config = normalizeRoutingConfig(parsed, { fallbackToDefault: true });
    } catch {
      config = defaultRoutingConfig(0);
    }
  }

  function persist() {
    if (!filePath) return;
    atomicWriteJson(filePath, config);
  }

  function getConfig() {
    return normalizeRoutingConfig(config, { fallbackToDefault: false });
  }

  function updateConfig(raw) {
    const next = normalizeRoutingConfig(raw, { fallbackToDefault: false, now: clock() });
    next.updatedAt = Number(clock()) || Date.now();
    config = next;
    persist();
    return getConfig();
  }

  function buildSnapshot({ owner = "", nodes = null, nodeLimitHistory = null, includeAllNodes = false } = {}) {
    if (!nodes) return [];
    let nodeList = [];
    if (includeAllNodes && typeof nodes.access?.listFor === "function") {
      // Admin preview sees all managed nodes + their configured engines
      const managed = nodes.access.listFor(owner) || [];
      const userList = typeof nodes.list === "function" ? (nodes.list(owner) || []) : [];
      const userById = new Map(userList.map((n) => [n.id, n]));
      const seen = new Set();
      for (const n of managed) {
        if (!n?.id || seen.has(n.id)) continue;
        seen.add(n.id);
        const uNode = userById.get(n.id);
        nodeList.push({
          id: n.id,
          name: n.name || uNode?.name || n.id,
          online: Boolean(n.online),
          mine: Boolean(uNode?.mine ?? n.mine),
          engines: Array.isArray(n.engines) && n.engines.length
            ? n.engines.filter((e) => ROUTING_ENGINES.includes(e))
            : (Array.isArray(uNode?.engines) ? uNode.engines.filter((e) => ROUTING_ENGINES.includes(e)) : []),
        });
      }
      for (const uNode of userList) {
        if (!uNode?.id || seen.has(uNode.id)) continue;
        seen.add(uNode.id);
        nodeList.push(uNode);
      }
    } else if (typeof nodes.list === "function") {
      nodeList = nodes.list(owner) || [];
    }

    const candidates = [];
    for (const node of nodeList) {
      if (!node?.id) continue;
      const latest = nodeLimitHistory?.getLatestRemaining
        ? nodeLimitHistory.getLatestRemaining(node.id)
        : null;
      const engines = Array.isArray(node.engines)
        ? node.engines.filter((e) => ROUTING_ENGINES.includes(e))
        : [];
      for (const engine of engines) {
        let remainingPercent = null;
        if (latest) {
          if (engine === "agy") {
            const pAgy = latest.agy;
            const pClaude = latest.agy_claude;
            remainingPercent = pAgy !== null && pAgy !== undefined
              ? pAgy
              : (pClaude !== null && pClaude !== undefined ? pClaude : null);
          } else if (latest[engine] !== null && latest[engine] !== undefined) {
            remainingPercent = latest[engine];
          }
        }
        candidates.push({
          nodeId: node.id,
          nodeName: node.name || node.id,
          online: Boolean(node.online),
          mine: Boolean(node.mine),
          engine,
          remainingPercent,
        });
      }
    }
    return candidates;
  }

  function resolveRoute({
    owner = "",
    nodes = null,
    nodeLimitHistory = null,
    fixedNodeId = "",
    fixedEngine = "",
    overrides = null,
    random = Math.random,
    includeAllNodes = false,
  } = {}) {
    const snapshot = buildSnapshot({ owner, nodes, nodeLimitHistory, includeAllNodes });
    return evaluateRouting(config, snapshot, {
      fixedNodeId,
      fixedEngine,
      overrides,
      random,
    });
  }

  return {
    getConfig,
    updateConfig,
    buildSnapshot,
    resolveRoute,
  };
}
