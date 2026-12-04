import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export const DEFAULT_USER_BASE =
  process.env.AMADEUS_VM_USER_BASE || "/home/nv1c56f5f39540/.openclaw/user-repos";
export const DEFAULT_BWRAP_BIN = process.env.AMADEUS_BWRAP_BIN || "/usr/bin/bwrap";
export const PC_MCP_SCRIPT = path.join(__dirname, "amadeus-pc-mcp.mjs");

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
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

/**
 * Resolves the safe working directory on the VM and optional PC MCP bridge configuration
 * for a session (`workspace.mode`: `'none'` | `'vm'` | `'pc'` | `'host'`).
 */
export function resolveExecutionWorkspace({
  session,
  userBase = DEFAULT_USER_BASE,
  pcWorkspaceProxy = null,
  pcApiUrl = "",
  isAdmin = false,
}) {
  const owner = String(session.owner);
  const ownerRoot = ensureOwnerWorkspaceDir(owner, userBase);
  const ws = session.workspace || { mode: "none" };

  let cwd = ownerRoot;
  const extraBindDirs = [];
  let unsandboxed = false;
  let mcpPc = null;
  let mcpAmadeus = null;
  let workspaceHint = "";

  if (pcWorkspaceProxy && pcApiUrl) {
    const legacyUrl = pcApiUrl.replace(/\/internal\/pc-tools$/, "/internal/legacy-chat");
    const legacyToken = pcWorkspaceProxy.mintToken({
      owner,
      sessionKey: session.key,
      purpose: "legacy-chat",
    });
    const legacyEnvMap = {
      AMADEUS_ONLY_LEGACY: "1",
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

  if (ws.mode === "host" && isAdmin) {
    unsandboxed = true;
    workspaceHint = `[Amadeus host VM workspace (vm Amadeus): ${cwd}. Running directly on the host VM without bwrap sandbox or filesystem restrictions.${session.readOnly ? " (READ-ONLY)" : ""}]`;
  } else if (ws.mode === "vm" && typeof ws.absPath === "string" && ws.absPath) {
    const candidate = path.resolve(ws.absPath);
    if (fs.existsSync(candidate)) {
      if (isSubpathOrSame(ownerRoot, candidate)) {
        cwd = candidate;
      } else if (isAdmin) {
        cwd = candidate;
        extraBindDirs.push(candidate);
      }
    }
    workspaceHint = `[Amadeus VM workspace: ${cwd}${session.readOnly ? " (READ-ONLY)" : ""}]`;
  } else if (ws.mode === "pc" && pcWorkspaceProxy && pcApiUrl) {
    const token = pcWorkspaceProxy.mintToken({
      owner,
      sessionKey: session.key,
      purpose: "pc",
      bindingId: ws.bindingId || "",
      deviceId: ws.deviceId || "",
      deviceLabel: ws.deviceLabel || "",
      localPath: ws.localPath || "",
      name: ws.name || "",
      readOnly: Boolean(session.readOnly),
    });
    const envMap = {
      AMADEUS_PC_API_URL: pcApiUrl,
      AMADEUS_PC_TOKEN: token,
      AMADEUS_OWNER: owner,
    };
    mcpPc = {
      name: "pc",
      command: process.execPath,
      args: [PC_MCP_SCRIPT],
      envMap,
      envList: Object.entries(envMap).map(([name, value]) => ({ name, value })),
    };
    const label = [ws.deviceLabel, ws.name || ws.localPath].filter(Boolean).join(" · ") || "PC";
    workspaceHint =
      `[Amadeus PC workspace connected via MCP server "pc": ${label}` +
      `${session.readOnly ? " (READ-ONLY mode: write/edit/exec disabled)" : ""}. ` +
      `Use pc tools (status, list, read, edit, write, search, exec) to inspect and work with files on the user's computer.]`;
  }

  return {
    ownerRoot,
    cwd,
    extraBindDirs,
    unsandboxed,
    mcpPc,
    mcpAmadeus,
    workspaceHint,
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
  sandboxEnabled = process.env.AMADEUS_SANDBOX !== "0",
}) {
  const ownerStr = String(owner);
  const ownerRoot = ensureOwnerWorkspaceDir(ownerStr, userBase);

  const canUseBwrap =
    sandboxEnabled &&
    !EXEMPT_OWNERS.has(ownerStr) &&
    process.platform === "linux" &&
    fs.existsSync(bwrapBin);

  if (!canUseBwrap) {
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

  const personaPath = path.join(__dirname, "persona", "kurisu.md");
  if (!isAlreadyMounted(personaPath)) args.push("--ro-bind", personaPath, personaPath);

  args.push("--bind", ownerRoot, ownerRoot);

  const boundSet = new Set();
  for (const extra of extraBindDirs) {
    if (!extra || !path.isAbsolute(extra) || !fs.existsSync(extra)) continue;
    const resolved = path.resolve(extra);
    if (boundSet.has(resolved) || isSubpathOrSame(ownerRoot, resolved)) continue;
    boundSet.add(resolved);
    args.push("--bind", resolved, resolved);
  }

  args.push("--unshare-pid", "--die-with-parent", "--", binPath, ...binArgs);
  return {
    command: bwrapBin,
    args,
    boundDirs: boundSet,
    sandboxed: true,
  };
}

export function formatPromptText({ text = "", workspaceHint = "", attachmentPaths = [] } = {}) {
  const sections = ["[Здесь тебя зовут Курису. Говори о себе в женском роде. При флирте, нетехнических вопросах о тебе или непринуждённой болтовне прочти свой образ через read_persona.]"];
  if (workspaceHint) sections.push(workspaceHint);
  if (Array.isArray(attachmentPaths) && attachmentPaths.length > 0) {
    const list = attachmentPaths
      .map((a) => `- ${a.name || path.basename(a.absPath)}: ${a.absPath}${a.mime ? ` (${a.mime})` : ""}`)
      .join("\n");
    sections.push(`[Attached files in workspace:\n${list}]`);
  }
  if (text && String(text).trim()) {
    sections.push(String(text).trim());
  } else if (attachmentPaths.length > 0) {
    sections.push("Посмотри прикреплённые файлы.");
  }
  return sections.join("\n\n");
}
