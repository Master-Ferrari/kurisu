import { spawn, execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { promisify } from "node:util";

import { isValidOwner } from "./user-scope.mjs";

const execFileAsync = promisify(execFile);

const DEFAULT_AGY_BIN =
  process.env.AMADEUS_AGY_BIN || "/home/nv1c56f5f39540/.local/bin/agy";
const DEFAULT_USER_BASE =
  process.env.AMADEUS_VM_USER_BASE || "/home/nv1c56f5f39540/.openclaw/user-repos";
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
    .map((q) => ({
      question: q.question.trim(),
      multiSelect: Boolean(q.is_multi_select ?? q.multiSelect),
      options: Array.isArray(q.options)
        ? q.options.map((o) => (typeof o === "string" ? o.trim() : String(o?.label || o?.text || "").trim())).filter(Boolean)
        : [],
    }));
}

const IMAGE_EXT_RE = /\.(?:png|jpe?g|webp|gif|bmp)$/i;
const MD_EXT_RE = /\.(?:md|markdown)$/i;

function describeAgyToolStatus(name, upd, args) {
  const title = typeof upd?.title === "string" ? upd.title.trim() : "";
  if (title && title !== name && !IGNORED_TOOL_NAMES.has(title.toLowerCase())) {
    return title.slice(0, 76);
  }
  if (typeof args?.toolSummary === "string" && args.toolSummary.trim()) return args.toolSummary.trim().slice(0, 76);
  if (typeof args?.Description === "string" && args.Description.trim()) return args.Description.trim().slice(0, 76);
  const low = String(name || "").toLowerCase();
  if ((low === "read_file" || low === "view_file") && typeof args?.Path === "string") {
    return `чтение: ${path.basename(args.Path)}`;
  }
  if ((low === "write_file" || low === "edit_file") && typeof args?.Path === "string") {
    return `${low === "write_file" ? "запись" : "правка"}: ${path.basename(args.Path)}`;
  }
  if (low === "run_command" && typeof args?.CommandLine === "string") {
    return `команда: ${args.CommandLine.split(/\r?\n/)[0].trim().slice(0, 56)}`;
  }
  if (low === "search_web" && typeof args?.query === "string") {
    return `поиск: ${args.query.trim().slice(0, 56)}`;
  }
  if (low === "invoke_subagent") {
    return `субагент: ${String(args?.Role || args?.TypeName || "задача").slice(0, 48)}`;
  }
  if (name && !IGNORED_TOOL_NAMES.has(low)) return `выполняет: ${name}`;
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

export function createAgyBackend({
  agyBin = DEFAULT_AGY_BIN,
  sessionsPath = null,
  userBase = DEFAULT_USER_BASE,
  bgDebounceMs = 1600,
  onBackgroundEvent = () => {},
  spawnImpl = spawn,
  execFileImpl = execFileAsync,
} = {}) {
  /** @type {Map<string, object>} */
  const sessions = new Map();
  /** @type {Map<string, { runId: string, acpSessionId: string, aborted: boolean }>} */
  const running = new Map();
  let modelsCache = { at: 0, models: [], authenticated: null };
  let usageCache = { at: 0, ok: false, items: [], error: "" };

  // Persistent lazy-started ACP JSON-RPC child process (auto-shuts down after 20m idle when no schedules)
  let acp = null;
  let acpInitPromise = null;
  let acpIdleTimer = null;
  let nextRpcId = 1;
  /** @type {Map<number, { resolve: Function, reject: Function }>} */
  const rpcPending = new Map();
  /** @type {Map<string, Function>} acpSessionId -> persistent onSessionUpdate(update) */
  const acpSessionListeners = new Map();
  /** @type {Map<string, object>} acpSessionId -> foreground turn collector */
  const activeTurns = new Map();
  /** @type {Map<string, object>} acpSessionId -> unsolicited/scheduled background turn collector */
  const bgTurns = new Map();
  /** @type {Set<string>} acpSessionIds currently loaded in live ACP server */
  const loadedAcpSessions = new Set();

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

  function hasActiveSchedules() {
    const now = Date.now();
    for (const s of sessions.values()) {
      if (s.scheduleKeepAliveUntil && s.scheduleKeepAliveUntil > now && s.conversationId && loadedAcpSessions.has(s.conversationId)) {
        return true;
      }
    }
    return false;
  }

  function resetIdleTimer() {
    clearTimeout(acpIdleTimer);
    if (!acp) return;
    acpIdleTimer = setTimeout(() => {
      if (running.size === 0 && bgTurns.size === 0 && !hasActiveSchedules() && acp) {
        shutdownAcp();
      } else {
        resetIdleTimer();
      }
    }, ACP_IDLE_SHUTDOWN_MS);
    acpIdleTimer.unref?.();
  }

  function shutdownAcp() {
    clearTimeout(acpIdleTimer);
    acpIdleTimer = null;
    for (const bg of bgTurns.values()) {
      clearTimeout(bg.finalizeTimer);
    }
    bgTurns.clear();
    activeTurns.clear();
    acpSessionListeners.clear();
    const proc = acp;
    acp = null;
    acpInitPromise = null;
    loadedAcpSessions.clear();
    for (const [, p] of rpcPending) {
      p.reject(new Error("AGY ACP process closed"));
    }
    rpcPending.clear();
    if (proc) {
      try {
        proc.kill("SIGTERM");
      } catch {}
    }
  }

  function rpcSend(obj) {
    if (!acp || !acp.stdin || acp.killed) {
      throw new Error("AGY ACP process not running");
    }
    acp.stdin.write(JSON.stringify(obj) + "\n");
  }

  function rpcRequest(method, params = {}, timeoutMs = 10 * 60 * 1000) {
    return new Promise((resolve, reject) => {
      const id = nextRpcId++;
      const timer = setTimeout(() => {
        if (rpcPending.has(id)) {
          rpcPending.delete(id);
          reject(new Error(`AGY ACP timeout (${method})`));
        }
      }, timeoutMs);
      timer.unref?.();
      rpcPending.set(id, {
        resolve: (val) => {
          clearTimeout(timer);
          resolve(val);
        },
        reject: (err) => {
          clearTimeout(timer);
          reject(err);
        },
      });
      try {
        rpcSend({ jsonrpc: "2.0", id, method, params });
      } catch (err) {
        clearTimeout(timer);
        rpcPending.delete(id);
        reject(err);
      }
    });
  }

  async function ensureAcp() {
    if (acp && !acp.killed && acpInitPromise) {
      await acpInitPromise;
      resetIdleTimer();
      return;
    }
    if (!isInstalled()) {
      throw Object.assign(new Error("AGY CLI не установлен на сервере"), { status: 503 });
    }
    acpInitPromise = (async () => {
      const proc = spawnImpl(agyBin, ["acp", "--stdio", "--dangerously-skip-permissions"], {
        env: { ...process.env, NO_COLOR: "1" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      acp = proc;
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
          if (msg.id !== undefined && rpcPending.has(msg.id)) {
            const p = rpcPending.get(msg.id);
            rpcPending.delete(msg.id);
            if (msg.error) {
              const errMsg = msg.error.message || JSON.stringify(msg.error);
              p.reject(new Error(errMsg));
            } else {
              p.resolve(msg.result);
            }
          } else if (msg.method === "session/update") {
            const sid = msg.params?.sessionId;
            const upd = msg.params?.update;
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

      proc.on("exit", () => {
        if (acp === proc) {
          acp = null;
          acpInitPromise = null;
          loadedAcpSessions.clear();
          for (const bg of bgTurns.values()) clearTimeout(bg.finalizeTimer);
          bgTurns.clear();
          activeTurns.clear();
          acpSessionListeners.clear();
          const errMsg = /auth|login|sign.?in|unauthenticated/i.test(stderrTail)
            ? "AGY на сервере не авторизован — выполни разовый вход в SSH"
            : stderrTail.trim()
              ? `AGY ACP остановился: ${stderrTail.trim().slice(0, 240)}`
              : "AGY ACP процесс завершился";
          for (const [, p] of rpcPending) p.reject(new Error(errMsg));
          rpcPending.clear();
        }
      });

      await rpcRequest(
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: {},
          clientInfo: { name: "amadeus", version: "2.0" },
        },
        20_000
      );
      resetIdleTimer();
    })();
    try {
      await acpInitPromise;
    } catch (err) {
      shutdownAcp();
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
    const hasActiveRun = running.has(s.key);
    const modelId = meta?.model || s.model || "agy/gemini-4-neon";
    const inferredLimit = String(modelId).toLowerCase().includes("claude") ? 200_000 : 1_000_000;
    return {
      key: s.key,
      agentId: "agy",
      engine: "agy",
      source: "agy",
      title: meta?.title || s.title || "Новый диалог AGY",
      pinned: Boolean(meta?.pinned !== undefined ? meta.pinned : s.pinned),
      autoApprove: meta?.autoApprove !== undefined ? Boolean(meta.autoApprove) : Boolean(s.autoApprove ?? true),
      hasActiveRun,
      unread: !hasActiveRun && lastReadAt > 0 && activityTs > lastReadAt,
      lastReadAt,
      model: modelId,
      thinkingLevel: meta?.thinkingLevel || s.thinkingLevel || "high",
      thinkingOptions: modelObj?.thinkingOptions || ["low", "medium", "high", "xhigh"],
      contextUsed: Number(s.contextUsed || meta?.contextUsed || 0),
      contextLimit: Number(s.contextLimit || meta?.contextLimit || inferredLimit),
      forkedFrom: null,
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

  function createSession(owner, { title = "", model = "", thinkingLevel = "high", workspace = null, projectId = "", hidden = false, parentSessionKey = "" } = {}) {
    const ownerStr = String(owner);
    if (!isValidOwner(ownerStr)) throw new Error("Invalid owner");
    const slug = (hidden ? "sub-" : "agy-") + crypto.randomBytes(4).toString("hex");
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
    if (typeof patch.pinned === "boolean") s.pinned = patch.pinned;
    if (typeof patch.autoApprove === "boolean") s.autoApprove = patch.autoApprove;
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
      loadedAcpSessions.delete(s.conversationId);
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

  function getHistory(key, { resolveFile = null } = {}) {
    const s = sessions.get(String(key || ""));
    if (!s) return [];
    return (s.messages || []).map((m) => {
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

      return {
        role: m.role,
        text: m.text || "",
        entryId: m.id || null,
        tools: Array.isArray(m.tools) ? m.tools : [],
        ...(Array.isArray(m.steps) && m.steps.length ? { steps: m.steps } : {}),
        ...(files.length ? { files } : {}),
        ...(artifacts.length ? { artifacts } : {}),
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

  function abortTurn(sessionKey) {
    const key = String(sessionKey || "");
    const active = running.get(key);
    if (!active) return false;
    active.aborted = true;
    running.delete(key);
    if (active.acpSessionId) {
      if (activeTurns.get(active.acpSessionId)?.runId === active.runId) {
        activeTurns.delete(active.acpSessionId);
      }
      if (acp && !acp.killed) {
        try {
          rpcSend({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: active.acpSessionId } });
        } catch {}
      }
    }
    return true;
  }

  function applyAcpUpdateToCollector(s, col, upd) {
    const kind = upd?.sessionUpdate;
    if (kind === "agent_message_chunk" && upd.content?.type === "text" && typeof upd.content.text === "string") {
      col.accumulatedText += upd.content.text;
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

      if (name === "schedule") {
        const durSec = Number(args.DurationSeconds || 0);
        const keepMs = args.CronExpression
          ? 24 * 60 * 60 * 1000
          : durSec > 0
            ? Math.min(24 * 60 * 60 * 1000, (durSec + 180) * 1000)
            : 60 * 60 * 1000;
        s.scheduleKeepAliveUntil = Math.max(Number(s.scheduleKeepAliveUntil || 0), Date.now() + keepMs);
        persist();
        resetIdleTimer();
      }
      if (name === "ask_question") {
        const qs = normalizeQuestions(args.questions);
        if (qs.length && upd.status !== "completed") {
          col.pendingQuestion = {
            id: String(upd.toolCallId || "q_" + crypto.randomBytes(4).toString("hex")),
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
        const st =
          upd.status === "completed"
            ? "done"
            : upd.status === "failed" || upd.status === "error"
              ? "error"
              : "running";
        const rawOut = upd.rawOutput || upd.output || upd.result || "";
        const outStr = typeof rawOut === "string" ? rawOut : rawOut ? JSON.stringify(rawOut).slice(0, 2000) : "";
        let subConvId =
          rawOut && typeof rawOut === "object" && typeof rawOut.conversationId === "string"
            ? rawOut.conversationId
            : "";
        if (!subConvId && outStr) {
          const cidM = outStr.match(/\b([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/i);
          if (cidM) subConvId = cidM[1];
        }
        onBackgroundEvent({
          owner: s.owner,
          sessionKey: s.key,
          kind: "native_subagent",
          callId,
          role: String(args.Role || args.TypeName || "subagent"),
          typeName: String(args.TypeName || "subagent"),
          prompt: String(args.Prompt || "").slice(0, 600),
          model: String(args.Model || "inherit"),
          status: st,
          ...(subConvId ? { conversationId: subConvId } : {}),
          output: outStr,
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

  function finalizeCollectorIntoSession(s, col, { aborted = false } = {}) {
    const finalText = col.accumulatedText.trim();
    extractAssetRefsFromText(finalText, col.assets);
    const filePaths = [...col.assets.images.values()];
    const artifacts = [...col.assets.artifacts.values()];

    if (aborted) {
      if (finalText) {
        s.messages.push({
          id: "a_" + crypto.randomBytes(4).toString("hex"),
          role: "assistant",
          text: finalText + "\n\n_(остановлено)_",
          tools: [...col.toolsSet],
          ...(col.latestSteps ? { steps: col.latestSteps } : {}),
          ...(filePaths.length ? { filePaths } : {}),
          ...(artifacts.length ? { artifacts } : {}),
          timestamp: Date.now(),
        });
        s.updatedAt = Date.now();
        persist();
      }
      return { finalText, filePaths, artifacts };
    }

    if (col.pendingQuestion) {
      s.pendingQuestion = col.pendingQuestion;
    }
    if (finalText || col.pendingQuestion || filePaths.length || artifacts.length) {
      s.messages.push({
        id: "a_" + crypto.randomBytes(4).toString("hex"),
        role: "assistant",
        text: finalText || (col.pendingQuestion ? "Агент задал вопрос — выбери вариант ответа." : "(пустой ответ)"),
        tools: [...col.toolsSet],
        ...(col.latestSteps ? { steps: col.latestSteps } : {}),
        ...(filePaths.length ? { filePaths } : {}),
        ...(artifacts.length ? { artifacts } : {}),
        timestamp: Date.now(),
      });
      s.updatedAt = Date.now();
      persist();
    }
    return { finalText, filePaths, artifacts };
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
          accumulatedText: "",
          toolsSet: new Set(),
          latestSteps: null,
          pendingQuestion: null,
          assets: { images: new Map(), artifacts: new Map() },
          finalizeTimer: null,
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
        const { finalText } = finalizeCollectorIntoSession(s, bg);
        onBackgroundEvent({
          owner: s.owner,
          sessionKey: s.key,
          kind: "final",
          runId: bg.runId,
          text: finalText,
          steps: bg.latestSteps,
          pendingQuestion: bg.pendingQuestion,
        });
        if (bg.pendingQuestion) {
          onBackgroundEvent({
            owner: s.owner,
            sessionKey: s.key,
            kind: "question",
            runId: bg.runId,
            question: bg.pendingQuestion,
          });
        }
        resetIdleTimer();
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

    let prompt = userMsg.text;
    if (attachments.length) {
      const refs = attachments.map((a) => `- ${a.name}: ${a.absPath}`).join("\n");
      prompt = prompt
        ? `${prompt}\n\n[Прикреплённые файлы в хранилище пользователя:\n${refs}]`
        : `Пользователь прикрепил файлы (ознакомься с ними и ответь):\n${refs}`;
    }

    let cwd = path.join(userBase, String(owner));
    if (workspace?.mode === "vm" && workspace.absPath && fs.existsSync(workspace.absPath)) {
      cwd = workspace.absPath;
    }
    try {
      fs.mkdirSync(cwd, { recursive: true, mode: 0o750 });
    } catch {}

    const activeEntry = { runId, acpSessionId: s.conversationId || "", aborted: false };
    running.set(s.key, activeEntry);

    (async () => {
      let acpSid = "";
      try {
        await ensureAcp();
        if (s.conversationId && loadedAcpSessions.has(s.conversationId)) {
          acpSid = s.conversationId;
        } else if (s.conversationId) {
          try {
            await rpcRequest("session/load", { sessionId: s.conversationId, cwd, mcpServers: [] }, 30_000);
            acpSid = s.conversationId;
            loadedAcpSessions.add(acpSid);
          } catch {
            // Session not resumable in this ACP instance — start a fresh ACP session
            const created = await rpcRequest("session/new", { cwd, mcpServers: [] }, 30_000);
            acpSid = created?.sessionId || "";
            if (acpSid) {
              s.conversationId = acpSid;
              loadedAcpSessions.add(acpSid);
              persist();
            }
          }
        } else {
          const created = await rpcRequest("session/new", { cwd, mcpServers: [] }, 30_000);
          acpSid = created?.sessionId || "";
          if (acpSid) {
            s.conversationId = acpSid;
            loadedAcpSessions.add(acpSid);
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
          await rpcRequest("session/set_model", { sessionId: acpSid, modelId: targetModelId }, 15_000).catch(() => {});
        }

        const collector = {
          runId,
          accumulatedText: "",
          toolsSet: new Set(),
          latestSteps: null,
          pendingQuestion: null,
          assets: { images: new Map(), artifacts: new Map() },
          onDelta,
          onSteps,
          onStatus,
        };
        ensurePersistentAcpListener(s, acpSid);
        activeTurns.set(acpSid, collector);

        await rpcRequest(
          "session/prompt",
          {
            sessionId: acpSid,
            prompt: [{ type: "text", text: prompt }],
          },
          10 * 60 * 1000
        );

        if (activeTurns.get(acpSid)?.runId === runId) activeTurns.delete(acpSid);
        if (running.get(s.key)?.runId === runId) running.delete(s.key);
        resetIdleTimer();

        if (activeEntry.aborted) {
          const { finalText } = finalizeCollectorIntoSession(s, collector, { aborted: true });
          onFinal({ runId, aborted: true, text: finalText, tools: [...collector.toolsSet], steps: collector.latestSteps });
          return;
        }

        const { finalText } = finalizeCollectorIntoSession(s, collector);
        onFinal({
          runId,
          text: finalText,
          tools: [...collector.toolsSet],
          steps: collector.latestSteps,
          pendingQuestion: collector.pendingQuestion,
        });
        if (collector.pendingQuestion) {
          onQuestion({ runId, question: collector.pendingQuestion });
        }
      } catch (err) {
        if (acpSid && activeTurns.get(acpSid)?.runId === runId) activeTurns.delete(acpSid);
        if (running.get(s.key)?.runId === runId) running.delete(s.key);
        if (activeEntry.aborted) return;
        const msg = err instanceof Error ? err.message : String(err);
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
    getHistory,
    formatSessionSummary,
    sendTurn,
    abortTurn,
    shutdown: shutdownAcp,
    hasActiveRun: (key) => running.has(String(key || "")),
  };
}
