import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import net from "node:net";
import path from "node:path";
import { pipeline } from "node:stream/promises";

import { buildCreatedFileDiff, computeUnifiedDiff } from "./diff-utils.mjs";
import { createPcScheduler } from "./pc-scheduler.mjs";
import { guessMediaKind, guessMime } from "./media-store.mjs";
import { isBuiltinAmadeusMcp, normalizeSessionMcps, normalizeWsRelPath, workspaceItems } from "./sandbox.mjs";
import { isValidOwner } from "./user-scope.mjs";
import { shortDescription } from "./public/modules/mcp-descriptions.js";

const BLOCKED_PC_BASENAME_RE = /^(openclaw\.json.*|\.env.*|id_rsa.*|id_ed25519.*|.*\.(key|pem|p12|pfx)|authorized_keys|shadow|passwd)$/i;
const BLOCKED_PC_SEGMENT_RE = /(?:^|\/)(\.ssh|\.gnupg|credentials)(?:\/|$)/i;

const DEFAULT_MOUNTS_ROOT =
  process.env.AMADEUS_MOUNTS_ROOT || "/run/amadeus-workspaces";
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const SHARE_ID_RE = /^(?:folder1|s_[a-f0-9]{8,24})$/;
const MCP_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;

function normPcLocalPath(p) {
  const s = String(p || "").trim().replace(/[\\/]+$/, "").replace(/\\/g, "/");
  return /^[a-zA-Z]:/.test(s) ? s.toLowerCase() : s;
}
const RESERVED_MCP_NAMES = new Set(["amadeus", "pc"]);
const SKIP_DIRS = new Set([
  ".git",
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".next",
  "dist",
  "build",
  "target",
  ".cache",
  ".idea",
]);

const MAX_READ_BYTES = 128 * 1024;
const MAX_READ_LINES = 400;
const MAX_WRITE_BYTES = 512 * 1024;
const MAX_DIFF_SNAPSHOT_BYTES = 128 * 1024;
const MAX_LIST_ENTRIES = 200;
const MAX_SEARCH_MATCHES = 50;
const MAX_SEARCH_FILES = 250;
const MAX_SEARCH_FILE_BYTES = 512 * 1024;
const MAX_EXEC_CMD_BYTES = 4096;
const MAX_EXEC_OUT_CHARS = 32 * 1024;
const MAX_CONTEXT_DOC_CHARS = 6000;
const MAX_TRANSFER_FILES = 500;
const MAX_TRANSFER_BYTES = 200 * 1024 * 1024;
const MAX_TRANSFER_DEPTH = 24;

function withTimeout(promise, ms, label = "operation") {
  let timer;
  return Promise.race([
    promise.finally(() => clearTimeout(timer)),
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
      timer.unref?.();
    }),
  ]);
}

function isInsideRoot(rootReal, targetPath) {
  const rel = path.relative(rootReal, targetPath);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

async function safeResolvePath(rootReal, relPath = ".", { allowMissing = false } = {}) {
  if (typeof relPath !== "string") throw new Error("Path must be a string");
  const normalized = relPath.trim() === "" ? "." : relPath.replace(/\\/g, "/");
  if (normalized.includes("\0")) throw new Error("Invalid null byte in path");
  if (path.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) {
    throw new Error("Absolute paths are not allowed; use paths relative to the mounted project root");
  }
  const candidate = path.resolve(rootReal, normalized);
  if (!isInsideRoot(rootReal, candidate)) throw new Error("Path escapes the mounted Amadeus project root");
  try {
    const realTarget = await fsp.realpath(candidate);
    if (!isInsideRoot(rootReal, realTarget)) throw new Error("Symlink escapes mounted project root");
    return realTarget;
  } catch (err) {
    if (!allowMissing || err?.code !== "ENOENT") throw err;
    let probe = path.dirname(candidate);
    const missing = [path.basename(candidate)];
    while (true) {
      try {
        const realParent = await fsp.realpath(probe);
        if (!isInsideRoot(rootReal, realParent)) throw new Error("Parent escapes mounted project root");
        return path.join(realParent, ...missing.reverse());
      } catch (e) {
        if (e?.code !== "ENOENT") throw e;
        const next = path.dirname(probe);
        if (next === probe) throw new Error("Cannot resolve parent directory");
        missing.push(path.basename(probe));
        probe = next;
      }
    }
  }
}

async function readSmallUtf8Safe(filePath, maxBytes = MAX_DIFF_SNAPSHOT_BYTES) {
  try {
    const st = await fsp.stat(filePath);
    if (!st.isFile()) return { existed: false, content: null };
    if (st.size > maxBytes) return { existed: true, content: null };
    const buf = await fsp.readFile(filePath);
    if (buf.subarray(0, 1024).includes(0)) return { existed: true, content: null };
    return { existed: true, content: buf.toString("utf8") };
  } catch {
    return { existed: false, content: null };
  }
}

// Relay binding IDs survive reconnects. A hostname alone can identify a legacy
// workspace only when exactly one online device has that name.
export function findOnlinePc(devices, { bindingId, deviceId, deviceLabel }) {
  if (bindingId) return devices.find(d => d.binding === bindingId || (!d.binding && d.id === bindingId));
  if (deviceId) return devices.find(d => d.id === deviceId);
  const label = String(deviceLabel || "").trim().toLowerCase();
  const matches = label ? devices.filter(d => String(d.label || "").trim().toLowerCase() === label) : devices;
  return matches.length === 1 ? matches[0] : undefined;
}

export function createPcWorkspaceProxy({
  pilot = null,
  mountsRoot = DEFAULT_MOUNTS_ROOT,
  deviceCacheTtlMs = 2500,
  pcApprovals = null,
  pluginMcps = null,
  workspaces = null,
  isSessionReadOnly = null,
  isSessionAutoApproved = null,
  onFileDiff = null,
  isSessionActive = null,
  getSessionWorkspace = null,
} = {}) {
  /** @type {Map<string, object>} sha256(token) -> scope */
  const tokenScopes = new Map();
  /** @type {Map<string, string>} scopeKey -> rawToken */
  const scopeToToken = new Map();
  /** @type {Map<string, Set<string>>} leaseId -> Set<tokenHash> */
  const leaseTokens = new Map();
  /** @type {Map<string, { at: number, devices: Array<object> }>} owner -> cached device list */
  const devicesCache = new Map();

  const schedule = createPcScheduler();
  const lockFiles = createPcScheduler();
  const digest = data => crypto.createHash("sha256").update(data).digest("hex");
  const ioSlots = device => ["io:" + device, 8];
  const effectiveReadOnly = (scope) =>
    Boolean(scope?.readOnly || (scope?.sessionKey && isSessionReadOnly?.(scope.sessionKey)));

  function guard(scope) {
    scope.signal?.throwIfAborted();
    const stale = staleWorkspace(scope);
    if (stale) return stale;
    if (scope.mutating && effectiveReadOnly(scope)) {
      return { ok: false, readOnlyBlocked: true, error: "режим «только чтение» включён для этого чата" };
    }
    return null;
  }

  // Use native paths to cover nested shares and case aliases on Windows.
  function fileKey(ws, target) {
    if (!ws.localPath) return target;
    const rel = path.relative(ws.rootReal, target);
    const local = path.posix.join(ws.localPath.replaceAll("\\", "/"), rel);
    return ws.deviceKey + ":" + local.normalize("NFC").toLowerCase();
  }

  function withFile(scope, ws, target, exclusive, fn) {
    return lockFiles(scope.sessionKey, [[fileKey(ws, target), 8, exclusive ? 8 : 1]],
      scope.signal, () => guard(scope) ?? fn());
  }

  function hashToken(raw) {
    return crypto.createHash("sha256").update(String(raw || "")).digest("hex");
  }

  function mintToken({
    owner,
    sessionKey = "",
    purpose = "pc",
    workspaceKey = "",
    bindingId = "",
    deviceId = "",
    deviceLabel = "",
    localPath = "",
    shareId = "",
    name = "",
    pcs = null,
    workspaces: scopeWorkspaces = null,
    vmRoot = "",
    hostEnabled = false,
    hostCwd = "",
    transferEnabled = false,
    readOnly = false,
    autoApprove = false,
    pluginToolsEnabled = false,
    clientToolsEnabled = false,
    pageToolsEnabled = false,
    mcpName = "",
    leaseId = "",
    requireActiveTurn = false,
  } = {}) {
    const ownerStr = String(owner || "").trim();
    if (!isValidOwner(ownerStr)) throw new Error("Invalid owner for PC token");
    const leaseIdStr = String(leaseId || "").trim();
    const normalizedWorkspaces = Array.isArray(scopeWorkspaces) && scopeWorkspaces.length
      ? scopeWorkspaces.map((w, i) => {
          const wsId = String(w?.wsId || "").trim();
          const relPath = normalizeWsRelPath(w?.relPath ?? ".") || ".";
          return {
            alias: String(w?.alias || wsId || `ws${i + 1}`).trim(),
            wsId,
            relPath,
            name: String(w?.name || (relPath === "." ? "projects" : relPath.split("/").pop())).trim(),
            label: String(w?.label || wsId).trim(),
          };
        }).filter((w) => /^ws[1-9]\d{0,5}$/.test(w.wsId))
      : [];
    const normalizedPcs = Array.isArray(pcs)
      ? pcs.map((p, i) => ({
          alias: String(p.alias || `pc${i + 1}`).trim(),
          bindingId: String(p.bindingId || "").trim(),
          deviceId: String(p.deviceId || "").trim(),
          deviceLabel: String(p.deviceLabel || "").trim(),
          localPath: String(p.localPath || "").trim(),
          shareId: String(p.shareId || "").trim(),
          name: String(p.name || "").trim(),
        }))
      : purpose === "pc" && normalizedWorkspaces.length === 0
        ? [{
            alias: "pc1",
            bindingId: String(bindingId || "").trim(),
            deviceId: String(deviceId || "").trim(),
            deviceLabel: String(deviceLabel || "").trim(),
            localPath: String(localPath || "").trim(),
            shareId: String(shareId || "").trim(),
            name: String(name || "").trim(),
          }]
        : [];
    const scope = {
      owner: ownerStr,
      purpose,
      workspaceKey,
      sessionKey: String(sessionKey || "").trim(),
      bindingId: String(bindingId || normalizedPcs[0]?.bindingId || "").trim(),
      deviceId: String(deviceId || normalizedPcs[0]?.deviceId || "").trim(),
      deviceLabel: String(deviceLabel || normalizedPcs[0]?.deviceLabel || "").trim(),
      localPath: String(localPath || normalizedPcs[0]?.localPath || "").trim(),
      shareId: String(shareId || normalizedPcs[0]?.shareId || "").trim(),
      name: String(name || normalizedPcs[0]?.name || normalizedWorkspaces[0]?.name || "").trim(),
      mcpName: String(mcpName || "").trim().toLowerCase(),
      pcs: normalizedPcs,
      workspaces: normalizedWorkspaces,
      vmRoot: String(vmRoot || "").trim(),
      hostEnabled: Boolean(hostEnabled),
      hostCwd: String(hostCwd || "").trim(),
      transferEnabled: Boolean(transferEnabled),
      readOnly: Boolean(readOnly),
      autoApprove: Boolean(autoApprove),
      pluginToolsEnabled: Boolean(pluginToolsEnabled),
      clientToolsEnabled: Boolean(clientToolsEnabled),
      pageToolsEnabled: Boolean(pageToolsEnabled),
      leaseId: leaseIdStr,
      requireActiveTurn: Boolean(requireActiveTurn),
    };
    const scopeKey = leaseIdStr ? "" : JSON.stringify([
      scope.purpose,
      scope.workspaceKey,
      scope.owner,
      scope.sessionKey,
      scope.bindingId,
      scope.deviceId,
      scope.shareId,
      scope.localPath,
      scope.mcpName,
      scope.pcs,
      scope.workspaces,
      scope.vmRoot,
      scope.hostEnabled,
      scope.hostCwd,
      scope.transferEnabled,
      scope.readOnly,
      scope.autoApprove,
      scope.pluginToolsEnabled,
      scope.clientToolsEnabled,
      scope.pageToolsEnabled,
      scope.requireActiveTurn,
    ]);
    if (scopeKey) {
      const existingRaw = scopeToToken.get(scopeKey);
      if (existingRaw && tokenScopes.has(hashToken(existingRaw))) {
        tokenScopes.set(hashToken(existingRaw), scope);
        return existingRaw;
      }
    }
    if (tokenScopes.size > 2048) {
      const oldestKey = tokenScopes.keys().next().value;
      if (oldestKey) {
        const evicted = tokenScopes.get(oldestKey);
        tokenScopes.delete(oldestKey);
        if (evicted?.leaseId) {
          const set = leaseTokens.get(evicted.leaseId);
          if (set) {
            set.delete(oldestKey);
            if (set.size === 0) leaseTokens.delete(evicted.leaseId);
          }
        }
      }
    }
    const rawToken = crypto.randomBytes(32).toString("hex");
    const tokenHash = hashToken(rawToken);
    tokenScopes.set(tokenHash, scope);
    if (leaseIdStr) {
      let set = leaseTokens.get(leaseIdStr);
      if (!set) {
        set = new Set();
        leaseTokens.set(leaseIdStr, set);
      }
      set.add(tokenHash);
    } else if (scopeKey) {
      scopeToToken.set(scopeKey, rawToken);
    }
    return rawToken;
  }

  function revokeLease(leaseId) {
    const id = String(leaseId || "").trim();
    if (!id) return 0;
    const hashes = leaseTokens.get(id);
    if (!hashes) return 0;
    leaseTokens.delete(id);
    let removed = 0;
    for (const h of hashes) {
      if (tokenScopes.delete(h)) removed += 1;
    }
    return removed;
  }

  function revokeToken(rawToken) {
    const h = hashToken(rawToken);
    const scope = tokenScopes.get(h);
    if (!scope) return false;
    tokenScopes.delete(h);
    if (scope.leaseId) {
      const set = leaseTokens.get(scope.leaseId);
      if (set) {
        set.delete(h);
        if (set.size === 0) leaseTokens.delete(scope.leaseId);
      }
    }
    return true;
  }

  function verifyAuthHeader(authHeader) {
    const raw = String(authHeader || "").trim();
    const m = raw.match(/^Bearer\s+([a-f0-9]{64})$/i);
    if (!m) return null;
    const scope = tokenScopes.get(hashToken(m[1])) || null;
    if (!scope) return null;
    if (scope.requireActiveTurn) {
      if (!scope.sessionKey || typeof isSessionActive !== "function" || !isSessionActive(scope.sessionKey)) {
        return null;
      }
    }
    return scope;
  }

  function invalidateOwnerCache(owner) {
    devicesCache.delete(String(owner || ""));
  }

  async function listOwnerDevices(owner, { forceRefresh = false } = {}) {
    const ownerStr = String(owner || "");
    const now = Date.now();
    const cached = devicesCache.get(ownerStr);
    if (!forceRefresh && cached && now - cached.at < deviceCacheTtlMs) {
      return { ok: true, devices: cached.devices, consoleDevices: cached.consoleDevices };
    }
    if (typeof pilot !== "function") {
      return { ok: false, error: "Amadeus relay unavailable", devices: [], consoleDevices: [] };
    }
    try {
      const res = await withTimeout(pilot({ action: "devices", user: ownerStr }), 6000, "pilot devices");
      const list = Array.isArray(res?.devices) ? res.devices : [];
      const consoleList = Array.isArray(res?.consoleDevices) ? res.consoleDevices : list;
      devicesCache.set(ownerStr, { at: Date.now(), devices: list, consoleDevices: consoleList });
      return { ok: true, devices: list, consoleDevices: consoleList };
    } catch (err) {
      return { ok: false, error: `Amadeus relay unavailable: ${err?.message || err}`, devices: [], consoleDevices: [] };
    }
  }

  function sanitizeDeviceMcps(raw) {
    if (!Array.isArray(raw)) return [];
    const seen = new Set();
    const out = [];
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const name = String(item.name || "").trim().toLowerCase();
      const transport = String(item.transport || "stdio").trim().toLowerCase();
      if (!MCP_NAME_RE.test(name) || RESERVED_MCP_NAMES.has(name)) continue;
      if (transport !== "stdio" && transport !== "http") continue;
      if (seen.has(name)) continue;
      seen.add(name);
      const description = shortDescription(item.description);
      out.push({ name, transport, ...(description && { description }) });
      if (out.length >= 32) break;
    }
    return out;
  }

  async function listAvailableMcps(owner, { forceRefresh = true } = {}) {
    if (!isValidOwner(owner)) return [];
    const res = await listOwnerDevices(owner, { forceRefresh });
    const pool = res.consoleDevices?.length ? res.consoleDevices : res.devices;
    return pool.filter(dev => dev?.id && UUID_RE.test(dev.id)).flatMap(dev =>
      sanitizeDeviceMcps(dev.mcps).map(({ name, description }) => ({
        name, description, deviceId: dev.id, deviceLabel: String(dev.label || "ПК").trim(),
        bindingId: UUID_RE.test(dev.binding || "") ? dev.binding : "",
      }))
    );
  }

  async function resolveClientDeviceMcps(owner, clientDeviceId) {
    const ownerStr = String(owner || "").trim();
    const devKey = String(clientDeviceId || "").trim();
    if (!isValidOwner(ownerStr) || !devKey || !UUID_RE.test(devKey)) return null;
    const res = await listOwnerDevices(ownerStr, { forceRefresh: true });
    if (!res.ok) return null;
    const pool = res.consoleDevices?.length ? res.consoleDevices : res.devices;
    const dev = pool.find((d) => d.id === devKey || (d.binding && d.binding === devKey));
    if (!dev || !dev.id || !UUID_RE.test(dev.id)) return null;
    const mcps = sanitizeDeviceMcps(dev.mcps);
    if (!mcps.length) return null;
    return {
      bindingId: String(dev.binding || "").trim(),
      deviceId: dev.id,
      deviceLabel: String(dev.label || "ПК").trim(),
      mcps,
    };
  }

  async function resolveSessionMcps(owner, selectedMcps, sessionKey = "") {
    const ownerStr = String(owner || "").trim();
    const wanted = normalizeSessionMcps(selectedMcps).filter((item) => !isBuiltinAmadeusMcp(item));
    if (!isValidOwner(ownerStr) || !wanted.length) {
      return { active: [], offline: [] };
    }
    const res = wanted.some(item => !item.bindingId.startsWith("plugin:"))
      ? await listOwnerDevices(ownerStr, { forceRefresh: true }) : { ok: false };
    const pool = res.ok
      ? (res.consoleDevices?.length ? res.consoleDevices : res.devices)
      : [];
    const active = [];
    const offline = [];
    for (const item of wanted) {
      if (item.bindingId.startsWith("plugin:")) {
        const entry = pluginMcps?.resolve(ownerStr, item, sessionKey);
        if (entry) active.push(entry);
        else offline.push({ ...item, reason: "offline" });
        continue;
      }
      const dev = findOnlinePc(pool, {
        bindingId: item.bindingId,
        deviceId: item.deviceId,
        deviceLabel: item.deviceLabel,
      });
      if (!dev || !dev.id || !UUID_RE.test(dev.id)) {
        offline.push({
          bindingId: item.bindingId,
          deviceId: item.deviceId,
          deviceLabel: item.deviceLabel || "ПК",
          name: item.name,
          reason: "offline",
        });
        continue;
      }
      const devMcps = sanitizeDeviceMcps(dev.mcps);
      const found = devMcps.find((m) => m.name === item.name);
      if (!found) {
        offline.push({
          bindingId: String(dev.binding || item.bindingId || "").trim(),
          deviceId: dev.id,
          deviceLabel: String(dev.label || item.deviceLabel || "ПК").trim(),
          name: item.name,
          reason: "not_configured",
        });
        continue;
      }
      active.push({
        bindingId: String(dev.binding || item.bindingId || "").trim(),
        deviceId: dev.id,
        deviceLabel: String(dev.label || item.deviceLabel || "ПК").trim(),
        name: found.name,
        transport: found.transport,
      });
    }
    return { active, offline };
  }

  function connectMcpUnixSocket(sockPath, mcpName, timeoutMs = 12_000) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (val) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(val);
      };
      const socket = net.createConnection(sockPath);
      const timer = setTimeout(() => {
        socket.destroy();
        done({ ok: false, status: 504, error: `Local MCP "${mcpName}" timed out during startup.` });
      }, timeoutMs);
      timer.unref?.();

      let greeting = Buffer.alloc(0);
      const onError = (err) => {
        socket.destroy();
        done({ ok: false, status: 502, error: `MCP socket unavailable: ${err?.message || "error"}` });
      };
      const onClose = () => {
        done({ ok: false, status: 502, error: `Local MCP "${mcpName}" closed before ready.` });
      };
      const onData = (chunk) => {
        greeting = Buffer.concat([greeting, chunk]);
        const nl = greeting.indexOf(10);
        if (nl < 0) {
          if (greeting.length > 512) {
            socket.destroy();
            done({ ok: false, status: 502, error: "Invalid MCP bridge handshake." });
          }
          return;
        }
        const statusLine = greeting.subarray(0, nl).toString("utf8").trim();
        const extraHead = greeting.subarray(nl + 1);
        socket.off("data", onData);
        socket.off("error", onError);
        socket.off("close", onClose);
        if (statusLine !== "ok") {
          socket.destroy();
          const msg = statusLine.startsWith("err:") ? statusLine.slice(4).trim() : statusLine || "MCP rejected";
          done({ ok: false, status: 502, error: msg });
          return;
        }
        done({ ok: true, socket, extraHead });
      };

      socket.once("connect", () => {
        socket.write(`${mcpName}\n`);
      });
      socket.on("data", onData);
      socket.once("error", onError);
      socket.once("close", onClose);
    });
  }

  async function openUserMcpSocket(scope, { timeoutMs = 12_000 } = {}) {
    if (!scope || scope.purpose !== "pc-mcp" || !isValidOwner(scope.owner)) {
      return { ok: false, status: 403, error: "Unauthorized MCP scope." };
    }
    const mcpName = String(scope.mcpName || "").trim().toLowerCase();
    if (!MCP_NAME_RE.test(mcpName) || RESERVED_MCP_NAMES.has(mcpName)) {
      return { ok: false, status: 400, error: "Invalid MCP name." };
    }
    const findDev = async (forceRefresh) => {
      const res = await listOwnerDevices(scope.owner, { forceRefresh });
      if (!res.ok) return { error: res.error || "Relay unavailable" };
      const pool = res.consoleDevices?.length ? res.consoleDevices : res.devices;
      const dev =
        (scope.bindingId && pool.find((d) => d.binding === scope.bindingId)) ||
        (scope.deviceId && pool.find((d) => d.id === scope.deviceId)) ||
        null;
      return { dev };
    };
    let { dev, error } = await findDev(false);
    if (!dev && !error) {
      ({ dev, error } = await findDev(true));
    }
    if (error) return { ok: false, status: 503, error };
    if (!dev || !dev.id || !UUID_RE.test(dev.id)) {
      return { ok: false, status: 503, error: "Desktop PC is offline." };
    }
    const mcps = sanitizeDeviceMcps(dev.mcps);
    if (!mcps.some((m) => m.name === mcpName)) {
      return { ok: false, status: 403, error: `MCP "${mcpName}" is disabled or not configured on this PC.` };
    }
    const sockPath = path.join(mountsRoot, dev.id, "mcp.sock");
    let conn = await connectMcpUnixSocket(sockPath, mcpName, timeoutMs);
    if (!conn.ok && conn.status === 502) {
      // Retry once with refreshed device list in case PC reconnected with a new deviceId
      const retry = await findDev(true);
      if (retry.dev && retry.dev.id && UUID_RE.test(retry.dev.id) && retry.dev.id !== dev.id) {
        conn = await connectMcpUnixSocket(path.join(mountsRoot, retry.dev.id, "mcp.sock"), mcpName, timeoutMs);
      }
    }
    return conn;
  }

  async function resolveLiveWorkspace(scope, { forceRefresh = false, timeoutMs = 4500 } = {}) {
    if (!scope || !isValidOwner(scope.owner)) {
      return { ok: false, connected: false, error: "Invalid owner scope." };
    }
    const devRes = await listOwnerDevices(scope.owner, { forceRefresh });
    if (!devRes.ok) {
      return { ok: false, connected: false, error: devRes.error, onlineNames: [] };
    }
    const list = devRes.devices;
    const onlineNames = list.map((d) => d.label || d.id?.slice(0, 8)).filter(Boolean);
    if (!list.length) {
      return {
        ok: false,
        connected: false,
        wantedLabel: scope.deviceLabel || scope.name || "ПК",
        onlineNames: [],
        error: "No Amadeus desktop workspace is currently online for this user.",
      };
    }
    const dev = findOnlinePc(list, scope);
    if (!dev) {
      return {
        ok: false,
        connected: false,
        wantedLabel: scope.deviceLabel || scope.name || "ПК",
        onlineNames,
        error: "The selected PC is offline or ambiguous. Select a device in the workspace menu.",
      };
    }
    if (!dev?.id || !UUID_RE.test(dev.id)) {
      return { ok: false, connected: false, error: "Invalid device ID from relay.", onlineNames };
    }
    const devDir = path.join(mountsRoot, dev.id);
    const sockPath = path.join(devDir, "powershell.sock");
    let projectDir = path.join(devDir, "project");
    let shareId = "";
    let matchedShare = Array.isArray(dev.shares) ? dev.shares[0] || null : null;

    if (dev.multiShare === true) {
      const validShares = (Array.isArray(dev.shares) ? dev.shares : []).filter(
        (s) => s && typeof s.id === "string" && SHARE_ID_RE.test(s.id)
      );
      if (!validShares.length) {
        return {
          ok: false,
          connected: false,
          wantedLabel: dev.label || scope.deviceLabel || "ПК",
          onlineNames,
          error: `На ПК ${dev.label || ""} не открыта ни одна папка. Выбери папку в настройках среды чата.`,
        };
      }
      const wantShareId = String(scope.shareId || "").trim();
      const wantLocal = normPcLocalPath(scope.localPath);
      matchedShare =
        (wantShareId && validShares.find((s) => s.id === wantShareId)) ||
        (!wantShareId && wantLocal && validShares.find((s) => normPcLocalPath(s.localPath) === wantLocal)) ||
        null;
      if (!matchedShare && (wantShareId || wantLocal)) {
        if (!forceRefresh) {
          invalidateOwnerCache(scope.owner);
          return resolveLiveWorkspace(scope, { forceRefresh: true, timeoutMs });
        }
        return {
          ok: false,
          connected: false,
          wantedLabel: dev.label || scope.deviceLabel || "ПК",
          onlineNames,
          error: `Папка "${scope.name || scope.localPath || wantShareId}" сейчас не подключена на ПК (${dev.label || "ПК"}). Открой чат на этом ПК или выбери папку в настройках среды.`,
        };
      }
      if (!matchedShare) {
        const wantName = String(scope.name || "").trim().toLowerCase();
        const byName = wantName ? validShares.filter((s) => String(s.name || "").trim().toLowerCase() === wantName) : [];
        matchedShare = byName.length === 1 ? byName[0] : validShares[0];
      }
      shareId = matchedShare.id;
      projectDir = path.join(devDir, "project", shareId);
    }

    try {
      const rootReal = await withTimeout(
        (async () => {
          const st = await fsp.stat(projectDir);
          if (!st.isDirectory()) throw new Error("not a directory");
          return await fsp.realpath(projectDir);
        })(),
        timeoutMs,
        "PC mount check"
      );
      return {
        ok: true,
        connected: true,
        deviceId: dev.id,
        deviceKey: dev.binding || dev.id,
        deviceLabel: dev.label || scope.deviceLabel || "ПК",
        folderName: matchedShare?.name || scope.name || "project",
        localPath: matchedShare?.localPath || scope.localPath || "",
        shareId,
        rootReal,
        sockPath,
        onlineNames,
      };
    } catch (err) {
      if (!forceRefresh) {
        invalidateOwnerCache(scope.owner);
        return resolveLiveWorkspace(scope, { forceRefresh: true, timeoutMs });
      }
      return {
        ok: false,
        connected: false,
        wantedLabel: dev.label || scope.deviceLabel || scope.name || "ПК",
        onlineNames,
        error: `Mounted project folder is not accessible right now (${err?.message || "timeout"}). Reconnect Amadeus on PC.`,
      };
    }
  }

  function staleWorkspace(scope) {
    if (!getSessionWorkspace || !scope.sessionKey) return null;
    const current = getSessionWorkspace(scope.sessionKey, scope.owner);
    if (current && JSON.stringify(current) === scope.workspaceKey) return null;
    return { ok: false, staleWorkspace: true, error: "PC workspace changed. Reconnect before using PC tools." };
  }

  async function withResolvedWorkspace(scope, fn, { timeoutMs = 15_000 } = {}) {
    const ws = await resolveLiveWorkspace(scope, { timeoutMs: Math.min(timeoutMs, 5000) });
    if (!ws.ok) return { ok: false, connected: false, error: ws.error };
    const run = (device) => {
      const slots = [ioSlots(device.deviceKey)];
      if (scope.operation === "search") slots.push(["search:" + device.deviceKey, 2]);
      return schedule(scope.sessionKey, slots, scope.signal, () => guard(scope) ?? fn(device));
    };
    try {
      return await withTimeout(run(ws), 41_000, "PC workspace tool");
    } catch (err) {
      // If the mount dropped mid-call, refresh devices once and retry read-only/idempotent resolution error
      if (!scope.mutating && !scope.signal?.aborted && ["ENOTCONN", "ESTALE", "EIO", "ENOENT"].includes(err?.code)) {
        const ws2 = await resolveLiveWorkspace(scope, { forceRefresh: true, timeoutMs: 4500 });
        if (ws2.ok && ws2.deviceId !== ws.deviceId) {
          return await withTimeout(run(ws2), 41_000, "PC workspace tool retry");
        }
      }
      return { ok: false, error: err instanceof Error ? err.message : String(err) };
    }
  }

  function getScopeWorkspaces(scope) {
    return Array.isArray(scope?.workspaces) ? scope.workspaces : [];
  }

  function getScopePcs(scope) {
    if (Array.isArray(scope?.pcs)) {
      if (scope.pcs.length > 0) return scope.pcs;
      if (getScopeWorkspaces(scope).length > 0) return [];
    }
    if (
      !scope?.bindingId &&
      !scope?.deviceId &&
      !scope?.deviceLabel &&
      !scope?.localPath &&
      !scope?.shareId &&
      getScopeWorkspaces(scope).length > 0
    ) {
      return [];
    }
    return [{
      alias: "pc1",
      bindingId: String(scope?.bindingId || "").trim(),
      deviceId: String(scope?.deviceId || "").trim(),
      deviceLabel: String(scope?.deviceLabel || "").trim(),
      localPath: String(scope?.localPath || "").trim(),
      shareId: String(scope?.shareId || "").trim(),
      name: String(scope?.name || "").trim(),
    }];
  }

  function formatTargetSummaryItem(t) {
    if (t.kind === "ws") {
      const wsHead = t.label && t.label !== t.wsId ? `${t.label} · ${t.wsId}` : t.wsId;
      const proj = t.relPath && t.relPath !== "." ? t.relPath : (t.name || "projects");
      return `${t.alias} (${wsHead} / ${proj})`;
    }
    return `${t.alias} (${t.deviceLabel || t.name || "PC"})`;
  }

  function resolveTarget(scope, rawTarget) {
    const pcs = getScopePcs(scope);
    const wsList = getScopeWorkspaces(scope);
    const allTargets = [
      ...pcs.map((p) => ({ kind: "pc", ...p })),
      ...wsList.map((w) => ({ kind: "ws", ...w })),
    ];
    const raw = String(rawTarget ?? "").trim();
    const low = raw.toLowerCase();
    const pcListSummary = pcs.map((p) => `${p.alias} (${p.deviceLabel || p.name || "PC"})`).join(", ");
    const allSummary = allTargets.map(formatTargetSummaryItem).join(", ");

    if (!raw) {
      if (allTargets.length === 1) {
        return { ok: true, kind: allTargets[0].kind, target: allTargets[0] };
      }
      if (wsList.length === 0) {
        return {
          ok: false,
          error: `Multiple PCs are attached to this chat. Pass parameter 'pc' with one of: ${pcListSummary}.`,
        };
      }
      return {
        ok: false,
        error: `Multiple environments are attached to this chat. Pass parameter 'pc' with one of: ${allSummary}.`,
      };
    }

    if (pcs.length === 1 && low === "pc") {
      return { ok: true, kind: "pc", target: pcs[0] };
    }
    if (wsList.length === 1 && (low === "ws" || low === "среда" || low === "workspace")) {
      return { ok: true, kind: "ws", target: wsList[0] };
    }

    const byExactAlias = allTargets.find((t) => t.alias.toLowerCase() === low);
    if (byExactAlias) return { ok: true, kind: byExactAlias.kind, target: byExactAlias };

    const wsNumMatch = low.match(/^(?:ws|ср)(\d+(?:\.\d+)?)$/i);
    if (wsNumMatch) {
      const wsAlias = `ws${wsNumMatch[1]}`;
      const hit = wsList.find((w) => w.alias.toLowerCase() === wsAlias);
      if (hit) return { ok: true, kind: "ws", target: hit };
      return { ok: false, error: `Unknown workspace '${raw}'. Available: ${allSummary}.` };
    }

    const pcNumMatch = low.match(/^(?:pc|пк)(\d+(?:\.\d+)?)$/i);
    if (pcNumMatch) {
      const pcAlias = `pc${pcNumMatch[1]}`;
      const hit = pcs.find((p) => p.alias.toLowerCase() === pcAlias);
      if (hit) return { ok: true, kind: "pc", target: hit };
      return {
        ok: false,
        error: wsList.length === 0
          ? `Unknown PC number. Available PCs: ${pcListSummary}.`
          : `Unknown PC number. Available: ${allSummary}.`,
      };
    }

    const bareNumMatch = low.match(/^(\d+)$/);
    if (bareNumMatch) {
      const num = Number(bareNumMatch[1]);
      if (wsList.length === 0) {
        const hit = pcs.find((p) => p.alias.toLowerCase() === `pc${num}`);
        if (hit) return { ok: true, kind: "pc", target: hit };
        return { ok: false, error: `Unknown PC number. Available PCs: ${pcListSummary}.` };
      }
      if (pcs.length === 0) {
        const hit = wsList.find((w) => w.alias.toLowerCase() === `ws${num}`);
        if (hit) return { ok: true, kind: "ws", target: hit };
        return { ok: false, error: `Unknown workspace number. Available: ${allSummary}.` };
      }
      const candidates = allTargets.filter(
        (t) => t.alias.toLowerCase() === `pc${num}` || t.alias.toLowerCase() === `ws${num}`
      );
      if (candidates.length === 1) return { ok: true, kind: candidates[0].kind, target: candidates[0] };
      return { ok: false, error: `Ambiguous target '${raw}'. Available: ${allSummary}.` };
    }

    const byWsId = wsList.filter((w) => w.wsId && w.wsId.toLowerCase() === low);
    if (byWsId.length === 1) return { ok: true, kind: "ws", target: byWsId[0] };

    const byPcId = pcs.filter((p) => (p.bindingId && p.bindingId === raw) || (p.deviceId && p.deviceId === raw));
    if (byPcId.length === 1) return { ok: true, kind: "pc", target: byPcId[0] };

    const byLabel = allTargets.filter((t) => {
      const lbl = t.kind === "ws" ? t.label : t.deviceLabel;
      return lbl && lbl.toLowerCase() === low;
    });
    if (byLabel.length === 1) return { ok: true, kind: byLabel[0].kind, target: byLabel[0] };

    const byName = allTargets.filter(
      (t) =>
        (t.name && t.name.toLowerCase() === low) ||
        (t.kind === "ws" && t.relPath && t.relPath.toLowerCase() === low)
    );
    if (byName.length === 1) return { ok: true, kind: byName[0].kind, target: byName[0] };

    return {
      ok: false,
      error: wsList.length === 0
        ? `Unknown or ambiguous PC target '${raw}'. Available PCs: ${pcListSummary}.`
        : `Unknown or ambiguous target '${raw}'. Available: ${allSummary}.`,
    };
  }

  function selectPcTarget(scope, rawTarget) {
    return resolveTarget(scope, rawTarget);
  }

  function describeTransferEndpoints(scope) {
    const pcs = getScopePcs(scope);
    const wsList = getScopeWorkspaces(scope);
    const out = [];
    if (pcs.length === 1 && wsList.length === 0) {
      out.push(`pc (${pcs[0].deviceLabel || pcs[0].name || "PC"})`);
    } else {
      for (const p of pcs) {
        out.push(`${p.alias} (${p.deviceLabel || p.name || "PC"})`);
      }
    }
    for (const w of wsList) {
      out.push(formatTargetSummaryItem({ kind: "ws", ...w }));
    }
    if (scope?.vmRoot) out.push("vm (сервер Amadeus)");
    if (scope?.hostEnabled) out.push("host (vm Amadeus)");
    return out.join(", ");
  }

  async function resolveTransferEndpoint(scope, rawEndpoint) {
    const raw = String(rawEndpoint ?? "").trim();
    const low = raw.toLowerCase();
    if (!raw) {
      return { ok: false, error: `Endpoint is required. Available: ${describeTransferEndpoints(scope)}.` };
    }
    if (low === "host" || low === "vm amadeus" || low === "minebot") {
      if (!scope?.hostEnabled) {
        return { ok: false, error: "Environment 'host' (vm Amadeus) is not attached to this chat." };
      }
      const rootReal = scope.hostCwd ? await fsp.realpath(scope.hostCwd).catch(() => scope.hostCwd) : "/";
      return {
        ok: true,
        kind: "host",
        id: "host",
        label: "host (vm Amadeus)",
        rootReal,
        allowAbsolute: true,
        unrestricted: true,
      };
    }
    if (low === "vm" || low === "server" || low === "сервер" || low === "сервер amadeus") {
      if (scope?.vmRoot) {
        const rootReal = await fsp.realpath(scope.vmRoot);
        return {
          ok: true,
          kind: "vm",
          id: "vm",
          label: "vm (сервер Amadeus)",
          rootReal,
          allowAbsolute: false,
          unrestricted: false,
        };
      }
      if (scope?.hostEnabled) {
        const rootReal = scope.hostCwd ? await fsp.realpath(scope.hostCwd).catch(() => scope.hostCwd) : "/";
        return {
          ok: true,
          kind: "host",
          id: "host",
          label: "host (vm Amadeus)",
          rootReal,
          allowAbsolute: true,
          unrestricted: true,
        };
      }
      return { ok: false, error: "No VM environment (сервер Amadeus / vm Amadeus) is attached to this chat." };
    }
    const sel = resolveTarget(scope, raw);
    if (!sel.ok) {
      return { ok: false, error: `Unknown transfer endpoint '${raw}'. Available: ${describeTransferEndpoints(scope)}.` };
    }
    if (sel.kind === "ws") {
      if (!workspaces) {
        return { ok: false, error: "Workspace registry is not configured." };
      }
      try {
        const resolved = workspaces.resolve(scope.owner, sel.target.wsId);
        const project = sel.target.relPath || ".";
        return {
          ok: true,
          kind: "ws",
          id: `ws:${sel.target.wsId}:${project}`,
          wsId: sel.target.wsId,
          project,
          label: formatTargetSummaryItem({ kind: "ws", ...sel.target, label: resolved.name || sel.target.label }),
          rootReal: `ws://${sel.target.wsId}/${project}`,
          deviceKey: sel.target.wsId,
          allowAbsolute: false,
          unrestricted: false,
        };
      } catch (err) {
        return { ok: false, error: `${sel.target.alias}: ${err?.message || err}` };
      }
    }
    const ws = await resolveLiveWorkspace({ ...scope, ...sel.target }, { timeoutMs: 4500 });
    if (!ws.ok) {
      return { ok: false, error: `${sel.target.alias} (${sel.target.deviceLabel || "PC"}): ${ws.error}` };
    }
    return {
      ok: true,
      kind: "pc",
      id: `pc:${ws.deviceId}:${ws.shareId || ""}`,
      label: `${sel.target.alias} (${ws.deviceLabel})`,
      rootReal: ws.rootReal,
      deviceKey: ws.deviceKey,
      localPath: ws.localPath,
      allowAbsolute: false,
      unrestricted: false,
    };
  }

  async function resolveEndpointPath(ep, rawPath, { allowMissing = false } = {}) {
    const cleaned = typeof rawPath === "string" && rawPath.trim() !== "" ? rawPath.trim() : ".";
    if (cleaned.includes("\0")) throw new Error("Invalid null byte in path");
    if (ep.allowAbsolute) {
      return path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(ep.rootReal, cleaned);
    }
    const resolved = await safeResolvePath(ep.rootReal, cleaned, { allowMissing });
    const rel = path.relative(ep.rootReal, resolved).replace(/\\/g, "/");
    if (rel && rel !== "." && (BLOCKED_PC_SEGMENT_RE.test(rel) || BLOCKED_PC_BASENAME_RE.test(path.basename(resolved)))) {
      throw new Error(`Access to sensitive file is blocked: ${rel}`);
    }
    return resolved;
  }

  function formatEndpointRel(ep, absPath) {
    if (ep.allowAbsolute) {
      const rel = path.relative(ep.rootReal, absPath).replace(/\\/g, "/");
      return rel && !rel.startsWith("..") && !path.isAbsolute(rel) ? rel : absPath;
    }
    return path.relative(ep.rootReal, absPath).replace(/\\/g, "/") || ".";
  }

  async function toolTransfer(scope, args = {}) {
    if (!scope?.transferEnabled) {
      return {
        ok: false,
        error: "Transfer requires at least two environments attached to this chat.",
      };
    }
    const rawPaths = Array.isArray(args.paths)
      ? args.paths
      : typeof args.paths === "string"
        ? [args.paths]
        : typeof args.path === "string"
          ? [args.path]
          : typeof args.source === "string"
            ? [args.source]
            : [];
    const cleanPaths = rawPaths.map((p) => String(p ?? "").trim()).filter(Boolean);
    if (!cleanPaths.length) {
      return { ok: false, error: "Parameter 'paths' (array of source file/folder paths) is required." };
    }
    const hasDestPath = typeof args.destPath === "string" && args.destPath.trim() !== "";
    if (hasDestPath && cleanPaths.length > 1) {
      return { ok: false, error: "'destPath' can only be used with a single source file. Use 'destDir' for multiple paths." };
    }
    const destDirRaw = typeof args.destDir === "string" && args.destDir.trim() ? args.destDir.trim() : ".";
    const overwrite = args.overwrite !== false;
    const includeIgnored = Boolean(args.includeIgnored);

    const [srcEp, dstEp] = await Promise.all([
      resolveTransferEndpoint(scope, args.from),
      resolveTransferEndpoint(scope, args.to),
    ]);
    if (!srcEp.ok) return { ok: false, error: `Source 'from': ${srcEp.error}` };
    if (!dstEp.ok) return { ok: false, error: `Destination 'to': ${dstEp.error}` };
    const stale = staleWorkspace(scope);
    if (stale) return stale;
    if (srcEp.id === dstEp.id && srcEp.rootReal === dstEp.rootReal) {
      return { ok: false, error: "Source and destination environments must be different." };
    }

    const devices = new Set([srcEp.deviceKey, dstEp.deviceKey].filter(Boolean));
    const transferRunner = srcEp.kind === "ws" || dstEp.kind === "ws" ? copyFilesWithWs : copyFiles;
    return schedule(scope.sessionKey, [...devices].map(ioSlots), AbortSignal.any([scope.signal, AbortSignal.timeout(135_000)]), () =>
      guard(scope) ?? transferRunner(scope, srcEp, dstEp, {
        cleanPaths, destDirRaw, destPath: hasDestPath ? args.destPath.trim() : "", overwrite, includeIgnored,
      }));
  }

  async function copyFilesWithWs(scope, srcEp, dstEp, { cleanPaths, destDirRaw, destPath, overwrite, includeIgnored }) {
    scope = { ...scope, signal: AbortSignal.any([scope.signal, AbortSignal.timeout(125_000)]) };
    const copied = [];
    const skipped = [];
    let filesCopied = 0;
    let totalBytes = 0;
    let limitError = "";
    const CHUNK_LEN = 262_144;

    const joinDest = (baseDir, relSeg) => {
      const b = baseDir.replace(/\\/g, "/").replace(/\/+$/, "");
      const r = relSeg.replace(/\\/g, "/").replace(/^\/+/, "");
      if (!b || b === ".") return r || ".";
      if (!r || r === ".") return b;
      return `${b}/${r}`;
    };

    const normalizeWsTargetRel = (rawP) => {
      const norm = normalizeWsRelPath(rawP);
      if (norm === null) throw new Error(`Invalid relative path: ${rawP}`);
      if (norm !== "." && (BLOCKED_PC_SEGMENT_RE.test(norm) || BLOCKED_PC_BASENAME_RE.test(path.posix.basename(norm)))) {
        throw new Error(`Access to sensitive file is blocked: ${norm}`);
      }
      return norm;
    };

    const statEndpoint = async (ep, rawP) => {
      if (ep.kind === "ws") {
        const rel = normalizeWsTargetRel(rawP);
        const st = await workspaces.callFs(scope.owner, ep.wsId, {
          project: ep.project,
          op: "stat",
          path: rel,
          readOnly: true,
          agentMode: true,
        });
        if (!st?.ok) throw new Error(st?.error || `Failed to stat ${rel} on ${ep.wsId}`);
        return {
          exists: Boolean(st.exists && st.type !== "missing"),
          type: st.type === "dir" ? "dir" : st.type === "file" ? "file" : "missing",
          size: Number(st.size || 0),
          rel,
          baseName: rel === "." ? (ep.project === "." ? ep.wsId : path.posix.basename(ep.project)) : path.posix.basename(rel),
        };
      }
      const abs = await resolveEndpointPath(ep, rawP, { allowMissing: true });
      let st;
      try {
        st = await fsp.lstat(abs);
      } catch (err) {
        if (err?.code === "ENOENT") {
          return { exists: false, type: "missing", size: 0, abs, rel: formatEndpointRel(ep, abs), baseName: path.basename(abs) };
        }
        throw err;
      }
      if (st.isSymbolicLink()) {
        return { exists: true, type: "symlink", size: 0, abs, rel: formatEndpointRel(ep, abs), baseName: path.basename(abs) };
      }
      return {
        exists: true,
        type: st.isDirectory() ? "dir" : st.isFile() ? "file" : "other",
        size: st.size,
        abs,
        rel: formatEndpointRel(ep, abs),
        baseName: path.basename(abs),
      };
    };

    const listEndpointDir = async (ep, rawP) => {
      if (ep.kind === "ws") {
        const rel = normalizeWsTargetRel(rawP);
        const res = await workspaces.callFs(scope.owner, ep.wsId, {
          project: ep.project,
          op: "list",
          path: rel,
          readOnly: true,
          agentMode: true,
        });
        if (!res?.ok) throw new Error(res?.error || `Failed to list ${rel} on ${ep.wsId}`);
        return (Array.isArray(res.entries) ? res.entries : []).map((e) => ({
          name: e.name,
          type: e.type === "dir" ? "dir" : e.type === "file" ? "file" : "other",
          size: Number(e.size || 0),
        }));
      }
      const abs = await resolveEndpointPath(ep, rawP, { allowMissing: false });
      const dirents = await fsp.readdir(abs, { withFileTypes: true });
      const out = [];
      for (const d of dirents) {
        if (!d.name || d.name === "." || d.name === "..") continue;
        if (d.isSymbolicLink()) {
          out.push({ name: d.name, type: "symlink", size: 0 });
        } else if (d.isDirectory()) {
          out.push({ name: d.name, type: "dir", size: 0 });
        } else if (d.isFile()) {
          const st = await fsp.stat(path.join(abs, d.name)).catch(() => null);
          out.push({ name: d.name, type: "file", size: st?.size || 0 });
        }
      }
      return out;
    };

    const copyOneFile = async (srcRawP, srcSize, dstRawTarget) => {
      scope.signal.throwIfAborted();
      const blocked = guard(scope);
      if (blocked) throw new Error(blocked.error);
      if (filesCopied + 1 > MAX_TRANSFER_FILES) {
        limitError = `Transfer limit exceeded (max ${MAX_TRANSFER_FILES} files per call).`;
        return;
      }
      if (totalBytes + srcSize > MAX_TRANSFER_BYTES) {
        limitError = `Transfer size limit exceeded (max ${Math.round(MAX_TRANSFER_BYTES / (1024 * 1024))} MB per call).`;
        return;
      }
      let dstInfo;
      try {
        dstInfo = await statEndpoint(dstEp, dstRawTarget);
      } catch (err) {
        skipped.push({ path: srcRawP, reason: err?.message || "blocked destination" });
        return;
      }
      if (!overwrite && dstInfo.exists) {
        skipped.push({ path: dstInfo.rel, reason: "exists (overwrite=false)" });
        return;
      }

      let srcHandle = null;
      let dstHandle = null;
      let srcWsRel = "";
      let dstWsRel = "";
      if (srcEp.kind === "ws") {
        srcWsRel = normalizeWsTargetRel(srcRawP);
      } else {
        const srcAbs = await resolveEndpointPath(srcEp, srcRawP, { allowMissing: false });
        srcHandle = await fsp.open(srcAbs, "r");
      }
      try {
        if (dstEp.kind === "ws") {
          dstWsRel = dstInfo.rel;
        } else {
          await fsp.mkdir(path.dirname(dstInfo.abs), { recursive: true });
          dstHandle = await fsp.open(dstInfo.abs, overwrite ? "w" : "wx");
        }

        let offset = 0;
        let wroteAny = false;
        while (true) {
          scope.signal.throwIfAborted();
          let chunkBuf;
          let eof = false;
          if (srcEp.kind === "ws") {
            const ch = await workspaces.callFs(scope.owner, srcEp.wsId, {
              project: srcEp.project,
              op: "readChunk",
              path: srcWsRel,
              offset,
              length: CHUNK_LEN,
              readOnly: true,
              agentMode: true,
            });
            if (!ch?.ok) throw new Error(ch?.error || `Failed reading ${srcWsRel}`);
            chunkBuf = Buffer.from(ch.data || "", "base64");
            eof = Boolean(ch.eof) || chunkBuf.length === 0;
          } else {
            const buf = Buffer.allocUnsafe(CHUNK_LEN);
            const { bytesRead } = await srcHandle.read(buf, 0, CHUNK_LEN, offset);
            chunkBuf = buf.subarray(0, bytesRead);
            eof = bytesRead < CHUNK_LEN;
          }

          if (chunkBuf.length > 0 || !wroteAny) {
            if (dstEp.kind === "ws") {
              const wr = await workspaces.callFs(scope.owner, dstEp.wsId, {
                project: dstEp.project,
                op: "writeChunk",
                path: dstWsRel,
                data: chunkBuf.toString("base64"),
                append: wroteAny,
                readOnly: false,
                agentMode: true,
              });
              if (!wr?.ok) throw new Error(wr?.error || `Failed writing ${dstWsRel}`);
            } else if (chunkBuf.length > 0) {
              await dstHandle.write(chunkBuf, 0, chunkBuf.length, offset);
            }
            wroteAny = true;
          }

          offset += chunkBuf.length;
          if (totalBytes + offset > MAX_TRANSFER_BYTES) {
            limitError = `Transfer size limit exceeded (max ${Math.round(MAX_TRANSFER_BYTES / (1024 * 1024))} MB per call).`;
            return;
          }
          if (eof) break;
        }

        filesCopied += 1;
        totalBytes += offset;
        if (copied.length < 50) {
          copied.push({
            from: srcEp.kind === "ws" ? srcWsRel : formatEndpointRel(srcEp, await resolveEndpointPath(srcEp, srcRawP)),
            to: dstInfo.rel,
            bytes: offset,
          });
        }
      } finally {
        await srcHandle?.close().catch(() => {});
        await dstHandle?.close().catch(() => {});
      }
    };

    const copyDirWalk = async (srcRelDir, dstRelDir, depth = 0) => {
      scope.signal.throwIfAborted();
      if (limitError) return;
      if (depth > MAX_TRANSFER_DEPTH) {
        skipped.push({ path: srcRelDir, reason: "max directory depth exceeded" });
        return;
      }
      const entries = await listEndpointDir(srcEp, srcRelDir);
      for (const e of entries) {
        if (limitError) return;
        const childSrc = joinDest(srcRelDir, e.name);
        const childDst = joinDest(dstRelDir, e.name);
        if (e.type === "symlink") {
          skipped.push({ path: childSrc, reason: "symlink skipped" });
          continue;
        }
        if (e.type === "dir") {
          if (!includeIgnored && SKIP_DIRS.has(e.name)) {
            skipped.push({ path: childSrc, reason: "ignored dir skipped" });
            continue;
          }
          if (!srcEp.unrestricted && BLOCKED_PC_SEGMENT_RE.test(childSrc)) {
            skipped.push({ path: childSrc, reason: "sensitive dir blocked" });
            continue;
          }
          await copyDirWalk(childSrc, childDst, depth + 1);
        } else if (e.type === "file") {
          if (!srcEp.unrestricted && BLOCKED_PC_BASENAME_RE.test(e.name)) {
            skipped.push({ path: childSrc, reason: "sensitive file blocked" });
            continue;
          }
          await copyOneFile(childSrc, e.size, childDst);
        }
      }
    };

    try {
      await withTimeout(
        (async () => {
          for (const rawP of cleanPaths) {
            if (limitError) break;
            const st = await statEndpoint(srcEp, rawP);
            if (!st.exists) throw new Error(`Source path not found: ${rawP}`);
            if (st.type === "symlink") {
              skipped.push({ path: rawP, reason: "symlink skipped" });
              continue;
            }
            if (st.type === "file") {
              const dstTarget = destPath ? destPath : joinDest(destDirRaw, st.baseName);
              await copyOneFile(rawP, st.size, dstTarget);
            } else if (st.type === "dir") {
              if (destPath) {
                throw new Error("'destPath' cannot be used with a directory source; use 'destDir' instead.");
              }
              const normP = rawP.replace(/\\/g, "/").replace(/\/+$/, "");
              const subBase = normP === "." || normP === "" ? destDirRaw : joinDest(destDirRaw, st.baseName);
              await copyDirWalk(rawP, subBase, 0);
            } else {
              skipped.push({ path: rawP, reason: "unsupported file type" });
            }
          }
        })(),
        125_000,
        "Transfer"
      );
    } catch (err) {
      return {
        ok: false,
        from: srcEp.label,
        to: dstEp.label,
        filesCopied,
        totalBytes,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    return {
      ok: !limitError,
      ...(limitError ? { error: limitError } : {}),
      from: srcEp.label,
      to: dstEp.label,
      filesCopied,
      totalBytes,
      copied,
      ...(filesCopied > copied.length ? { copiedTruncated: true } : {}),
      ...(skipped.length ? { skipped: skipped.slice(0, 30) } : {}),
    };
  }

  async function copyFiles(scope, srcEp, dstEp, { cleanPaths, destDirRaw, destPath, overwrite, includeIgnored }) {
    scope = { ...scope, signal: AbortSignal.any([scope.signal, AbortSignal.timeout(125_000)]) };
    const copied = [];
    const skipped = [];
    let filesCopied = 0;
    let totalBytes = 0;
    let limitError = "";

    const joinDest = (baseDir, relSeg) => {
      const b = baseDir.replace(/\\/g, "/").replace(/\/+$/, "");
      const r = relSeg.replace(/\\/g, "/").replace(/^\/+/, "");
      if (!b || b === ".") return r || ".";
      if (!r || r === ".") return b;
      return `${b}/${r}`;
    };

    const copySingleFile = async (srcAbs, dstRawTarget) => {
      const st = await fsp.lstat(srcAbs);
      if (st.isSymbolicLink()) {
        skipped.push({ path: formatEndpointRel(srcEp, srcAbs), reason: "symlink skipped" });
        return;
      }
      if (!st.isFile()) return;
      if (filesCopied + 1 > MAX_TRANSFER_FILES) {
        limitError = `Transfer limit exceeded (max ${MAX_TRANSFER_FILES} files per call).`;
        return;
      }
      if (totalBytes + st.size > MAX_TRANSFER_BYTES) {
        limitError = `Transfer size limit exceeded (max ${Math.round(MAX_TRANSFER_BYTES / (1024 * 1024))} MB per call).`;
        return;
      }
      let dstAbs;
      try {
        dstAbs = await resolveEndpointPath(dstEp, dstRawTarget, { allowMissing: true });
      } catch (err) {
        skipped.push({ path: formatEndpointRel(srcEp, srcAbs), reason: err?.message || "blocked destination" });
        return;
      }
      const source = fileKey(srcEp, srcAbs);
      const destination = fileKey(dstEp, dstAbs);
      if (source === destination) throw new Error("Source and destination are the same file");
      await lockFiles(scope.sessionKey, [[source, 8], [destination, 8, 8]], scope.signal, async () => {
        const blocked = guard(scope);
        if (blocked) throw new Error(blocked.error);
        if (!overwrite) {
          const exists = await fsp.stat(dstAbs).then(() => true).catch(() => false);
          if (exists) {
            skipped.push({ path: formatEndpointRel(dstEp, dstAbs), reason: "exists (overwrite=false)" });
            return;
          }
        }
        await fsp.mkdir(path.dirname(dstAbs), { recursive: true });
        scope.signal.throwIfAborted();
        await pipeline(fs.createReadStream(srcAbs), fs.createWriteStream(dstAbs, { flags: overwrite ? "w" : "wx" }));
        filesCopied++;
        totalBytes += st.size;
        if (copied.length < 50) {
          copied.push({
            from: formatEndpointRel(srcEp, srcAbs),
            to: formatEndpointRel(dstEp, dstAbs),
            bytes: st.size,
          });
        }
      });
    };

    const copyDirRecursive = async (srcDirAbs, dstDirTarget, depth = 0) => {
      scope.signal.throwIfAborted();
      if (limitError) return;
      if (depth > MAX_TRANSFER_DEPTH) {
        skipped.push({ path: formatEndpointRel(srcEp, srcDirAbs), reason: "max directory depth exceeded" });
        return;
      }
      const dirents = await fsp.readdir(srcDirAbs, { withFileTypes: true });
      for (const d of dirents) {
        if (limitError) return;
        if (!d.name || d.name === "." || d.name === "..") continue;
        const childSrc = path.join(srcDirAbs, d.name);
        const childDstTarget = joinDest(dstDirTarget, d.name);
        if (d.isSymbolicLink()) {
          skipped.push({ path: formatEndpointRel(srcEp, childSrc), reason: "symlink skipped" });
          continue;
        }
        if (d.isDirectory()) {
          if (!includeIgnored && SKIP_DIRS.has(d.name)) {
            skipped.push({ path: formatEndpointRel(srcEp, childSrc), reason: "ignored dir skipped" });
            continue;
          }
          if (!srcEp.unrestricted && BLOCKED_PC_SEGMENT_RE.test(formatEndpointRel(srcEp, childSrc))) {
            skipped.push({ path: formatEndpointRel(srcEp, childSrc), reason: "sensitive dir blocked" });
            continue;
          }
          await copyDirRecursive(childSrc, childDstTarget, depth + 1);
        } else if (d.isFile()) {
          if (!srcEp.unrestricted && BLOCKED_PC_BASENAME_RE.test(d.name)) {
            skipped.push({ path: formatEndpointRel(srcEp, childSrc), reason: "sensitive file blocked" });
            continue;
          }
          await copySingleFile(childSrc, childDstTarget);
        }
      }
    };

    try {
      await withTimeout(
        (async () => {
          for (const rawP of cleanPaths) {
            if (limitError) break;
            const srcAbs = await resolveEndpointPath(srcEp, rawP, { allowMissing: false });
            const st = await fsp.lstat(srcAbs);
            if (st.isSymbolicLink()) {
              skipped.push({ path: rawP, reason: "symlink skipped" });
              continue;
            }
            if (st.isFile()) {
              const dstTarget = destPath ? destPath : joinDest(destDirRaw, path.basename(srcAbs));
              await copySingleFile(srcAbs, dstTarget);
            } else if (st.isDirectory()) {
              if (destPath) {
                throw new Error("'destPath' cannot be used with a directory source; use 'destDir' instead.");
              }
              const normP = rawP.replace(/\\/g, "/").replace(/\/+$/, "");
              const subBase = normP === "." || normP === "" ? destDirRaw : joinDest(destDirRaw, path.basename(srcAbs));
              await copyDirRecursive(srcAbs, subBase, 0);
            } else {
              skipped.push({ path: rawP, reason: "unsupported file type" });
            }
          }
        })(),
        125_000,
        "Transfer"
      );
    } catch (err) {
      return {
        ok: false,
        from: srcEp.label,
        to: dstEp.label,
        filesCopied,
        totalBytes,
        error: err instanceof Error ? err.message : String(err),
      };
    }

    return {
      ok: !limitError,
      ...(limitError ? { error: limitError } : {}),
      from: srcEp.label,
      to: dstEp.label,
      filesCopied,
      totalBytes,
      copied,
      ...(filesCopied > copied.length ? { copiedTruncated: true } : {}),
      ...(skipped.length ? { skipped: skipped.slice(0, 30) } : {}),
    };
  }

  async function resolveWsLiveStatus(scope, w) {
    const project = w.relPath || ".";
    if (!workspaces) {
      return {
        ok: false,
        pc: w.alias,
        wsId: w.wsId,
        kind: "ws",
        connected: false,
        online: false,
        project,
        folderName: w.name || project,
        label: w.label || w.wsId,
        error: "Workspace registry is not configured.",
      };
    }
    const info = workspaces.inspect(scope.owner, w.wsId);
    if (!info) {
      return {
        ok: false,
        pc: w.alias,
        wsId: w.wsId,
        kind: "ws",
        connected: false,
        online: false,
        project,
        folderName: w.name || project,
        label: w.label || w.wsId,
        error: `нет доступа к среде ${w.wsId}`,
      };
    }
    if (!info.online) {
      return {
        ok: false,
        pc: w.alias,
        wsId: w.wsId,
        kind: "ws",
        connected: false,
        online: false,
        project,
        folderName: w.name || project,
        label: info.label,
        error: `среда ${w.wsId} недоступна`,
      };
    }
    try {
      const fsRes = await workspaces.callFs(scope.owner, w.wsId, {
        project,
        op: "status",
        readOnly: effectiveReadOnly(scope),
        agentMode: true,
      });
      if (fsRes?.ok === false) {
        return {
          ok: false,
          pc: w.alias,
          wsId: w.wsId,
          kind: "ws",
          connected: false,
          online: true,
          project,
          folderName: w.name || project,
          label: info.label,
          error: fsRes.error || "Ошибка проверки папки проекта",
        };
      }
      return {
        ok: true,
        pc: w.alias,
        wsId: w.wsId,
        kind: "ws",
        connected: true,
        online: true,
        project,
        exists: fsRes?.exists !== false,
        folderName: w.name || project,
        label: info.label,
      };
    } catch (err) {
      return {
        ok: false,
        pc: w.alias,
        wsId: w.wsId,
        kind: "ws",
        connected: false,
        online: false,
        project,
        folderName: w.name || project,
        label: info.label,
        error: err?.message || String(err),
      };
    }
  }

  async function toolStatus(scope, args = {}) {
    const pcs = getScopePcs(scope);
    const wsList = getScopeWorkspaces(scope);
    const rawTarget = String(args?.pc ?? args?.wsId ?? "").trim();
    if (pcs.length + wsList.length >= 2 && !rawTarget) {
      const [pcStatuses, wsStatuses] = await Promise.all([
        Promise.all(
          pcs.map(async (p) => {
            const ws = await resolveLiveWorkspace({ ...scope, ...p }, { forceRefresh: true, timeoutMs: 4500 });
            if (!ws.ok) {
              return {
                pc: p.alias,
                kind: "pc",
                connected: false,
                deviceLabel: p.deviceLabel || p.name || "ПК",
                ...(p.localPath ? { localPath: p.localPath } : {}),
                error: ws.error,
              };
            }
            return {
              pc: p.alias,
              kind: "pc",
              connected: true,
              deviceLabel: ws.deviceLabel,
              folderName: ws.folderName,
              ...(ws.localPath ? { localPath: ws.localPath } : {}),
            };
          })
        ),
        Promise.all(wsList.map((w) => resolveWsLiveStatus(scope, w))),
      ]);
      if (wsList.length === 0) {
        return {
          ok: true,
          multi: true,
          pcs: pcStatuses.map(({ kind: _k, ...rest }) => rest),
          ...(scope?.transferEnabled ? { transferTargets: describeTransferEndpoints(scope) } : {}),
          note: "Pass parameter 'pc' (e.g. 'pc1', 'pc2', or device label) to list, read, edit, write, search, exec.",
        };
      }
      return {
        ok: true,
        multi: true,
        targets: [...pcStatuses, ...wsStatuses],
        pcs: pcStatuses,
        workspaces: wsStatuses,
        ...(scope?.transferEnabled ? { transferTargets: describeTransferEndpoints(scope) } : {}),
        note: "Pass parameter 'pc' (e.g. 'pc1', 'ws1', or label) to list, read, edit, write, search, exec.",
      };
    }
    const sel = resolveTarget(scope, rawTarget);
    if (!sel.ok) return sel;
    if (sel.kind === "ws") {
      const st = await resolveWsLiveStatus(scope, sel.target);
      return {
        ...st,
        ...(scope?.transferEnabled ? { transferTargets: describeTransferEndpoints(scope) } : {}),
        ...(st.ok
          ? {
              note: "Use list, read, edit, write, search, exec to work inside this isolated Linux workspace project folder.",
            }
          : {}),
      };
    }
    const ws = await resolveLiveWorkspace({ ...scope, ...sel.target }, { forceRefresh: true, timeoutMs: 4500 });
    if (!ws.ok) return { ok: false, connected: false, error: ws.error };
    return {
      ok: true,
      connected: true,
      pc: sel.target.alias,
      deviceLabel: ws.deviceLabel,
      folderName: ws.folderName,
      ...(ws.localPath ? { localPath: ws.localPath } : {}),
      ...(scope?.transferEnabled ? { transferTargets: describeTransferEndpoints(scope) } : {}),
      note: "Use amadeus_list, amadeus_read, amadeus_edit, amadeus_write, amadeus_search, amadeus_exec to work inside this PC project folder.",
    };
  }

  async function toolList(scope, args = {}) {
    return withResolvedWorkspace(
      scope,
      async (ws) => {
        const target = await safeResolvePath(ws.rootReal, typeof args.path === "string" ? args.path : ".");
        const dirents = await fsp.readdir(target, { withFileTypes: true });
        dirents.sort((a, b) => {
          const ad = a.isDirectory() ? 0 : 1;
          const bd = b.isDirectory() ? 0 : 1;
          if (ad !== bd) return ad - bd;
          return a.name.localeCompare(b.name);
        });
        const entries = dirents.slice(0, MAX_LIST_ENTRIES).map((d) => ({
          name: d.name,
          type: d.isDirectory() ? "dir" : d.isFile() ? "file" : "other",
        }));
        return {
          ok: true,
          path: path.relative(ws.rootReal, target).replace(/\\/g, "/") || ".",
          entries,
          truncated: dirents.length > MAX_LIST_ENTRIES,
        };
      },
      { timeoutMs: 12_000 }
    );
  }

  // A partial read must still identify the complete file. Keep only the
  // display prefix in memory, even when several large reads run together.
  async function snapshotFile(target, signal, limit = 0) {
    const hash = crypto.createHash("sha256");
    const parts = [];
    let size = 0;
    for await (const chunk of fs.createReadStream(target, { signal })) {
      hash.update(chunk);
      if (size < limit) parts.push(chunk.subarray(0, limit - size));
      size += chunk.length;
    }
    return { sha256: hash.digest("hex"), prefix: Buffer.concat(parts), size };
  }

  async function toolRead(scope, args = {}) {
    if (typeof args.path !== "string" || !args.path.trim()) {
      return { ok: false, error: "Parameter 'path' is required." };
    }
    return withResolvedWorkspace(
      scope,
      async (ws) => {
        const target = await safeResolvePath(ws.rootReal, args.path);
        const snapshot = await withFile(scope, ws, target, false, () => snapshotFile(target, scope.signal, MAX_READ_BYTES));
        if (!snapshot.sha256) return snapshot;
        const sliced = snapshot.prefix;
        const allLines = sliced.toString("utf8").split(/\r?\n/);
        const start = Math.max(1, Number(args.startLine || 1) || 1);
        const end = Math.min(
          allLines.length,
          Number(args.endLine || start + MAX_READ_LINES - 1) || start + MAX_READ_LINES - 1
        );
        const lines = allLines.slice(start - 1, end);
        return {
          ok: true,
          path: path.relative(ws.rootReal, target).replace(/\\/g, "/"),
          startLine: start,
          endLine: start + lines.length - 1,
          sha256: snapshot.sha256,
          totalLines: allLines.length,
          truncated: snapshot.size > MAX_READ_BYTES || end < allLines.length,
          content: lines.join("\n"),
        };
      },
      { timeoutMs: 15_000 }
    );
  }

  const conflict = () => ({ ok: false, conflict: true, error: "File changed. Read again before editing." });

  async function toolEdit(scope, args = {}) {
    if (typeof args.path !== "string" || !args.path.trim()) {
      return { ok: false, error: "Parameter 'path' is required." };
    }
    const targetText =
      typeof args.target === "string"
        ? args.target
        : typeof args.old_string === "string"
          ? args.old_string
          : typeof args.oldText === "string"
            ? args.oldText
            : null;
    const replacement =
      typeof args.replacement === "string"
        ? args.replacement
        : typeof args.new_string === "string"
          ? args.new_string
          : typeof args.newText === "string"
            ? args.newText
            : null;
    if (targetText === null || !targetText.length) {
      return { ok: false, error: "Parameter 'target' must be a non-empty string." };
    }
    if (replacement === null) {
      return { ok: false, error: "Parameter 'replacement' must be a string." };
    }
    const replaceAll = Boolean(args.replaceAll);
    return withResolvedWorkspace(
      scope,
      async (ws) => {
        const target = await safeResolvePath(ws.rootReal, args.path);
        return withFile(scope, ws, target, true, async () => {
          const original = await fsp.readFile(target);
          if (args.expectedSha256 !== undefined && args.expectedSha256 !== digest(original)) return conflict();
          const raw = original.toString("utf8");
          const firstIdx = raw.indexOf(targetText);
          if (firstIdx === -1) {
            return { ok: false, error: "Target text not found in file." };
          }
          let occurrences = 0;
          let pos = 0;
          while ((pos = raw.indexOf(targetText, pos)) !== -1) {
            occurrences++;
            pos += targetText.length;
          }
          if (occurrences > 1 && !replaceAll) {
            return {
              ok: false,
              error: `Target text matched ${occurrences} times. Provide more surrounding context or set replaceAll=true.`,
            };
          }
          const next = replaceAll ? raw.split(targetText).join(replacement) : raw.replace(targetText, () => replacement);
          if (Buffer.byteLength(next, "utf8") > MAX_WRITE_BYTES) {
            return { ok: false, error: `Resulting file exceeds ${MAX_WRITE_BYTES} bytes.` };
          }
          const blocked = guard(scope);
          if (blocked) return blocked;
          await fsp.writeFile(target, next, "utf8");
          return {
            ok: true,
            sha256: digest(next),
            path: path.relative(ws.rootReal, target).replace(/\\/g, "/"),
            replacements: replaceAll ? occurrences : 1,
            bytes: Buffer.byteLength(next, "utf8"),
          };
        });
      },
      { timeoutMs: 15_000 }
    );
  }

  async function toolWrite(scope, args = {}) {
    if (typeof args.path !== "string" || !args.path.trim()) {
      return { ok: false, error: "Parameter 'path' is required." };
    }
    if (String(args.mode || "").toLowerCase() === "replace") {
      return toolEdit(scope, args);
    }
    if (typeof args.content !== "string") {
      return { ok: false, error: "Parameter 'content' must be a string." };
    }
    if (Buffer.byteLength(args.content, "utf8") > MAX_WRITE_BYTES) {
      return { ok: false, error: `Content exceeds ${MAX_WRITE_BYTES} bytes.` };
    }
    return withResolvedWorkspace(
      scope,
      async (ws) => {
        const target = await safeResolvePath(ws.rootReal, args.path, { allowMissing: true });
        return withFile(scope, ws, target, true, async () => {
          if (args.expectedSha256 !== undefined) {
            let current = "missing";
            try {
              current = (await snapshotFile(target, scope.signal)).sha256;
            } catch (err) {
              if (err.code !== "ENOENT") throw err;
            }
            if (current !== args.expectedSha256) return conflict();
          }
          const snap = await readSmallUtf8Safe(target);
          await fsp.mkdir(path.dirname(target), { recursive: true });
          const blocked = guard(scope);
          if (blocked) return blocked;
          try {
            await fsp.writeFile(target, args.content, { flag: args.expectedSha256 === "missing" ? "wx" : "w" });
          } catch (err) {
            if (err.code === "EEXIST") return conflict();
            throw err;
          }
          return {
            ok: true,
            sha256: digest(args.content),
            path: path.relative(ws.rootReal, target).replace(/\\/g, "/"),
            bytes: Buffer.byteLength(args.content, "utf8"),
            existedBefore: snap.existed,
            ...(snap.existed && typeof snap.content === "string" && snap.content.length <= 64 * 1024
              ? { previousContent: snap.content }
              : {}),
          };
        });
      },
      { timeoutMs: 15_000 }
    );
  }

  async function toolSearch(scope, args = {}) {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) return { ok: false, error: "Parameter 'query' is required." };
    return withResolvedWorkspace(
      scope,
      async (ws) => {
        const startDir = await safeResolvePath(ws.rootReal, typeof args.path === "string" ? args.path : ".");
        const qLower = query.toLowerCase();
        const matches = [];
        let truncated = false;
        let filesScanned = 0;
        const deadline = Date.now() + 14_000;

        async function walk(dir, depth = 0) {
          if (depth > 8 || matches.length >= MAX_SEARCH_MATCHES || filesScanned >= MAX_SEARCH_FILES || Date.now() > deadline) {
            truncated = true;
            return;
          }
          let items;
          try {
            items = await fsp.readdir(dir, { withFileTypes: true });
          } catch {
            return;
          }
          for (const item of items) {
            scope.signal.throwIfAborted();
            if (matches.length >= MAX_SEARCH_MATCHES || filesScanned >= MAX_SEARCH_FILES || Date.now() > deadline) {
              truncated = true;
              return;
            }
            if (item.isDirectory()) {
              if (!SKIP_DIRS.has(item.name)) await walk(path.join(dir, item.name), depth + 1);
              continue;
            }
            if (!item.isFile()) continue;
            const full = path.join(dir, item.name);
            const rel = path.relative(ws.rootReal, full).replace(/\\/g, "/");
            if (rel.toLowerCase().includes(qLower)) {
              matches.push({ path: rel, line: 0, text: "[filename match]" });
            }
            filesScanned++;
            let st;
            try {
              st = await fsp.stat(full);
            } catch {
              continue;
            }
            if (st.size === 0 || st.size > MAX_SEARCH_FILE_BYTES) continue;
            let buf;
            try {
              buf = await withFile(scope, ws, full, false, () => fsp.readFile(full));
              if (!Buffer.isBuffer(buf)) throw new Error(buf.error);
            } catch {
              continue;
            }
            if (buf.subarray(0, 2048).includes(0)) continue;
            const lines = buf.toString("utf8").split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].toLowerCase().includes(qLower)) {
                matches.push({ path: rel, line: i + 1, text: lines[i].slice(0, 200) });
                if (matches.length >= MAX_SEARCH_MATCHES) {
                  truncated = true;
                  return;
                }
              }
            }
          }
        }
        await walk(startDir);
        return { ok: true, query, matches, truncated };
      },
      { timeoutMs: 18_000 }
    );
  }

  async function toolExec(scope, args = {}) {
    const command = typeof args.command === "string" ? args.command : "";
    if (!command.trim()) return { ok: false, error: "Parameter 'command' is required." };
    if (Buffer.byteLength(command, "utf8") > MAX_EXEC_CMD_BYTES) {
      return { ok: false, error: `Command exceeds ${MAX_EXEC_CMD_BYTES} bytes.` };
    }
    const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? 120_000) || 120_000, 1000), 132_000);
    const runExecOnce = (sockPath, shareId, operationId) =>
      new Promise((resolve) => {
        const conn = net.createConnection(sockPath);
        let raw = "";
        let submitted = false;
        let settled = false;
        const finish = (obj) => {
          if (settled) return;
          settled = true;
          conn.destroy();
          resolve(obj);
        };
        const trimOut = (s) =>
          typeof s === "string" && s.length > MAX_EXEC_OUT_CHARS ? s.slice(0, MAX_EXEC_OUT_CHARS) + "\n...[truncated]" : s;
        conn.setTimeout(timeoutMs, () => finish({ ok: false, error: "Command timed out waiting for PC response." }));
        conn.on("error", (err) => finish({ ok: false, _sockErr: !submitted, error: `Amadeus shell channel unavailable: ${err.message}` }));
        conn.on("connect", () => {
          if (scope.signal.aborted) return finish({ ok: false, aborted: true, error: "Cancelled" });
          const stale = guard(scope);
          if (stale) return finish(stale);
          submitted = true;
          conn.write(JSON.stringify(shareId ? { command, share: shareId, operationId } : { command }) + "\n");
        });
        conn.setEncoding("utf8");
        conn.on("data", (chunk) => {
          raw += chunk;
          const nl = raw.indexOf("\n");
          if (nl !== -1) {
            try {
              const parsed = JSON.parse(raw.slice(0, nl));
              finish({
                ok: !parsed.error && parsed.exitCode === 0,
                exitCode: parsed.exitCode,
                stdout: trimOut(parsed.stdout ?? ""),
                stderr: trimOut(parsed.stderr ?? ""),
                ...(parsed.error ? { error: parsed.error } : {}),
              });
            } catch (err) {
              finish({ ok: false, error: `Invalid response from PC shell: ${err.message}` });
            }
          }
        });
        conn.on("end", () => {
          if (!settled) finish({ ok: false, error: "Amadeus shell closed connection without a response." });
        });
      });

    const ws = await resolveLiveWorkspace(scope, { timeoutMs: 4500 });
    if (!ws.ok) return { ok: false, error: ws.error };
    const execute = device => schedule(scope.sessionKey, [
      ["exec:" + device.deviceKey, 4],
      ["shell:" + device.deviceKey + ":" + device.shareId, 1],
    ], scope.signal, () => {
      const blocked = guard(scope);
      if (blocked) return blocked;
      const run = id => runExecOnce(device.sockPath, device.shareId, id);
      return pcApprovals ? pcApprovals.track(scope, device, command, run) : run();
    });
    const first = await execute(ws);
    if (first._sockErr) {
      const ws2 = await resolveLiveWorkspace(scope, { forceRefresh: true, timeoutMs: 4500 });
      if (ws2.ok && ws2.sockPath !== ws.sockPath) {
        const second = await execute(ws2);
        delete second._sockErr;
        return second;
      }
      delete first._sockErr;
    }
    return first;
  }

  async function withWsSlot(scope, target, extraSlots, fn) {
    if (!workspaces) return { ok: false, error: "Workspace registry is not configured." };
    const slots = [ioSlots(target.wsId), ...(extraSlots || [])];
    return schedule(scope.sessionKey, slots, scope.signal, async () => {
      const blocked = guard(scope);
      if (blocked) return blocked;
      try {
        return await fn();
      } catch (err) {
        return { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
    });
  }

  async function wsToolList(scope, target, args = {}) {
    return withWsSlot(scope, target, [], async () => {
      return await workspaces.callFs(scope.owner, target.wsId, {
        project: target.relPath || ".",
        op: "list",
        path: typeof args.path === "string" ? args.path : ".",
        readOnly: effectiveReadOnly(scope),
        agentMode: true,
      });
    });
  }

  async function wsToolRead(scope, target, args = {}) {
    if (typeof args.path !== "string" || !args.path.trim()) {
      return { ok: false, error: "Parameter 'path' is required." };
    }
    return withWsSlot(scope, target, [], async () => {
      return await workspaces.callFs(scope.owner, target.wsId, {
        project: target.relPath || ".",
        op: "read",
        path: args.path,
        ...(args.startLine !== undefined ? { startLine: args.startLine } : {}),
        ...(args.endLine !== undefined ? { endLine: args.endLine } : {}),
        readOnly: effectiveReadOnly(scope),
        agentMode: true,
      });
    });
  }

  async function wsToolEdit(scope, target, args = {}) {
    if (typeof args.path !== "string" || !args.path.trim()) {
      return { ok: false, error: "Parameter 'path' is required." };
    }
    const targetText =
      typeof args.target === "string"
        ? args.target
        : typeof args.old_string === "string"
          ? args.old_string
          : typeof args.oldText === "string"
            ? args.oldText
            : null;
    const replacement =
      typeof args.replacement === "string"
        ? args.replacement
        : typeof args.new_string === "string"
          ? args.new_string
          : typeof args.newText === "string"
            ? args.newText
            : null;
    if (targetText === null || !targetText.length) {
      return { ok: false, error: "Parameter 'target' must be a non-empty string." };
    }
    if (replacement === null) {
      return { ok: false, error: "Parameter 'replacement' must be a string." };
    }
    const replaceAll = Boolean(args.replaceAll);
    const project = target.relPath || ".";
    return withWsSlot(scope, target, [], async () => {
      const res = await workspaces.callFs(scope.owner, target.wsId, {
        project,
        op: "edit",
        path: args.path,
        target: targetText,
        replacement,
        replaceAll,
        ...(args.expectedSha256 !== undefined ? { expectedSha256: args.expectedSha256 } : {}),
        readOnly: false,
        agentMode: true,
      });
      if (!res?.ok) return res || { ok: false, error: "Edit failed." };
      const oldStr = typeof res.beforeContent === "string" ? res.beforeContent : targetText;
      const newStr = typeof res.afterContent === "string" ? res.afterContent : replacement;
      const computed = computeUnifiedDiff(oldStr, newStr);
      const diffObj = {
        path: res.path,
        status: "modified",
        ...computed,
        wsId: target.wsId,
        project,
        sourceHint: "ws",
      };
      if (scope.sessionKey && typeof onFileDiff === "function" && (diffObj.added > 0 || diffObj.removed > 0)) {
        try {
          onFileDiff(scope.sessionKey, diffObj);
        } catch {}
      }
      return {
        ok: true,
        path: res.path,
        replacements: res.replacements,
        bytes: res.bytes,
        sha256: res.sha256,
        diff: diffObj,
      };
    });
  }

  async function wsToolWrite(scope, target, args = {}) {
    if (typeof args.path !== "string" || !args.path.trim()) {
      return { ok: false, error: "Parameter 'path' is required." };
    }
    if (String(args.mode || "").toLowerCase() === "replace") {
      return wsToolEdit(scope, target, args);
    }
    if (typeof args.content !== "string") {
      return { ok: false, error: "Parameter 'content' must be a string." };
    }
    if (Buffer.byteLength(args.content, "utf8") > MAX_WRITE_BYTES) {
      return { ok: false, error: `Content exceeds ${MAX_WRITE_BYTES} bytes.` };
    }
    const project = target.relPath || ".";
    return withWsSlot(scope, target, [], async () => {
      const res = await workspaces.callFs(scope.owner, target.wsId, {
        project,
        op: "write",
        path: args.path,
        content: args.content,
        ...(args.expectedSha256 !== undefined ? { expectedSha256: args.expectedSha256 } : {}),
        readOnly: false,
        agentMode: true,
      });
      if (!res?.ok) return res || { ok: false, error: "Write failed." };
      const existedBefore = Boolean(res.existedBefore);
      let diffObj;
      if (!existedBefore) {
        const created = buildCreatedFileDiff(
          typeof res.afterContent === "string" ? res.afterContent : args.content
        );
        diffObj = {
          path: res.path,
          ...created,
          wsId: target.wsId,
          project,
          sourceHint: "ws",
        };
      } else {
        const oldStr = typeof res.beforeContent === "string" ? res.beforeContent : "";
        const newStr = typeof res.afterContent === "string" ? res.afterContent : args.content;
        const computed = computeUnifiedDiff(oldStr, newStr);
        diffObj = {
          path: res.path,
          status: "modified",
          ...computed,
          wsId: target.wsId,
          project,
          sourceHint: "ws",
        };
      }
      if (
        scope.sessionKey &&
        typeof onFileDiff === "function" &&
        (diffObj.status === "created" || diffObj.added > 0 || diffObj.removed > 0)
      ) {
        try {
          onFileDiff(scope.sessionKey, diffObj);
        } catch {}
      }
      return {
        ok: true,
        path: res.path,
        bytes: res.bytes,
        sha256: res.sha256,
        existedBefore,
        ...(existedBefore && typeof res.beforeContent === "string" && res.beforeContent.length <= 64 * 1024
          ? { previousContent: res.beforeContent }
          : {}),
        diff: diffObj,
      };
    });
  }

  async function wsToolSearch(scope, target, args = {}) {
    const query = typeof args.query === "string" ? args.query.trim() : "";
    if (!query) return { ok: false, error: "Parameter 'query' is required." };
    return withWsSlot(scope, target, [["search:" + target.wsId, 2]], async () => {
      return await workspaces.callFs(scope.owner, target.wsId, {
        project: target.relPath || ".",
        op: "search",
        path: typeof args.path === "string" ? args.path : ".",
        query,
        readOnly: effectiveReadOnly(scope),
        agentMode: true,
      });
    });
  }

  async function wsToolExec(scope, target, args = {}) {
    if (!workspaces) return { ok: false, error: "Workspace registry is not configured." };
    const command = typeof args.command === "string" ? args.command : "";
    if (!command.trim()) return { ok: false, error: "Parameter 'command' is required." };
    if (Buffer.byteLength(command, "utf8") > MAX_EXEC_CMD_BYTES) {
      return { ok: false, error: `Command exceeds ${MAX_EXEC_CMD_BYTES} bytes.` };
    }
    const timeoutMs = Math.min(Math.max(Number(args.timeoutMs ?? 60_000) || 60_000, 1000), 132_000);
    const project = target.relPath || ".";
    let wsInfo;
    try {
      wsInfo = workspaces.resolve(scope.owner, target.wsId);
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }

    const trimOut = (s) =>
      typeof s === "string" && s.length > MAX_EXEC_OUT_CHARS
        ? s.slice(0, MAX_EXEC_OUT_CHARS) + "\n...[truncated]"
        : String(s ?? "");

    const runCall = async () => {
      const blocked = guard(scope);
      if (blocked) return blocked;
      const res = await workspaces.callExec(
        scope.owner,
        target.wsId,
        {
          project,
          command,
          timeoutMs,
          readOnly: effectiveReadOnly(scope),
        },
        timeoutMs,
        { signal: scope.signal }
      );
      if (!res || typeof res !== "object") return { ok: false, error: "Empty response from workspace exec." };
      return {
        ...res,
        ok: Boolean(res.ok),
        stdout: trimOut(res.stdout),
        stderr: trimOut(res.stderr),
      };
    };

    return schedule(
      scope.sessionKey,
      [
        ["exec:" + target.wsId, 4],
        ["shell:" + target.wsId + ":" + project, 1],
      ],
      scope.signal,
      async () => {
        const blocked = guard(scope);
        if (blocked) return blocked;
        const autoApproved = Boolean(
          scope.autoApprove || (scope.sessionKey && isSessionAutoApproved?.(scope.sessionKey))
        );
        try {
          if (autoApproved) {
            return await runCall();
          }
          if (pcApprovals) {
            const device = {
              deviceId: target.wsId,
              deviceLabel: wsInfo.label || target.wsId,
            };
            return await pcApprovals.track(scope, device, command, async (operationId) => {
              if (operationId) {
                const reply = await pcApprovals.route(
                  scope.owner,
                  {
                    requestId: operationId,
                    deviceId: target.wsId,
                    command,
                    root: `${target.wsId}/${project}`,
                    client: "__ws__",
                    remoteOnly: true,
                  },
                  scope.signal
                );
                if (reply?.decision !== "once") {
                  return {
                    ok: false,
                    approvalRequired: true,
                    error: "Пользователь отклонил выполнение команды.",
                  };
                }
                return await runCall();
              }
              if (scope.sessionKey && typeof isSessionAutoApproved === "function") {
                return {
                  ok: false,
                  approvalRequired: true,
                  error: "Требуется подтверждение выполнения команды (включи автоподтверждение чата).",
                };
              }
              return await runCall();
            });
          }
          if (scope.sessionKey && typeof isSessionAutoApproved === "function") {
            return {
              ok: false,
              approvalRequired: true,
              error: "Требуется подтверждение выполнения команды (включи автоподтверждение чата).",
            };
          }
          return await runCall();
        } catch (err) {
          return { ok: false, error: err instanceof Error ? err.message : String(err) };
        }
      }
    );
  }

  async function executeTool(scope, toolName, args = {}, signal) {
    try {
      return await dispatchTool(scope, toolName, args, signal);
    } catch (error) {
      return { ok: false, error: error.message, aborted: Boolean(signal?.aborted) };
    }
  }

  async function dispatchTool(scope, toolName, args, signal) {
    const clean = String(toolName || "").replace(/^mcp_(?:amadeus-pc|pc)_/i, "").replace(/^amadeus_/i, "");
    // The bridge allows 275s for long calls. Leave room for a full shell
    // timeout after waiting; an already submitted command is never replayed.
    const deadline = AbortSignal.timeout(clean === "exec" ? 135_000 : clean === "transfer" ? 270_000 : 40_000);
    scope = { ...scope, operation: clean, signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
      mutating: ["edit", "write", "exec", "transfer"].includes(clean) };
    const blocked = guard(scope);
    if (blocked) return blocked;
    if (clean === "status") return toolStatus(scope, args);
    if (clean === "transfer") return toolTransfer(scope, args);
    const rawTarget = args?.pc ?? args?.wsId;
    const sel = resolveTarget(scope, rawTarget);
    if (!sel.ok) return sel;
    if (sel.kind === "ws") {
      if (clean === "list") return wsToolList(scope, sel.target, args);
      if (clean === "read") return wsToolRead(scope, sel.target, args);
      if (clean === "edit") return wsToolEdit(scope, sel.target, args);
      if (clean === "write") return wsToolWrite(scope, sel.target, args);
      if (clean === "search") return wsToolSearch(scope, sel.target, args);
      if (clean === "exec") return wsToolExec(scope, sel.target, args);
      return { ok: false, error: `Unknown PC tool: ${toolName}` };
    }
    const targetScope = { ...scope, ...sel.target };
    if (clean === "list") return toolList(targetScope, args);
    if (clean === "read") return toolRead(targetScope, args);
    if (clean === "edit") return toolEdit(targetScope, args);
    if (clean === "write") return toolWrite(targetScope, args);
    if (clean === "search") return toolSearch(targetScope, args);
    if (clean === "exec") return toolExec(targetScope, args);
    return { ok: false, error: `Unknown PC tool: ${toolName}` };
  }

  /**
   * Fast bounded startup probe for Hybrid PC mode:
   * Checks live PC status, reads top-level entries (~0.5s), and reads AGENTS.md / CLAUDE.md if present.
   * Never throws and never exceeds `timeoutMs`.
   */
  async function probeContext(scope, { timeoutMs = 3500 } = {}) {
    const started = Date.now();
    const remaining = () => Math.max(250, timeoutMs - (Date.now() - started));
    const ws = await resolveLiveWorkspace(scope, { timeoutMs: Math.min(2200, timeoutMs) });
    if (!ws.ok) {
      return {
        online: false,
        wantedLabel: ws.wantedLabel || scope?.deviceLabel || scope?.name || "ПК",
        onlineNames: ws.onlineNames || [],
        error: ws.error || "",
      };
    }
    const result = {
      online: true,
      deviceId: ws.deviceId,
      deviceLabel: ws.deviceLabel,
      folderName: ws.folderName,
      localPath: scope?.localPath || ws.localPath || "",
      entries: [],
      docs: [],
      timedOut: false,
    };
    try {
      const dirents = await withTimeout(fsp.readdir(ws.rootReal, { withFileTypes: true }), remaining(), "root list");
      dirents.sort((a, b) => {
        const ad = a.isDirectory() ? 0 : 1;
        const bd = b.isDirectory() ? 0 : 1;
        if (ad !== bd) return ad - bd;
        return a.name.localeCompare(b.name);
      });
      result.entries = dirents.slice(0, 40).map((d) => (d.isDirectory() ? `${d.name}/` : d.name));

      const docNames = [];
      for (const candidate of ["AGENTS.md", "CLAUDE.md"]) {
        if (dirents.some((d) => d.isFile() && d.name === candidate)) docNames.push(candidate);
      }
      if (docNames.length && remaining() >= 400) {
        const loaded = await withTimeout(
          Promise.all(
            docNames.map(async (name) => {
              try {
                const raw = await fsp.readFile(path.join(ws.rootReal, name), "utf8");
                const trimmed = raw.trim();
                if (!trimmed) return null;
                return {
                  name,
                  text:
                      trimmed.length > MAX_CONTEXT_DOC_CHARS
                        ? trimmed.slice(0, MAX_CONTEXT_DOC_CHARS) + "\n...[обрезано, полная версия через pc:read]"
                        : trimmed,
                };
              } catch {
                return null;
              }
            })
          ),
          remaining(),
          "context docs"
        ).catch(() => []);
        result.docs = loaded.filter(Boolean);
      }
    } catch {
      result.timedOut = true;
    }
    return result;
  }

  async function listConnectedWorkspaces(owner, { forceRefresh = false, timeoutMs = 3500 } = {}) {
    const ownerStr = String(owner || "").trim();
    if (!isValidOwner(ownerStr)) return [];
    const devRes = await listOwnerDevices(ownerStr, { forceRefresh });
    if (!devRes.ok || !Array.isArray(devRes.devices) || !devRes.devices.length) return [];
    const out = [];
    for (const dev of devRes.devices) {
      if (!dev?.id || !UUID_RE.test(dev.id)) continue;
      if (dev.multiShare === true && Array.isArray(dev.shares) && dev.shares.length) {
        for (const share of dev.shares) {
          if (!share?.id || !SHARE_ID_RE.test(share.id)) continue;
          const projectDir = path.join(mountsRoot, dev.id, "project", share.id);
          try {
            const rootReal = await withTimeout(
              (async () => {
                const st = await fsp.stat(projectDir);
                if (!st.isDirectory()) throw new Error("not a dir");
                return await fsp.realpath(projectDir);
              })(),
              timeoutMs,
              "PC mount check"
            );
            out.push({
              deviceId: dev.id,
              bindingId: String(dev.binding || ""),
              shareId: share.id,
              label: String(dev.label || dev.id.slice(0, 8)),
              folderName: String(share.name || "project"),
              localPath: String(share.localPath || ""),
              rootReal,
            });
          } catch {}
        }
        continue;
      }
      const projectDir = path.join(mountsRoot, dev.id, "project");
      try {
        const rootReal = await withTimeout(
          (async () => {
            const st = await fsp.stat(projectDir);
            if (!st.isDirectory()) throw new Error("not a dir");
            return await fsp.realpath(projectDir);
          })(),
          timeoutMs,
          "PC mount check"
        );
        out.push({
          deviceId: dev.id,
          bindingId: String(dev.binding || ""),
          shareId: "",
          label: String(dev.label || dev.id.slice(0, 8)),
          folderName: String(dev.shares?.[0]?.name || "project"),
          localPath: String(dev.shares?.[0]?.localPath || ""),
          rootReal,
        });
      } catch {}
    }
    return out;
  }

  function extractRelativePcCandidates(rawPath, ws, sessionWorkspace = null) {
    let clean = String(rawPath || "").trim();
    if (!clean) return [];
    clean = clean.replace(/^file:\/\/\/(?=[A-Za-z]:)/i, "");
    clean = clean.replace(/^file:\/\//i, "");
    clean = clean.replace(/#.*$/, "");
    try {
      clean = decodeURIComponent(clean);
    } catch {}
    clean = clean.replace(/^\/+(?=[A-Za-z]:[\\/])/, "");
    clean = clean.replace(/\\/g, "/").trim();
    if (!clean) return [];

    const cands = [];
    const add = (r) => {
      const s = String(r || "").replace(/^\/+/, "").trim();
      if (s && !cands.includes(s)) cands.push(s);
    };

    // 1. Direct mount path: /run/amadeus-workspaces/<id>/project/...
    const mountPrefix = `/run/amadeus-workspaces/${ws.deviceId}/project/${ws.shareId ? ws.shareId + "/" : ""}`;
    if (clean.toLowerCase().startsWith(mountPrefix.toLowerCase())) {
      add(clean.slice(mountPrefix.length));
    }
    const rootPrefix = ws.rootReal.replace(/\\/g, "/").replace(/\/+$/, "") + "/";
    if (clean.startsWith(rootPrefix)) {
      add(clean.slice(rootPrefix.length));
    }

    // 2. Only match the actual root of this share for absolute paths.
    const wsLocal = String(ws.localPath || "").replace(/\\/g, "/").replace(/\/+$/, "");
    if (wsLocal && normPcLocalPath(clean).startsWith(normPcLocalPath(wsLocal) + "/")) {
      add(clean.slice(wsLocal.length + 1));
    }

    if (path.isAbsolute(clean) || /^[A-Za-z]:/.test(clean)) return cands;
    // Try the exact relative path first, including subdirectories named like the share.
    add(clean);
    // 3. Legacy relative references sometimes include the project folder.
    const folderName = String(ws.folderName || "").replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
    if (folderName) {
      const lowClean = clean.toLowerCase();
      if (lowClean.startsWith(folderName.toLowerCase() + "/")) {
        add(clean.slice(folderName.length + 1));
      }
    }


    return cands;
  }

  async function resolveOwnerPcFile(owner, rawPath, { sessionWorkspace = null, deviceId = "", shareId = "", forceRefresh = false } = {}) {
    const ownerStr = String(owner || "").trim();
    if (!isValidOwner(ownerStr) || !rawPath || typeof rawPath !== "string") return null;
    let workspaces = await listConnectedWorkspaces(ownerStr, { forceRefresh });
    if (!workspaces.length && !forceRefresh) {
      workspaces = await listConnectedWorkspaces(ownerStr, { forceRefresh: true });
    }
    if (!workspaces.length) return null;

    const sessionPcs = workspaceItems(sessionWorkspace).filter((i) => i.mode === "pc");
    // Order workspaces: exact deviceId/shareId first, then session binding/path/label, then remaining online devices
    const ordered = [...workspaces].sort((a, b) => {
      const score = (w) => {
        let s = 0;
        if (deviceId && w.deviceId === deviceId) s += 100;
        if (shareId && w.shareId === shareId) s += 90;
        for (const sp of sessionPcs) {
          if (sp.shareId && w.shareId && sp.shareId === w.shareId) s += 80;
          if (sp.localPath && w.localPath && normPcLocalPath(sp.localPath) === normPcLocalPath(w.localPath)) s += 60;
          if (sp.bindingId && w.bindingId === sp.bindingId) s += 50;
          if (sp.deviceLabel && w.label.toLowerCase() === String(sp.deviceLabel).toLowerCase()) s += 30;
          if (sp.deviceId && w.deviceId === sp.deviceId) s += 20;
        }
        return s;
      };
      return score(b) - score(a);
    });

    const filtered = ordered.filter(
      (w) => (!deviceId || w.deviceId === deviceId) && (!shareId || w.shareId === shareId)
    );
    for (const ws of filtered) {
      const relCandidates = extractRelativePcCandidates(rawPath, ws, sessionWorkspace);
      for (const rel of relCandidates) {
        if (BLOCKED_PC_SEGMENT_RE.test(rel) || BLOCKED_PC_BASENAME_RE.test(path.basename(rel))) continue;
        try {
          const absPath = await safeResolvePath(ws.rootReal, rel, { allowMissing: false });
          const relNorm = path.relative(ws.rootReal, absPath).replace(/\\/g, "/");
          if (BLOCKED_PC_SEGMENT_RE.test(relNorm) || BLOCKED_PC_BASENAME_RE.test(path.basename(absPath))) continue;
          const st = await withTimeout(fsp.stat(absPath), 4000, "PC stat");
          if (!st.isFile()) continue;
          const name = path.basename(absPath);
          const mime = guessMime(name);
          const kind = guessMediaKind(name, mime);
          const wsLocal = String(ws.localPath || "").replace(/[\\/]+$/, "");
          const localPath = wsLocal
            ? `${wsLocal}${wsLocal.includes("\\") ? "\\" : "/"}${relNorm.replace(/\//g, wsLocal.includes("\\") ? "\\" : "/")}`
            : relNorm;
          return {
            absPath,
            shareId: ws.shareId,
            relPath: relNorm,
            dirRel: path.dirname(relNorm) === "." ? "." : path.dirname(relNorm).replace(/\\/g, "/"),
            name,
            size: st.size,
            mtime: st.mtimeMs || 0,
            mime,
            kind,
            deviceId: ws.deviceId,
            deviceLabel: ws.label,
            folderName: ws.folderName,
            localPath,
          };
        } catch {}
      }
    }
    return null;
  }

  async function listOwnerPcDirectory(owner, deviceId, relPath = ".", { shareId = "", forceRefresh = false } = {}) {
    const ownerStr = String(owner || "").trim();
    if (!isValidOwner(ownerStr)) {
      throw Object.assign(new Error("Invalid owner"), { status: 400 });
    }
    const matchWs = (list) => list.find((w) => w.deviceId === deviceId && (!shareId || w.shareId === shareId));
    let workspaces = await listConnectedWorkspaces(ownerStr, { forceRefresh });
    let ws = matchWs(workspaces);
    if (!ws && !forceRefresh) {
      workspaces = await listConnectedWorkspaces(ownerStr, { forceRefresh: true });
      ws = matchWs(workspaces);
    }
    if (!ws) {
      throw Object.assign(new Error("Устройство ПК не подключено или недоступно"), { status: 404 });
    }
    const cleanRel = typeof relPath === "string" && relPath.trim() ? relPath.replace(/\\/g, "/").replace(/^\/+/, "") : ".";
    const targetDir = await safeResolvePath(ws.rootReal, cleanRel, { allowMissing: false });
    const resolvedRel = path.relative(ws.rootReal, targetDir).replace(/\\/g, "/") || ".";
    const dirents = await withTimeout(fsp.readdir(targetDir, { withFileTypes: true }), 8000, "PC readdir");

    const dirs = [];
    const files = [];
    for (const d of dirents.slice(0, 400)) {
      if (!d.name || d.name === "." || d.name === "..") continue;
      const childRel = resolvedRel === "." ? d.name : `${resolvedRel}/${d.name}`;
      if (BLOCKED_PC_SEGMENT_RE.test(childRel)) continue;
      if (d.isDirectory()) {
        dirs.push({
          type: "dir",
          source: "pc",
          deviceId: ws.deviceId,
          deviceLabel: ws.label,
          folderName: ws.folderName,
          name: d.name,
          relPath: childRel,
          size: 0,
          fileCount: 0,
          mtime: 0,
        });
      } else if (d.isFile()) {
        if (BLOCKED_PC_BASENAME_RE.test(d.name)) continue;
        const full = path.join(targetDir, d.name);
        const st = await withTimeout(fsp.stat(full), 2500, "PC file stat").catch(() => null);
        const mime = guessMime(d.name);
        const kind = guessMediaKind(d.name, mime);
        const q = `deviceId=${encodeURIComponent(ws.deviceId)}${ws.shareId ? `&shareId=${encodeURIComponent(ws.shareId)}` : ""}&path=${encodeURIComponent(childRel)}`;
        files.push({
          type: "file",
          source: "pc",
          deviceId: ws.deviceId,
          deviceLabel: ws.label,
          folderName: ws.folderName,
          name: d.name,
          relPath: childRel,
          dirRel: resolvedRel,
          shareId: ws.shareId,
          localPath: ws.localPath ? ws.localPath.replace(/[\\/]+$/, '') + '/' + childRel : childRel,
          size: st?.size || 0,
          mime,
          kind,
          mtime: st?.mtimeMs || 0,
          url: `/app/api/pc-file?${q}`,
          downloadUrl: `/app/api/pc-file?${q}&download=1`,
        });
      }
    }
    dirs.sort((a, b) => a.name.localeCompare(b.name));
    files.sort((a, b) => (b.mtime || 0) - (a.mtime || 0) || a.name.localeCompare(b.name));

    const parentRel =
      resolvedRel === "."
        ? null
        : path.dirname(resolvedRel) === "."
          ? "."
          : path.dirname(resolvedRel).replace(/\\/g, "/");
    return {
      root: ws.shareId ? `pc:${ws.deviceId}:${ws.shareId}` : `pc:${ws.deviceId}`,
      source: "pc",
      deviceId: ws.deviceId,
      shareId: ws.shareId || "",
      deviceLabel: ws.label,
      folderName: ws.folderName,
      currentRel: resolvedRel,
      parentRel,
      dirs,
      files,
    };
  }

  return {
    mintToken,
    revokeLease,
    revokeToken,
    verifyAuthHeader,
    invalidateOwnerCache,
    listConnectedWorkspaces,
    resolveOwnerPcFile,
    listOwnerPcDirectory,
    resolveLiveWorkspace,
    resolveClientDeviceMcps,
    listAvailableMcps,
    resolveSessionMcps,
    openUserMcpSocket,
    executeTool,
    probeContext,
  };
}
