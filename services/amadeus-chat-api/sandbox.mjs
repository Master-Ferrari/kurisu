import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { builtinDescriptions } from "./public/modules/mcp-descriptions.js";
import {
  ANTIGRAVITY_SPECIAL_HINT,
  AUTO_TITLE_HINT,
  CODEX_SPECIAL_HINT,
  STEPS_HINT,
  formatMcpCatalogText,
  normalizePromptTemplates,
  renderPromptTemplate,
} from "./public/modules/prompt-templates.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export function resolveDefaultUserBase(env = process.env) {
  if (env.AMADEUS_VM_USER_BASE) return env.AMADEUS_VM_USER_BASE;
  if (env.AMADEUS_CORE_ONLY === "1") return "/data/users";
  return path.join(os.homedir(), ".openclaw", "user-repos");
}
export const DEFAULT_USER_BASE = resolveDefaultUserBase();
export const DEFAULT_BWRAP_BIN = process.env.AMADEUS_BWRAP_BIN || "/usr/bin/bwrap";
export const PC_MCP_SCRIPT = path.join(__dirname, "amadeus-pc-mcp.mjs");
export const USER_MCP_BRIDGE_SCRIPT = path.join(__dirname, "amadeus-mcp-bridge.mjs");
export const BUILTIN_AMADEUS_BINDING_ID = "amadeus";
export const BUILTIN_AMADEUS_MCPS = new Set(["plugins", "clients", "pages"]);
export const MCP_SECRET_ENV_KEYS = Object.freeze([
  "AMADEUS_PC_TOKEN",
  "AMADEUS_LEGACY_TOKEN",
  "AMADEUS_USER_MCP_TOKEN",
]);
export const MCP_AUTH_GUEST_DIR = "/tmp/.amadeus-mcp-auth";
export const MCP_AUTH_FILENAME = "tokens.json";
export const MCP_AUTH_GUEST_FILE = `${MCP_AUTH_GUEST_DIR}/${MCP_AUTH_FILENAME}`;
const USER_MCP_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
const RESERVED_USER_MCP_NAMES = new Set(["amadeus", "pc"]);

export function isBuiltinAmadeusMcp(item) {
  if (!item || typeof item !== "object") return false;
  const name = String(item.name || "").trim().toLowerCase();
  if (!BUILTIN_AMADEUS_MCPS.has(name)) return false;
  return Boolean(
    item.builtin === true ||
      String(item.bindingId || "").trim().toLowerCase() === BUILTIN_AMADEUS_BINDING_ID
  );
}

export function normalizeSessionMcps(raw) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const name = String(item.name || "").trim().toLowerCase();
    if (!USER_MCP_NAME_RE.test(name) || RESERVED_USER_MCP_NAMES.has(name)) continue;
    if (isBuiltinAmadeusMcp(item)) {
      const dedupKey = `builtin:${name}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      out.push({
        bindingId: BUILTIN_AMADEUS_BINDING_ID,
        deviceId: "",
        deviceLabel: "Amadeus",
        name,
        builtin: true,
      });
      if (out.length >= 32) break;
      continue;
    }
    const bindingId = String(item.bindingId || "").trim().slice(0, 80);
    const deviceId = String(item.deviceId || "").trim().slice(0, 80);
    const deviceLabel = String(item.deviceLabel || "").trim().slice(0, 80);
    if (!bindingId && !deviceId && !deviceLabel) continue;
    const pcKey = bindingId || deviceId || deviceLabel.toLowerCase();
    const dedupKey = `${pcKey}:${name}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    out.push({ bindingId, deviceId, deviceLabel, name });
    if (out.length >= 32) break;
  }
  return out;
}

const EXEMPT_OWNERS = new Set(
  String(process.env.AMADEUS_SANDBOX_EXEMPT_OWNERS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean)
);

export function ensureOwnerWorkspaceDir(owner, userBase = DEFAULT_USER_BASE) {
  const dir = path.join(userBase, String(owner));
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  return dir;
}

function isSubpathOrSame(parentDir, targetPath) {
  const rel = path.relative(parentDir, targetPath);
  return rel !== ".." && !rel.startsWith(".." + path.sep) && !path.isAbsolute(rel);
}

export function willUseSandbox({
  owner,
  bwrapBin = DEFAULT_BWRAP_BIN,
  sandboxEnabled = process.env.AMADEUS_SANDBOX !== "0",
} = {}) {
  return usesSandbox(owner, bwrapBin, sandboxEnabled);
}

export function createMcpAuthStore({ sandboxed = true } = {}) {
  const hostDir = fs.mkdtempSync(path.join(os.tmpdir(), "amadeus-mcp-auth-"));
  try {
    fs.chmodSync(hostDir, 0o700);
  } catch {}
  const hostFile = path.join(hostDir, MCP_AUTH_FILENAME);
  const guestDir = sandboxed ? MCP_AUTH_GUEST_DIR : hostDir;
  const guestFile = sandboxed ? MCP_AUTH_GUEST_FILE : hostFile;
  let disposed = false;
  let seq = 0;

  function writeTokens(tokenMap = {}) {
    if (disposed) return;
    const payload = JSON.stringify(tokenMap && typeof tokenMap === "object" ? tokenMap : {});
    const tmpFile = path.join(hostDir, `.${MCP_AUTH_FILENAME}.${process.pid}.${++seq}.tmp`);
    fs.writeFileSync(tmpFile, payload, { encoding: "utf8", mode: 0o600 });
    try {
      fs.chmodSync(tmpFile, 0o600);
    } catch {}
    fs.renameSync(tmpFile, hostFile);
  }

  function clear() {
    if (disposed) return;
    try {
      writeTokens({});
    } catch {}
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    try {
      fs.rmSync(hostDir, { recursive: true, force: true });
    } catch {}
  }

  writeTokens({});

  return {
    hostDir,
    hostFile,
    guestDir,
    guestFile,
    sandboxed: Boolean(sandboxed),
    writeTokens,
    clear,
    dispose,
  };
}

export function collectWorkspaceMcpSpecs(workspaceEnv) {
  const specs = [];
  if (workspaceEnv?.mcpAmadeus) specs.push(workspaceEnv.mcpAmadeus);
  if (workspaceEnv?.mcpPc) specs.push(workspaceEnv.mcpPc);
  if (Array.isArray(workspaceEnv?.mcpUser)) {
    for (const m of workspaceEnv.mcpUser) {
      if (m?.name) specs.push(m);
    }
  }
  return specs;
}

export function extractMcpTokens(workspaceEnv) {
  const tokens = {};
  for (const spec of collectWorkspaceMcpSpecs(workspaceEnv)) {
    const key = String(spec.name || "").trim();
    if (!key) continue;
    const env = spec.envMap || (Array.isArray(spec.envList)
      ? Object.fromEntries(spec.envList.map((e) => [e.name, e.value]))
      : {});
    const entry = {};
    for (const secretKey of MCP_SECRET_ENV_KEYS) {
      const val = typeof env[secretKey] === "string" ? env[secretKey].trim() : "";
      if (val) entry[secretKey] = val;
    }
    if (Object.keys(entry).length > 0) {
      tokens[key] = entry;
    }
  }
  return tokens;
}

export function sanitizeMcpEnv(envMap, { tokenFile = "", tokenKey = "" } = {}) {
  const clean = {};
  let hadSecret = false;
  for (const [k, v] of Object.entries(envMap || {})) {
    if (MCP_SECRET_ENV_KEYS.includes(k)) {
      if (typeof v === "string" && v.trim()) hadSecret = true;
      continue;
    }
    clean[k] = v;
  }
  if (hadSecret && tokenFile) {
    clean.AMADEUS_TOKEN_FILE = tokenFile;
    if (tokenKey) clean.AMADEUS_TOKEN_KEY = tokenKey;
  }
  return clean;
}

function usesSandbox(owner, bwrapBin, enabled = process.env.AMADEUS_SANDBOX !== "0") {
  return enabled && !EXEMPT_OWNERS.has(String(owner)) && process.platform === "linux" && fs.existsSync(bwrapBin);
}

function repoMounts(ownerRoot, extraDirs) {
  const external = [...new Set(extraDirs.filter(d => d && path.isAbsolute(d))
    .map(d => path.resolve(d)).filter(d => !isSubpathOrSame(ownerRoot, d)))];
  return [
    { host: ownerRoot, guest: external.length ? "/files" : "/repo" },
    ...external.map((host, i) => ({ host, guest: i === 0 ? "/repo" : "/project-" + (i + 1) })),
  ];
}

export function agentPath(mounts, file) {
  if (!mounts?.length || !path.isAbsolute(file)) return file;
  const mount = mounts.find(m => isSubpathOrSame(m.host, file));
  return mount ? path.join(mount.guest, path.relative(mount.host, file)) : file;
}

export function hostPath(mounts, file) {
  if (!mounts?.length || !path.isAbsolute(file)) return file;
  const mount = mounts.find(m => isSubpathOrSame(m.guest, file));
  return mount ? path.join(mount.host, path.relative(mount.guest, file)) : file;
}

// Resolve a guest sandbox path (/repo/..., /files/..., /project-N/...) to a real host path
// within the owner's sandbox mounts. Non-guest paths are returned unchanged.
export function resolveSandboxHostPath({
  owner,
  rawPath,
  sessionWorkspace = null,
  userBase = DEFAULT_USER_BASE,
  isAdmin = false,
} = {}) {
  const file = String(rawPath || "").trim();
  if (!file || !path.isAbsolute(file)) return file;
  const isGuestPath =
    file === "/repo" ||
    file.startsWith("/repo/") ||
    file === "/files" ||
    file.startsWith("/files/") ||
    /^\/project-\d+(?:\/|$)/.test(file);
  if (!isGuestPath) return file;
  const ownerStr = String(owner || "").trim();
  if (!ownerStr) return null;
  const ownerRoot = path.join(userBase || DEFAULT_USER_BASE, ownerStr);
  const extraBindDirs = [];
  if (isAdmin && sessionWorkspace) {
    const vmItem = workspaceItems(sessionWorkspace).find((i) => i.mode === "vm");
    if (vmItem && typeof vmItem.absPath === "string" && vmItem.absPath) {
      const candidate = path.resolve(vmItem.absPath);
      if (fs.existsSync(candidate) && !isSubpathOrSame(ownerRoot, candidate)) {
        extraBindDirs.push(candidate);
      }
    }
  }
  const mounts = repoMounts(ownerRoot, extraBindDirs);
  const resolved = hostFilePath(mounts, file, true);
  if (resolved) return resolved;
  // Fallback to owner's personal storage if session workspace changed after the link was created.
  if (file.startsWith("/repo/") || file.startsWith("/files/")) {
    const guest = file.startsWith("/files/") ? "/files" : "/repo";
    const fallback = hostFilePath([{ host: ownerRoot, guest }], file, true);
    if (fallback) return fallback;
  }
  return null;
}

// A file consumed by the server must still resolve inside its guest mount.
export function hostFilePath(mounts, file, mountedOnly = false) {
  if (!mounts?.length || !path.isAbsolute(file)) return file;
  const mount = mounts.find(m => isSubpathOrSame(m.guest, file));
  if (!mount) return mountedOnly ? null : file;
  try {
    const real = fs.realpathSync(hostPath(mounts, file));
    return isSubpathOrSame(fs.realpathSync(mount.host), real) ? real : null;
  } catch {
    return null;
  }
}

const WS_ID_RE = /^ws[1-9]\d{0,5}$/;

export function normalizeWsRelPath(raw) {
  if (raw === undefined || raw === null) return ".";
  if (typeof raw !== "string") return null;
  const cleaned = raw.replace(/\\/g, "/").trim().replace(/^\/+|\/+$/g, "");
  if (!cleaned || cleaned === ".") return ".";
  if (cleaned.includes("\0") || /^[A-Za-z]:/.test(cleaned) || cleaned.length > 240) return null;
  const parts = [];
  for (const seg of cleaned.split("/")) {
    if (!seg || seg === ".") continue;
    if (seg === "..") return null;
    parts.push(seg);
  }
  return parts.length ? parts.join("/") : ".";
}

function normalizeLeafWorkspace(ws) {
  if (!ws || typeof ws !== "object") return null;
  if (ws.mode === "host") {
    return { mode: "host", name: "vm Amadeus" };
  }
  if (ws.mode === "vm" && typeof ws.absPath === "string" && ws.absPath) {
    return {
      mode: "vm",
      ...(ws.rootId ? { rootId: String(ws.rootId) } : {}),
      relPath: String(ws.relPath || "."),
      absPath: String(ws.absPath),
      ...(ws.name ? { name: String(ws.name).slice(0, 120) } : {}),
    };
  }
  if (ws.mode === "pc") {
    return {
      mode: "pc",
      ...(ws.name ? { name: String(ws.name).slice(0, 120) } : {}),
      ...(ws.deviceId ? { deviceId: String(ws.deviceId).slice(0, 80) } : {}),
      ...(ws.bindingId ? { bindingId: String(ws.bindingId).slice(0, 80) } : {}),
      ...(ws.deviceShortId ? { deviceShortId: String(ws.deviceShortId).slice(0, 24) } : {}),
      ...(ws.deviceLabel ? { deviceLabel: String(ws.deviceLabel).slice(0, 80) } : {}),
      ...(ws.localPath ? { localPath: String(ws.localPath).slice(0, 300) } : {}),
      ...(ws.shareId ? { shareId: String(ws.shareId).slice(0, 40) } : {}),
    };
  }
  if (ws.mode === "ws") {
    const wsId = String(ws.wsId || "").trim();
    const relPath = normalizeWsRelPath(ws.relPath);
    if (!WS_ID_RE.test(wsId) || relPath === null) return null;
    const fallbackName = relPath === "." ? wsId : relPath.split("/").pop();
    return {
      mode: "ws",
      wsId,
      relPath,
      name: String(ws.name || fallbackName).slice(0, 120),
      ...(ws.label ? { label: String(ws.label).slice(0, 80) } : {}),
    };
  }
  return null;
}

function workspaceItemKey(item) {
  if (!item || typeof item !== "object") return "";
  if (item.mode === "vm") return "vm";
  if (item.mode === "host") return "host";
  if (item.mode === "pc") {
    const device = item.bindingId ? 'b:' + item.bindingId : item.deviceId ? 'd:' + item.deviceId :
      'l:' + String(item.deviceLabel || item.name || "pc").trim().toLowerCase();
    const local = String(item.localPath || '').replace(/\\/g, '/').replace(/\/+$/, '');
    return JSON.stringify(['pc', device, item.shareId || (/^[a-z]:/i.test(local) ? local.toLowerCase() : local)]);
  }
  if (item.mode === "ws") {
    return JSON.stringify(["ws", item.wsId, normalizeWsRelPath(item.relPath) || "."]);
  }
  return "";
}

export function workspaceItems(ws) {
  if (!ws || typeof ws !== "object" || ws.mode === "none") return [];
  if (ws.mode === "multi" && Array.isArray(ws.items)) {
    return ws.items.filter(
      (x) => x && typeof x === "object" && x.mode && x.mode !== "none" && x.mode !== "multi"
    );
  }
  return ws.mode ? [ws] : [];
}

export function normalizeWorkspaceSpec(ws) {
  if (!ws || typeof ws !== "object") return { mode: "none" };
  if (ws.mode === "multi" && Array.isArray(ws.items)) {
    const dedup = new Map();
    for (const raw of ws.items) {
      const leaf = normalizeLeafWorkspace(raw);
      if (!leaf) continue;
      dedup.set(workspaceItemKey(leaf), leaf);
    }
    const items = [...dedup.values()];
    if (items.length === 0) return { mode: "none" };
    if (items.length === 1) return items[0];
    return { mode: "multi", items };
  }
  return normalizeLeafWorkspace(ws) || { mode: "none" };
}

export function filterAllowedWorkspace(ws, { isAdmin = false, allowVm = true } = {}) {
  const items = workspaceItems(ws).filter(
    (i) => (isAdmin || i.mode !== "host") && (allowVm || i.mode !== "vm")
  );
  return normalizeWorkspaceSpec({ mode: "multi", items });
}

/**
 * Resolves the safe working directory on the VM and optional PC MCP bridge configuration
 * for a session (`workspace.mode`: `'none'` | `'vm'` | `'pc'` | `'host'` | `'multi'`).
 */
export function resolveExecutionWorkspace({
  session,
  userBase = DEFAULT_USER_BASE,
  pcWorkspaceProxy = null,
  pcApiUrl = "",
  isAdmin = false,
  allowVm = true,
  bwrapBin = DEFAULT_BWRAP_BIN,
  clientMcps = null,
  sessionMcps = null,
  numberedDevices = null,
  availableWorkspaces = null,
  clientDeviceId = "",
  tokenLease = null,
  sandboxedRemote = false,
}) {
  const owner = String(session.owner);
  const leaseOpts = tokenLease && typeof tokenLease === "object"
    ? {
        ...(tokenLease.leaseId ? { leaseId: String(tokenLease.leaseId) } : {}),
        ...(tokenLease.requireActiveTurn ? { requireActiveTurn: true } : {}),
      }
    : {};
  const ownerRoot = ensureOwnerWorkspaceDir(owner, userBase);
  const items = workspaceItems(session.workspace);
  const hostItem = items.find((i) => i.mode === "host") || null;
  const vmItem = allowVm ? items.find((i) => i.mode === "vm") || null : null;
  const pcItems = items.filter((i) => i.mode === "pc");
  const wsEnvItems = items.filter((i) => i.mode === "ws");

  let cwd = ownerRoot;
  const extraBindDirs = [];
  let unsandboxed = false;
  let mcpPc = null;
  let senderPc = "";
  let mcpAmadeus = null;
  const mcpUser = [];
  const hintParts = [];

  if (pcWorkspaceProxy && pcApiUrl) {
    const legacyUrl = pcApiUrl.replace(/\/internal\/pc-tools$/, "/internal/legacy-chat");
    const legacyToken = pcWorkspaceProxy.mintToken({
      owner,
      sessionKey: session.key,
      purpose: "legacy-chat",
      ...leaseOpts,
    });
    const legacyEnvMap = {
      AMADEUS_ONLY_LEGACY: "1",
      AMADEUS_MCP_DESCRIPTION: builtinDescriptions.amadeus,
      AMADEUS_LEGACY_API_URL: legacyUrl,
      AMADEUS_LEGACY_TOKEN: legacyToken,
      AMADEUS_OWNER: owner,
    };
    mcpAmadeus = {
      name: "amadeus",
      command: process.execPath,
      args: [PC_MCP_SCRIPT],
      envMap: legacyEnvMap,
      envList: Object.entries(legacyEnvMap).map(([name, value]) => ({ name, value })),
    };
  }

  let vmRoot = "";
  if (vmItem && typeof vmItem.absPath === "string" && vmItem.absPath) {
    const candidate = path.resolve(vmItem.absPath);
    if (fs.existsSync(candidate)) {
      if (isSubpathOrSame(ownerRoot, candidate)) {
        cwd = candidate;
        vmRoot = candidate;
      } else if (isAdmin) {
        cwd = candidate;
        vmRoot = candidate;
        extraBindDirs.push(candidate);
      }
    }
  }

  const hostActive = Boolean(hostItem && isAdmin);
  const mounts = !hostActive && (usesSandbox(owner, bwrapBin) || sandboxedRemote) ? repoMounts(ownerRoot, extraBindDirs) : [];
  const agentCwd = agentPath(mounts, cwd);
  if (vmItem) {
    const isPersonalRoot = cwd === ownerRoot && (!vmItem.relPath || vmItem.relPath === ".");
    if (isPersonalRoot && !session.readOnly) {
      try {
        fs.mkdirSync(path.join(ownerRoot, "noproject"), { recursive: true, mode: 0o700 });
      } catch {}
    }
    const noProjNote = isPersonalRoot
      ? `. При необходимости работать вне конкретного проекта используй ${path.posix.join(agentCwd, "noproject")}.`
      : "";
    hintParts.push(
      session.nodeId && session.nodeId !== "nd1"
        ? "[Use amadeus.core_files for the selected folder on Core. /repo is local to this node.]"
        : `[Amadeus VM workspace: ${agentCwd}${session.readOnly ? " (READ-ONLY)" : ""}${noProjNote}]`
    );
  }
  if (hostActive) {
    unsandboxed = true;
    hintParts.push(
      `[Amadeus host VM workspace (vm Amadeus): ${cwd}. Running directly on the host VM without bwrap sandbox or filesystem restrictions.${session.readOnly ? " (READ-ONLY)" : ""}]`
    );
  }

  if ((pcItems.length > 0 || wsEnvItems.length > 0) && pcWorkspaceProxy && pcApiUrl) {
    // Never guess a PC number from the selection order if the relay is unavailable.
    const pcs = pcItems.map((pc, idx) => {
      const device = numberedDevices?.find(d => pc.bindingId
        ? d.bindingId === pc.bindingId : pc.deviceId && d.deviceId === pc.deviceId);
      const alias = device ? `pc${device.number}` : `target${idx + 1}`;
      // A reconnect can change the device ID while the workspace binding stays the same.
      if (clientDeviceId && device?.deviceId === clientDeviceId) senderPc = alias;
      return {
        alias,
        bindingId: pc.bindingId || "",
        deviceId: pc.deviceId || "",
        deviceLabel: pc.deviceLabel || "",
        localPath: pc.localPath || "",
        shareId: pc.shareId || "",
        name: pc.name || "",
      };
    });

    const groups = new Map();
    for (const pc of pcs) {
      if (!groups.has(pc.alias)) groups.set(pc.alias, []);
      groups.get(pc.alias).push(pc);
    }
    for (const group of groups.values()) {
      if (group.length > 1) group.forEach((pc, index) => { pc.alias += '.' + (index + 1); });
    }

    const wsTargets = wsEnvItems.map((w) => {
      const liveWs = Array.isArray(availableWorkspaces)
        ? availableWorkspaces.find((x) => x && x.id === w.wsId)
        : null;
      const relPath = normalizeWsRelPath(w.relPath) || ".";
      const projName = w.name || (relPath === "." ? "projects" : relPath.split("/").pop());
      const wsLabel = liveWs?.name || w.label || w.wsId;
      return {
        alias: w.wsId,
        wsId: w.wsId,
        relPath,
        name: projName,
        label: wsLabel,
      };
    });
    const wsGroups = new Map();
    for (const w of wsTargets) {
      if (!wsGroups.has(w.alias)) wsGroups.set(w.alias, []);
      wsGroups.get(w.alias).push(w);
    }
    for (const group of wsGroups.values()) {
      if (group.length > 1) group.forEach((w, index) => { w.alias += "." + (index + 1); });
    }

    const totalTargets = pcs.length + wsTargets.length;
    const formatWsDesc = (w) => {
      const wsHead = w.label && w.label !== w.wsId ? `${w.label} · ${w.wsId}` : w.wsId;
      const proj = w.relPath && w.relPath !== "." ? w.relPath : (w.name || "projects");
      return `${wsHead} / ${proj}`;
    };

    const transferTargets = [];
    if (pcs.length === 1 && wsTargets.length === 0) {
      transferTargets.push(`pc (${pcs[0].deviceLabel || pcs[0].name || "PC"})`);
    } else {
      for (const p of pcs) {
        transferTargets.push(`${p.alias} (${[p.deviceLabel, p.name || p.localPath].filter(Boolean).join(" · ") || "PC"})`);
      }
    }
    for (const w of wsTargets) {
      transferTargets.push(`${w.alias} (${formatWsDesc(w)})`);
    }
    if (vmRoot) {
      const vmLbl =
        vmItem.relPath && vmItem.relPath !== "." ? `сервер Amadeus/${vmItem.relPath}` : "сервер Amadeus";
      transferTargets.push(`vm (${vmLbl})`);
    }
    if (hostActive) {
      transferTargets.push("host (vm Amadeus)");
    }

    const transferEnabled = totalTargets >= 2 || Boolean(vmRoot) || hostActive;
    const token = pcWorkspaceProxy.mintToken({
      owner,
      sessionKey: session.key,
      purpose: "pc",
      ...leaseOpts,
      workspaceKey: JSON.stringify(normalizeWorkspaceSpec(session.workspace)),
      bindingId: pcs[0]?.bindingId || "",
      deviceId: pcs[0]?.deviceId || "",
      deviceLabel: pcs[0]?.deviceLabel || "",
      localPath: pcs[0]?.localPath || "",
      shareId: pcs[0]?.shareId || "",
      name: pcs[0]?.name || wsTargets[0]?.name || "",
      pcs,
      workspaces: wsTargets,
      vmRoot,
      hostEnabled: hostActive,
      hostCwd: hostActive ? cwd : "",
      transferEnabled,
      readOnly: Boolean(session.readOnly),
    });

    const multiTargetsDesc = [
      ...pcs.map((p) => `${p.alias} (${[p.deviceLabel, p.name || p.localPath].filter(Boolean).join(" · ") || "PC"})`),
      ...wsTargets.map((w) => `${w.alias} (${formatWsDesc(w)})`),
    ];

    const envMap = {
      AMADEUS_PC_API_URL: pcApiUrl,
      AMADEUS_PC_SCHEDULER: "1",
      AMADEUS_PC_TOKEN: token,
      AMADEUS_MCP_DESCRIPTION: builtinDescriptions.pc,
      AMADEUS_OWNER: owner,
      ...(totalTargets >= 2
        ? {
            AMADEUS_PC_MULTI: "1",
            AMADEUS_PC_TARGETS: multiTargetsDesc.join(", "),
          }
        : {}),
      ...(transferEnabled
        ? {
            AMADEUS_PC_TRANSFER: "1",
            AMADEUS_PC_TRANSFER_TARGETS: transferTargets.join(", "),
          }
        : {}),
    };
    mcpPc = {
      name: "pc",
      command: process.execPath,
      args: [PC_MCP_SCRIPT],
      envMap,
      envList: Object.entries(envMap).map(([name, value]) => ({ name, value })),
    };

    if (wsTargets.length === 0) {
      if (pcs.length === 1) {
        const label = [pcs[0].deviceLabel, pcs[0].name || pcs[0].localPath].filter(Boolean).join(" · ") || "PC";
        hintParts.push(
          `[Amadeus PC workspace connected via MCP server "pc": ${pcs[0].alias} = ${label}` +
            `${session.readOnly ? " (READ-ONLY mode: write/edit/exec disabled)" : ""}.\n` +
            `Use pc tools (status, list, read, edit, write, search, exec${transferEnabled ? ", transfer" : ""}) to inspect and work with files on the user's computer.]`
        );
      } else {
        const desc = pcs
          .map((p) => `- ${p.alias} = ${[p.deviceLabel, p.name || p.localPath].filter(Boolean).join(" · ") || "PC"}`)
          .join("\n");
        hintParts.push(
          `[Amadeus PC workspaces connected via MCP server "pc"${session.readOnly ? " (READ-ONLY mode: write/edit/exec/transfer disabled)" : ""}:\n${desc}\n` +
            "" +
            `Pass parameter pc (${pcs.map((p) => `"${p.alias}"`).join(", ")} or a unique device label) to pc tools (status, list, read, edit, write, search, exec).]`
        );
      }
      hintParts.push("[Independent PC calls may run concurrently. Wait for dependent operations. Commands queue per folder. On a file conflict, read again before retrying.]");
    } else if (pcs.length === 0 && wsTargets.length === 1) {
      const w = wsTargets[0];
      hintParts.push(
        `[Amadeus satellite workspace connected via MCP server "pc": ${w.alias} = ${formatWsDesc(w)}` +
          `${session.readOnly ? " (READ-ONLY mode: write/edit/exec disabled)" : ""}.\n` +
          `Use pc tools (status, list, read, edit, write, search, exec${transferEnabled ? ", transfer" : ""}) to work with files and run Linux bash commands inside the isolated bwrap project folder.]`
      );
      hintParts.push("[Independent PC/workspace calls may run concurrently. Wait for dependent operations. Commands queue per folder. On a file conflict, read again before retrying.]");
    } else {
      const lines = [
        ...pcs.map((p) => `- ${p.alias} (PC) = ${[p.deviceLabel, p.name || p.localPath].filter(Boolean).join(" · ") || "PC"}`),
        ...wsTargets.map((w) => `- ${w.alias} (Linux workspace) = ${formatWsDesc(w)}`),
      ].join("\n");
      const allAliases = [...pcs.map((p) => `"${p.alias}"`), ...wsTargets.map((w) => `"${w.alias}"`)].join(", ");
      hintParts.push(
        `[Amadeus workspaces connected via MCP server "pc"${session.readOnly ? " (READ-ONLY mode: write/edit/exec/transfer disabled)" : ""}:\n${lines}\n` +
          `Pass parameter pc (${allAliases}) to pc tools (status, list, read, edit, write, search, exec).]`
      );
      hintParts.push("[Independent PC/workspace calls may run concurrently. Wait for dependent operations. Commands queue per folder. On a file conflict, read again before retrying.]");
    }
    if (transferEnabled) {
      hintParts.push(
        `[Use pc.transfer to copy files or folders directly between attached environments without passing file contents through chat context.\nAvailable transfer endpoints:\n${transferTargets.map((t) => `- ${t}`).join("\n")}]`
      );
    }
  }

  const normalizedActiveMcps = [];
  const normalizedOfflineMcps = [];
  if (sessionMcps) {
    const activeSrc = Array.isArray(sessionMcps)
      ? sessionMcps
      : Array.isArray(sessionMcps.active)
        ? sessionMcps.active
        : [];
    const offlineSrc = Array.isArray(sessionMcps.offline) ? sessionMcps.offline : [];
    for (const item of activeSrc) {
      if (!item || typeof item !== "object") continue;
      normalizedActiveMcps.push({
        bindingId: String(item.bindingId || "").trim(),
        deviceId: String(item.deviceId || "").trim(),
        deviceLabel: String(item.deviceLabel || "ПК").trim(),
        name: String(item.name || "").trim().toLowerCase(),
        transport: item.transport === "http" ? "http" : "stdio",
      });
    }
    for (const item of offlineSrc) {
      if (!item || typeof item !== "object") continue;
      const nm = String(item.name || "").trim().toLowerCase();
      if (!USER_MCP_NAME_RE.test(nm) || RESERVED_USER_MCP_NAMES.has(nm)) continue;
      normalizedOfflineMcps.push({
        deviceLabel: String(item.deviceLabel || "ПК").trim(),
        name: nm,
      });
    }
  } else if (clientMcps?.mcps?.length) {
    for (const item of clientMcps.mcps) {
      normalizedActiveMcps.push({
        bindingId: String(clientMcps.bindingId || "").trim(),
        deviceId: String(clientMcps.deviceId || "").trim(),
        deviceLabel: String(clientMcps.deviceLabel || "ПК").trim(),
        name: String(item?.name || "").trim().toLowerCase(),
        transport: item?.transport === "http" ? "http" : "stdio",
      });
    }
  }

  const usedNames = new Set();
  const builtinSelected = normalizeSessionMcps(session?.mcps).filter(isBuiltinAmadeusMcp);
  if (builtinSelected.length > 0 && pcWorkspaceProxy && pcApiUrl) {
    const legacyUrl = pcApiUrl.replace(/\/internal\/pc-tools$/, "/internal/legacy-chat");
    const attachedBuiltins = [];
    for (const item of builtinSelected) {
      if (item.name === "pages" && !usedNames.has("pages")) {
        usedNames.add("pages");
        const pageToken = pcWorkspaceProxy.mintToken({
          owner,
          sessionKey: session.key,
          purpose: "legacy-chat",
      ...leaseOpts,
          pageToolsEnabled: true,
        });
        const envMap = {
          AMADEUS_ONLY_PAGES: "1",
          AMADEUS_MCP_DESCRIPTION: builtinDescriptions.pages,
          AMADEUS_LEGACY_API_URL: legacyUrl,
          AMADEUS_LEGACY_TOKEN: pageToken,
          AMADEUS_OWNER: owner,
        };
        mcpUser.push({
          name: "pages",
          rawName: "pages",
          deviceLabel: "Amadeus",
          transport: "builtin",
          builtin: true,
          command: process.execPath,
          args: [PC_MCP_SCRIPT],
          envMap,
          envList: Object.entries(envMap).map(([k, v]) => ({ name: k, value: v })),
        });
        attachedBuiltins.push("pages");
        continue;
      }
      if (item.name === "clients" && !usedNames.has("clients")) {
        usedNames.add("clients");
        const clientToken = pcWorkspaceProxy.mintToken({
          owner,
          sessionKey: session.key,
          purpose: "legacy-chat",
      ...leaseOpts,
          clientToolsEnabled: true,
        });
        const envMap = {
          AMADEUS_ONLY_CLIENTS: "1",
          AMADEUS_MCP_DESCRIPTION: builtinDescriptions.clients,
          AMADEUS_LEGACY_API_URL: legacyUrl,
          AMADEUS_LEGACY_TOKEN: clientToken,
          AMADEUS_OWNER: owner,
        };
        mcpUser.push({
          name: "clients",
          rawName: "clients",
          deviceLabel: "Amadeus",
          transport: "builtin",
          builtin: true,
          command: process.execPath,
          args: [PC_MCP_SCRIPT],
          envMap,
          envList: Object.entries(envMap).map(([k, v]) => ({ name: k, value: v })),
        });
        attachedBuiltins.push("clients");
        continue;
      }
      if (item.name !== "plugins" || usedNames.has("plugins")) continue;
      usedNames.add("plugins");
      const pluginToken = pcWorkspaceProxy.mintToken({
        owner,
        sessionKey: session.key,
        purpose: "legacy-chat",
      ...leaseOpts,
        pluginToolsEnabled: true,
      });
      const envMap = {
        AMADEUS_ONLY_PLUGINS: "1",
        AMADEUS_MCP_DESCRIPTION: builtinDescriptions.plugins,
        AMADEUS_LEGACY_API_URL: legacyUrl,
        AMADEUS_LEGACY_TOKEN: pluginToken,
        AMADEUS_OWNER: owner,
      };
      mcpUser.push({
        name: "plugins",
        rawName: "plugins",
        deviceLabel: "Amadeus",
        transport: "builtin",
        builtin: true,
        command: process.execPath,
        args: [PC_MCP_SCRIPT],
        envMap,
        envList: Object.entries(envMap).map(([k, v]) => ({ name: k, value: v })),
      });
      attachedBuiltins.push("plugins");
    }
    if (attachedBuiltins.length > 0) {
      const roNote = session.readOnly ? " (READ-ONLY: избегай изменяющих вызовов)" : "";
      const wikiHint = attachedBuiltins.includes("plugins")
        ? "\nПеред созданием или доработкой плагинов вызови read_plugin_guide, изучи веб-справку (вики) интерфейса FrameMono и Amadeus и по возможности следуй её принципам.\nДля новых плагинов по умолчанию рисуй обложку 640×320 WebP (2:1, ретро-пиксель-арт по референсам из read_plugin_guide) через imagegen (или программно) в манифест `// @amadeus icon ...` и обязательно создавай внутренний AGENTS.md (`agentsMd`) с устройством плагина, точками интеграции и мотивацией пользователя (для зависимых плагинов сначала читай AGENTS.md через `list_plugins`).\nЕсли плагину нужны настройки, оформляй их строго во вкладке общего окна `(настройки)` через `amadeus.settings.setTab({ title?, render | controls, footer? })` (полная разметка FrameMono в `render({ width, height, innerX, innerW, layout, bounds, palette, ui })` доступна всем плагинам, включая `// @amadeus isolated`; рабочая область `width: 22..66`, на десктопе `54..66`, `height: 5..24` + вертикальный скролл), а не отдельной модалкой, кнопкой в сайдбаре ради настроек или устаревшим `amadeus:open-plugin-settings`."
        : "";
      hintParts.push(
        `[Встроенные MCP-серверы Amadeus: ${attachedBuiltins.join(", ")}${roNote}.${wikiHint}${attachedBuiltins.includes("clients") ? "\nПеред созданием или обновлением альтернативных веб-клиентов вызови read_client_guide и read_client_changelog." : ""}]`
      );
    }
  }

  if (normalizedActiveMcps.length > 0 && pcWorkspaceProxy && pcApiUrl) {
    const userMcpUrl = pcApiUrl.replace(/\/internal\/pc-tools$/, "/internal/pc-mcp");
    const seenPairs = new Set();
    const byDevice = new Map();
    for (const item of normalizedActiveMcps) {
      const rawName = item.name;
      if (!USER_MCP_NAME_RE.test(rawName) || RESERVED_USER_MCP_NAMES.has(rawName)) {
        continue;
      }
      const pairKey = `${item.bindingId || item.deviceId || item.deviceLabel}:${rawName}`;
      if (seenPairs.has(pairKey)) continue;
      seenPairs.add(pairKey);

      let uniqueName = rawName;
      if (usedNames.has(uniqueName)) {
        let suffix = 2;
        while (usedNames.has(`${rawName}_${suffix}`)) suffix += 1;
        uniqueName = `${rawName}_${suffix}`;
      }
      usedNames.add(uniqueName);

      const token = pcWorkspaceProxy.mintToken({
        owner,
        sessionKey: session.key,
        purpose: "pc-mcp",
        ...leaseOpts,
        bindingId: item.bindingId || "",
        deviceId: item.deviceId || "",
        deviceLabel: item.deviceLabel || "",
        mcpName: rawName,
      });
      const envMap = {
        AMADEUS_USER_MCP_URL: userMcpUrl,
        AMADEUS_USER_MCP_TOKEN: token,
        AMADEUS_USER_MCP_NAME: uniqueName,
      };
      mcpUser.push({
        name: uniqueName,
        rawName,
        deviceLabel: item.deviceLabel || "ПК",
        transport: item.transport === "http" ? "http" : "stdio",
        command: process.execPath,
        args: [USER_MCP_BRIDGE_SCRIPT],
        envMap,
        envList: Object.entries(envMap).map(([k, v]) => ({ name: k, value: v })),
      });
      const devKey = item.deviceLabel || "ПК";
      if (!byDevice.has(devKey)) byDevice.set(devKey, []);
      byDevice.get(devKey).push(uniqueName);
    }
    if (byDevice.size > 0) {
      const roNote = session.readOnly ? " (READ-ONLY: избегай изменяющих вызовов)" : "";
      if (byDevice.size === 1) {
        const [[devLabel, names]] = [...byDevice.entries()];
        hintParts.push(`[Локальные MCP-серверы (${devLabel}): ${names.join(", ")}${roNote}.]`);
      } else {
        const groups = [...byDevice.entries()].map(([lbl, names]) => `- ${lbl}: ${names.join(", ")}`);
        hintParts.push(`[Локальные MCP-серверы${roNote}:\n${groups.join("\n")}]`);
      }
    }
  }

  if (normalizedOfflineMcps.length > 0) {
    const desc = normalizedOfflineMcps.length === 1 ? `${normalizedOfflineMcps[0].deviceLabel}/${normalizedOfflineMcps[0].name}.` : `\n${normalizedOfflineMcps.map((m) => `- ${m.deviceLabel}/${m.name}`).join("\n")}`;
    hintParts.push(
      `[Выбранные MCP-серверы сейчас недоступны (ПК офлайн или сервер не найден):${normalizedOfflineMcps.length === 1 ? " " : ""}${desc}]`
    );
  }

  if (pcItems.length === 0 && wsEnvItems.length === 0 && hintParts.length > 0) {
    hintParts.push("[В приложении Amadeus на пк я могу дать тебе доступ к моему пк.]");
  }

  return {
    ownerRoot,
    vmRoot,
    mounts,
    cwd: agentCwd,
    extraBindDirs,
    unsandboxed,
    mcpPc,
    mcpAmadeus,
    mcpUser,
    workspaceHint: hintParts.join("\n"),
    senderPc,
  };
}

/**
 * Builds `bwrap` command arguments isolating an agent process per owner while
 * preserving required toolchains (`node`, `agy`/`codex`, `amadeus-pc-mcp.mjs`) and auth state dirs.
 */
export function buildSandboxSpawn({
  owner,
  binPath,
  binArgs = [],
  authHomeSubdirs = [],
  userBase = DEFAULT_USER_BASE,
  bwrapBin = DEFAULT_BWRAP_BIN,
  extraBindDirs = [],
  extraRoBinds = [],
  chdir = "/repo",
  sandboxEnabled = process.env.AMADEUS_SANDBOX !== "0",
}) {
  const ownerStr = String(owner);
  const ownerRoot = ensureOwnerWorkspaceDir(ownerStr, userBase);

  if (!usesSandbox(ownerStr, bwrapBin, sandboxEnabled)) {
    return {
      command: binPath,
      args: binArgs,
      boundDirs: new Set(extraBindDirs),
      sandboxed: false,
    };
  }

  const homeDir = os.homedir();
  const args = [];

  for (const sysDir of [
    "/usr",
    "/lib",
    "/lib64",
    "/bin",
    "/sbin",
    "/etc",
    "/run/systemd/resolve",
    "/run/resolvconf",
  ]) {
    if (fs.existsSync(sysDir)) {
      args.push("--ro-bind", sysDir, sysDir);
    }
  }

  args.push("--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp");
  args.push("--tmpfs", homeDir);

  const mountedRoots = ["/usr", "/lib", "/lib64", "/bin", "/sbin", "/etc"];
  const isAlreadyMounted = (targetPath) =>
    Boolean(targetPath) && mountedRoots.some((root) => isSubpathOrSame(root, targetPath));

  const localOpt = path.join(homeDir, ".local", "opt");
  if (fs.existsSync(localOpt)) {
    args.push("--ro-bind", localOpt, localOpt);
    mountedRoots.push(localOpt);
  }
  const localBin = path.join(homeDir, ".local", "bin");
  if (fs.existsSync(localBin)) {
    args.push("--ro-bind", localBin, localBin);
    mountedRoots.push(localBin);
  }

  for (const sub of authHomeSubdirs) {
    const full = path.join(homeDir, sub);
    if (fs.existsSync(full)) {
      args.push("--bind", full, full);
      mountedRoots.push(full);
    }
  }

  const execRoot = path.dirname(path.dirname(process.execPath));
  if (
    execRoot &&
    execRoot !== "/" &&
    execRoot !== homeDir &&
    !isAlreadyMounted(execRoot) &&
    fs.existsSync(execRoot)
  ) {
    args.push("--ro-bind", execRoot, execRoot);
    mountedRoots.push(execRoot);
  }

  if (path.isAbsolute(binPath) && fs.existsSync(binPath)) {
    // Bind parent runtime dir if binPath is a symlink into e.g. ~/.local/share/... outside mounted roots
    try {
      const realBin = fs.realpathSync(binPath);
      const realDir = path.dirname(path.dirname(realBin));
      if (
        realDir &&
        realDir !== "/" &&
        realDir !== homeDir &&
        !isAlreadyMounted(realBin) &&
        !isAlreadyMounted(realDir) &&
        fs.existsSync(realDir)
      ) {
        args.push("--ro-bind", realDir, realDir);
        mountedRoots.push(realDir);
      }
    } catch {}
    if (!isAlreadyMounted(binPath)) {
      args.push("--ro-bind", binPath, binPath);
    }
  }

  if (fs.existsSync(PC_MCP_SCRIPT) && !isAlreadyMounted(PC_MCP_SCRIPT)) {
    args.push("--ro-bind", PC_MCP_SCRIPT, PC_MCP_SCRIPT);
  }
  if (fs.existsSync(USER_MCP_BRIDGE_SCRIPT) && !isAlreadyMounted(USER_MCP_BRIDGE_SCRIPT)) {
    args.push("--ro-bind", USER_MCP_BRIDGE_SCRIPT, USER_MCP_BRIDGE_SCRIPT);
  }

  const personaDir = path.join(__dirname, "persona");
  if (fs.existsSync(personaDir) && !isAlreadyMounted(personaDir)) {
    args.push("--ro-bind", personaDir, personaDir);
  }
  const framemonoGuideFile = path.join(__dirname, "public", "framemono-guide.html");
  if (fs.existsSync(framemonoGuideFile) && !isAlreadyMounted(framemonoGuideFile)) {
    args.push("--ro-bind", framemonoGuideFile, framemonoGuideFile);
  }

  for (const mount of repoMounts(ownerRoot, extraBindDirs)) {
    args.push("--bind", mount.host, mount.guest);
  }
  const safeChdir = typeof chdir === "string" && chdir.startsWith("/") ? chdir : "/repo";
  args.push("--chdir", safeChdir, "--setenv", "PWD", safeChdir);

  for (const bind of extraRoBinds) {
    if (bind?.host && bind?.guest && fs.existsSync(bind.host)) {
      args.push("--ro-bind", bind.host, bind.guest);
    }
  }

  args.push("--unshare-pid", "--die-with-parent", "--", binPath, ...binArgs);
  return {
    command: bwrapBin,
    args,
    boundDirs: new Set(extraBindDirs),
    sandboxed: true,
  };
}

export function buildPromptTagValues({
  session = {},
  workspaceEnv = {},
  showSteps = false,
  attachmentPaths = [],
  isStep = false,
  previous = null,
  forceChanged = false, engine = null,
} = {}) {
  const workspaceHint = workspaceEnv.workspaceHint ||
    (session.readOnly
      ? "[Рабочая среда Amadeus не подключена. Режим только чтения.]\n[В приложении Amadeus на пк я могу дать тебе доступ к моему пк.]"
      : "[Рабочая среда Amadeus не подключена.]\n[В приложении Amadeus на пк я могу дать тебе доступ к моему пк.]");
  const workspaceKey = JSON.stringify(session.workspace || null);
  const senderPc = workspaceEnv.senderPc || "";
  const hasMcpCatalog = Boolean(workspaceEnv.mcpCatalog);
  const mcpCatalog = JSON.stringify(workspaceEnv.mcpCatalog || []);

  const workspaceChanged =
    forceChanged || !previous || previous.workspaceHint !== workspaceHint || previous.workspaceKey !== workspaceKey;
  const senderPcChanged =
    forceChanged || !previous || (previous.senderPc || "") !== senderPc;
  const mcpCatalogChanged =
    forceChanged || (hasMcpCatalog && (!previous || previous.mcpCatalog !== mcpCatalog));

  const senderPcText = senderPc
    ? `[Пользователь пишет с ${senderPc}. «На этом компьютере» относится к ${senderPc}.]`
    : "[Текущий компьютер пользователя неизвестен.]";
  const mcpCatalogText = hasMcpCatalog
    ? formatMcpCatalogText(workspaceEnv.mcpCatalog)
    : "";
  let filesText = "";
  if (Array.isArray(attachmentPaths) && attachmentPaths.length > 0) {
    const list = attachmentPaths
      .map((a) => `- ${a.name || path.basename(a.absPath)}: ${agentPath(workspaceEnv.mounts, a.absPath)}${a.mime ? ` (${a.mime})` : ""}`)
      .join("\n");
    filesText = `[Attached files in workspace:\n${list}]`;
  }

  const activeEngine = String(engine || session?.engine || "codex").trim().toLowerCase();
  const isAgy = activeEngine === "agy" || activeEngine === "antigravity";
  const isCodex = activeEngine === "codex";
  const tagValues = {
    "codex-special": isCodex ? CODEX_SPECIAL_HINT : "",
    "antigravity-special": isAgy ? ANTIGRAVITY_SPECIAL_HINT : "",
    шаги: showSteps ? STEPS_HINT : "",
    автоназвание: !isStep && session.autoTitle && workspaceEnv.mcpAmadeus ? AUTO_TITLE_HINT : "",
    среда: workspaceChanged ? workspaceHint : "",
    пк: senderPcChanged ? senderPcText : "",
    мсп: mcpCatalogChanged ? mcpCatalogText : "",
    файлы: filesText,
  };

  const contextChanged = !previous || workspaceChanged || senderPcChanged || mcpCatalogChanged;
  return {
    tagValues,
    contextChanged,
    nextContext: { workspaceHint, workspaceKey, senderPc, mcpCatalog },
  };
}

export function formatPromptText({
  text = "", attachmentPaths = [], threadId, session, workspaceEnv, showSteps = false,
  previousPromptContext, onPromptContext, promptTemplates = null, engine = null,
}) {
  const previous = previousPromptContext?.threadId === threadId ? previousPromptContext : null;
  const isStep = Boolean(previous);
  const templates = normalizePromptTemplates(promptTemplates);
  const activeTemplate = isStep ? templates.step : templates.start;
  const { tagValues, contextChanged, nextContext } = buildPromptTagValues({
    session,
    workspaceEnv,
    showSteps,
    attachmentPaths,
    isStep,
    previous, engine,
  });
  if (contextChanged) {
    onPromptContext?.({ threadId, ...nextContext });
  }
  const messageText = text && String(text).trim()
    ? String(text).trim()
    : (Array.isArray(attachmentPaths) && attachmentPaths.length > 0 ? "Посмотри прикреплённые файлы." : "");
  return renderPromptTemplate(activeTemplate, tagValues, { messageText });
}
