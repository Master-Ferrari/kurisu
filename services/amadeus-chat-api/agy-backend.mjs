import { spawn, execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";

import {
  enrichDiffEntries,
  extractDiffsFromToolCall,
  mergeDiffEntries,
  snapshotTextFileSafe,
} from "./diff-utils.mjs";
import { isValidOwner } from "./user-scope.mjs";

const execFileAsync = promisify(execFile);

const DEFAULT_AGY_BIN =
  process.env.AMADEUS_AGY_BIN || "/home/nv1c56f5f39540/.local/bin/agy";
const DEFAULT_BWRAP_BIN =
  process.env.AMADEUS_BWRAP_BIN || "/usr/bin/bwrap";
const DEFAULT_USER_BASE =
  process.env.AMADEUS_VM_USER_BASE || "/home/nv1c56f5f39540/.openclaw/user-repos";
const DEFAULT_MOUNTS_ROOT =
  process.env.AMADEUS_MOUNTS_ROOT || "/run/amadeus-workspaces";
const DEFAULT_PC_MCP_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "amadeus-pc-mcp.mjs"
);
const UUID_RE = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const ACP_IDLE_SHUTDOWN_MS = 20 * 60 * 1000;
const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|max)$/;
const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];
const IGNORED_TOOL_NAMES = new Set([
  "user_input",
  "agent_response",
  "system_message",
  "unknown",
  "thinking",
  "thought",
  "ask_question",
  "update_steps",
]);

const FALLBACK_MODELS = [
  {
    id: "agy/gemini-4-neon",
    shortId: "agy:gemini-4-neon",
    name: "AGY · Gemini 4 Neon",
    provider: "agy",
    engine: "agy",
    reasoning: true,
    thinkingOptions: ["low", "medium", "high", "xhigh"],
    variants: {
      low: "gemini-4-neon-low",
      medium: "gemini-4-neon-medium",
      high: "gemini-4-neon-high",
      xhigh: "gemini-4-neon-xhigh",
    },
  },
  {
    id: "agy/claude-opus-5-5",
    shortId: "agy:claude-opus-5-5",
    name: "AGY · Claude Opus 5.5",
    provider: "agy",
    engine: "agy",
    reasoning: true,
    thinkingOptions: ["low", "medium", "high"],
    variants: {
      low: "claude-opus-5-5-low",
      medium: "claude-opus-5-5-medium",
      high: "claude-opus-5-5-high",
    },
  },
  {
    id: "agy/claude-sonnet-5-5",
    shortId: "agy:claude-sonnet-5-5",
    name: "AGY · Claude Sonnet 5.5",
    provider: "agy",
    engine: "agy",
    reasoning: true,
    thinkingOptions: ["low", "medium", "high"],
    variants: {
      low: "claude-sonnet-5-5-low",
      medium: "claude-sonnet-5-5-medium",
      high: "claude-sonnet-5-5-high",
    },
  },
];

export function isAgySessionKey(key) {
  return typeof key === "string" && /^agent:agy:amadeus:direct:[1-9]\d{0,18}:/.test(key);
}

/** Parse `agy models` tab-separated output into grouped Amadeus model descriptors */
export function parseAgyModelsOutput(stdout) {
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  /** @type {Map<string, { base: string, displayName: string, variants: Record<string, string>, levels: Set<string> }>} */
  const grouped = new Map();

  for (const line of lines) {
    if (!line.includes("\t")) continue;
    const [rawId, rawLabel] = line.split("\t").map((s) => s.trim());
    if (!rawId || !/^[a-z0-9._-]+$/i.test(rawId)) continue;
    const m = rawId.match(EFFORT_SUFFIX_RE);
    if (m) {
      const base = m[1];
      const level = m[2];
      const cleanName = (rawLabel || base).replace(/\s*\((?:Low|Medium|High|XHigh|Max)\)\s*$/i, "").trim();
      let g = grouped.get(base);
      if (!g) {
        g = { base, displayName: cleanName || base, variants: {}, levels: new Set() };
        grouped.set(base, g);
      }
      g.variants[level] = rawId;
      g.levels.add(level);
    } else {
      if (!grouped.has(rawId)) {
        grouped.set(rawId, {
          base: rawId,
          displayName: rawLabel || rawId,
          variants: {},
          levels: new Set(["low", "medium", "high", "xhigh"]),
        });
      }
    }
  }

  const out = [];
  for (const g of grouped.values()) {
    const thinkingOptions = EFFORT_ORDER.filter((l) => g.levels.has(l));
    const shortName = g.base.replace(/^gemini-pro-/, "");
    out.push({
      id: `agy/${g.base}`,
      shortId: `agy:${shortName}`,
      name: `AGY · ${g.displayName}`,
      provider: "agy",
      engine: "agy",
      reasoning: thinkingOptions.length > 0,
      thinkingOptions: thinkingOptions.length ? thinkingOptions : ["low", "medium", "high"],
      ...(Object.keys(g.variants).length ? { variants: g.variants } : {}),
    });
  }
  return out;
}

/** Parse `agy -p "/usage"` tab-separated quota output */
export function parseAgyUsageOutput(stdout) {
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const items = [];
  for (const line of lines) {
    const parts = line.split("\t").map((s) => s.trim());
    if (parts.length < 3) continue;
    const pctMatch = parts[2].match(/(\d+(?:\.\d+)?)\s*%/);
    if (!pctMatch) continue;
    const remainingPercent = Math.max(0, Math.min(100, Math.round(Number(pctMatch[1]))));
    const resetIso = parts[3] || "";
    const resetMs = resetIso ? Date.parse(resetIso) : 0;
    items.push({
      group: parts[0],
      label: parts[1],
      remainingPercent,
      usedPercent: 100 - remainingPercent,
      resetAt: Number.isFinite(resetMs) && resetMs > 0 ? resetMs : 0,
      resetIso,
    });
  }
  return items;
}

function normalizeQuestions(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((q) => q && typeof q.question === "string" && q.question.trim())
    .map((q, idx) => {
      const pairs = Array.isArray(q.options)
        ? q.options
            .map((o, oi) => {
              if (typeof o === "string") {
                const label = o.trim();
                return label ? { value: String(oi + 1), label } : null;
              }
              const label = String(o?.title || o?.label || o?.text || o?.const || "").trim();
              const value = String(o?.const ?? o?.value ?? oi + 1);
              return label ? { value, label } : null;
            })
            .filter(Boolean)
        : [];
      return {
        key: `q${idx + 1}`,
        otherKey: `q${idx + 1}_other`,
        allowOther: true,
        question: q.question.trim(),
        multiSelect: Boolean(q.is_multi_select ?? q.multiSelect),
        options: pairs.map((p) => p.label),
        optionValues: pairs.map((p) => p.value),
      };
    });
}

function parseElicitationSchema(requestedSchema) {
  const props = requestedSchema?.properties;
  if (!props || typeof props !== "object") return [];
  const mainKeys = Object.keys(props).filter((k) => !k.endsWith("_other"));
  mainKeys.sort((a, b) => {
    const ma = a.match(/^q(\d+)$/);
    const mb = b.match(/^q(\d+)$/);
    if (ma && mb) return Number(ma[1]) - Number(mb[1]);
    return 0;
  });
  const out = [];
  for (const key of mainKeys) {
    const prop = props[key];
    if (!prop || typeof prop !== "object") continue;
    const multiSelect = prop.type === "array";
    const otherKey = Object.prototype.hasOwnProperty.call(props, `${key}_other`) ? `${key}_other` : "";
    const rawOpts = multiSelect
      ? prop.items?.anyOf || prop.items?.oneOf || prop.items?.enum || []
      : prop.oneOf || prop.anyOf || prop.enum || [];
    const pairs = Array.isArray(rawOpts)
      ? rawOpts
          .map((o, oi) => {
            if (typeof o === "string") return { value: o, label: o };
            const label = String(o?.title || o?.label || o?.const || "").trim();
            const value = String(o?.const ?? o?.value ?? oi + 1);
            return label ? { value, label } : null;
          })
          .filter(Boolean)
      : [];
    out.push({
      key,
      otherKey,
      allowOther: Boolean(otherKey),
      question: String(prop.title || prop.description || key).trim(),
      multiSelect,
      options: pairs.map((p) => p.label),
      optionValues: pairs.map((p) => p.value),
    });
  }
  return out;
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp)$/i;
const MD_EXT_RE = /\.(?:md|markdown)$/i;

function stripPcToolPrefix(name) {
  const low = String(name || "").trim().toLowerCase();
  const isPc = /^(?:mcp_(?:amadeus-pc|pc)_|amadeus_)/.test(low);
  const short = low.replace(/^mcp_(?:amadeus-pc|pc)_/, "").replace(/^amadeus_/, "");
  return { low, short, isPc };
}

function tryExtractTextOutput(val) {
  if (!val) return "";
  if (typeof val === "string") return val;
  if (Array.isArray(val)) {
    return val
      .map((blk) => (blk && typeof blk.text === "string" ? blk.text : typeof blk === "string" ? blk : ""))
      .filter(Boolean)
      .join("\n");
  }
  if (typeof val === "object") {
    if (Array.isArray(val.content)) return tryExtractTextOutput(val.content);
    if (typeof val.output === "string") return val.output;
    if (typeof val.stdout === "string" || typeof val.stderr === "string") return JSON.stringify(val);
    if (typeof val.text === "string") return val.text;
  }
  return "";
}

function parseExecOutputPayload(rawVal) {
  let obj = null;
  if (rawVal && typeof rawVal === "object" && !Array.isArray(rawVal) && (typeof rawVal.stdout === "string" || typeof rawVal.stderr === "string" || typeof rawVal.exitCode === "number")) {
    obj = rawVal;
  } else {
    const txt = tryExtractTextOutput(rawVal).trim();
    if (txt.startsWith("{")) {
      try {
        const parsed = JSON.parse(txt);
        if (parsed && typeof parsed === "object" && (typeof parsed.stdout === "string" || typeof parsed.stderr === "string" || typeof parsed.exitCode === "number" || typeof parsed.error === "string")) {
          obj = parsed;
        }
      } catch {}
    }
    if (!obj) {
      let exitCode = null;
      const mCode = txt.match(/(?:Command exited with code|exit(?:ed)?(?: with)? code)\s+(-?\d+)/i);
      if (mCode) exitCode = Number(mCode[1]);
      return {
        exitCode,
        stdout: "",
        stderr: "",
        output: txt.slice(0, 8000),
      };
    }
  }
  const stdout = typeof obj.stdout === "string" ? obj.stdout.slice(0, 8000) : "";
  const stderr = typeof obj.stderr === "string" ? obj.stderr.slice(0, 4000) : "";
  const errStr = typeof obj.error === "string" ? obj.error.slice(0, 1000) : "";
  const exitCode = typeof obj.exitCode === "number" ? obj.exitCode : obj.ok === false ? 1 : obj.ok === true ? 0 : null;
  const combinedStderr = stderr || errStr;
  return {
    exitCode,
    stdout,
    stderr: combinedStderr,
    output: !stdout && !combinedStderr && errStr ? errStr : "",
  };
}

function describeAgyToolStatus(name, upd, args) {
  const title = typeof upd?.title === "string" ? upd.title.trim() : "";
  if (title && title !== name && !IGNORED_TOOL_NAMES.has(title.toLowerCase()) && !/^mcp_/i.test(title)) {
    return title.slice(0, 76);
  }
  if (typeof args?.toolSummary === "string" && args.toolSummary.trim()) return args.toolSummary.trim().slice(0, 76);
  if (typeof args?.Description === "string" && args.Description.trim()) return args.Description.trim().slice(0, 76);
  const { low, short, isPc } = stripPcToolPrefix(name);
  if ((short === "read_file" || short === "view_file" || (isPc && short === "read")) && typeof (args?.Path || args?.path) === "string") {
    return `чтение: ${path.basename(args.Path || args.path)}`;
  }
  if ((short === "write_file" || short === "edit_file" || (isPc && (short === "write" || short === "edit"))) && typeof (args?.Path || args?.path) === "string") {
    const verb = short === "write_file" || short === "write" ? "запись" : "правка";
    return `${verb}: ${path.basename(args.Path || args.path)}`;
  }
  if (isPc && short === "list") {
    const p = typeof args?.path === "string" && args.path.trim() && args.path.trim() !== "." ? `: ${args.path.trim().slice(0, 48)}` : "…";
    return `список файлов${p}`;
  }
  if (isPc && short === "status") {
    return "проверка связи с ПК…";
  }
  if ((short === "run_command" || short === "exec" || short === "bash") && typeof (args?.CommandLine || args?.command || args?.cmd) === "string") {
    return `команда: ${String(args.CommandLine || args.command || args.cmd).split(/\r?\n/)[0].trim().slice(0, 56)}`;
  }
  if ((short === "search_web" || (isPc && short === "search")) && typeof args?.query === "string") {
    return `поиск: ${args.query.trim().slice(0, 56)}`;
  }
  if (low === "invoke_subagent") {
    return `субагент: ${String(args?.Role || args?.TypeName || "задача").slice(0, 48)}`;
  }
  if (name && !IGNORED_TOOL_NAMES.has(low)) return `выполняет: ${isPc ? `pc:${short}` : short}`;
  return "";
}

function normalizeSteps(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .map((s) => {
      if (!s || typeof s !== "object") return null;
      const title = String(s.title || s.content || s.text || "").trim();
      if (!title) return null;
      const rawSt = String(s.status || "pending").toLowerCase();
      const status =
        rawSt === "completed" || rawSt === "done"
          ? "done"
          : rawSt === "in_progress" || rawSt === "running"
            ? "in_progress"
            : rawSt === "skipped" || rawSt === "cancelled"
              ? "skipped"
              : rawSt === "failed" || rawSt === "error"
                ? "failed"
                : "pending";
      return { title, status };
    })
    .filter(Boolean);
}

function cleanCandidatePath(raw) {
  let p = String(raw || "").trim();
  if (!p) return "";
  if (/^file:\/\//i.test(p)) {
    try {
      p = decodeURIComponent(p.replace(/^file:\/\//i, ""));
    } catch {
      p = p.replace(/^file:\/\//i, "");
    }
  }
  p = p.replace(/#.*$/, "").replace(/^["'`(<]+|[.,;:!?)"'`>]+$/g, "");
  return path.isAbsolute(p) ? p : "";
}

function fileExistsSafe(p) {
  try {
    return Boolean(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function extractAssetRefsFromText(text, { images, artifacts }) {
  const s = String(text || "");
  if (!s) return;
  // 1. Markdown images: ![alt](/abs/path.png) or ![alt](file:///abs/path.png)
  const mdImgRe = /!\[([^\]]*)\]\(([^)\n]+)\)/g;
  let m;
  while ((m = mdImgRe.exec(s)) !== null) {
    const p = cleanCandidatePath(m[2]);
    if (p && IMAGE_EXT_RE.test(p) && fileExistsSafe(p)) {
      images.set(p, { absPath: p, name: path.basename(p) });
    }
  }
  // 2. Markdown file links: [label](file:///abs/path.ext)
  const mdLinkRe = /\[([^\]]+)\]\((file:\/\/\/[^)\n]+)\)/gi;
  while ((m = mdLinkRe.exec(s)) !== null) {
    const p = cleanCandidatePath(m[2]);
    if (!p || !fileExistsSafe(p)) continue;
    if (IMAGE_EXT_RE.test(p)) {
      images.set(p, { absPath: p, name: path.basename(p) });
    } else if (MD_EXT_RE.test(p)) {
      artifacts.set(p, { absPath: p, name: path.basename(p), title: m[1].trim() || path.basename(p) });
    }
  }
  // 3. Bare absolute image paths (e.g. returned by image-generator subagent)
  const bareImgRe = /(?:^|[\s"'`(])(\/[^\s"'`<>()[\]]+\.(?:png|jpe?g|webp|gif))/gi;
  while ((m = bareImgRe.exec(s)) !== null) {
    const p = cleanCandidatePath(m[1]);
    if (p && fileExistsSafe(p)) {
      images.set(p, { absPath: p, name: path.basename(p) });
    }
  }
}

function extractAssetRefsFromUnknown(val, acc, depth = 0) {
  if (!val || depth > 5) return;
  if (typeof val === "string") {
    extractAssetRefsFromText(val, acc);
    return;
  }
  if (Array.isArray(val)) {
    for (const item of val) extractAssetRefsFromUnknown(item, acc, depth + 1);
    return;
  }
  if (typeof val === "object") {
    for (const k of ["Path", "path", "filePath", "file_path", "outputPath", "imagePath"]) {
      if (typeof val[k] === "string") {
        const p = cleanCandidatePath(val[k]);
        if (p && fileExistsSafe(p)) {
          if (IMAGE_EXT_RE.test(p)) {
            acc.images.set(p, { absPath: p, name: path.basename(p) });
          } else if (MD_EXT_RE.test(p)) {
            acc.artifacts.set(p, {
              absPath: p,
              name: path.basename(p),
              title: path.basename(p),
              summary: typeof val.ArtifactMetadata?.Summary === "string" ? val.ArtifactMetadata.Summary : "",
            });
          }
        }
      }
    }
    for (const k of ["text", "content", "result", "output", "rawOutput", "message"]) {
      if (val[k]) extractAssetRefsFromUnknown(val[k], acc, depth + 1);
    }
  }
}

export function buildBwrapAgyArgs({
  owner,
  homeDir = os.homedir(),
  userBase = DEFAULT_USER_BASE,
  agyBin = DEFAULT_AGY_BIN,
  pcMcpScript = DEFAULT_PC_MCP_SCRIPT,
  extraBindDirs = [],
  existsSync = fs.existsSync,
} = {}) {
  const args = [];
  for (const sysDir of ["/usr", "/lib", "/lib64", "/bin", "/sbin", "/etc", "/run/systemd/resolve", "/run/resolvconf"]) {
    if (existsSync(sysDir)) args.push("--ro-bind", sysDir, sysDir);
  }
  args.push("--dev", "/dev", "--proc", "/proc", "--tmpfs", "/tmp");
  args.push("--tmpfs", homeDir);

  const nodeOptDir = path.join(homeDir, ".local", "opt");
  if (existsSync(nodeOptDir)) args.push("--ro-bind", nodeOptDir, nodeOptDir);
  const execRoot = path.dirname(path.dirname(process.execPath));
  if (execRoot && execRoot !== "/" && !execRoot.startsWith("/usr") && !execRoot.startsWith(nodeOptDir) && existsSync(execRoot)) {
    args.push("--ro-bind", execRoot, execRoot);
  }
  if (agyBin && path.isAbsolute(agyBin) && existsSync(agyBin)) {
    args.push("--ro-bind", agyBin, agyBin);
  }
  if (pcMcpScript && path.isAbsolute(pcMcpScript) && existsSync(pcMcpScript)) {
    args.push("--ro-bind", pcMcpScript, pcMcpScript);
  }

  for (const agyStateDir of [
    path.join(homeDir, ".gemini"),
    path.join(homeDir, ".config", "antigravity"),
  ]) {
    if (existsSync(agyStateDir)) args.push("--bind", agyStateDir, agyStateDir);
  }

  const ownerRepoDir = path.join(userBase, String(owner));
  args.push("--bind", ownerRepoDir, ownerRepoDir);

  const seenExtra = new Set([ownerRepoDir]);
  for (const d of extraBindDirs || []) {
    const clean = String(d || "").trim();
    if (!clean || seenExtra.has(clean)) continue;
    if (existsSync(clean)) {
      seenExtra.add(clean);
      args.push("--bind", clean, clean);
    }
  }

  args.push(
    "--unshare-pid",
    "--die-with-parent",
    "--",
    agyBin,
    "acp",
    "--stdio",
    "--dangerously-skip-permissions"
  );
  return args;
}

export function createAgyBackend({
  agyBin = DEFAULT_AGY_BIN,
  bwrapBin = DEFAULT_BWRAP_BIN,
  sandbox = process.env.AMADEUS_SANDBOX !== "0",
  sandboxExemptOwners = String(process.env.AMADEUS_SANDBOX_EXEMPT_OWNERS || "")
    .split(",")
    .map((x) => x.trim())
    .filter(Boolean),
  homeDir = os.homedir(),
  sessionsPath = null,
  userBase = DEFAULT_USER_BASE,
  mountsRoot = DEFAULT_MOUNTS_ROOT,
  pcMcpScript = DEFAULT_PC_MCP_SCRIPT,
  pilotCall = null,
  pcProxy = null,
  getPcBridgeUrl = null,
  sessionInitTimeoutMs = 60_000,
  promptInactivityTimeoutMs = 10 * 60 * 1000,
  promptMaxDurationMs = 2 * 60 * 60 * 1000,
  bgDebounceMs = 1600,
  onBackgroundEvent = () => {},
  spawnImpl = spawn,
  execFileImpl = execFileAsync,
} = {}) {
  /** @type {Map<string, object>} */
  const sessions = new Map();
  /** @type {Map<string, { runId: string, owner: string, acpSessionId: string, aborted: boolean, startedAt: number }>} */
  const running = new Map();
  let modelsCache = { at: 0, models: [], authenticated: null };
  let usageCache = { at: 0, ok: false, items: [], error: "" };

  const exemptOwnerSet = new Set((sandboxExemptOwners || []).map(String));
  const shouldSandboxOwner = (ownerStr) =>
    Boolean(
      sandbox &&
        !exemptOwnerSet.has(String(ownerStr)) &&
        bwrapBin &&
        fs.existsSync(bwrapBin)
    );

  // Per-owner lazy-started ACP JSON-RPC child processes (each isolated via bwrap; auto-shuts down after 20m idle)
  /** @type {Map<string, { owner: string, proc: any, initPromise: Promise<void>|null, idleTimer: any, rpcPending: Map<number, any>, loadedAcpSessions: Set<string>, boundDirs: Set<string> }>} */
  const acpClients = new Map();
  let nextRpcId = 1;
  /** @type {Map<string, Function>} acpSessionId -> persistent onSessionUpdate(update) */
  const acpSessionListeners = new Map();
  /** @type {Map<string, object>} acpSessionId -> foreground turn collector */
  const activeTurns = new Map();
  /** @type {Map<string, object>} acpSessionId -> unsolicited/scheduled background turn collector */
  const bgTurns = new Map();
  /** @type {Map<string, { touch: Function, pause: Function, resume: Function }>} acpSessionId -> prompt inactivity watchdog */
  const promptActivityWatchers = new Map();
  /** @type {Map<string, { rpcId: number|string, owner: string, sessionId: string, toolCallId: string, sessionKey: string, questions: Array<object> }>} sessionKey -> live elicitation/create request */
  const pendingElicitations = new Map();

  if (sessionsPath) {
    try {
      const raw = JSON.parse(fs.readFileSync(sessionsPath, "utf8"));
      if (raw && typeof raw.sessions === "object") {
        for (const [k, v] of Object.entries(raw.sessions)) {
          if (v && typeof v === "object" && isAgySessionKey(k)) {
            sessions.set(k, v);
          }
        }
      }
    } catch {}
  }

  function persist() {
    if (!sessionsPath) return;
    try {
      fs.mkdirSync(path.dirname(sessionsPath), { recursive: true, mode: 0o700 });
      const obj = {};
      for (const [k, v] of sessions) obj[k] = v;
      const tmp = `${sessionsPath}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify({ sessions: obj }, null, 2) + "\n", { mode: 0o600 });
      fs.renameSync(tmp, sessionsPath);
    } catch {}
  }

  function isInstalled() {
    if (agyBin === "agy") return true;
    try {
      fs.accessSync(agyBin, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  function ownerHasRunningTurn(ownerStr, excludeSessionKey = "") {
    for (const [sk, r] of running.entries()) {
      if (excludeSessionKey && sk === excludeSessionKey) continue;
      if (r.owner === ownerStr) return true;
    }
    return false;
  }

  function hasActiveSchedulesForOwner(ownerStr, client) {
    const now = Date.now();
    for (const s of sessions.values()) {
      if (
        String(s.owner) === ownerStr &&
        s.scheduleKeepAliveUntil &&
        s.scheduleKeepAliveUntil > now &&
        s.conversationId &&
        client.loadedAcpSessions.has(s.conversationId)
      ) {
        return true;
      }
    }
    return false;
  }

  function resetIdleTimer(ownerStr) {
    const client = acpClients.get(String(ownerStr));
    if (!client) return;
    clearTimeout(client.idleTimer);
    if (!client.proc) return;
    client.idleTimer = setTimeout(() => {
      const hasBg = [...bgTurns.keys()].some((sid) => client.loadedAcpSessions.has(sid));
      if (!ownerHasRunningTurn(client.owner) && !hasBg && !hasActiveSchedulesForOwner(client.owner, client)) {
        shutdownOwnerClient(client.owner);
      } else {
        resetIdleTimer(client.owner);
      }
    }, ACP_IDLE_SHUTDOWN_MS);
    client.idleTimer.unref?.();
  }

  function flushClientTurns(client, reason = "") {
    if (!client) return;
    for (const sid of client.loadedAcpSessions) {
      const targetSess = [...sessions.values()].find((x) => x.conversationId === sid) || null;
      const fg = activeTurns.get(sid);
      if (fg && targetSess && !fg._finalized) {
        try {
          finalizeCollectorIntoSession(targetSess, fg, { interruptedReason: reason || "процесс AGY перезапущен" });
        } catch {}
      }
      const bg = bgTurns.get(sid);
      if (bg && targetSess && !bg._finalized) {
        try {
          finalizeCollectorIntoSession(targetSess, bg, { interruptedReason: reason || "процесс AGY перезапущен" });
        } catch {}
      }
    }
  }

  function shutdownOwnerClient(ownerStr, { reason = "" } = {}) {
    const key = String(ownerStr);
    const client = acpClients.get(key);
    if (!client) return;
    if (reason) flushClientTurns(client, reason);
    acpClients.delete(key);
    clearTimeout(client.idleTimer);
    client.idleTimer = null;
    for (const sid of client.loadedAcpSessions) {
      const bg = bgTurns.get(sid);
      if (bg) {
        clearTimeout(bg.finalizeTimer);
        bgTurns.delete(sid);
      }
      activeTurns.delete(sid);
      acpSessionListeners.delete(sid);
      promptActivityWatchers.delete(sid);
    }
    for (const [sk, pe] of pendingElicitations) {
      if (pe.owner === key) pendingElicitations.delete(sk);
    }
    client.loadedAcpSessions.clear();
    for (const [, p] of client.rpcPending) {
      p.reject(new Error("AGY ACP process closed"));
    }
    client.rpcPending.clear();
    const proc = client.proc;
    client.proc = null;
    client.initPromise = null;
    if (proc) {
      let exited = false;
      proc.once?.("exit", () => {
        exited = true;
      });
      try {
        proc.kill("SIGTERM");
      } catch {}
      const killTimer = setTimeout(() => {
        if (!exited && !proc.killed) {
          try {
            proc.kill("SIGKILL");
          } catch {}
        }
      }, 2500);
      killTimer.unref?.();
    }
  }

  function shutdownAcp(reason = "перезапуск сервера") {
    for (const ownerKey of [...acpClients.keys()]) {
      shutdownOwnerClient(ownerKey, { reason });
    }
  }

  function getActiveRuns() {
    const out = [];
    for (const [sessionKey, r] of running.entries()) {
      out.push({
        sessionKey,
        owner: r.owner,
        runId: r.runId,
        acpSessionId: r.acpSessionId || "",
        startedAt: r.startedAt || 0,
      });
    }
    return out;
  }

  function getActiveRunSnapshot(key) {
    const k = String(key || "");
    if (!k) return null;
    const s = sessions.get(k);
    const r = running.get(k);
    if (r) {
      const acpSid = r.acpSessionId || s?.conversationId || "";
      const col = acpSid ? activeTurns.get(acpSid) : null;
      return {
        runId: r.runId,
        startedAt: Number(r.startedAt || 0),
        status: String(col?.lastStatus || r.lastStatus || ""),
        text: String(col?.accumulatedText || ""),
        tools: col?.toolsSet ? [...col.toolsSet] : [],
        steps:
          Array.isArray(col?.latestSteps) && col.latestSteps.length
            ? col.latestSteps
            : Array.isArray(s?.steps)
              ? s.steps
              : [],
      };
    }
    if (s?.conversationId) {
      const bg = bgTurns.get(s.conversationId);
      if (bg) {
        return {
          runId: bg.runId,
          startedAt: Number(bg.startedAt || 0),
          status: String(bg.lastStatus || ""),
          text: String(bg.accumulatedText || ""),
          tools: bg.toolsSet ? [...bg.toolsSet] : [],
          steps:
            Array.isArray(bg.latestSteps) && bg.latestSteps.length
              ? bg.latestSteps
              : Array.isArray(s.steps)
                ? s.steps
                : [],
        };
      }
    }
    return null;
  }

  function rpcSend(client, obj) {
    if (!client || !client.proc || !client.proc.stdin || client.proc.killed) {
      throw new Error("AGY ACP process not running");
    }
    client.proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  function rpcRequest(client, method, params = {}, timeoutMs = 10 * 60 * 1000, { inactivityTimeoutMs = 0, sessionId = "" } = {}) {
    return new Promise((resolve, reject) => {
      const id = nextRpcId++;
      let idleTimer = null;
      let watcher = null;
      const cleanup = () => {
        clearTimeout(maxTimer);
        clearTimeout(idleTimer);
        idleTimer = null;
        if (sessionId && watcher && promptActivityWatchers.get(sessionId) === watcher) {
          promptActivityWatchers.delete(sessionId);
        }
      };
      const fail = (err) => {
        if (!client.rpcPending.has(id)) return;
        client.rpcPending.delete(id);
        cleanup();
        reject(err);
      };
      const maxTimer = setTimeout(() => {
        const suffix = inactivityTimeoutMs > 0 ? ": max duration reached" : "";
        fail(new Error(`AGY ACP timeout (${method}${suffix})`));
      }, timeoutMs);
      maxTimer.unref?.();

      if (inactivityTimeoutMs > 0 && sessionId) {
        let paused = false;
        const armIdle = () => {
          clearTimeout(idleTimer);
          if (paused) return;
          idleTimer = setTimeout(() => {
            const mins = Math.max(1, Math.round(inactivityTimeoutMs / 60_000));
            fail(new Error(`AGY ACP timeout (${method}: no activity for ${mins}m)`));
          }, inactivityTimeoutMs);
          idleTimer.unref?.();
        };
        watcher = {
          touch: () => {
            if (!paused) armIdle();
          },
          pause: () => {
            paused = true;
            clearTimeout(idleTimer);
            idleTimer = null;
          },
          resume: () => {
            paused = false;
            armIdle();
          },
        };
        promptActivityWatchers.set(sessionId, watcher);
        armIdle();
      }

      client.rpcPending.set(id, {
        resolve: (val) => {
          cleanup();
          resolve(val);
        },
        reject: (err) => {
          cleanup();
          reject(err);
        },
      });
      try {
        rpcSend(client, { jsonrpc: "2.0", id, method, params });
      } catch (err) {
        cleanup();
        client.rpcPending.delete(id);
        reject(err);
      }
    });
  }

  async function ensureAcp(owner, extraBindDirs = [], { excludeSessionKey = "" } = {}) {
    const ownerStr = String(owner || "default");
    const needBinds = (extraBindDirs || []).map((d) => String(d || "").trim()).filter(Boolean);
    const existing = acpClients.get(ownerStr);
    if (existing && existing.proc && !existing.proc.killed && existing.initPromise) {
      const needsRecycle = needBinds.some((d) => !existing.boundDirs.has(d));
      if (!needsRecycle) {
        await existing.initPromise;
        resetIdleTimer(ownerStr);
        return existing;
      }
      // Need a newly requested bind directory inside bwrap — recycle client if no other turn is running
      if (!ownerHasRunningTurn(ownerStr, excludeSessionKey)) {
        const merged = [...new Set([...existing.boundDirs, ...needBinds])];
        shutdownOwnerClient(ownerStr);
        return ensureAcp(ownerStr, merged, { excludeSessionKey });
      }
      await existing.initPromise;
      resetIdleTimer(ownerStr);
      return existing;
    }
    if (!isInstalled()) {
      throw Object.assign(new Error("AGY CLI не установлен на сервере"), { status: 503 });
    }

    const ownerRepoDir = path.join(userBase, ownerStr);
    try {
      fs.mkdirSync(ownerRepoDir, { recursive: true, mode: 0o750 });
    } catch {}

    const useBwrap = shouldSandboxOwner(ownerStr);
    const client = {
      owner: ownerStr,
      proc: null,
      initPromise: null,
      idleTimer: null,
      rpcPending: new Map(),
      loadedAcpSessions: new Set(),
      boundDirs: new Set(needBinds),
      sandboxed: useBwrap,
    };
    acpClients.set(ownerStr, client);

    client.initPromise = (async () => {
      const spawnCmd = useBwrap ? bwrapBin : agyBin;
      const spawnArgs = useBwrap
        ? buildBwrapAgyArgs({
            owner: ownerStr,
            homeDir,
            userBase,
            agyBin,
            pcMcpScript,
            extraBindDirs: [...client.boundDirs],
          })
        : ["acp", "--stdio", "--dangerously-skip-permissions"];

      const proc = spawnImpl(spawnCmd, spawnArgs, {
        env: { ...process.env, NO_COLOR: "1" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      client.proc = proc;
      let buf = "";
      let stderrTail = "";

      proc.stdout?.on("data", (chunk) => {
        buf += chunk.toString("utf8");
        let nl;
        while ((nl = buf.indexOf("\n")) >= 0) {
          const line = buf.slice(0, nl).trim();
          buf = buf.slice(nl + 1);
          if (!line || !line.startsWith("{")) continue;
          let msg;
          try {
            msg = JSON.parse(line);
          } catch {
            continue;
          }
          if (msg.id !== undefined && client.rpcPending.has(msg.id)) {
            const p = client.rpcPending.get(msg.id);
            client.rpcPending.delete(msg.id);
            if (msg.error) {
              const errMsg = msg.error.message || JSON.stringify(msg.error);
              p.reject(new Error(errMsg));
            } else {
              p.resolve(msg.result);
            }
          } else if (msg.id !== undefined && msg.method === "elicitation/create") {
            const sid = String(msg.params?.sessionId || "");
            const targetSess = [...sessions.values()].find((x) => x.conversationId === sid) || null;
            const parsedQs = parseElicitationSchema(msg.params?.requestedSchema);
            const fg = sid ? activeTurns.get(sid) : null;
            const fallbackQs = fg?.pendingQuestion?.questions || targetSess?.pendingQuestion?.questions || [];
            const qs = parsedQs.length ? parsedQs : fallbackQs;
            if (!targetSess || !qs.length) {
              try {
                rpcSend(client, { jsonrpc: "2.0", id: msg.id, result: { action: "cancel" } });
              } catch {}
            } else {
              const qId = String(msg.params?.toolCallId || `elic_${msg.id}`);
              const qPayload = {
                id: qId,
                sessionKey: targetSess.key,
                questions: qs,
                isElicitation: true,
              };
              pendingElicitations.set(targetSess.key, {
                rpcId: msg.id,
                owner: ownerStr,
                sessionId: sid,
                toolCallId: qId,
                sessionKey: targetSess.key,
                questions: qs,
              });
              promptActivityWatchers.get(sid)?.pause();
              targetSess.pendingQuestion = qPayload;
              persist();
              if (fg) {
                fg.pendingQuestion = qPayload;
                fg.onQuestion?.({ runId: fg.runId, question: qPayload });
              } else {
                onBackgroundEvent({
                  owner: targetSess.owner,
                  sessionKey: targetSess.key,
                  kind: "question",
                  runId: bgTurns.get(sid)?.runId || "elic",
                  question: qPayload,
                });
              }
            }
          } else if (msg.id !== undefined && msg.method) {
            try {
              rpcSend(client, { jsonrpc: "2.0", id: msg.id, error: { code: -32601, message: `Method not supported: ${msg.method}` } });
            } catch {}
          } else if (msg.method === "session/update") {
            const sid = msg.params?.sessionId;
            const upd = msg.params?.update;
            if (sid) promptActivityWatchers.get(sid)?.touch();
            if (sid && upd && acpSessionListeners.has(sid)) {
              try {
                acpSessionListeners.get(sid)(upd);
              } catch {}
            }
          }
        }
      });

      proc.stderr?.on("data", (chunk) => {
        stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4096);
      });

      proc.on("exit", (code, signal) => {
        if (acpClients.get(ownerStr) === client && client.proc === proc) {
          console.error(`[agy-backend] ACP exited for owner=${ownerStr} code=${code} signal=${signal} stderr=${stderrTail.trim().slice(-200)}`);
          flushClientTurns(client, "процесс AGY завершился");
          acpClients.delete(ownerStr);
          clearTimeout(client.idleTimer);
          client.proc = null;
          client.initPromise = null;
          for (const sid of client.loadedAcpSessions) {
            const bg = bgTurns.get(sid);
            if (bg) {
              clearTimeout(bg.finalizeTimer);
              bgTurns.delete(sid);
            }
            activeTurns.delete(sid);
            acpSessionListeners.delete(sid);
            promptActivityWatchers.delete(sid);
          }
          for (const [sk, pe] of pendingElicitations) {
            if (pe.owner === ownerStr) pendingElicitations.delete(sk);
          }
          client.loadedAcpSessions.clear();
          const errMsg = /auth|login|sign.?in|unauthenticated/i.test(stderrTail)
            ? "AGY на сервере не авторизован — выполни разовый вход в SSH"
            : stderrTail.trim()
              ? `AGY ACP остановился: ${stderrTail.trim().slice(0, 240)}`
              : "AGY ACP процесс завершился";
          for (const [, p] of client.rpcPending) p.reject(new Error(errMsg));
          client.rpcPending.clear();
        }
      });

      await rpcRequest(
        client,
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: { elicitation: { form: {} } },
          clientInfo: { name: "amadeus", version: "2.0" },
        },
        20_000
      );
      resetIdleTimer(ownerStr);
    })();
    try {
      await client.initPromise;
      return client;
    } catch (err) {
      shutdownOwnerClient(ownerStr);
      throw err;
    }
  }

  async function listModels({ force = false } = {}) {
    const now = Date.now();
    if (!force && modelsCache.models.length && now - modelsCache.at < 5 * 60 * 1000) {
      return { models: modelsCache.models, authenticated: modelsCache.authenticated, installed: isInstalled() };
    }
    if (!isInstalled()) {
      return { models: [], authenticated: false, installed: false };
    }
    try {
      const { stdout } = await execFileImpl(agyBin, ["models"], {
        timeout: 12_000,
        maxBuffer: 2 * 1024 * 1024,
        env: { ...process.env, NO_COLOR: "1" },
      });
      const parsed = parseAgyModelsOutput(stdout);
      if (parsed.length) {
        modelsCache = { at: now, models: parsed, authenticated: true };
        return { models: parsed, authenticated: true, installed: true };
      }
    } catch {
      // Fall through to fallback list
    }
    modelsCache = { at: now - 4 * 60 * 1000, models: FALLBACK_MODELS, authenticated: false };
    return { models: FALLBACK_MODELS, authenticated: false, installed: true };
  }

  async function getUsage({ force = false } = {}) {
    const now = Date.now();
    if (!force && usageCache.at > 0 && now - usageCache.at < 60_000) {
      return {
        ok: usageCache.ok,
        updatedAt: usageCache.at,
        items: usageCache.items,
        ...(usageCache.error ? { error: usageCache.error } : {}),
      };
    }
    if (!isInstalled()) {
      return { ok: false, updatedAt: now, items: [], error: "AGY CLI не установлен на сервере" };
    }
    try {
      const { stdout } = await execFileImpl(agyBin, ["-p", "/usage"], {
        timeout: 15_000,
        maxBuffer: 1024 * 1024,
        env: { ...process.env, NO_COLOR: "1" },
      });
      const items = parseAgyUsageOutput(stdout);
      if (items.length) {
        usageCache = { at: now, ok: true, items, error: "" };
        return { ok: true, updatedAt: now, items };
      }
      usageCache = { at: now, ok: false, items: [], error: "Не удалось разобрать лимиты AGY" };
      return { ok: false, updatedAt: now, items: [], error: usageCache.error };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      usageCache = { at: now - 45_000, ok: false, items: [], error: msg.slice(0, 180) };
      return { ok: false, updatedAt: now, items: [], error: usageCache.error };
    }
  }

  function getOwnerStats(owner, { sinceMs = 0 } = {}) {
    const ownerStr = String(owner);
    let sessionsCount = 0;
    let messagesCount = 0;
    let lastActiveAt = 0;
    for (const s of sessions.values()) {
      if (s.owner !== ownerStr) continue;
      const msgs = Array.isArray(s.messages) ? s.messages : [];
      const ts = Number(s.updatedAt || s.createdAt || 0);
      if (sinceMs > 0) {
        const recentMsgs = msgs.filter((m) => Number(m.timestamp || 0) >= sinceMs);
        if (recentMsgs.length > 0 || ts >= sinceMs) {
          sessionsCount += 1;
          messagesCount += recentMsgs.length;
          if (ts > lastActiveAt) lastActiveAt = ts;
        }
      } else {
        sessionsCount += 1;
        messagesCount += msgs.length;
        if (ts > lastActiveAt) lastActiveAt = ts;
      }
    }
    return { sessionsCount, messagesCount, lastActiveAt };
  }

  function formatSessionSummary(s, stateStore = null) {
    const meta = stateStore?.getSession(s.key) || null;
    const modelObj = (modelsCache.models.length ? modelsCache.models : FALLBACK_MODELS).find(
      (m) => m.id === (meta?.model || s.model)
    );
    const activityTs = Number(s.updatedAt || s.createdAt || 0);
    const lastReadAt = Number(meta?.lastReadAt || s.lastReadAt || 0);
    const activeSnap = getActiveRunSnapshot(s.key);
    const hasActiveRun = Boolean(activeSnap);
    const modelId = meta?.model || s.model || "agy/gemini-4-neon";
    const inferredLimit = String(modelId).toLowerCase().includes("claude") ? 200_000 : 1_000_000;
    const tm = meta?.telegramMirror && typeof meta.telegramMirror === "object" ? meta.telegramMirror : null;
    const tgThreadId = Number(tm?.threadId || 0);
    const tgLinked = tgThreadId > 0;
    const tgMirrorEnabled = tgLinked ? (tm && typeof tm.enabled === "boolean" ? tm.enabled : true) : false;
    const tgDesynced = Boolean(tm?.desynced);
    const sideChatOf = String(meta?.sideChatOf !== undefined ? meta.sideChatOf : s.sideChatOf || "");
    const readOnly = Boolean(meta?.readOnly !== undefined ? meta.readOnly : s.readOnly);
    return {
      key: s.key,
      agentId: "agy",
      engine: "agy",
      source: "agy",
      tgLinked,
      tgMirrorEnabled,
      tgThreadId,
      tgDesynced,
      title: meta?.title || s.title || "Новый диалог AGY",
      pinned: sideChatOf ? false : Boolean(meta?.pinned !== undefined ? meta.pinned : s.pinned),
      autoApprove: meta?.autoApprove !== undefined ? Boolean(meta.autoApprove) : Boolean(s.autoApprove ?? true),
      readOnly,
      sideChatOf,
      hasActiveRun,
      activeRunStartedAt: activeSnap?.startedAt || 0,
      unread: !hasActiveRun && lastReadAt > 0 && activityTs > lastReadAt,
      lastReadAt,
      model: modelId,
      thinkingLevel: meta?.thinkingLevel || s.thinkingLevel || "high",
      thinkingOptions: modelObj?.thinkingOptions || ["low", "medium", "high", "xhigh"],
      contextUsed: Number(s.contextUsed || meta?.contextUsed || 0),
      contextLimit: Number(s.contextLimit || meta?.contextLimit || inferredLimit),
      forkedFrom: s.forkedFrom || meta?.forkedFrom || null,
      projectId: meta?.projectId !== undefined ? String(meta.projectId || "") : String(s.projectId || ""),
      workspace: meta?.workspace || s.workspace || { mode: "none" },
      conversationId: s.conversationId || "",
      pendingQuestion: s.pendingQuestion || null,
      steps: Array.isArray(s.steps) ? s.steps : [],
      updatedAt: Math.max(activityTs, Number(meta?.updatedAt || 0)),
      createdAt: Number(s.createdAt || 0),
    };
  }

  function listSessionsForOwner(owner, stateStore = null) {
    const ownerStr = String(owner);
    const out = [];
    for (const s of sessions.values()) {
      if (s.owner === ownerStr && !s.hidden) {
        out.push(formatSessionSummary(s, stateStore));
      }
    }
    return out;
  }

  function createSession(
    owner,
    { title = "", model = "", thinkingLevel = "high", workspace = null, projectId = "", hidden = false, parentSessionKey = "", readOnly = false, sideChatOf = "" } = {}
  ) {
    const ownerStr = String(owner);
    if (!isValidOwner(ownerStr)) throw new Error("Invalid owner");
    const slug = (hidden ? "sub-" : sideChatOf ? "side-" : "agy-") + crypto.randomBytes(4).toString("hex");
    const key = `agent:agy:amadeus:direct:${ownerStr}:${slug}`;
    const now = Date.now();
    const defaultModel =
      model && model.startsWith("agy/")
        ? model
        : modelsCache.models[0]?.id || FALLBACK_MODELS[0].id;
    const rec = {
      key,
      owner: ownerStr,
      title: String(title || "Новый диалог AGY").trim().slice(0, 80) || "Новый диалог AGY",
      conversationId: "",
      model: defaultModel,
      thinkingLevel: EFFORT_ORDER.includes(thinkingLevel) ? thinkingLevel : "high",
      autoApprove: true,
      readOnly: Boolean(readOnly),
      sideChatOf: String(sideChatOf || ""),
      projectId: String(projectId || ""),
      workspace: workspace || { mode: "none" },
      ...(hidden ? { hidden: true } : {}),
      ...(parentSessionKey ? { parentSessionKey: String(parentSessionKey) } : {}),
      pendingQuestion: null,
      steps: [],
      createdAt: now,
      updatedAt: now,
      messages: [],
    };
    sessions.set(key, rec);
    persist();
    return rec;
  }

  function getSession(key) {
    return sessions.get(String(key || "")) || null;
  }

  function patchSession(key, patch = {}) {
    const s = sessions.get(String(key || ""));
    if (!s) return null;
    if (typeof patch.title === "string" && patch.title.trim()) s.title = patch.title.trim().slice(0, 80);
    if (typeof patch.pinned === "boolean") s.pinned = s.sideChatOf ? false : patch.pinned;
    if (typeof patch.autoApprove === "boolean") s.autoApprove = patch.autoApprove;
    if (typeof patch.readOnly === "boolean") s.readOnly = patch.readOnly;
    if (typeof patch.sideChatOf === "string") s.sideChatOf = patch.sideChatOf;
    if (typeof patch.model === "string" && patch.model.startsWith("agy/")) s.model = patch.model;
    if (typeof patch.thinkingLevel === "string" && EFFORT_ORDER.includes(patch.thinkingLevel)) {
      s.thinkingLevel = patch.thinkingLevel;
    }
    if (patch.workspace && typeof patch.workspace === "object") s.workspace = patch.workspace;
    if (typeof patch.projectId === "string") s.projectId = patch.projectId;
    if (typeof patch.lastReadAt === "number") s.lastReadAt = patch.lastReadAt;
    s.updatedAt = Date.now();
    persist();
    return s;
  }

  function deleteSession(key) {
    abortTurn(key);
    const s = sessions.get(String(key || ""));
    if (s?.conversationId) {
      const ownerClient = acpClients.get(String(s.owner || ""));
      ownerClient?.loadedAcpSessions?.delete(s.conversationId);
      acpSessionListeners.delete(s.conversationId);
      activeTurns.delete(s.conversationId);
      const bg = bgTurns.get(s.conversationId);
      if (bg) {
        clearTimeout(bg.finalizeTimer);
        bgTurns.delete(s.conversationId);
      }
    }
    const existed = sessions.delete(String(key || ""));
    if (existed) persist();
    return existed;
  }

  function buildReplayContextBlock(replayMsgs) {
    if (!Array.isArray(replayMsgs) || !replayMsgs.length) return "";
    const parts = [];
    let totalChars = 0;
    const MAX_CTX_CHARS = 16_000;
    for (const m of replayMsgs.slice(-24)) {
      if (m.kind === "context") continue;
      const roleLbl = m.role === "assistant" ? "Assistant" : "User";
      const body = String(m.text || "").trim().slice(0, 2000);
      if (!body) continue;
      const chunk = `${roleLbl}:\n${body}`;
      if (totalChars + chunk.length > MAX_CTX_CHARS && parts.length > 0) break;
      parts.push(chunk);
      totalChars += chunk.length;
    }
    if (!parts.length) return "";
    return `[Контекст предыдущей ветки диалога до точки форка/скачка в прошлое — продолжай естественно, учитывая эту историю:]\n\n${parts.join("\n\n---\n\n")}\n\n[Текущее сообщение пользователя:]\n`;
  }

  function forkSession(sourceKey, owner, entryId, { title = "" } = {}) {
    const src = sessions.get(String(sourceKey || ""));
    if (!src || src.owner !== String(owner)) {
      throw Object.assign(new Error("AGY session not found"), { status: 404 });
    }
    const msgs = Array.isArray(src.messages) ? src.messages : [];
    const idx = msgs.findIndex((m) => m && m.id === String(entryId || ""));
    if (idx < 0) {
      throw Object.assign(new Error("Точка ветвления не найдена в истории AGY"), { status: 404 });
    }
    const kept = JSON.parse(JSON.stringify(msgs.slice(0, idx)));
    const editorText = msgs[idx]?.role === "user" ? String(msgs[idx].text || "") : "";
    const cleanTitle =
      String(title || "").trim().slice(0, 80) || `Форк: ${src.title || "диалог AGY"}`.slice(0, 80);
    const created = createSession(owner, {
      title: cleanTitle,
      model: src.model,
      thinkingLevel: src.thinkingLevel,
      workspace: src.workspace ? JSON.parse(JSON.stringify(src.workspace)) : { mode: "none" },
      projectId: src.projectId || "",
    });
    created.autoApprove = src.autoApprove !== undefined ? Boolean(src.autoApprove) : true;
    created.forkedFrom = src.key;
    created.messages = kept;
    const replayKept = kept.filter((m) => m && m.kind !== "context");
    if (replayKept.length) {
      created.replayContextMessages = replayKept.slice(-24).map((m) => ({ role: m.role, text: m.text || "" }));
    }
    created.updatedAt = Date.now();
    persist();
    return { session: created, editorText };
  }

  function rewindSession(sessionKey, owner, entryId) {
    const key = String(sessionKey || "");
    const s = sessions.get(key);
    if (!s || s.owner !== String(owner)) {
      throw Object.assign(new Error("AGY session not found"), { status: 404 });
    }
    const msgs = Array.isArray(s.messages) ? s.messages : [];
    const idx = msgs.findIndex((m) => m && m.id === String(entryId || ""));
    if (idx < 0) {
      throw Object.assign(new Error("Сообщение не найдено в истории AGY"), { status: 404 });
    }
    abortTurn(key);
    if (s.conversationId) {
      const ownerClient = acpClients.get(String(owner));
      ownerClient?.loadedAcpSessions?.delete(s.conversationId);
      acpSessionListeners.delete(s.conversationId);
      activeTurns.delete(s.conversationId);
      const bg = bgTurns.get(s.conversationId);
      if (bg) {
        clearTimeout(bg.finalizeTimer);
        bgTurns.delete(s.conversationId);
      }
      s.conversationId = "";
    }
    const editorText = msgs[idx]?.role === "user" ? String(msgs[idx].text || "") : "";
    s.messages = msgs.slice(0, idx);
    s.pendingQuestion = null;
    s.steps = [];
    const replayMsgs = s.messages.filter((m) => m && m.kind !== "context");
    s.replayContextMessages = replayMsgs.length
      ? replayMsgs.slice(-24).map((m) => ({ role: m.role, text: m.text || "" }))
      : null;
    s.updatedAt = Date.now();
    persist();
    return { ok: true, sessionKey: key, editorText };
  }

  function getHistory(key, { resolveFile = null, workspace = null } = {}) {
    const s = sessions.get(String(key || ""));
    if (!s) return [];
    const effWs = workspace || s.workspace || { mode: "none" };
    return (s.messages || []).filter((m) => m.kind !== "context").map((m) => {
      const files = [];
      const seenFiles = new Set();
      const artifacts = [];
      const seenArts = new Set();

      const addFile = (absPath, opts = {}) => {
        if (!absPath || seenFiles.has(absPath) || typeof resolveFile !== "function") return;
        const f = resolveFile(absPath, opts);
        if (f) {
          seenFiles.add(absPath);
          files.push(f);
        }
      };
      const addArtifact = (art) => {
        if (!art?.absPath || seenArts.has(art.absPath) || typeof resolveFile !== "function") return;
        const f = resolveFile(art.absPath, { filename: art.name || path.basename(art.absPath), mime: "text/markdown; charset=utf-8" });
        if (f) {
          seenArts.add(art.absPath);
          artifacts.push({
            token: f.token,
            name: f.name,
            title: art.title || f.name,
            summary: art.summary || "",
            size: f.size || 0,
            ...(f.missing ? { missing: true } : { url: f.url, downloadUrl: f.downloadUrl }),
          });
        }
      };

      if (Array.isArray(m.filePaths)) {
        for (const fp of m.filePaths) addFile(fp.absPath, { filename: fp.name, mime: fp.mime });
      }
      if (Array.isArray(m.artifacts)) {
        for (const a of m.artifacts) addArtifact(a);
      }
      // Also auto-resolve any local images or .md file:// artifacts referenced in assistant text
      if (m.role === "assistant" && m.text) {
        const scanned = { images: new Map(), artifacts: new Map() };
        extractAssetRefsFromText(m.text, scanned);
        for (const img of scanned.images.values()) addFile(img.absPath, { filename: img.name });
        for (const art of scanned.artifacts.values()) addArtifact(art);
      }

      const diffs =
        Array.isArray(m.diffs) && m.diffs.length
          ? enrichDiffEntries(m.diffs, { owner: s.owner, workspace: effWs, userBase })
          : [];

      return {
        role: m.role,
        ...(m.kind ? { kind: m.kind } : {}),
        text: m.text || "",
        entryId: m.id || null,
        tools: Array.isArray(m.tools) ? m.tools : [],
        ...(Array.isArray(m.steps) && m.steps.length ? { steps: m.steps } : {}),
        ...(files.length ? { files } : {}),
        ...(artifacts.length ? { artifacts } : {}),
        ...(diffs.length ? { diffs } : {}),
        ...(Array.isArray(m.execs) && m.execs.length ? { execs: m.execs } : {}),
        ...(m.model ? { model: m.model } : {}),
        ...(m.thinkingLevel ? { thinkingLevel: m.thinkingLevel } : {}),
        timestamp: m.timestamp || 0,
      };
    });
  }

  function resolveAcpModelId(modelId, thinkingLevel) {
    const raw = String(modelId || "agy/gemini-4-neon").replace(/^agy\//, "");
    const catalog = modelsCache.models.length ? modelsCache.models : FALLBACK_MODELS;
    const found = catalog.find((m) => m.id === `agy/${raw}` || m.id === modelId);
    const lvl = EFFORT_ORDER.includes(thinkingLevel) ? thinkingLevel : "high";
    if (found?.variants?.[lvl]) return found.variants[lvl];
    return raw;
  }

  function answerQuestion(sessionKey, owner, { questionId = "", answers = [], action = "accept" } = {}) {
    const key = String(sessionKey || "");
    const s = sessions.get(key);
    if (!s || s.owner !== String(owner)) {
      throw Object.assign(new Error("AGY session not found"), { status: 404 });
    }
    const pending = pendingElicitations.get(key) || null;
    const fg = s.conversationId ? activeTurns.get(s.conversationId) : null;
    const resolvedQid = String(pending?.toolCallId || questionId || s.pendingQuestion?.id || "");
    if (fg && resolvedQid) {
      fg.completedQuestionIds?.add(resolvedQid);
      if (fg.pendingQuestion && (!resolvedQid || fg.pendingQuestion.id === resolvedQid)) {
        fg.pendingQuestion = null;
      }
    }
    s.pendingQuestion = null;
    persist();

    if (!pending) {
      return { ok: true, mode: "fallback" };
    }
    pendingElicitations.delete(key);
    const client = acpClients.get(String(pending.owner || s.owner));
    if (!client?.proc || client.proc.killed) {
      return { ok: true, mode: "fallback" };
    }

    if (action !== "accept") {
      rpcSend(client, { jsonrpc: "2.0", id: pending.rpcId, result: { action: "cancel" } });
      promptActivityWatchers.get(pending.sessionId)?.resume();
      return { ok: true, mode: "elicitation", action: "cancel" };
    }

    const content = {};
    const list = Array.isArray(answers) ? answers : [];
    pending.questions.forEach((q, qi) => {
      const a = list[qi] || {};
      const otherText = a.otherChecked ? String(a.otherText || "").trim() : "";
      if (q.multiSelect) {
        const rawSel = Array.isArray(a.selected) ? a.selected : [];
        const vals = rawSel
          .map((item) => {
            const str = String(item || "").trim();
            if (!str) return "";
            const byVal = Array.isArray(q.optionValues) && q.optionValues.includes(str) ? str : "";
            if (byVal) return byVal;
            const idx = Array.isArray(q.options) ? q.options.indexOf(str) : -1;
            return idx >= 0 ? String(q.optionValues?.[idx] ?? idx + 1) : "";
          })
          .filter(Boolean);
        if (vals.length) content[q.key] = vals;
        if (otherText && q.otherKey) content[q.otherKey] = otherText;
      } else {
        if (otherText && q.otherKey) {
          content[q.otherKey] = otherText;
        } else if (typeof a.selected === "string" && a.selected.trim()) {
          const str = a.selected.trim();
          const byVal = Array.isArray(q.optionValues) && q.optionValues.includes(str) ? str : "";
          if (byVal) {
            content[q.key] = byVal;
          } else {
            const idx = Array.isArray(q.options) ? q.options.indexOf(str) : -1;
            if (idx >= 0) content[q.key] = String(q.optionValues?.[idx] ?? idx + 1);
            else if (q.otherKey) content[q.otherKey] = str;
          }
        }
      }
    });

    rpcSend(client, { jsonrpc: "2.0", id: pending.rpcId, result: { action: "accept", content } });
    promptActivityWatchers.get(pending.sessionId)?.resume();
    return { ok: true, mode: "elicitation", content };
  }

  function abortTurn(sessionKey) {
    const key = String(sessionKey || "");
    const pending = pendingElicitations.get(key);
    if (pending) {
      pendingElicitations.delete(key);
      const pClient = acpClients.get(String(pending.owner || ""));
      if (pClient?.proc && !pClient.proc.killed) {
        try {
          rpcSend(pClient, { jsonrpc: "2.0", id: pending.rpcId, result: { action: "cancel" } });
        } catch {}
      }
      const sess = sessions.get(key);
      if (sess && sess.pendingQuestion) {
        sess.pendingQuestion = null;
        persist();
      }
    }
    const active = running.get(key);
    if (!active) return Boolean(pending);
    active.aborted = true;
    running.delete(key);
    if (active.acpSessionId) {
      if (activeTurns.get(active.acpSessionId)?.runId === active.runId) {
        activeTurns.delete(active.acpSessionId);
      }
      const aClient = acpClients.get(String(active.owner || ""));
      if (aClient?.proc && !aClient.proc.killed) {
        try {
          rpcSend(aClient, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: active.acpSessionId } });
        } catch {}
      }
    }
    return true;
  }

  function applyAcpUpdateToCollector(s, col, upd) {
    const kind = upd?.sessionUpdate;
    if (kind === "agent_message_chunk" && upd.content?.type === "text" && typeof upd.content.text === "string") {
      col.accumulatedText += upd.content.text;
      col.onStatus?.({ runId: col.runId, text: "пишет…" });
      col.onDelta({ runId: col.runId, text: col.accumulatedText, tools: [...col.toolsSet], steps: col.latestSteps });
      return true;
    }
    if (kind === "plan") {
      const st = normalizeSteps(upd.entries || upd.steps);
      if (st.length) {
        col.latestSteps = st;
        s.steps = st;
        persist();
        col.onSteps({ runId: col.runId, steps: st });
        const curStep = st.find((x) => x.status === "in_progress");
        if (curStep?.title) col.onStatus?.({ runId: col.runId, text: curStep.title });
        return true;
      }
      return false;
    }
    if (kind === "agent_thought_chunk") {
      col.onStatus?.({ runId: col.runId, text: "размышляет…" });
      return false;
    }
    if (kind === "tool_call" || kind === "tool_call_update") {
      const name = String(upd.name || upd.title || "").trim();
      const args = upd.args || upd.rawInput || {};
      // Capture local images & .md artifacts from tool args/outputs (write_file, image-generator, etc.)
      extractAssetRefsFromUnknown(args, col.assets);
      extractAssetRefsFromUnknown(upd.rawOutput || upd.output || upd.result || upd.content, col.assets);

      // Capture file diffs (create / edit / delete) deduplicated by toolCallId
      const { short: shortTool, isPc: isPcTool } = stripPcToolPrefix(name);
      if (col.execsByCallId && (shortTool === "run_command" || shortTool === "exec" || shortTool === "bash" || shortTool === "shell")) {
        const callKey = String(upd.toolCallId || `exec:${col.execsByCallId.size}`);
        const prevEx = col.execsByCallId.get(callKey) || {
          cmd: "",
          cwd: "",
          target: isPcTool ? "pc" : "vm",
          exitCode: null,
          stdout: "",
          stderr: "",
          output: "",
          status: "running",
        };
        const cmdVal = String(args?.CommandLine || args?.command || args?.cmd || "").trim();
        if (cmdVal) prevEx.cmd = cmdVal.slice(0, 1000);
        const cwdVal = String(args?.Cwd || args?.cwd || args?.workdir || "").trim();
        if (cwdVal) prevEx.cwd = cwdVal.slice(0, 300);
        if (isPcTool) prevEx.target = "pc";
        const rawOut = upd.rawOutput ?? upd.output ?? upd.result ?? upd.content;
        if (rawOut !== undefined && rawOut !== null) {
          const parsedEx = parseExecOutputPayload(rawOut);
          if (parsedEx.exitCode !== null) prevEx.exitCode = parsedEx.exitCode;
          if (parsedEx.stdout) prevEx.stdout = parsedEx.stdout;
          if (parsedEx.stderr) prevEx.stderr = parsedEx.stderr;
          if (parsedEx.output) prevEx.output = parsedEx.output;
        }
        if (upd.status === "completed") {
          prevEx.status = prevEx.exitCode && prevEx.exitCode !== 0 ? "failed" : "completed";
        } else if (upd.status === "failed" || upd.status === "error") {
          prevEx.status = "failed";
        }
        col.execsByCallId.set(callKey, prevEx);
      }

      if (col.diffsByCallId) {
        const callKey = String(upd.toolCallId || `${name}:${col.diffsByCallId.size}`);
        const lowName = name.toLowerCase();
        if (
          col.preSnapshots &&
          !col.preSnapshots.has(callKey) &&
          upd.status !== "completed" &&
          (lowName === "write_file" ||
            lowName === "write_to_file" ||
            lowName === "write" ||
            lowName === "delete_file" ||
            lowName === "remove_file")
        ) {
          const candP = String(args.Path || args.TargetFile || args.path || args.file_path || args.filePath || "").trim();
          const resolvedP = candP && !path.isAbsolute(candP) && col.cwd ? path.resolve(col.cwd, candP) : candP;
          col.preSnapshots.set(callKey, snapshotTextFileSafe(resolvedP));
        }
        let snap = col.preSnapshots?.get(callKey) || null;
        if (!snap && isPcTool && shortTool === "write") {
          const rawOut = upd.rawOutput || upd.output || upd.result;
          const tryParseOut = (val) => {
            if (!val) return null;
            if (typeof val === "object" && !Array.isArray(val)) {
              if (typeof val.existedBefore === "boolean") return val;
              if (Array.isArray(val.content)) {
                for (const blk of val.content) {
                  if (blk && typeof blk.text === "string" && blk.text.trim().startsWith("{")) {
                    try {
                      const p = JSON.parse(blk.text);
                      if (typeof p.existedBefore === "boolean") return p;
                    } catch {}
                  }
                }
              }
            } else if (typeof val === "string" && val.trim().startsWith("{")) {
              try {
                const p = JSON.parse(val);
                if (typeof p.existedBefore === "boolean") return p;
              } catch {}
            }
            return null;
          };
          const parsedOut = tryParseOut(rawOut) || tryParseOut({ content: upd.content });
          if (parsedOut) {
            snap = {
              existed: Boolean(parsedOut.existedBefore),
              content: typeof parsedOut.previousContent === "string" ? parsedOut.previousContent : null,
            };
          }
        }
        const extracted = extractDiffsFromToolCall(name, args, {
          contentBlocks: Array.isArray(upd.content) ? upd.content : null,
          preContent: snap?.content ?? null,
          existedBefore: snap?.existed ?? null,
        });
        if (extracted.length) {
          col.diffsByCallId.set(callKey, extracted);
        }
      }

      if (name === "schedule") {
        const durSec = Number(args.DurationSeconds || 0);
        const keepMs = args.CronExpression
          ? 24 * 60 * 60 * 1000
          : durSec > 0
            ? Math.min(24 * 60 * 60 * 1000, (durSec + 180) * 1000)
            : 60 * 60 * 1000;
        s.scheduleKeepAliveUntil = Math.max(Number(s.scheduleKeepAliveUntil || 0), Date.now() + keepMs);
        persist();
        resetIdleTimer(s.owner);
      }
      if (name === "ask_question") {
        const callId = String(upd.toolCallId || "");
        if (upd.status === "completed" || upd.status === "failed" || upd.status === "cancelled") {
          if (callId) col.completedQuestionIds?.add(callId);
          if (col.pendingQuestion && (!callId || col.pendingQuestion.id === callId)) {
            col.pendingQuestion = null;
          }
          if (pendingElicitations.get(s.key)?.toolCallId === callId) {
            pendingElicitations.delete(s.key);
          }
          if (s.pendingQuestion && (!callId || s.pendingQuestion.id === callId)) {
            s.pendingQuestion = null;
            persist();
          }
          col.onQuestion?.({ runId: col.runId, question: null });
          return true;
        }
        const qs = normalizeQuestions(args.questions);
        if (qs.length && !pendingElicitations.has(s.key) && (!callId || !col.completedQuestionIds?.has(callId))) {
          col.pendingQuestion = {
            id: callId || "q_" + crypto.randomBytes(4).toString("hex"),
            sessionKey: s.key,
            questions: qs,
          };
        }
        return true;
      }
      if (name === "update_steps") {
        const st = normalizeSteps(args.steps);
        if (st.length) {
          col.latestSteps = st;
          s.steps = st;
          persist();
          col.onSteps({ runId: col.runId, steps: st });
          const curStep = st.find((x) => x.status === "in_progress");
          if (curStep?.title) col.onStatus?.({ runId: col.runId, text: curStep.title });
        }
        return true;
      }
      if (name === "invoke_subagent") {
        const callId = String(upd.toolCallId || `agy_sub_${crypto.randomBytes(4).toString("hex")}`);
        // invoke_subagent runs the child agent asynchronously in the background:
        // upd.status === "completed" only means the subagent was spawned, NOT that it finished!
        const st = upd.status === "failed" || upd.status === "error" ? "error" : "running";
        const collectOutText = (val, depth = 0) => {
          if (val === undefined || val === null || depth > 4) return "";
          if (typeof val === "string") return val;
          if (Array.isArray(val)) return val.map((x) => collectOutText(x, depth + 1)).filter(Boolean).join("\n");
          if (typeof val === "object") {
            if (typeof val.text === "string") return val.text;
            if (val.content !== undefined) return collectOutText(val.content, depth + 1);
            try {
              return JSON.stringify(val);
            } catch {
              return "";
            }
          }
          return String(val);
        };
        const rawOut = upd.rawOutput ?? upd.output ?? upd.result ?? null;
        const outParts = [collectOutText(rawOut), collectOutText(upd.content)].filter(Boolean);
        const combinedOut = outParts.join("\n").trim();
        let subConvId =
          rawOut && typeof rawOut === "object" && typeof rawOut.conversationId === "string"
            ? rawOut.conversationId
            : "";
        if (!subConvId && combinedOut) {
          const cidM =
            combinedOut.match(/"conversationId"\s*:\s*"([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})"/i) ||
            combinedOut.match(/\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i);
          if (cidM) subConvId = cidM[1];
        }
        const isLaunchBoilerplate = /created the following subagent|logAbsoluteUri|"conversationId"/i.test(combinedOut);
        const cleanOut = st === "error" ? combinedOut.slice(0, 2000) : isLaunchBoilerplate ? "" : combinedOut.slice(0, 2000);
        onBackgroundEvent({
          owner: s.owner,
          sessionKey: s.key,
          kind: "native_subagent",
          callId,
          role: String(args.Role || args.TypeName || "subagent"),
          typeName: String(args.TypeName || "subagent"),
          prompt: String(args.Prompt || "").slice(0, 1200),
          model: String(args.Model || "inherit"),
          status: st,
          ...(subConvId ? { conversationId: subConvId } : {}),
          ...(cleanOut ? { output: cleanOut } : {}),
        });
      }
      if (upd.status !== "completed") {
        const stTxt = describeAgyToolStatus(name, upd, args);
        if (stTxt) col.onStatus?.({ runId: col.runId, text: stTxt });
      }
      if (name && !IGNORED_TOOL_NAMES.has(name) && !col.toolsSet.has(name)) {
        col.toolsSet.add(name);
        col.onDelta({ runId: col.runId, text: col.accumulatedText, tools: [...col.toolsSet], steps: col.latestSteps });
        return true;
      }
    }
    return false;
  }

  function finalizeCollectorIntoSession(s, col, { aborted = false, interruptedReason = "" } = {}) {
    if (!col) return { finalText: "", filePaths: [], artifacts: [], diffs: [], pendingQuestion: null };
    const finalText = col.accumulatedText.trim();
    if (col._finalized) {
      return { finalText, filePaths: [], artifacts: [], diffs: [], pendingQuestion: null, alreadyFinalized: true };
    }
    extractAssetRefsFromText(finalText, col.assets);
    const filePaths = [...col.assets.images.values()];
    const artifacts = [...col.assets.artifacts.values()];
    const rawDiffs = col.diffsByCallId ? mergeDiffEntries([...col.diffsByCallId.values()].flat()) : [];
    const execs = col.execsByCallId
      ? [...col.execsByCallId.values()].filter((e) => e && e.cmd).slice(0, 20)
      : [];

    if (aborted || interruptedReason) {
      if (finalText || rawDiffs.length || execs.length || filePaths.length || artifacts.length || (col.toolsSet && col.toolsSet.size > 0)) {
        const suffix = aborted ? "_(остановлено)_" : `_(прервано: ${interruptedReason})_`;
        col._finalized = true;
        s.messages.push({
          id: "a_" + crypto.randomBytes(4).toString("hex"),
          role: "assistant",
          text: (finalText ? finalText + "\n\n" : "") + suffix,
          tools: [...col.toolsSet],
          ...(col.latestSteps ? { steps: col.latestSteps } : {}),
          ...(filePaths.length ? { filePaths } : {}),
          ...(artifacts.length ? { artifacts } : {}),
          ...(rawDiffs.length ? { diffs: rawDiffs } : {}),
          ...(execs.length ? { execs } : {}),
          ...(col.model ? { model: col.model } : {}),
          ...(col.thinkingLevel ? { thinkingLevel: col.thinkingLevel } : {}),
          timestamp: Date.now(),
        });
        s.updatedAt = Date.now();
        persist();
      }
      return { finalText, filePaths, artifacts, diffs: rawDiffs, execs, pendingQuestion: null };
    }

    const livePending =
      col.pendingQuestion && !col.completedQuestionIds?.has(col.pendingQuestion.id)
        ? col.pendingQuestion
        : null;
    if (livePending) {
      s.pendingQuestion = livePending;
    } else if (s.pendingQuestion && col.completedQuestionIds?.has(s.pendingQuestion.id)) {
      s.pendingQuestion = null;
    }
    if (finalText || livePending || filePaths.length || artifacts.length || rawDiffs.length || execs.length) {
      col._finalized = true;
      s.messages.push({
        id: "a_" + crypto.randomBytes(4).toString("hex"),
        role: "assistant",
        text: finalText || (livePending ? "Агент задал вопрос — выбери вариант ответа." : "(пустой ответ)"),
        tools: [...col.toolsSet],
        ...(col.latestSteps ? { steps: col.latestSteps } : {}),
        ...(filePaths.length ? { filePaths } : {}),
        ...(artifacts.length ? { artifacts } : {}),
        ...(rawDiffs.length ? { diffs: rawDiffs } : {}),
        ...(execs.length ? { execs } : {}),
        ...(col.model ? { model: col.model } : {}),
        ...(col.thinkingLevel ? { thinkingLevel: col.thinkingLevel } : {}),
        timestamp: Date.now(),
      });
      s.updatedAt = Date.now();
      persist();
    }
    return { finalText, filePaths, artifacts, diffs: rawDiffs, execs, pendingQuestion: livePending };
  }

  function ensurePersistentAcpListener(s, acpSid) {
    if (acpSessionListeners.has(acpSid)) return;
    acpSessionListeners.set(acpSid, (upd) => {
      const fg = activeTurns.get(acpSid);
      if (fg) {
        applyAcpUpdateToCollector(s, fg, upd);
        return;
      }
      // Unsolicited session/update (e.g. `schedule` timer / cron wakeup!)
      let bg = bgTurns.get(acpSid);
      if (!bg) {
        const bgRunId = "agy_bg_" + crypto.randomBytes(5).toString("hex");
        const seenBgTools = new Set();
        bg = {
          runId: bgRunId,
          startedAt: Date.now(),
          lastStatus: "",
          accumulatedText: "",
          toolsSet: new Set(),
          latestSteps: null,
          pendingQuestion: null,
          completedQuestionIds: new Set(),
          assets: { images: new Map(), artifacts: new Map() },
          diffsByCallId: new Map(),
          execsByCallId: new Map(),
          preSnapshots: new Map(),
          model: s.model || "",
          thinkingLevel: s.thinkingLevel || "",
          cwd: s.workspace?.mode === "vm" && s.workspace?.absPath ? s.workspace.absPath : path.join(userBase, String(s.owner)),
          finalizeTimer: null,
          onQuestion: ({ runId, question }) => {
            onBackgroundEvent({ owner: s.owner, sessionKey: s.key, kind: "question", runId, question });
          },
          onDelta: ({ runId, text, tools }) => {
            for (const t of tools || []) {
              if (!seenBgTools.has(t)) {
                seenBgTools.add(t);
                onBackgroundEvent({ owner: s.owner, sessionKey: s.key, kind: "tool", runId, name: t });
              }
            }
            onBackgroundEvent({ owner: s.owner, sessionKey: s.key, kind: "delta", runId, text });
          },
          onSteps: ({ runId, steps }) => {
            onBackgroundEvent({ owner: s.owner, sessionKey: s.key, kind: "steps", runId, steps });
          },
          onStatus: ({ runId, text }) => {
            if (typeof text === "string") bg.lastStatus = text;
            onBackgroundEvent({ owner: s.owner, sessionKey: s.key, kind: "status", runId, text });
          },
        };
        bgTurns.set(acpSid, bg);
      }

      const touched = applyAcpUpdateToCollector(s, bg, upd);
      if (!touched && !bg.accumulatedText && !bg.pendingQuestion) {
        bgTurns.delete(acpSid);
        return;
      }

      clearTimeout(bg.finalizeTimer);
      bg.finalizeTimer = setTimeout(() => {
        if (bgTurns.get(acpSid) !== bg) return;
        bgTurns.delete(acpSid);
        const { finalText, pendingQuestion } = finalizeCollectorIntoSession(s, bg);
        onBackgroundEvent({
          owner: s.owner,
          sessionKey: s.key,
          kind: "final",
          runId: bg.runId,
          text: finalText,
          steps: bg.latestSteps,
          pendingQuestion,
        });
        if (pendingQuestion && !pendingQuestion.isElicitation) {
          onBackgroundEvent({
            owner: s.owner,
            sessionKey: s.key,
            kind: "question",
            runId: bg.runId,
            question: pendingQuestion,
          });
        }
        resetIdleTimer(s.owner);
      }, bgDebounceMs);
      bg.finalizeTimer.unref?.();
    });
  }

  function sendTurn({
    sessionKey,
    owner,
    text = "",
    attachments = [],
    model = "",
    thinkingLevel = "",
    workspace = null,
    readOnly = undefined,
    onDelta = () => {},
    onSteps = () => {},
    onStatus = () => {},
    onQuestion = () => {},
    onFinal = () => {},
    onError = () => {},
  }) {
    const s = sessions.get(String(sessionKey || ""));
    if (!s || s.owner !== String(owner)) {
      throw Object.assign(new Error("AGY session not found"), { status: 404 });
    }
    if (!isInstalled()) {
      throw Object.assign(new Error("AGY CLI не установлен на сервере"), { status: 503 });
    }
    if (running.has(s.key)) {
      throw Object.assign(new Error("Дождись завершения текущего ответа AGY или нажми «стоп»"), { status: 409 });
    }

    const runId = "agy_" + crypto.randomBytes(6).toString("hex");
    const now = Date.now();
    const useModel = model && model.startsWith("agy/") ? model : s.model;
    const useEffort = EFFORT_ORDER.includes(thinkingLevel) ? thinkingLevel : s.thinkingLevel || "high";
    s.model = useModel;
    s.thinkingLevel = useEffort;
    s.pendingQuestion = null;
    s.steps = [];

    const userMsg = {
      id: "u_" + crypto.randomBytes(4).toString("hex"),
      role: "user",
      text: String(text || "").trim(),
      filePaths: attachments.map((a) => ({ absPath: a.absPath, name: a.name, mime: a.mime })),
      timestamp: now,
    };
    s.messages.push(userMsg);
    s.updatedAt = now;
    persist();

    const effectiveReadOnly = typeof readOnly === "boolean" ? readOnly : Boolean(s.readOnly);
    const prevPromptReadOnly = Boolean(s.lastPromptReadOnly);
    s.readOnly = effectiveReadOnly;
    s.lastPromptReadOnly = effectiveReadOnly;

    let prompt = userMsg.text;
    if (attachments.length) {
      const refs = attachments.map((a) => `- ${a.name}: ${a.absPath}`).join("\n");
      prompt = prompt
        ? `${prompt}\n\n[Прикреплённые файлы в хранилище пользователя:\n${refs}]`
        : `Пользователь прикрепил файлы (ознакомься с ними и ответь):\n${refs}`;
    }
    const prefixBlocks = [];
    if (effectiveReadOnly) {
      prefixBlocks.push(
        "[Режим «только чтение» (read-only): НЕ изменяй, НЕ создавай и НЕ удаляй файлы, НЕ запускай команды, изменяющие состояние (edit/write/delete/run_command/exec). Можно только читать файлы, искать и отвечать на вопросы.]"
      );
    } else if (prevPromptReadOnly) {
      prefixBlocks.push(
        "[Режим «только чтение» отключён — теперь при необходимости можно изменять файлы и выполнять команды.]"
      );
    }
    if (prefixBlocks.length) {
      prompt = `${prefixBlocks.join("\n\n")}\n\n${prompt}`;
    }
    let replayInjected = false;
    if (Array.isArray(s.replayContextMessages) && s.replayContextMessages.length) {
      const ctxBlock = buildReplayContextBlock(s.replayContextMessages);
      if (ctxBlock) {
        prompt = ctxBlock + prompt;
        replayInjected = true;
      }
      s.replayContextMessages = null;
      persist();
    }

    async function probePcContext(ownerId, ws) {
      if (ws?.mode !== "pc") return null;
      const scope = {
        owner: String(ownerId),
        bindingId: String(ws.bindingId || ""),
        deviceId: String(ws.deviceId || ""),
        deviceLabel: String(ws.deviceLabel || ""),
        localPath: String(ws.localPath || ""),
        name: String(ws.name || ""),
      };
      if (pcProxy && typeof pcProxy.probeContext === "function") {
        return pcProxy.probeContext(scope, { timeoutMs: 3500 });
      }
      if (typeof pilotCall !== "function") return null;
      try {
        const res = await pilotCall({ action: "devices", user: String(ownerId) });
        const list = Array.isArray(res?.devices) ? res.devices : [];
        const onlineNames = list.map((d) => d.label || d.id?.slice(0, 8)).filter(Boolean);
        let dev = null;
        if (ws.bindingId || ws.deviceLabel || ws.deviceId) {
          dev =
            (ws.bindingId && list.find((d) => d.binding === ws.bindingId)) ||
            (ws.deviceLabel && list.find((d) => d.label && d.label.toLowerCase() === String(ws.deviceLabel).toLowerCase())) ||
            (ws.deviceId && list.find((d) => d.id === ws.deviceId)) ||
            null;
        } else {
          dev = list[0] || null;
        }
        if (!dev?.id || !UUID_RE.test(dev.id)) {
          return { online: false, wantedLabel: ws.deviceLabel || ws.name || "ПК", onlineNames };
        }
        const projectDir = path.join(mountsRoot, dev.id, "project");
        const dirents = await fsp.readdir(projectDir, { withFileTypes: true }).catch(() => null);
        if (!dirents) {
          return { online: false, wantedLabel: dev.label || ws.deviceLabel || ws.name || "ПК", onlineNames };
        }
        dirents.sort((a, b) => (a.isDirectory() ? 0 : 1) - (b.isDirectory() ? 0 : 1) || a.name.localeCompare(b.name));
        const entries = dirents.slice(0, 40).map((d) => (d.isDirectory() ? `${d.name}/` : d.name));
        const docs = [];
        for (const docName of ["AGENTS.md", "CLAUDE.md"]) {
          if (!dirents.some((d) => d.isFile() && d.name === docName)) continue;
          try {
            const raw = (await fsp.readFile(path.join(projectDir, docName), "utf8")).trim();
            if (raw) docs.push({ name: docName, text: raw.slice(0, 6000) });
          } catch {}
        }
        return {
          online: true,
          deviceId: dev.id,
          deviceLabel: dev.label || ws.deviceLabel || "ПК",
          folderName: dev.shares?.[0]?.name || ws.name || "project",
          localPath: ws.localPath || "",
          entries,
          docs,
        };
      } catch (err) {
        return { online: false, wantedLabel: ws.deviceLabel || ws.name || "ПК", error: err?.message || "relay unavailable", onlineNames: [] };
      }
    }

    function buildPcWorkspaceNotice(ws, pcInfo) {
      const targetLabel = pcInfo?.deviceLabel || ws.deviceLabel || ws.name || "ПК";
      const pathHint = ws.localPath || pcInfo?.folderName || ws.name || "папка проекта";
      if (pcInfo && pcInfo.online) {
        const lines = [
          `[Среда работы: проект на ПК пользователя «${targetLabel}» (${pathHint}).`,
          `- Для ВСЕХ операций с файлами и командами на ПК используй MCP-инструменты сервера «pc»: list, read, edit, write, search, exec, status.`,
          `- НЕ используй встроенные read_file / edit_file / write_file / run_command для работы с проектом на ПК — они относятся к локальной песочнице Linux VM, а не к ПК пользователя.`,
          `- При правке существующих файлов на ПК предпочитай pc edit (точечная замена); при создании нового файла — pc write.`,
          `- Все пути в инструментах сервера «pc» передавай относительными от корня папки проекта.]`,
        ];
        if (Array.isArray(pcInfo.entries) && pcInfo.entries.length) {
          lines.push(`[Корень проекта на ПК: ${pcInfo.entries.join(", ")}]`);
        }
        if (Array.isArray(pcInfo.docs) && pcInfo.docs.length) {
          for (const doc of pcInfo.docs) {
            lines.push(`[Инструкции проекта из ${doc.name}:]\n${doc.text}`);
          }
        }
        return lines.join("\n\n");
      }
      const onStr = pcInfo?.onlineNames?.length ? ` Онлайн сейчас: ${pcInfo.onlineNames.join(", ")}.` : "";
      return `[Среда работы: к этому диалогу привязана папка на ПК «${pcInfo?.wantedLabel || targetLabel}» (${pathHint}), но устройство сейчас офлайн.${onStr} Не подменяй проект локальными файлами с VM; если нужно проверить подключение позже, вызови amadeus_status, иначе сообщи пользователю открыть Amadeus на этом ПК.]`;
    }

    const ownerStr = String(owner);
    const activeEntry = { runId, owner: ownerStr, acpSessionId: s.conversationId || "", aborted: false, startedAt: Date.now(), lastStatus: "отправка…" };
    running.set(s.key, activeEntry);
    let collector = null;
    const rawOnStatus = onStatus;
    onStatus = (ev) => {
      if (ev && typeof ev.text === "string") {
        activeEntry.lastStatus = ev.text;
        if (collector) collector.lastStatus = ev.text;
      }
      rawOnStatus?.(ev);
    };

    const isTimeoutError = (err) => /AGY ACP timeout/i.test(String(err?.message || err || ""));
    const checkAborted = () => {
      if (!activeEntry.aborted) return false;
      if (running.get(s.key)?.runId === runId) running.delete(s.key);
      onFinal({ runId, aborted: true, text: "", tools: [], steps: null });
      return true;
    };

    (async () => {
      let acpSid = "";
      let client = null;
      try {
        let cwd = path.join(userBase, ownerStr);
        let mcpServers = [];
        let wsNotice = "";

        if (workspace?.mode === "vm" && workspace.absPath && fs.existsSync(workspace.absPath)) {
          cwd = workspace.absPath;
        } else if (workspace?.mode === "pc") {
          // Hybrid PC mode: keep AGY cwd on fast local VM disk so session/new never stalls on SSHFS,
          // and expose the PC dynamically through amadeus-pc MCP (survives PC reconnects & UUID changes).
          if (pcMcpScript && fs.existsSync(pcMcpScript)) {
            const bridgeUrl = typeof getPcBridgeUrl === "function" ? getPcBridgeUrl() : "";
            const scopedToken =
              pcProxy && bridgeUrl
                ? pcProxy.mintToken({
                    owner: ownerStr,
                    sessionKey: s.key,
                    bindingId: String(workspace.bindingId || ""),
                    deviceId: String(workspace.deviceId || ""),
                    deviceLabel: String(workspace.deviceLabel || ""),
                    localPath: String(workspace.localPath || ""),
                    name: String(workspace.name || ""),
                  })
                : "";
            const mcpEnv =
              bridgeUrl && scopedToken
                ? [
                    { name: "AMADEUS_PC_API_URL", value: bridgeUrl },
                    { name: "AMADEUS_PC_TOKEN", value: scopedToken },
                    { name: "AMADEUS_OWNER", value: ownerStr },
                  ]
                : [
                    { name: "AMADEUS_OWNER", value: ownerStr },
                    { name: "AMADEUS_BINDING_ID", value: String(workspace.bindingId || "") },
                    { name: "AMADEUS_DEVICE_ID", value: String(workspace.deviceId || "") },
                    { name: "AMADEUS_DEVICE_LABEL", value: String(workspace.deviceLabel || "") },
                    { name: "AMADEUS_MOUNTS_ROOT", value: String(mountsRoot) },
                  ];
            mcpServers = [
              {
                name: "pc",
                command: process.execPath,
                args: [pcMcpScript],
                env: mcpEnv,
              },
            ];
          }
        }
        if (s.sideChatOf && pcProxy && getPcBridgeUrl && pcMcpScript) {
          const url = new URL("/internal/parent-context", getPcBridgeUrl()).href;
          const token = pcProxy.mintToken({ owner: ownerStr, sessionKey: s.key, purpose: "parent-context" });
          mcpServers.push({
            name: "side_chat",
            command: process.execPath,
            args: [pcMcpScript],
            env: [
              { name: "AMADEUS_CONTEXT_ONLY", value: "1" },
              { name: "AMADEUS_PC_API_URL", value: url },
              { name: "AMADEUS_PC_TOKEN", value: token },
            ],
          });
        }
        try {
          fs.mkdirSync(cwd, { recursive: true, mode: 0o750 });
        } catch {}

        // Stable env signature: excludes ephemeral PC device UUID so PC reconnects never wipe conversationId!
        const envSig =
          workspace?.mode === "pc"
            ? JSON.stringify({
                mode: "pc",
                binding: String(workspace.bindingId || workspace.deviceLabel || workspace.name || ""),
                localPath: String(workspace.localPath || ""),
                mcp: mcpServers.length > 0,
              })
            : JSON.stringify({
                mode: workspace?.mode || "none",
                cwd,
                mcp: mcpServers.length > 0,
              });

        const envChanged = Boolean(
          s.conversationId &&
            (s.lastAcpEnvSig ? s.lastAcpEnvSig !== envSig : workspace?.mode === "pc" || workspace?.mode === "vm")
        );
        const needsPcContextProbe =
          workspace?.mode === "pc" &&
          (!s.conversationId || envChanged || !s.pcNoticeSentForSig || s.pcNoticeSentForSig !== envSig);

        if (needsPcContextProbe) {
          onStatus?.({ runId, text: "подключение среды пк…" });
          const pcInfo = await probePcContext(ownerStr, workspace);
          if (checkAborted()) return;
          wsNotice = buildPcWorkspaceNotice(workspace, pcInfo);
        }

        const wasWarm = Boolean(acpClients.get(ownerStr)?.proc && !acpClients.get(ownerStr)?.proc?.killed);
        onStatus?.({
          runId,
          text: wasWarm ? "инициализация сессии…" : "запуск AGY…",
        });
        client = await ensureAcp(ownerStr, [], { excludeSessionKey: s.key });
        if (checkAborted()) return;

        if (envChanged) {
          client.loadedAcpSessions.delete(s.conversationId);
          s.conversationId = "";
        }

        const ensureReplayContext = () => {
          if (!replayInjected && s.messages.length > 1) {
            const priorCtx = buildReplayContextBlock(s.messages.slice(0, -1));
            if (priorCtx) {
              prompt = priorCtx + prompt;
              replayInjected = true;
            }
          }
        };

        const createFreshSession = async (targetClient) => {
          try {
            return await rpcRequest(targetClient, "session/new", { cwd, mcpServers }, sessionInitTimeoutMs);
          } catch (err) {
            // Never launch a concurrent second session/new when the first one timed out!
            if (isTimeoutError(err) || !mcpServers.length || s.sideChatOf) throw err;
            console.error(`[agy-backend] session/new with MCP failed (${err?.message || err}); retrying without MCP`);
            mcpServers = [];
            return await rpcRequest(targetClient, "session/new", { cwd, mcpServers: [] }, sessionInitTimeoutMs);
          }
        };

        const openFreshWithRecovery = async () => {
          try {
            return await createFreshSession(client);
          } catch (err) {
            if (!isTimeoutError(err)) throw err;
            console.error(`[agy-backend] session/new timed out for owner=${ownerStr}; recycling ACP process`);
            if (!ownerHasRunningTurn(ownerStr, s.key)) {
              shutdownOwnerClient(ownerStr);
              if (checkAborted()) return null;
              onStatus?.({ runId, text: "перезапуск AGY…" });
              client = await ensureAcp(ownerStr, [], { excludeSessionKey: s.key });
              if (checkAborted()) return null;
              onStatus?.({ runId, text: "инициализация сессии…" });
              return await createFreshSession(client);
            }
            throw err;
          }
        };

        let openedFresh = false;
        if (s.conversationId && client.loadedAcpSessions.has(s.conversationId)) {
          acpSid = s.conversationId;
        } else if (s.conversationId) {
          onStatus?.({ runId, text: "инициализация сессии…" });
          try {
            await rpcRequest(client, "session/load", { sessionId: s.conversationId, cwd, mcpServers }, sessionInitTimeoutMs);
            acpSid = s.conversationId;
            client.loadedAcpSessions.add(acpSid);
          } catch (loadErr) {
            if (checkAborted()) return;
            if (isTimeoutError(loadErr) && !ownerHasRunningTurn(ownerStr, s.key)) {
              console.error(`[agy-backend] session/load timed out for owner=${ownerStr}; recycling ACP process`);
              shutdownOwnerClient(ownerStr);
              onStatus?.({ runId, text: "перезапуск AGY…" });
              client = await ensureAcp(ownerStr, [], { excludeSessionKey: s.key });
              if (checkAborted()) return;
              onStatus?.({ runId, text: "инициализация сессии…" });
            }
            // Session not resumable in this ACP instance — start a fresh ACP session with replay handoff
            const created = await openFreshWithRecovery();
            if (!created && activeEntry.aborted) return;
            acpSid = created?.sessionId || "";
            if (acpSid) {
              s.conversationId = acpSid;
              client.loadedAcpSessions.add(acpSid);
              openedFresh = true;
            }
          }
        } else {
          onStatus?.({ runId, text: "инициализация сессии…" });
          const created = await openFreshWithRecovery();
          if (!created && activeEntry.aborted) return;
          acpSid = created?.sessionId || "";
          if (acpSid) {
            s.conversationId = acpSid;
            client.loadedAcpSessions.add(acpSid);
            openedFresh = true;
          }
        }
        if (checkAborted()) return;

        if (openedFresh || envChanged) {
          ensureReplayContext();
        }
        if (acpSid) {
          s.lastAcpEnvSig = envSig;
          persist();
        }
        if (workspace?.mode === "pc" && (openedFresh || envChanged || !s.pcNoticeSentForSig || s.pcNoticeSentForSig !== envSig)) {
          if (!wsNotice) {
            onStatus?.({ runId, text: "подключение среды пк…" });
            const pcInfo = await probePcContext(ownerStr, workspace);
            if (checkAborted()) return;
            wsNotice = buildPcWorkspaceNotice(workspace, pcInfo);
          }
          if (wsNotice) {
            prompt = wsNotice + "\n\n" + prompt;
            s.pcNoticeSentForSig = envSig;
            persist();
          }
        }

        if (!acpSid) throw new Error("AGY ACP не вернул sessionId");
        activeEntry.acpSessionId = acpSid;

        // Flush any pending background turn before starting foreground turn
        const pendingBg = bgTurns.get(acpSid);
        if (pendingBg) {
          clearTimeout(pendingBg.finalizeTimer);
          bgTurns.delete(acpSid);
          finalizeCollectorIntoSession(s, pendingBg);
        }

        // Set selected model/effort variant cleanly
        const targetModelId = resolveAcpModelId(useModel, useEffort);
        if (targetModelId) {
          onStatus?.({ runId, text: "настройка модели…" });
          await rpcRequest(client, "session/set_model", { sessionId: acpSid, modelId: targetModelId }, 15_000).catch(() => {});
          if (checkAborted()) return;
        }

        collector = {
          runId,
          lastStatus: activeEntry.lastStatus || "",
          accumulatedText: "",
          toolsSet: new Set(),
          latestSteps: null,
          pendingQuestion: null,
          completedQuestionIds: new Set(),
          assets: { images: new Map(), artifacts: new Map() },
          diffsByCallId: new Map(),
          execsByCallId: new Map(),
          preSnapshots: new Map(),
          model: useModel,
          thinkingLevel: useEffort,
          cwd,
          onDelta,
          onSteps,
          onStatus,
          onQuestion,
        };
        ensurePersistentAcpListener(s, acpSid);
        activeTurns.set(acpSid, collector);

        onStatus?.({ runId, text: "ожидание ответа…" });
        await rpcRequest(
          client,
          "session/prompt",
          {
            sessionId: acpSid,
            prompt: [{ type: "text", text: prompt }],
          },
          promptMaxDurationMs,
          { inactivityTimeoutMs: promptInactivityTimeoutMs, sessionId: acpSid }
        );

        if (activeTurns.get(acpSid)?.runId === runId) activeTurns.delete(acpSid);
        if (running.get(s.key)?.runId === runId) running.delete(s.key);
        resetIdleTimer(ownerStr);

        if (activeEntry.aborted) {
          const { finalText } = finalizeCollectorIntoSession(s, collector, { aborted: true });
          onFinal({ runId, aborted: true, text: finalText, tools: [...collector.toolsSet], steps: collector.latestSteps });
          return;
        }

        const { finalText, pendingQuestion } = finalizeCollectorIntoSession(s, collector);
        onFinal({
          runId,
          text: finalText,
          tools: [...collector.toolsSet],
          steps: collector.latestSteps,
          pendingQuestion,
        });
        if (pendingQuestion && !pendingQuestion.isElicitation) {
          onQuestion({ runId, question: pendingQuestion });
        }
      } catch (err) {
        if (acpSid && activeTurns.get(acpSid)?.runId === runId) activeTurns.delete(acpSid);
        if (running.get(s.key)?.runId === runId) running.delete(s.key);
        const msg = err instanceof Error ? err.message : String(err);
        if (collector && !collector._finalized) {
          const friendlyReason = activeEntry.aborted
            ? ""
            : isTimeoutError(err)
              ? "таймаут ожидания ответа"
              : /process closed|завершился/i.test(msg)
                ? "перезапуск процесса AGY"
                : msg.slice(0, 120);
          try {
            finalizeCollectorIntoSession(s, collector, {
              aborted: Boolean(activeEntry.aborted),
              interruptedReason: friendlyReason,
            });
          } catch {}
        }
        if (isTimeoutError(err)) {
          if (acpSid && client?.proc && !client.proc.killed) {
            try {
              rpcSend(client, { jsonrpc: "2.0", method: "session/cancel", params: { sessionId: acpSid } });
            } catch {}
          }
          if (!ownerHasRunningTurn(ownerStr, s.key)) {
            console.error(`[agy-backend] Shutting down wedged ACP after timeout for owner=${ownerStr}: ${msg}`);
            shutdownOwnerClient(ownerStr);
          }
        }
        if (activeEntry.aborted) return;
        console.error(`[agy-backend] sendTurn error owner=${ownerStr} key=${s.key}: ${msg}`);
        onError({ runId, error: msg });
      }
    })();

    return { ok: true, runId, status: "accepted" };
  }

  return {
    isInstalled,
    listModels,
    getUsage,
    getOwnerStats,
    listSessionsForOwner,
    createSession,
    getSession,
    patchSession,
    deleteSession,
    forkSession,
    rewindSession,
    getHistory,
    formatSessionSummary,
    sendTurn,
    answerQuestion,
    abortTurn,
    shutdown: shutdownAcp,
    getActiveRuns,
    getActiveRunSnapshot,
    hasActiveRun: (key) => Boolean(getActiveRunSnapshot(key)),
  };
}
