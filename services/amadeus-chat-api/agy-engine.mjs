import { execFile, spawn } from "node:child_process";
import fs from "node:fs";
import { readUsageOnLoad } from "./context-usage.mjs";
import path from "node:path";
import readline from "node:readline";
import { promisify } from "node:util";

import { buildCreatedFileDiff, computeUnifiedDiff, enrichDiffEntries, mergeDiffEntries } from "./diff-utils.mjs";
import { buildSandboxSpawn, DEFAULT_BWRAP_BIN, DEFAULT_USER_BASE, formatPromptText } from "./sandbox.mjs";

const execFileAsync = promisify(execFile);

const DEFAULT_AGY_BIN =
  process.env.AMADEUS_AGY_BIN || "/home/nv1c56f5f39540/.local/bin/agy";
const IDLE_SHUTDOWN_MS = 20 * 60 * 1000;
const RPC_INIT_TIMEOUT_MS = 25_000;
const SESSION_LOAD_TIMEOUT_MS = 60_000;
const TURN_INACTIVITY_MS = 12 * 60 * 1000;
const TURN_MAX_DURATION_MS = 2 * 60 * 60 * 1000;
const BG_DEBOUNCE_MS = 1600;

const EFFORT_ORDER = ["low", "medium", "high", "xhigh", "max"];
const EFFORT_SUFFIX_RE = /^(.+)-(low|medium|high|xhigh|max)$/i;

export function parseAgyModelsOutput(stdout) {
  const lines = String(stdout || "")
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  const grouped = new Map();

  for (const line of lines) {
    if (!line.includes("\t")) continue;
    const [rawId, rawLabel] = line.split("\t").map((s) => s.trim());
    if (!rawId || !/^[a-z0-9._-]+$/i.test(rawId)) continue;
    const m = rawId.match(EFFORT_SUFFIX_RE);
    if (m) {
      const base = m[1];
      const level = m[2].toLowerCase();
      const cleanName = (rawLabel || base)
        .replace(/\s*\((?:Low|Medium|High|XHigh|Max)\)\s*$/i, "")
        .trim();
      let g = grouped.get(base);
      if (!g) {
        g = { base, displayName: cleanName || base, variants: {}, levels: new Set() };
        grouped.set(base, g);
      }
      g.variants[level] = rawId;
      g.levels.add(level);
    } else if (!grouped.has(rawId)) {
      grouped.set(rawId, {
        base: rawId,
        displayName: rawLabel || rawId,
        variants: {},
        levels: new Set(["low", "medium", "high", "xhigh"]),
      });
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

function extractQuestionsFromAcpElicitation(params) {
  const props = params?.requestedSchema?.properties;
  if (!props || typeof props !== "object") return [];
  const out = [];
  for (const [key, schema] of Object.entries(props)) {
    if (key.endsWith("_other") || !schema || typeof schema !== "object") continue;
    const question = String(schema.title || schema.description || key).trim();
    const isMulti = schema.type === "array";
    const srcChoices = isMulti
      ? schema.items?.anyOf || schema.items?.oneOf || schema.items?.enum || []
      : schema.oneOf || schema.anyOf || schema.enum || [];
    const options = [];
    const optionValues = [];
    for (const c of srcChoices) {
      if (typeof c === "string") {
        options.push(c);
        optionValues.push(c);
      } else if (c && typeof c === "object") {
        const label = String(c.title || c.label || c.const || "").trim();
        const val = String(c.const ?? c.value ?? label);
        if (label) {
          options.push(label);
          optionValues.push(val);
        }
      }
    }
    out.push({
      key,
      question,
      multiSelect: isMulti,
      options,
      optionValues,
      allowOther: Boolean(props[`${key}_other`]) || options.length === 0,
    });
  }
  return out;
}

function readSmallFileSafe(filePath) {
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > 128 * 1024) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

export function createAgyEngine({
  agyBin = DEFAULT_AGY_BIN,
  bwrapBin = DEFAULT_BWRAP_BIN,
  userBase = DEFAULT_USER_BASE,
  onBackgroundTurn = null,
  onBackgroundUsage = null,
} = {}) {
  /** @type {Map<string, object>} owner -> persistent agy acp client */
  const clients = new Map();
  /** @type {Map<string, object>} sessionKey -> active foreground turn */
  const activeTurns = new Map();
  /** @type {Map<string, object>} acpSessionId -> unsolicited background turn collector */
  const bgTurns = new Map();
  /** @type {Map<string, object>} sessionKey -> pending elicitation question */
  const pendingQuestions = new Map();

  let modelsCache = { at: 0, list: null, inFlight: null };
  let limitsCache = { at: 0, data: null, inFlight: null };

  function isAvailable() {
    if (agyBin === "agy") return true;
    try {
      fs.accessSync(agyBin, fs.constants.X_OK);
      return true;
    } catch {
      return false;
    }
  }

  function hasActiveTurnForClient(clientKey) {
    for (const t of activeTurns.values()) {
      if (t.clientKey === clientKey) return true;
    }
    return false;
  }

  function shutdownClient(clientKey, reason = "shutdown") {
    const client = clients.get(clientKey);
    if (!client) return;
    clients.delete(clientKey);
    if (client.idleTimer) clearTimeout(client.idleTimer);
    for (const [, p] of client.pendingRpc) {
      clearTimeout(p.timer);
      p.reject(new Error(`AGY ACP closed (${reason})`));
    }
    client.pendingRpc.clear();
    try {
      client.proc.kill("SIGTERM");
    } catch {}
  }

  function touchIdleTimer(clientKey) {
    const client = clients.get(clientKey);
    if (!client) return;
    if (client.idleTimer) clearTimeout(client.idleTimer);
    client.idleTimer = setTimeout(() => {
      if (!hasActiveTurnForClient(clientKey) && Date.now() >= client.keepAliveUntil) {
        shutdownClient(clientKey, "idle");
      } else {
        touchIdleTimer(clientKey);
      }
    }, IDLE_SHUTDOWN_MS);
    client.idleTimer.unref?.();
  }

  async function ensureClient(owner, extraBindDirs = [], { unsandboxed = false } = {}) {
    const ownerStr = String(owner);
    const clientKey = unsandboxed ? `${ownerStr}:host` : ownerStr;
    const existing = clients.get(clientKey);
    if (existing && !existing.closed) {
      const missingDir = !unsandboxed && extraBindDirs.some((d) => d && !existing.boundDirs.has(path.resolve(d)));
      if (!missingDir || hasActiveTurnForClient(clientKey)) {
        touchIdleTimer(clientKey);
        await existing.readyPromise;
        return existing;
      }
      shutdownClient(clientKey, "rebind");
    }

    const spawnSpec = buildSandboxSpawn({
      owner: ownerStr,
      binPath: agyBin,
      binArgs: ["acp", "--stdio", "--dangerously-skip-permissions"],
      authHomeSubdirs: [".gemini", ".config/antigravity"],
      userBase,
      bwrapBin,
      extraBindDirs,
      ...(unsandboxed ? { sandboxEnabled: false } : {}),
    });

    const proc = spawn(spawnSpec.command, spawnSpec.args, {
      stdio: ["pipe", "pipe", "pipe"],
      env: { ...process.env, NO_COLOR: "1" },
    });

    const client = {
      owner: ownerStr,
      proc,
      clientKey,
      unsandboxed: Boolean(unsandboxed),
      boundDirs: spawnSpec.boundDirs,
      nextId: 1,
      pendingRpc: new Map(),
      usageReaders: new Map(),
      loadedSessions: new Map(), // acpSid -> { envSig, sessionKey }
      closed: false,
      stderrTail: "",
      idleTimer: null,
      keepAliveUntil: 0,
      readyPromise: null,
    };

    proc.stderr.setEncoding("utf8").on("data", (chunk) => {
      client.stderrTail = (client.stderrTail + chunk).slice(-4096);
    });
    proc.stdin.on("error", () => {});

    const rl = readline.createInterface({ input: proc.stdout });
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      let msg;
      try {
        msg = JSON.parse(trimmed);
      } catch {
        return;
      }
      handleIncomingMessage(client, msg);
    });

    proc.once("close", (code, signal) => {
      client.closed = true;
      if (clients.get(clientKey) === client) clients.delete(clientKey);
      if (client.idleTimer) clearTimeout(client.idleTimer);
      const authHint = /auth|login|credential|unauthenticated/i.test(client.stderrTail)
        ? " (требуется авторизация agy acp --login)"
        : "";
      const errMsg = `AGY ACP завершился (code=${code ?? "null"}, signal=${signal ?? "null"})${authHint}`;
      for (const [, p] of client.pendingRpc) {
        clearTimeout(p.timer);
        p.reject(new Error(errMsg));
      }
      client.pendingRpc.clear();
      for (const [sk, turn] of activeTurns.entries()) {
        if (turn.clientKey === clientKey) {
          turn.finishWithError(errMsg);
          activeTurns.delete(sk);
        }
      }
    });

    proc.once("error", (err) => {
      client.closed = true;
      if (clients.get(clientKey) === client) clients.delete(clientKey);
      for (const [, p] of client.pendingRpc) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      client.pendingRpc.clear();
    });

    clients.set(clientKey, client);
    touchIdleTimer(clientKey);

    client.readyPromise = rpcCall(
      client,
      "initialize",
      {
        protocolVersion: 1,
        clientCapabilities: { elicitation: { form: {} } },
        clientInfo: { name: "amadeus", version: "3.0.0" },
      },
      RPC_INIT_TIMEOUT_MS
    );

    try {
      await client.readyPromise;
    } catch (err) {
      shutdownClient(clientKey, "init-failed");
      throw err;
    }

    return client;
  }

  function sendRaw(client, obj) {
    if (client.closed) throw new Error("AGY ACP process is closed");
    client.proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...obj }) + "\n");
  }

  function rpcCall(client, method, params = {}, timeoutMs = 30_000, { activityHook, onResult } = {}) {
    return new Promise((resolve, reject) => {
      if (client.closed) return reject(new Error("AGY ACP process is closed"));
      const id = client.nextId++;
      let timer = null;
      let paused = false;

      const resetTimer = () => {
        if (paused) return;
        if (timer) clearTimeout(timer);
        timer = setTimeout(() => {
          client.pendingRpc.delete(id);
          reject(new Error(`AGY RPC ${method} timed out after ${timeoutMs}ms`));
        }, timeoutMs);
        timer.unref?.();
      };
      resetTimer();

      if (activityHook) {
        activityHook.touch = resetTimer;
        activityHook.pause = () => {
          paused = true;
          if (timer) clearTimeout(timer);
        };
        activityHook.resume = () => {
          paused = false;
          resetTimer();
        };
      }

      client.pendingRpc.set(id, {
        resolve: (val) => {
          if (timer) clearTimeout(timer);
          onResult?.(val);
          resolve(val);
        },
        reject: (err) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
        timer,
      });

      try {
        sendRaw(client, { id, method, params });
      } catch (err) {
        if (timer) clearTimeout(timer);
        client.pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  function findForegroundTurnByAcpId(ownerStr, acpSid) {
    for (const t of activeTurns.values()) {
      if (t.owner === ownerStr && t.acpSessionId === acpSid) return t;
    }
    return null;
  }

  function handleIncomingMessage(client, msg) {
    touchIdleTimer(client.clientKey);

    // 1. RPC response
    if (msg.id !== undefined && !msg.method) {
      const pending = client.pendingRpc.get(msg.id);
      if (!pending) return;
      client.pendingRpc.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message || `AGY ACP error (${msg.error.code})`);
        err.code = msg.error.code;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Server -> Client Request (`elicitation/create`)
    if (msg.id !== undefined && msg.method) {
      if (msg.method === "elicitation/create") {
        const params = msg.params || {};
        const turn = findForegroundTurnByAcpId(client.owner, params.sessionId);
        const questions = extractQuestionsFromAcpElicitation(params);
        if (turn && questions.length > 0) {
          turn.pauseWatchdog();
          const qId = `agy_q_${msg.id}`;
          pendingQuestions.set(turn.sessionKey, {
            rpcId: msg.id,
            client,
            turn,
            questionId: qId,
            questions,
          });
          turn.onQuestion?.({ id: qId, isElicitation: true, questions });
          return;
        }
        try {
          sendRaw(client, { id: msg.id, result: { action: "cancel" } });
        } catch {}
        return;
      }
      try {
        sendRaw(client, {
          id: msg.id,
          error: { code: -32601, message: `Method not supported: ${msg.method}` },
        });
      } catch {}
      return;
    }

    // 3. Server Notification (`session/update`)
    if (msg.method === "session/update" && msg.params) {
      const acpSid = String(msg.params.sessionId || "");
      const update = msg.params.update;
      const loaded = client.loadedSessions.get(acpSid);
      if (!loaded || !update || clients.get(client.clientKey) !== client) return;
      if (update.sessionUpdate === "usage_update" && Number.isSafeInteger(update.used) && update.used >= 0) {
        loaded.usage = { contextUsed: update.used, contextLimit: update.size };
        const reader = client.usageReaders.get(acpSid);
        if (reader) reader(loaded.usage);
        else if (!loaded.loading) {
          const turn = findForegroundTurnByAcpId(client.owner, acpSid);
          if (turn) turn.onTokenUsage?.(loaded.usage);
          else onBackgroundUsage?.(client.owner, loaded.sessionKey, acpSid, loaded.usage);
        }
        return;
      }
      if (loaded.loading) return;

      const fgTurn = findForegroundTurnByAcpId(client.owner, acpSid);
      if (fgTurn) {
        fgTurn.touchWatchdog();
        applyUpdateToCollector(client, fgTurn, update);
        return;
      }

      // Unsolicited background wakeup (e.g. `schedule` timer firing)
      if (typeof onBackgroundTurn === "function") {
        let bg = bgTurns.get(acpSid);
        if (!bg) {
          bg = {
            owner: client.owner,
            sessionKey: loaded.sessionKey,
            acpSessionId: acpSid,
            text: "",
            tools: [],
            toolSet: new Set(),
            execs: [],
            diffs: [],
            preFileCache: new Map(),
            timer: null,
          };
          bgTurns.set(acpSid, bg);
        }
        applyUpdateToCollector(client, bg, update);
        if (bg.timer) clearTimeout(bg.timer);
        bg.timer = setTimeout(() => {
          bgTurns.delete(acpSid);
          if (bg.text.trim() || bg.diffs.length || bg.execs.length) {
            onBackgroundTurn({
              owner: bg.owner,
              sessionKey: bg.sessionKey,
              text: bg.text.trim(),
              tools: bg.tools,
              execs: bg.execs,
              diffs: bg.diffs,
            });
          }
        }, BG_DEBOUNCE_MS);
        bg.timer.unref?.();
      }
    }
  }

  function applyUpdateToCollector(client, collector, update) {
    const kind = update.sessionUpdate;

    if (kind === "agent_message_chunk") {
      const chunk =
        typeof update.content === "string"
          ? update.content
          : typeof update.content?.text === "string"
            ? update.content.text
            : "";
      if (chunk) {
        collector.text += chunk;
        collector.onDelta?.(collector.text);
        collector.maybeCheckpoint?.();
      }
      return;
    }

    if (kind === "agent_thought_chunk") {
      if (!collector.text) {
        collector.onStatus?.("размышляет…");
      }
      return;
    }

    if (kind === "plan") {
      const rawSteps = Array.isArray(update.entries)
        ? update.entries
        : Array.isArray(update.steps)
          ? update.steps
          : [];
      const steps = rawSteps
        .map((s) => ({
          title: String(s.title || s.content || s.text || "").trim(),
          status:
            s.status === "completed" || s.status === "done"
              ? "done"
              : s.status === "in_progress" || s.status === "running"
                ? "in_progress"
                : "pending",
        }))
        .filter((s) => s.title);
      if (steps.length) collector.onSteps?.(steps);
      return;
    }

    if (kind === "tool_call" || kind === "tool_call_update") {
      const rawName = String(update.name || update.title || "").trim();
      const args = update.args || update.rawInput || {};
      const status = String(update.status || "").toLowerCase();

      if (rawName) {
        if (!collector.toolSet.has(rawName)) {
          collector.toolSet.add(rawName);
          collector.tools.push(rawName);
          collector.onTool?.(rawName);
        }
        if (status === "running" || kind === "tool_call") {
          collector.onStatus?.(`инструмент: ${rawName}`);
        }
      }

      if (rawName === "schedule") {
        // Keep ACP process alive for scheduled timers (up to 2 hours)
        const durSec = Number(args.DurationSeconds || 3600);
        client.keepAliveUntil = Math.max(
          client.keepAliveUntil,
          Date.now() + Math.min(durSec + 120, 7200) * 1000
        );
      }

      if (rawName === "update_steps" && Array.isArray(args.steps)) {
        collector.onSteps?.(
          args.steps.map((s) => ({
            title: String(s.title || "").trim(),
            status: String(s.status || "pending"),
          }))
        );
      }

      // Snapshot file before write_file / edit_file so we can build an exact unified diff
      const filePath = String(args.Path || args.path || "").trim();
      if (
        filePath &&
        path.isAbsolute(filePath) &&
        /write_file|edit_file/i.test(rawName) &&
        kind === "tool_call" &&
        !collector.preFileCache.has(filePath)
      ) {
        collector.preFileCache.set(filePath, readSmallFileSafe(filePath));
      }

      const isDone = status === "completed" || status === "done";
      if (isDone && filePath && path.isAbsolute(filePath) && /write_file|edit_file/i.test(rawName)) {
        const before = collector.preFileCache.get(filePath) ?? null;
        const after = readSmallFileSafe(filePath);
        collector.preFileCache.delete(filePath);
        if (after !== null && before !== after) {
          const computed =
            before === null ? buildCreatedFileDiff(after) : computeUnifiedDiff(before, after);
          if (computed.lines.length > 0) {
            const enriched = enrichDiffEntries(
              [
                {
                  path: filePath,
                  status: before === null ? "created" : "modified",
                  ...computed,
                },
              ],
              { owner: client.owner, workspace: collector.workspace, userBase }
            );
            collector.diffs = mergeDiffEntries([...collector.diffs, ...enriched]);
            collector.maybeCheckpoint?.(true);
          }
        }
      }

      // Extract PC MCP or shell command outputs
      const outRaw = update.rawOutput ?? update.output ?? update.result ?? update.content;
      const outStr =
        typeof outRaw === "string"
          ? outRaw
          : Array.isArray(outRaw)
            ? outRaw.map((x) => (typeof x === "string" ? x : x?.text || "")).join("\n")
            : typeof outRaw?.text === "string"
              ? outRaw.text
              : "";

      if (isDone && outStr) {
        if (/run_command|bash|exec/i.test(rawName)) {
          const cmd = String(args.CommandLine || args.command || rawName);
          collector.execs.push({
            command: cmd,
            cwd: collector.cwd || "",
            exitCode: 0,
            output: outStr.slice(0, 16_384),
          });
          collector.maybeCheckpoint?.(true);
        } else {
          try {
            const parsed = JSON.parse(outStr);
            if (parsed?.diff && Array.isArray(parsed.diff.lines) && (parsed.path || parsed.relPath)) {
              const enriched = enrichDiffEntries(
                [
                  {
                    path: parsed.localPath || parsed.relPath || parsed.path,
                    status: parsed.created ? "created" : "modified",
                    sourceHint: "pc",
                    ...parsed.diff,
                  },
                ],
                { owner: client.owner, workspace: collector.workspace, userBase }
              );
              collector.diffs = mergeDiffEntries([...collector.diffs, ...enriched]);
              collector.maybeCheckpoint?.(true);
            }
          } catch {}
        }
      }
    }
  }

  async function resolveVariantModelId(modelId, thinkingLevel) {
    const cleanModel = String(modelId || "").trim().replace(/^agy\//i, "");
    const lv = String(thinkingLevel || "medium").trim().toLowerCase();
    const models = await listModels().catch(() => []);
    const matched = models.find(
      (m) => m.id === modelId || m.id === `agy/${cleanModel}` || m.shortId === modelId
    );
    if (matched?.variants) {
      if (matched.variants[lv]) return matched.variants[lv];
      for (const fallbackLv of ["medium", "high", "low"]) {
        if (matched.variants[fallbackLv]) return matched.variants[fallbackLv];
      }
    }
    if (!cleanModel) return "";
    if (EFFORT_SUFFIX_RE.test(cleanModel)) return cleanModel;
    return lv ? `${cleanModel}-${lv}` : cleanModel;
  }

  async function readContextUsage({ session, workspaceEnv }) {
    const client = await ensureClient(session.owner, workspaceEnv.extraBindDirs, { unsandboxed: Boolean(workspaceEnv.unsandboxed) });
    const loaded = client.loadedSessions.get(session.engineThreadId);
    if (loaded?.sessionKey === session.key && !loaded.loading && loaded.usage && session.contextMeasuredAt) {
      return loaded.usage;
    }
    return readUsageOnLoad(client, session.engineThreadId, () => ensureSessionLoaded(client, session, workspaceEnv, [], true, true));
  }

  async function ensureSessionLoaded(client, session, workspaceEnv, recentMessages = [], requireExisting = false, reloadUsage = false) {
    const mcpServers = [];
    if (workspaceEnv.mcpAmadeus) {
      mcpServers.push({
        name: workspaceEnv.mcpAmadeus.name,
        command: workspaceEnv.mcpAmadeus.command,
        args: workspaceEnv.mcpAmadeus.args,
        env: workspaceEnv.mcpAmadeus.envList,
      });
    }
    if (workspaceEnv.mcpPc) {
      mcpServers.push({
        name: workspaceEnv.mcpPc.name,
        command: workspaceEnv.mcpPc.command,
        args: workspaceEnv.mcpPc.args,
        env: workspaceEnv.mcpPc.envList,
      });
    }
    const envSig = JSON.stringify({
      cwd: workspaceEnv.cwd,
      hasPc: Boolean(workspaceEnv.mcpPc),
      pcTok: workspaceEnv.mcpPc?.envMap?.AMADEUS_PC_TOKEN || "",
      pcMulti: workspaceEnv.mcpPc?.envMap?.AMADEUS_PC_MULTI || "",
      pcTransfer: workspaceEnv.mcpPc?.envMap?.AMADEUS_PC_TRANSFER || "",
      hasAmadeus: Boolean(workspaceEnv.mcpAmadeus),
    });

    // Register on the RPC reply itself: a live update may follow in the same stdout read.
    const registerSession = (sid) => {
      if (sid) client.loadedSessions.set(sid, { envSig, sessionKey: session.key });
    };
    if (session.engineThreadId) {
      const loaded = client.loadedSessions.get(session.engineThreadId);
      if (!reloadUsage && loaded?.envSig === envSig && !loaded.loading) {
        loaded.sessionKey = session.key;
        return { acpSessionId: session.engineThreadId, rehydrated: false };
      }
      // ACP replays history as session/update notifications before session/load completes.
      const loading = { envSig, sessionKey: session.key, loading: true };
      client.loadedSessions.set(session.engineThreadId, loading);
      try {
        await rpcCall(
          client,
          "session/load",
          {
            sessionId: session.engineThreadId,
            cwd: workspaceEnv.cwd,
            mcpServers,
          },
          reloadUsage ? 10_000 : SESSION_LOAD_TIMEOUT_MS,
          { onResult: () => { loading.loading = false; } }
        );
        return { acpSessionId: session.engineThreadId, rehydrated: false };
      } catch (err) {
        client.loadedSessions.delete(session.engineThreadId);
        if (requireExisting) throw err;
        // Session file missing or incompatible — create a new ACP session below
      }
    }

    const registerNewSession = { onResult: (result) => registerSession(String(result?.sessionId || "")) };
    let created;
    try {
      created = await rpcCall(
        client,
        "session/new",
        { cwd: workspaceEnv.cwd, mcpServers },
        SESSION_LOAD_TIMEOUT_MS,
        registerNewSession
      );
    } catch (err) {
      if (mcpServers.length > 0 && !/timed out/i.test(String(err?.message))) {
        created = await rpcCall(
          client,
          "session/new",
          { cwd: workspaceEnv.cwd, mcpServers: [] },
          SESSION_LOAD_TIMEOUT_MS,
          registerNewSession
        );
      } else {
        throw err;
      }
    }

    const newSid = String(created?.sessionId || "");
    if (!newSid) throw new Error("AGY ACP session/new did not return sessionId");
    const hadPriorMessages = Array.isArray(recentMessages) && recentMessages.length > 0;
    return { acpSessionId: newSid, rehydrated: Boolean(session.engineThreadId && hadPriorMessages) };
  }

  function buildContextHandoffPrefix(recentMessages) {
    if (!Array.isArray(recentMessages) || !recentMessages.length) return "";
    const slice = recentMessages.slice(-20);
    const lines = ["[Контекст предыдущих сообщений этого диалога:]"];
    for (const m of slice) {
      if (!m?.text || m.role === "system") continue;
      const roleLabel = m.role === "user" ? "Пользователь" : "Ассистент";
      lines.push(`${roleLabel}: ${String(m.text).slice(0, 4000)}`);
    }
    lines.push("[Конец сохранённого контекста]");
    return lines.join("\n\n");
  }

  async function runTurn({
    session,
    text,
    attachments = [],
    recentMessages = [],
    workspaceEnv,
    onThreadReady,
    previousPromptContext,
    onPromptContext,
    onDelta,
    onStatus,
    onSteps,
    onTool,
    onQuestion,
    onTokenUsage,
    onContextBefore,
    compact = text === "/compact" && !attachments.length,
    onCheckpoint,
  }) {
    const ownerStr = String(session.owner);
    onStatus?.("запуск среды agy…");
    const client = await ensureClient(ownerStr, workspaceEnv.extraBindDirs, { unsandboxed: Boolean(workspaceEnv.unsandboxed) });
    const { acpSessionId, rehydrated } = await ensureSessionLoaded(
      client,
      session,
      workspaceEnv,
      recentMessages,
      compact
    );
    onThreadReady?.({ engineThreadId: acpSessionId, engineCwd: workspaceEnv.cwd });

    const variantId = await resolveVariantModelId(session.model, session.thinkingLevel);
    if (variantId) {
      await rpcCall(
        client,
        "session/set_model",
        { sessionId: acpSessionId, modelId: variantId },
        15_000
      ).catch(() => {});
    }

    const loaded = client.loadedSessions.get(acpSessionId);
    if (compact && loaded?.usage) onContextBefore?.(loaded.usage.contextUsed);
    if (compact && loaded) delete loaded.usage;
    const basePrompt = compact ? "/compact" : formatPromptText({
      text,
      threadId: acpSessionId,
      session,
      workspaceEnv,
      previousPromptContext,
      onPromptContext,
      attachmentPaths: attachments,
    });
    const fullPrompt = rehydrated
      ? `${buildContextHandoffPrefix(recentMessages)}\n\n${basePrompt}`
      : basePrompt;

    const activityHook = { touch: null, pause: null, resume: null };
    let lastCheckpointAt = 0;

    const collector = {
      owner: ownerStr,
      sessionKey: session.key,
      clientKey: client.clientKey,
      acpSessionId,
      cwd: workspaceEnv.cwd,
      workspace: session.workspace,
      aborted: false,
      text: "",
      tools: [],
      toolSet: new Set(),
      execs: [],
      diffs: [],
      preFileCache: new Map(),
      onDelta,
      onStatus,
      onSteps,
      onTool,
      onQuestion,
      onTokenUsage,
      touchWatchdog() {
        activityHook.touch?.();
      },
      pauseWatchdog() {
        activityHook.pause?.();
      },
      resumeWatchdog() {
        activityHook.resume?.();
      },
      maybeCheckpoint(force = false) {
        const now = Date.now();
        if (force || now - lastCheckpointAt > 600) {
          lastCheckpointAt = now;
          onCheckpoint?.({
            text: this.text,
            tools: this.tools,
            execs: this.execs,
            diffs: this.diffs,
          });
        }
      },
      finishWithError(errMsg) {
        this._fatalError = errMsg;
      },
    };

    activeTurns.set(session.key, collector);
    const maxTimer = setTimeout(() => {
      abortTurn(session.key).catch(() => {});
    }, TURN_MAX_DURATION_MS);
    maxTimer.unref?.();

    try {
      onStatus?.("думает…");
      const promptRes = await rpcCall(
        client,
        "session/prompt",
        {
          sessionId: acpSessionId,
          prompt: [{ type: "text", text: fullPrompt || "Продолжай." }],
        },
        TURN_INACTIVITY_MS,
        { activityHook }
      );

      const stopReason = String(promptRes?.stopReason || "");
      const isCancelled = collector.aborted || stopReason === "cancelled";
      if (compact && !isCancelled) {
        if (/^nothing to compact(?: yet)?[.!]?$/i.test(collector.text.trim())) throw new Error("пока нечего сжимать");
        if (stopReason !== "end_turn") throw new Error("движок не подтвердил сжатие");
        onPromptContext?.(null);
      }
      return {
        status: isCancelled ? "aborted" : "complete",
        text: collector.text.trim(),
        engineThreadId: acpSessionId,
        engineTurnId: "",
        tools: collector.tools,
        execs: collector.execs,
        diffs: collector.diffs,
        generatedPaths: [],
      };
    } catch (err) {
      if (collector.aborted) {
        return {
          status: "aborted",
          text: collector.text.trim(),
          engineThreadId: acpSessionId,
          engineTurnId: "",
          tools: collector.tools,
          execs: collector.execs,
          diffs: collector.diffs,
          generatedPaths: [],
        };
      }
      if (/timed out/i.test(String(err?.message))) {
        try {
          sendRaw(client, { method: "session/cancel", params: { sessionId: acpSessionId } });
        } catch {}
        shutdownClient(client.clientKey, "prompt-timeout");
      }
      return {
        status: "error",
        text: collector.text.trim(),
        engineThreadId: acpSessionId,
        engineTurnId: "",
        tools: collector.tools,
        execs: collector.execs,
        diffs: collector.diffs,
        generatedPaths: [],
        errorMessage: collector._fatalError || err?.message || "Ошибка AGY",
      };
    } finally {
      clearTimeout(maxTimer);
      activeTurns.delete(session.key);
      if (pendingQuestions.has(session.key)) {
        pendingQuestions.delete(session.key);
        onQuestion?.(null);
      }
    }
  }

  async function abortTurn(sessionKey) {
    const turn = activeTurns.get(String(sessionKey));
    if (!turn) return false;
    turn.aborted = true;
    const pq = pendingQuestions.get(String(sessionKey));
    if (pq) {
      pendingQuestions.delete(String(sessionKey));
      try {
        sendRaw(pq.client, { id: pq.rpcId, result: { action: "cancel" } });
      } catch {}
      turn.onQuestion?.(null);
    }
    const client = clients.get(turn.clientKey);
    if (client && !client.closed && turn.acpSessionId) {
      try {
        sendRaw(client, { method: "session/cancel", params: { sessionId: turn.acpSessionId } });
      } catch {}
    }
    return true;
  }

  async function answerQuestion(sessionKey, { answers = [], action = "accept" } = {}) {
    const pq = pendingQuestions.get(String(sessionKey));
    if (!pq) return { ok: false, mode: "fallback" };
    pendingQuestions.delete(String(sessionKey));
    pq.turn.resumeWatchdog();
    pq.turn.onQuestion?.(null);

    if (action !== "accept") {
      sendRaw(pq.client, { id: pq.rpcId, result: { action: "cancel" } });
      return { ok: true, mode: "rpc" };
    }

    const content = {};
    pq.questions.forEach((q, idx) => {
      const a = answers[idx] || {};
      const sel = Array.isArray(a.selected) ? a.selected : a.selected ? [a.selected] : [];
      content[q.key] = q.multiSelect ? sel : sel[0] || "";
      if (a.otherChecked && a.otherText) {
        content[`${q.key}_other`] = String(a.otherText).trim();
      }
    });
    sendRaw(pq.client, { id: pq.rpcId, result: { action: "accept", content } });
    return { ok: true, mode: "rpc" };
  }

  async function listModels({ force = false } = {}) {
    if (!isAvailable()) return [];
    const now = Date.now();
    if (!force && modelsCache.list && now - modelsCache.at < 10 * 60 * 1000) {
      return modelsCache.list;
    }
    if (modelsCache.inFlight) return modelsCache.inFlight;

    modelsCache.inFlight = (async () => {
      try {
        const { stdout } = await execFileAsync(agyBin, ["models"], {
          timeout: 12_000,
          env: { ...process.env, NO_COLOR: "1" },
        });
        const parsed = parseAgyModelsOutput(stdout);
        if (parsed.length > 0) {
          modelsCache = { at: Date.now(), list: parsed, inFlight: null };
          return parsed;
        }
      } catch {}
      modelsCache.inFlight = null;
      return modelsCache.list || [];
    })();

    return modelsCache.inFlight;
  }

  async function getRateLimits({ force = false } = {}) {
    if (!isAvailable()) {
      return { ok: false, updatedAt: Date.now(), items: [], error: "agy не установлен" };
    }
    const now = Date.now();
    if (!force && limitsCache.data && now - limitsCache.at < 3 * 60 * 1000) {
      return limitsCache.data;
    }
    if (limitsCache.inFlight) return limitsCache.inFlight;

    limitsCache.inFlight = (async () => {
      try {
        const { stdout } = await execFileAsync(agyBin, ["-p", "/usage"], {
          timeout: 15_000,
          env: { ...process.env, NO_COLOR: "1" },
        });
        const items = parseAgyUsageOutput(stdout);
        const res = { ok: true, updatedAt: Date.now(), items };
        limitsCache = { at: Date.now(), data: res, inFlight: null };
        return res;
      } catch (err) {
        limitsCache.inFlight = null;
        if (limitsCache.data) return limitsCache.data;
        return {
          ok: false,
          updatedAt: Date.now(),
          items: [],
          error: err?.message || "не удалось получить лимиты agy",
        };
      }
    })();

    return limitsCache.inFlight;
  }

  function shutdownAll() {
    for (const ownerStr of [...clients.keys()]) {
      shutdownClient(ownerStr, "server-stop");
    }
  }

  return {
    name: "agy",
    isAvailable,
    listModels,
    getRateLimits,
    runTurn,
    abortTurn,
    answerQuestion,
    readContextUsage,
    shutdownAll,
  };
}
