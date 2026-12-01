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
const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|max)$/;
const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];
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

export function createAgyBackend({
  agyBin = DEFAULT_AGY_BIN,
  sessionsPath = null,
  userBase = DEFAULT_USER_BASE,
  spawnImpl = spawn,
  execFileImpl = execFileAsync,
} = {}) {
  /** @type {Map<string, object>} */
  const sessions = new Map();
  /** @type {Map<string, { child: any, runId: string, aborted: boolean }>} */
  const running = new Map();
  let modelsCache = { at: 0, models: [], authenticated: null };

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
      // Fall through to fallback model descriptors so UI still renders cleanly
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
        ...(files.length ? { files } : {}),
        timestamp: m.timestamp || 0,
      };
    });
  }

  function resolveCliModelArgs(modelId, thinkingLevel) {
    const raw = String(modelId || "agy/gemini-4-neon").replace(/^agy\//, "");
    const catalog = modelsCache.models.length ? modelsCache.models : FALLBACK_MODELS;
    const found = catalog.find((m) => m.id === `agy/${raw}` || m.id === modelId);
    const lvl = EFFORT_ORDER.includes(thinkingLevel) ? thinkingLevel : "high";
    if (found?.variants?.[lvl]) {
      return ["--model", found.variants[lvl]];
    }
    if (EFFORT_SUFFIX_RE.test(raw)) {
      return ["--model", raw];
    }
    return ["--model", raw, "--effort", lvl];
  }

  function abortTurn(sessionKey) {
    const active = running.get(String(sessionKey || ""));
    if (!active) return false;
    active.aborted = true;
    try {
      active.child.kill("SIGTERM");
      setTimeout(() => {
        try {
          active.child.kill("SIGKILL");
        } catch {}
      }, 2000).unref();
    } catch {}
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
    autoApprove = true,
    onDelta = () => {},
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

    const args = ["-p", prompt, "--output-format", "stream-json", ...resolveCliModelArgs(useModel, useEffort)];
    if (s.conversationId) {
      args.push("--conversation", s.conversationId);
    }
    if (autoApprove) {
      args.push("--dangerously-skip-permissions");
    }

    const child = spawnImpl(agyBin, args, {
      cwd,
      env: { ...process.env, NO_COLOR: "1" },
      stdio: ["ignore", "pipe", "pipe"],
    });

    const activeEntry = { child, runId, aborted: false };
    running.set(s.key, activeEntry);

    let buf = "";
    let stderrBuf = "";
    let accumulatedText = "";
    let resultText = "";
    const toolsSet = new Set();

    const handleLine = (line) => {
      const trimmed = line.trim();
      if (!trimmed || !trimmed.startsWith("{")) return;
      let ev;
      try {
        ev = JSON.parse(trimmed);
      } catch {
        return;
      }
      const cid =
        ev.conversation_id ||
        ev.step_update?.conversation_id ||
        ev.result?.conversation_id ||
        "";
      if (cid && cid !== s.conversationId) {
        s.conversationId = cid;
        persist();
      }
      if (ev.event === "step_update" && ev.step_update) {
        const su = ev.step_update;
        if (typeof su.text_delta === "string" && su.text_delta.length > 0) {
          accumulatedText += su.text_delta;
          onDelta({ runId, text: accumulatedText, tools: [...toolsSet] });
        }
        const stType = String(su.step_type || "");
        const toolName = su.tool_name || su.tool || (stType && stType !== "user_input" && stType !== "agent_response" && stType !== "thinking" && stType !== "thought" ? stType : "");
        if (toolName && !toolsSet.has(toolName)) {
          toolsSet.add(toolName);
          onDelta({ runId, text: accumulatedText, tools: [...toolsSet] });
        }
      } else if (ev.event === "result" && ev.result) {
        if (typeof ev.result.response === "string" && ev.result.response.trim()) {
          resultText = ev.result.response;
        }
      }
    };

    child.stdout?.on("data", (chunk) => {
      buf += chunk.toString("utf8");
      let nl;
      while ((nl = buf.indexOf("\n")) >= 0) {
        const line = buf.slice(0, nl);
        buf = buf.slice(nl + 1);
        handleLine(line);
      }
    });

    child.stderr?.on("data", (chunk) => {
      if (stderrBuf.length < 8192) {
        stderrBuf += chunk.toString("utf8");
      }
    });

    child.on("error", (err) => {
      if (running.get(s.key)?.runId === runId) running.delete(s.key);
      onError({ runId, error: `Ошибка запуска AGY: ${err.message}` });
    });

    child.on("close", (code) => {
      if (buf.trim()) handleLine(buf);
      const wasAborted = activeEntry.aborted;
      if (running.get(s.key)?.runId === runId) running.delete(s.key);

      if (wasAborted) {
        if (accumulatedText.trim()) {
          s.messages.push({
            id: "a_" + crypto.randomBytes(4).toString("hex"),
            role: "assistant",
            text: accumulatedText.trim() + "\n\n_(остановлено)_",
            tools: [...toolsSet],
            timestamp: Date.now(),
          });
          s.updatedAt = Date.now();
          persist();
        }
        onFinal({ runId, aborted: true, text: accumulatedText.trim(), tools: [...toolsSet] });
        return;
      }

      const finalText = (resultText || accumulatedText).trim();
      if (code !== 0 && !finalText) {
        const cleanErr = stderrBuf.trim();
        const isAuthErr = /auth|login|sign.?in|unauthenticated|credential/i.test(cleanErr);
        const msg = isAuthErr
          ? "AGY на сервере не авторизован — выполни разовый вход в SSH (`sudo -u nv1c56f5f39540 -H /home/nv1c56f5f39540/.local/bin/agy`)"
          : cleanErr
            ? `AGY завершился с ошибкой (${code}): ${cleanErr.slice(0, 300)}`
            : `AGY завершился с кодом ${code}`;
        onError({ runId, error: msg });
        return;
      }

      s.messages.push({
        id: "a_" + crypto.randomBytes(4).toString("hex"),
        role: "assistant",
        text: finalText || "(пустой ответ)",
        tools: [...toolsSet],
        timestamp: Date.now(),
      });
      s.updatedAt = Date.now();
      persist();
      onFinal({ runId, text: finalText, tools: [...toolsSet] });
    });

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
    hasActiveRun: (key) => running.has(String(key || "")),
  };
}
