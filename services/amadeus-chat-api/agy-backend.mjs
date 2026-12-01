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

function normalizeSteps(raw) {
  if (!Array.isArray(raw)) return [];
  return raw
    .filter((s) => s && typeof s.title === "string" && s.title.trim())
    .map((s) => ({
      title: s.title.trim(),
      status: ["pending", "in_progress", "done", "skipped", "failed"].includes(s.status) ? s.status : "pending",
    }));
}

export function createAgyBackend({
  agyBin = DEFAULT_AGY_BIN,
  sessionsPath = null,
  userBase = DEFAULT_USER_BASE,
  spawnImpl = spawn,
  execFileImpl = execFileAsync,
} = {}) {
  /** @type {Map<string, object>} */
  const sessions = new Map();
  /** @type {Map<string, { runId: string, acpSessionId: string, aborted: boolean }>} */
  const running = new Map();
  let modelsCache = { at: 0, models: [], authenticated: null };

  // Persistent lazy-started ACP JSON-RPC child process (auto-shuts down after 20m idle)
  let acp = null;
  let acpInitPromise = null;
  let acpIdleTimer = null;
  let nextRpcId = 1;
  /** @type {Map<number, { resolve: Function, reject: Function }>} */
  const rpcPending = new Map();
  /** @type {Map<string, Function>} acpSessionId -> onSessionUpdate(update) */
  const acpSessionListeners = new Map();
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

  function resetIdleTimer() {
    clearTimeout(acpIdleTimer);
    if (!acp) return;
    acpIdleTimer = setTimeout(() => {
      if (running.size === 0 && acp) {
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

  function formatSessionSummary(s, stateStore = null) {
    const meta = stateStore?.getSession(s.key) || null;
    const modelObj = (modelsCache.models.length ? modelsCache.models : FALLBACK_MODELS).find(
      (m) => m.id === (meta?.model || s.model)
    );
    const activityTs = Number(s.updatedAt || s.createdAt || 0);
    const lastReadAt = Number(meta?.lastReadAt || s.lastReadAt || 0);
    const hasActiveRun = running.has(s.key);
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
      model: meta?.model || s.model || "agy/gemini-4-neon",
      thinkingLevel: meta?.thinkingLevel || s.thinkingLevel || "high",
      thinkingOptions: modelObj?.thinkingOptions || ["low", "medium", "high", "xhigh"],
      forkedFrom: null,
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
      if (s.owner === ownerStr) {
        out.push(formatSessionSummary(s, stateStore));
      }
    }
    return out;
  }

  function createSession(owner, { title = "", model = "", thinkingLevel = "high", workspace = null } = {}) {
    const ownerStr = String(owner);
    if (!isValidOwner(ownerStr)) throw new Error("Invalid owner");
    const slug = "agy-" + crypto.randomBytes(4).toString("hex");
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
      workspace: workspace || { mode: "none" },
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
    if (typeof patch.lastReadAt === "number") s.lastReadAt = patch.lastReadAt;
    s.updatedAt = Date.now();
    persist();
    return s;
  }

  function deleteSession(key) {
    abortTurn(key);
    const s = sessions.get(String(key || ""));
    if (s?.conversationId) loadedAcpSessions.delete(s.conversationId);
    const existed = sessions.delete(String(key || ""));
    if (existed) persist();
    return existed;
  }

  function getHistory(key, { resolveFile = null } = {}) {
    const s = sessions.get(String(key || ""));
    if (!s) return [];
    return (s.messages || []).map((m) => {
      let files = [];
      if (Array.isArray(m.filePaths) && typeof resolveFile === "function") {
        for (const fp of m.filePaths) {
          const f = resolveFile(fp.absPath, { filename: fp.name, mime: fp.mime });
          if (f) files.push(f);
        }
      }
      return {
        role: m.role,
        text: m.text || "",
        entryId: m.id || null,
        tools: Array.isArray(m.tools) ? m.tools : [],
        ...(Array.isArray(m.steps) && m.steps.length ? { steps: m.steps } : {}),
        ...(files.length ? { files } : {}),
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
    const active = running.get(String(sessionKey || ""));
    if (!active) return false;
    active.aborted = true;
    if (active.acpSessionId && acp && !acp.killed) {
      try {
        rpcSend({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: active.acpSessionId } });
      } catch {}
    }
    return true;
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

        // Set selected model/effort variant cleanly
        const targetModelId = resolveAcpModelId(useModel, useEffort);
        if (targetModelId) {
          await rpcRequest("session/set_model", { sessionId: acpSid, modelId: targetModelId }, 15_000).catch(() => {});
        }

        let accumulatedText = "";
        const toolsSet = new Set();
        let latestSteps = null;
        let pendingQuestion = null;

        acpSessionListeners.set(acpSid, (upd) => {
          const kind = upd?.sessionUpdate;
          if (kind === "agent_message_chunk" && upd.content?.type === "text" && typeof upd.content.text === "string") {
            accumulatedText += upd.content.text;
            onDelta({ runId, text: accumulatedText, tools: [...toolsSet], steps: latestSteps });
            return;
          }
          if (kind === "tool_call" || kind === "tool_call_update") {
            const name = String(upd.name || "").trim();
            const args = upd.args || upd.rawInput || {};
            if (name === "ask_question") {
              const qs = normalizeQuestions(args.questions);
              if (qs.length && upd.status !== "completed") {
                pendingQuestion = {
                  id: String(upd.toolCallId || "q_" + crypto.randomBytes(4).toString("hex")),
                  sessionKey: s.key,
                  questions: qs,
                };
              }
              return;
            }
            if (name === "update_steps") {
              const st = normalizeSteps(args.steps);
              if (st.length) {
                latestSteps = st;
                s.steps = st;
                persist();
                onSteps({ runId, steps: st });
              }
              return;
            }
            if (name && !IGNORED_TOOL_NAMES.has(name) && !toolsSet.has(name)) {
              toolsSet.add(name);
              onDelta({ runId, text: accumulatedText, tools: [...toolsSet], steps: latestSteps });
            }
          }
        });

        await rpcRequest(
          "session/prompt",
          {
            sessionId: acpSid,
            prompt: [{ type: "text", text: prompt }],
          },
          10 * 60 * 1000
        );

        acpSessionListeners.delete(acpSid);
        if (running.get(s.key)?.runId === runId) running.delete(s.key);
        resetIdleTimer();

        const finalText = accumulatedText.trim();
        if (activeEntry.aborted) {
          if (finalText) {
            s.messages.push({
              id: "a_" + crypto.randomBytes(4).toString("hex"),
              role: "assistant",
              text: finalText + "\n\n_(остановлено)_",
              tools: [...toolsSet],
              ...(latestSteps ? { steps: latestSteps } : {}),
              timestamp: Date.now(),
            });
            s.updatedAt = Date.now();
            persist();
          }
          onFinal({ runId, aborted: true, text: finalText, tools: [...toolsSet], steps: latestSteps });
          return;
        }

        if (pendingQuestion) {
          s.pendingQuestion = pendingQuestion;
        }
        s.messages.push({
          id: "a_" + crypto.randomBytes(4).toString("hex"),
          role: "assistant",
          text: finalText || (pendingQuestion ? "Агент задал вопрос — выбери вариант ответа." : "(пустой ответ)"),
          tools: [...toolsSet],
          ...(latestSteps ? { steps: latestSteps } : {}),
          timestamp: Date.now(),
        });
        s.updatedAt = Date.now();
        persist();

        onFinal({
          runId,
          text: finalText,
          tools: [...toolsSet],
          steps: latestSteps,
          pendingQuestion,
        });
        if (pendingQuestion) {
          onQuestion({ runId, question: pendingQuestion });
        }
      } catch (err) {
        if (acpSid) acpSessionListeners.delete(acpSid);
        if (running.get(s.key)?.runId === runId) running.delete(s.key);
        const msg = err instanceof Error ? err.message : String(err);
        onError({ runId, error: msg });
      }
    })();

    return { ok: true, runId, status: "accepted" };
  }

  return {
    isInstalled,
    listModels,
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
