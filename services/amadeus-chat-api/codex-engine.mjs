import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import { readRolloutUsage } from "./context-usage.mjs";
import path from "node:path";
import readline from "node:readline";

import { enrichDiffEntries, mergeDiffEntries } from "./diff-utils.mjs";
import { createCheckpointThrottle, createTurnLimitTracker } from "./node-wire.mjs";
import {
  agentPath,
  buildSandboxSpawn,
  createMcpAuthStore,
  extractMcpTokens,
  sanitizeMcpEnv,
  willUseSandbox,
  MCP_AUTH_GUEST_FILE,
  DEFAULT_BWRAP_BIN,
  DEFAULT_USER_BASE,
  formatPromptText,
} from "./sandbox.mjs";

const DEFAULT_CODEX_BIN =
  process.env.AMADEUS_CODEX_BIN || "/home/nv1c56f5f39540/.local/bin/codex";
const IDLE_SHUTDOWN_MS = 20 * 60 * 1000;
const RPC_INIT_TIMEOUT_MS = 25_000;
const TURN_INACTIVITY_MS = 12 * 60 * 1000;
const TURN_MAX_DURATION_MS = 2 * 60 * 60 * 1000;
const TURN_PERSISTENT_MAX_DURATION_MS = 24 * 60 * 60 * 1000;

export function buildCodexThreadConfig(workspaceEnv, { tokenFile = MCP_AUTH_GUEST_FILE } = {}) {
  const cfg = {
    features: {
      default_mode_request_user_input: true,
    },
  };
  const servers = {};
  if (workspaceEnv?.mcpAmadeus) {
    servers[workspaceEnv.mcpAmadeus.name] = {
      command: workspaceEnv.mcpAmadeus.command,
      args: workspaceEnv.mcpAmadeus.args,
      env: sanitizeMcpEnv({ ...workspaceEnv.mcpAmadeus.envMap, AMADEUS_CODEX_STEPS: "1" }, { tokenFile, tokenKey: workspaceEnv.mcpAmadeus.name }),
      tool_timeout_sec: 7200,
      default_tools_approval_mode: "approve",
    };
  }
  if (workspaceEnv?.mcpPc) {
    servers[workspaceEnv.mcpPc.name] = {
      command: workspaceEnv.mcpPc.command,
      args: workspaceEnv.mcpPc.args,
      env: sanitizeMcpEnv(workspaceEnv.mcpPc.envMap, { tokenFile, tokenKey: workspaceEnv.mcpPc.name }),
      default_tools_approval_mode: "approve",
    };
  }
  if (Array.isArray(workspaceEnv?.mcpUser)) {
    for (const m of workspaceEnv.mcpUser) {
      if (!m?.name || servers[m.name]) continue;
      servers[m.name] = {
        command: m.command,
        args: m.args,
        env: sanitizeMcpEnv(m.envMap, { tokenFile, tokenKey: m.name }),
        default_tools_approval_mode: "approve",
      };
    }
  }
  if (Object.keys(servers).length) {
    cfg.mcp_servers = servers;
  }
  return cfg;
}

function parseUnifiedDiffLines(diffText = "") {
  const rawLines = String(diffText || "").split(/\r?\n/);
  const lines = [];
  let added = 0;
  let removed = 0;
  let oldLine = 1;
  let newLine = 1;
  for (const l of rawLines) {
    if (!l || l.startsWith("---") || l.startsWith("+++") || l.startsWith("diff ") || l.startsWith("index ")) {
      continue;
    }
    const hh = l.match(/^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/);
    if (hh) {
      oldLine = Number(hh[1]);
      newLine = Number(hh[2]);
      continue;
    }
    if (l.startsWith("+")) {
      added++;
      lines.push({ kind: "add", text: l.slice(1), newLine: newLine++ });
    } else if (l.startsWith("-")) {
      removed++;
      lines.push({ kind: "del", text: l.slice(1), oldLine: oldLine++ });
    } else if (l.startsWith(" ")) {
      lines.push({ kind: "ctx", text: l.slice(1), oldLine: oldLine++, newLine: newLine++ });
    }
    if (lines.length >= 260) break;
  }
  return { added, removed, lines, truncated: lines.length >= 260 };
}

function stripModelPrefix(modelId) {
  const raw = String(modelId || "").trim();
  if (!raw || raw.startsWith("agy/")) return "gpt-6.3-astra";
  return raw.replace(/^openai\//i, "");
}

function formatWindowLabel(mins) {
  const m = Number(mins || 0);
  if (!m) return "квота";
  if (m % 1440 === 0) return `${m / 1440}д`;
  if (m % 60 === 0) return `${m / 60}ч`;
  return `${m}м`;
}

export function normalizeEffort(thinkingLevel) {
  const lv = String(thinkingLevel || "medium").trim().toLowerCase();
  if (["minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"].includes(lv)) {
    return lv;
  }
  return "medium";
}

function extractQuestionsFromCodexRequest(params) {
  const list = Array.isArray(params?.questions) ? params.questions : [];
  return list
    .filter((q) => q && typeof q.question === "string" && q.question.trim())
    .map((q, idx) => {
      const opts = Array.isArray(q.options) ? q.options : [];
      const parsedOpts = opts
        .map((o) => {
          const label = String(o?.label || "").trim();
          const desc = String(o?.description || "").trim();
          if (!label) return null;
          const display = desc && desc.toLowerCase() !== label.toLowerCase() ? `${label} — ${desc}` : label;
          return { display, value: label };
        })
        .filter(Boolean);
      return {
        key: String(q.id || `q${idx + 1}`),
        question: q.question.trim(),
        multiSelect: false,
        options: parsedOpts.map((o) => o.display),
        optionValues: parsedOpts.map((o) => o.value),
        allowOther: q.isOther !== false || parsedOpts.length === 0,
      };
    });
}

function extractQuestionsFromMcpElicitation(params) {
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

export function mapCollabAgentStatus(rawStatus) {
  const s = String(rawStatus || "").trim();
  if (s === "pendingInit" || s === "running") return "running";
  if (s === "completed") return "done";
  if (s === "errored") return "errored";
  if (s === "interrupted" || s === "shutdown" || s === "notFound") return "stopped";
  return "";
}

export function mapCodexThreadStatus(statusObj) {
  const t = typeof statusObj === "string" ? statusObj : String(statusObj?.type || "");
  if (t === "active") return "running";
  if (t === "idle") return "done";
  if (t === "systemError") return "errored";
  if (t === "notLoaded") return "stopped";
  return "";
}

function formatCodexModelEffort(model, effort) {
  const m = String(model || "").trim();
  const e = String(effort || "").trim();
  if (m && e) return `${m} · ${e}`;
  return m || "";
}

export function extractCodexSubagentFromThread(thread) {
  if (!thread || typeof thread !== "object") return null;
  const id = String(thread.id || "").trim();
  const subSrc = thread.source?.subAgent || thread.source?.subagent || null;
  const spawnInfo = subSrc && typeof subSrc === "object" ? subSrc.thread_spawn || null : null;
  const parentId = String(thread.parentThreadId || spawnInfo?.parent_thread_id || "").trim();
  if (!id || !parentId) return null;
  const nickname = String(thread.agentNickname || spawnInfo?.agent_nickname || "").trim();
  const roleName = String(thread.agentRole || spawnInfo?.agent_role || "").trim();
  const role = nickname || roleName || String(thread.name || "").trim();
  const typeName = roleName || (typeof subSrc === "string" ? subSrc : "");
  const createdSec = Number(thread.createdAt || 0);
  const startedAt = createdSec > 0 ? (createdSec > 1e12 ? createdSec : createdSec * 1000) : Date.now();
  return {
    id,
    externalId: id,
    parentId,
    engine: "codex",
    role,
    typeName,
    model: formatCodexModelEffort(thread.model, thread.reasoningEffort),
    status: mapCodexThreadStatus(thread.status) || "running",
    statusExact: true,
    taskPreview: String(thread.preview || thread.name || "").trim(),
    startedAt,
  };
}

export function extractCodexSubagentEventsFromItem(item, parentThreadId = "") {
  if (!item || typeof item !== "object") return [];
  const events = [];
  if (item.type === "collabAgentToolCall") {
    const sender = String(item.senderThreadId || parentThreadId || "").trim();
    const states = item.agentsStates && typeof item.agentsStates === "object" ? item.agentsStates : {};
    const ids = new Set([
      ...(Array.isArray(item.receiverThreadIds) ? item.receiverThreadIds : []),
      ...Object.keys(states),
    ]);
    const tool = String(item.tool || "");
    const callStatus = String(item.status || "");
    const model = formatCodexModelEffort(item.model, item.reasoningEffort);
    for (const rawTid of ids) {
      const tid = String(rawTid || "").trim();
      if (!tid) continue;
      const stObj = states[tid];
      let status = mapCollabAgentStatus(stObj?.status);
      if (!status) {
        if ((tool === "closeAgent" || tool === "interruptAgent") && callStatus === "completed") {
          status = "stopped";
        } else if (
          tool === "spawnAgent" ||
          tool === "sendInput" ||
          tool === "resumeAgent" ||
          tool === "sendMessage" ||
          tool === "followupTask"
        ) {
          status = callStatus === "failed" ? "errored" : callStatus === "interrupted" ? "stopped" : "running";
        }
      }
      events.push({
        action: "upsert",
        subagent: {
          id: tid,
          externalId: tid,
          parentId: sender,
          engine: "codex",
          model,
          ...(status ? { status } : {}),
          statusExact: true,
          ...(item.prompt ? { taskPreview: String(item.prompt) } : {}),
          ...(stObj && typeof stObj.message === "string" && stObj.message.trim()
            ? { lastMessage: stObj.message }
            : {}),
        },
      });
    }
    return events;
  }
  if (item.type === "subAgentActivity") {
    const tid = String(item.agentThreadId || "").trim();
    if (!tid) return [];
    const kind = String(item.kind || "");
    const status =
      kind === "started" || kind === "interacted"
        ? "running"
        : kind === "completed"
          ? "done"
          : kind === "interrupted"
            ? "stopped"
            : "";
    const rawPath = String(item.agentPath || "").trim();
    const role = rawPath ? rawPath.split("/").filter(Boolean).pop() || "" : "";
    events.push({
      action: "upsert",
      subagent: {
        id: tid,
        externalId: tid,
        parentId: String(parentThreadId || "").trim(),
        engine: "codex",
        role,
        model: formatCodexModelEffort(item.model, item.reasoningEffort),
        ...(status ? { status } : {}),
        statusExact: true,
      },
    });
  }
  return events;
}

export function createCodexEngine({
  codexBin = DEFAULT_CODEX_BIN,
  bwrapBin = DEFAULT_BWRAP_BIN,
  userBase = DEFAULT_USER_BASE,
  onSubagentEvent: onGlobalSubagentEvent = null,
  onSessionTitle = null,
} = {}) {
  /** @type {Map<string, object>} owner -> persistent codex app-server client */
  const clients = new Map();
  /** @type {Map<string, object>} sessionKey -> active turn state */
  const activeTurns = new Map();
  /** @type {Map<string, object>} sessionKey -> pending server->client question */
  const pendingQuestions = new Map();
  /** @type {Map<string, string>} childThreadId -> parentThreadId */
  const childToParentThread = new Map();

  function resolveRootParentThread(threadId) {
    let cur = String(threadId || "").trim();
    const seen = new Set();
    let parent = "";
    for (let depth = 0; depth < 8 && cur && !seen.has(cur); depth++) {
      seen.add(cur);
      const next = childToParentThread.get(cur);
      if (!next) break;
      parent = next;
      cur = next;
    }
    return parent;
  }

  function emitCodexSubagent(owner, parentThreadId, threadId, evt) {
    const rootParent = resolveRootParentThread(threadId) || resolveRootParentThread(parentThreadId) || parentThreadId;
    const activeParent = rootParent ? findActiveTurnByThread(owner, rootParent) : null;
    if (activeParent) {
      activeParent.touchWatchdog();
      activeParent.onSubagentEvent?.(evt);
      return;
    }
    onGlobalSubagentEvent?.({
      owner,
      parentThreadId: rootParent,
      threadId,
      ...evt,
    });
  }

  let modelsCache = { at: 0, list: null, inFlight: null };
  let limitsCache = { at: 0, data: null, inFlight: null };

  function isAvailable() {
    if (codexBin === "codex") return true;
    try {
      fs.accessSync(codexBin, fs.constants.X_OK);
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
    client.authStore?.dispose?.();
    if (client.idleTimer) clearTimeout(client.idleTimer);
    for (const [, pending] of client.pendingRpc) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`Codex process closed (${reason})`));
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
      if (!hasActiveTurnForClient(clientKey)) {
        shutdownClient(clientKey, "idle");
      } else {
        touchIdleTimer(clientKey);
      }
    }, client.dialog ? 5 * 60 * 1000 : IDLE_SHUTDOWN_MS);
    client.idleTimer.unref?.();
  }

  let nextClientId = 0;
  async function ensureClient(session, workspaceEnv, forTurn = false) {
    const ownerStr = String(session.owner);
    const { extraBindDirs = [], unsandboxed = false } = workspaceEnv;
    // The same guest path can name different external VM projects.
    const mountKey = JSON.stringify([ownerStr, unsandboxed, ...extraBindDirs]);
    const dialog = JSON.stringify([ownerStr, session.key]);
    // A loaded thread can retain its MCP transports across resume. Only rotate
    // this dialog's process, never the process handling another active chat.
    const configKey = forTurn ? createHash("sha256").update(JSON.stringify([
      mountKey, workspaceEnv.cwd, session.readOnly, buildThreadConfig(workspaceEnv),
    ])).digest("hex") : "";
    const current = [...clients.values()].find(c => c.dialog === dialog && !c.closed);
    if (current && forTurn && current.configKey !== configKey) {
      if (hasActiveTurnForClient(current.clientKey)) throw new Error("Dialog is already running");
      shutdownClient(current.clientKey, "workspace-changed");
    }
    // A unique key keeps late events from the retiring process away from its successor.
    const clientKey = forTurn
      ? (current?.configKey === configKey ? current.clientKey : `turn-${++nextClientId}`)
      : (current?.mountKey === mountKey ? current.clientKey : mountKey);
    const existing = clients.get(clientKey);
    if (existing && !existing.closed) {
      touchIdleTimer(clientKey);
      await existing.readyPromise;
      return existing;
    }

    const sandboxed = willUseSandbox({
      owner: ownerStr,
      bwrapBin,
      sandboxEnabled: !unsandboxed && process.env.AMADEUS_SANDBOX !== "0",
    });
    const authStore = createMcpAuthStore({ sandboxed });
    const spawnSpec = buildSandboxSpawn({
      owner: ownerStr,
      binPath: codexBin,
      binArgs: ["-c", "features.default_mode_request_user_input=true", "app-server"],
      authHomeSubdirs: [".codex"],
      userBase,
      bwrapBin,
      extraBindDirs,
      extraRoBinds: sandboxed ? [{ host: authStore.hostDir, guest: authStore.guestDir }] : [],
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
      dialog: forTurn ? dialog : null,
      mountKey,
      configKey,
      unsandboxed: Boolean(unsandboxed),
      authStore,
      nextId: 1,
      pendingRpc: new Map(),
      loadedThreads: new Set(),
      closed: false,
      stderrTail: "",
      idleTimer: null,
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
      client.authStore?.dispose?.();
      if (client.idleTimer) clearTimeout(client.idleTimer);
      const detail = client.stderrTail.trim().split("\n").slice(-3).join(" | ").slice(0, 240);
      const errMsg = `Codex app-server exited (code=${code ?? "null"}, signal=${signal ?? "null"})${detail ? `: ${detail}` : ""}`;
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
      client.authStore?.dispose?.();
      for (const [, p] of client.pendingRpc) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      client.pendingRpc.clear();
    });

    clients.set(clientKey, client);
    touchIdleTimer(clientKey);

    client.readyPromise = (async () => {
      await rpcCall(
        client,
        "initialize",
        {
          clientInfo: { name: "amadeus", version: "3.0.0" },
          capabilities: { experimentalApi: true },
        },
        RPC_INIT_TIMEOUT_MS
      );
      sendNotification(client, "initialized");
    })();

    try {
      await client.readyPromise;
    } catch (err) {
      shutdownClient(clientKey, "init-failed");
      throw err;
    }

    return client;
  }

  function sendRaw(client, obj) {
    if (client.closed) throw new Error("Codex app-server is not running");
    client.proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  function sendNotification(client, method, params = undefined) {
    const payload = params !== undefined ? { method, params } : { method };
    sendRaw(client, payload);
  }

  function rpcCall(client, method, params = {}, timeoutMs = 30_000) {
    return new Promise((resolve, reject) => {
      if (client.closed) return reject(new Error("Codex app-server is closed"));
      const id = client.nextId++;
      const timer = setTimeout(() => {
        client.pendingRpc.delete(id);
        reject(new Error(`Codex RPC ${method} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      client.pendingRpc.set(id, { resolve, reject, timer, method });
      try {
        sendRaw(client, { id, method, params });
      } catch (err) {
        clearTimeout(timer);
        client.pendingRpc.delete(id);
        reject(err);
      }
    });
  }

  function findActiveTurnByThread(ownerStr, threadId) {
    if (!threadId) return null;
    for (const t of activeTurns.values()) {
      if (t.owner === ownerStr && t.threadId === threadId) return t;
    }
    return null;
  }

  function handleIncomingMessage(client, msg) {
    touchIdleTimer(client.clientKey);

    // 1. Response to client-initiated RPC
    if (msg.id !== undefined && !msg.method) {
      const pending = client.pendingRpc.get(msg.id);
      if (!pending) return;
      clearTimeout(pending.timer);
      client.pendingRpc.delete(msg.id);
      if (msg.error) {
        const err = new Error(msg.error.message || `Codex RPC error (${msg.error.code})`);
        err.code = msg.error.code;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // 2. Server -> Client Request (approvals & user input / MCP elicitations)
    if (msg.id !== undefined && msg.method) {
      handleServerRequest(client, msg);
      return;
    }

    // 3. Server Notification
    if (msg.method) {
      handleServerNotification(client, msg.method, msg.params || {});
    }
  }

  function handleServerRequest(client, msg) {
    const { id, method, params = {} } = msg;
    const turn = findActiveTurnByThread(client.owner, params.threadId);

    // Auto-approve sandboxed command/file approvals unless readOnly
    if (
      method === "item/commandExecution/requestApproval" ||
      method === "execCommandApproval"
    ) {
      const decision = turn?.readOnly ? "decline" : "accept";
      try {
        sendRaw(client, { id, result: { decision } });
      } catch {}
      return;
    }

    if (
      method === "item/fileChange/requestApproval" ||
      method === "applyPatchApproval" ||
      method === "item/permissions/requestApproval"
    ) {
      const decision = turn?.readOnly ? "decline" : "accept";
      try {
        sendRaw(client, { id, result: { decision } });
      } catch {}
      return;
    }

    if (method === "item/tool/requestUserInput" && turn) {
      const questions = extractQuestionsFromCodexRequest(params);
      if (questions.length > 0) {
        turn.pauseWatchdog();
        const qId = `cdx_q_${id}`;
        pendingQuestions.set(turn.sessionKey, {
          kind: "codex_user_input",
          rpcId: id,
          client,
          turn,
          questionId: qId,
          questions,
        });
        turn.onQuestion?.({ id: qId, isElicitation: true, questions });
        return;
      }
      try {
        sendRaw(client, { id, result: { answers: {} } });
      } catch {}
      return;
    }

    if (method === "mcpServer/elicitation/request" && turn) {
      const questions = extractQuestionsFromMcpElicitation(params);
      if (questions.length > 0) {
        turn.pauseWatchdog();
        const qId = `cdx_mcp_${id}`;
        pendingQuestions.set(turn.sessionKey, {
          kind: "mcp_elicitation",
          rpcId: id,
          client,
          turn,
          questionId: qId,
          questions,
        });
        turn.onQuestion?.({ id: qId, isElicitation: true, questions });
        return;
      }
      try {
        sendRaw(client, { id, result: { action: "cancel" } });
      } catch {}
      return;
    }

    try {
      sendRaw(client, {
        id,
        error: { code: -32601, message: `Unsupported server request: ${method}` },
      });
    } catch {}
  }

  function handleServerNotification(client, method, params) {
    if (method === "thread/name/updated") {
      onSessionTitle?.(client.owner, params.threadId, params.threadName);
      return;
    }
    if (method === "thread/started" && params.thread) {
      const sub = extractCodexSubagentFromThread(params.thread);
      if (sub) {
        childToParentThread.set(sub.id, sub.parentId);
        emitCodexSubagent(client.owner, sub.parentId, sub.id, { action: "upsert", subagent: sub });
      }
      return;
    }

    if (method === "thread/status/changed" && params.threadId) {
      const tid = String(params.threadId || "").trim();
      const status = mapCodexThreadStatus(params.status);
      if (tid && status) {
        const rootParent = resolveRootParentThread(tid);
        if (rootParent || onGlobalSubagentEvent) {
          emitCodexSubagent(client.owner, rootParent, tid, {
            action: "upsert",
            subagent: { id: tid, externalId: tid, engine: "codex", status, statusExact: true },
          });
        }
      }
      return;
    }

    if (method === "thread/closed" && params.threadId) {
      const tid = String(params.threadId || "").trim();
      if (tid) {
        const rootParent = resolveRootParentThread(tid);
        if (rootParent || onGlobalSubagentEvent) {
          emitCodexSubagent(client.owner, rootParent, tid, {
            action: "upsert",
            subagent: { id: tid, externalId: tid, engine: "codex", status: "stopped", statusExact: true },
          });
        }
      }
      return;
    }
    if (method === "account/rateLimits/updated" && params.rateLimits) {
      limitsCache = {
        at: Date.now(),
        data: formatCodexLimitsFromSnapshot(params.rateLimits),
        inFlight: null,
      };
      return;
    }

    const turn = findActiveTurnByThread(client.owner, params.threadId);
    if (method === "thread/tokenUsage/updated" && params.tokenUsage) {
      const { last, modelContextWindow } = params.tokenUsage;
      const used = last?.totalTokens ?? (Number.isSafeInteger(last?.inputTokens) && Number.isSafeInteger(last?.outputTokens)
        ? last.inputTokens + last.outputTokens : null);
      if (!Number.isSafeInteger(used) || used < 0) return;
      const usage = { contextUsed: used, contextLimit: modelContextWindow || 0 };
      if (!turn || turn.clientKey !== client.clientKey || !turn.turnId || (params.turnId && params.turnId !== turn.turnId)) return;
      turn.touchWatchdog();
      turn.contextUsed = used;
      if (turn.compaction) turn.compaction.after = used;
      turn.onTokenUsage?.({ ...usage, inputTokens: last.inputTokens || 0, outputTokens: last.outputTokens || 0 });
      return;
    }
    if (!turn || turn.clientKey !== client.clientKey) return;
    const notificationTurnId = params.turnId || params.turn?.id;
    if (turn.turnId && notificationTurnId && notificationTurnId !== turn.turnId) return;
    turn.touchWatchdog();
    if (method === "item/started" && params.item?.type === "contextCompaction") {
      turn.compaction = { before: turn.contextUsed, after: null };
      turn.compactionConfirmed = false;
      return;
    }
    if (method === "thread/compacted" || (method === "item/completed" && params.item?.type === "contextCompaction")) {
      if (!turn.compactionConfirmed) {
        turn.compactionConfirmed = true;
        turn.onPromptContext?.(null);
        if (!turn.compact) {
          turn.onCompaction?.(turn.compaction || { before: null, after: null });
          turn.contextUsed = turn.compaction?.after ?? null;
        }
      }
      turn.compaction = null;
      return;
    }

    if (method === "turn/started") {
      if (params.turn?.id) turn.turnId = params.turn.id;
      return;
    }

    if (method === "item/agentMessage/delta") {
      const itemId = String(params.itemId || "default");
      const prev = turn.messageItems.get(itemId) || "";
      turn.messageItems.set(itemId, prev + String(params.delta || ""));
      turn.rebuildText();
      turn.onDelta?.(turn.text);
      return;
    }

    if (method === "item/reasoning/summaryTextDelta") {
      const line = String(params.delta || "").trim();
      if (line) {
        turn.reasoningSummary = (turn.reasoningSummary + String(params.delta || "")).slice(-300);
        const firstLine = turn.reasoningSummary.split(/\r?\n/).pop()?.trim();
        if (firstLine && !turn.text) {
          turn.onStatus?.(firstLine.slice(0, 120));
        }
      }
      return;
    }

    if (method === "turn/plan/updated") {
      const plan = Array.isArray(params.plan) ? params.plan : [];
      const steps = plan.map((s) => ({
        title: String(s.step || s.title || "").trim(),
        status:
          s.status === "completed"
            ? "done"
            : s.status === "inProgress" || s.status === "in_progress"
              ? "in_progress"
              : "pending",
      }));
      if (steps.length) turn.onSteps?.(steps);
      return;
    }

    if (method === "item/started" && params.item) {
      const item = params.item;
      if (item.type === "commandExecution") {
        turn.recordTool("bash");
        turn.onStatus?.(`выполняет: ${String(item.command || "").trim().slice(0, 72)}`);
      } else if (item.type === "mcpToolCall") {
        const label = `${item.server}:${item.tool}`;
        turn.recordTool(label);
        turn.onStatus?.(`инструмент: ${label}`);
      } else if (item.type === "fileChange") {
        turn.recordTool("apply_patch");
        turn.onStatus?.("обновляет файлы…");
      } else if (item.type === "webSearch") {
        turn.recordTool("web_search");
        turn.onStatus?.("ищет в сети…");
      } else if (item.type === "imageGeneration") {
        turn.recordTool("image_gen");
        turn.onStatus?.("генерирует изображение…");
      } else if (item.type === "collabAgentToolCall") {
        turn.recordTool(`subagent:${item.tool || "task"}`);
        turn.onStatus?.("работает субагент…");
        for (const evt of extractCodexSubagentEventsFromItem(item, turn.threadId)) {
          if (evt.subagent?.id && evt.subagent?.parentId) {
            childToParentThread.set(evt.subagent.id, evt.subagent.parentId);
          }
          turn.onSubagentEvent?.(evt);
        }
      } else if (item.type === "subAgentActivity") {
        for (const evt of extractCodexSubagentEventsFromItem(item, turn.threadId)) {
          if (evt.subagent?.id && evt.subagent?.parentId) {
            childToParentThread.set(evt.subagent.id, evt.subagent.parentId);
          }
          turn.onSubagentEvent?.(evt);
        }
      }
      return;
    }

    if (method === "item/completed" && params.item) {
      const item = params.item;
      if (item.type === "collabAgentToolCall" || item.type === "subAgentActivity") {
        for (const evt of extractCodexSubagentEventsFromItem(item, turn.threadId)) {
          if (evt.subagent?.id && evt.subagent?.parentId) {
            childToParentThread.set(evt.subagent.id, evt.subagent.parentId);
          }
          turn.onSubagentEvent?.(evt);
        }
        return;
      }
      if (item.type === "agentMessage" && typeof item.text === "string" && item.text) {
        turn.messageItems.set(String(item.id || "default"), item.text);
        turn.rebuildText();
        turn.onDelta?.(turn.text);
      } else if (item.type === "commandExecution") {
        turn.pushExec({
          command: String(item.command || ""),
          cwd: String(item.cwd || turn.cwd || ""),
          exitCode: item.exitCode ?? 0,
          output: String(item.aggregatedOutput || ""),
          durationMs: item.durationMs ?? null,
        });
        turn.checkpoint?.();
      } else if (item.type === "fileChange" && Array.isArray(item.changes)) {
        const rawEntries = [];
        for (const ch of item.changes) {
          if (!ch?.path) continue;
          const kindType = ch.kind?.type || "update";
          const parsedDiff = parseUnifiedDiffLines(ch.diff || "");
          rawEntries.push({
            path: String(ch.path),
            status: kindType === "add" ? "created" : kindType === "delete" ? "deleted" : "modified",
            ...parsedDiff,
          });
        }
        if (rawEntries.length) {
          const enriched = enrichDiffEntries(rawEntries, {
            owner: client.owner,
            workspace: turn.workspace,
            mounts: turn.mounts,
            userBase,
          });
          turn.diffs = mergeDiffEntries([...turn.diffs, ...enriched]);
        }
        turn.checkpoint?.();
      } else if (item.type === "mcpToolCall") {
        if (item.server === "amadeus" && item.tool === "update_steps") {
          if (!item.error && !item.result?.isError && item.status === "completed" && Array.isArray(item.arguments?.steps)) {
            turn.onSteps?.(item.arguments.steps);
          }
          return;
        }
        // Extract PC file diffs or exec results returned by amadeus-pc-mcp
        const contentItems = item.result?.content;
        if (Array.isArray(contentItems)) {
          for (const ci of contentItems) {
            if (ci?.type === "text" && typeof ci.text === "string") {
              try {
                const parsed = JSON.parse(ci.text);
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
                    { owner: client.owner, workspace: turn.workspace, userBase }
                  );
                  turn.diffs = mergeDiffEntries([...turn.diffs, ...enriched]);
                } else if (
                  (item.tool === "exec" || item.tool === "amadeus_exec") &&
                  (parsed?.stdout !== undefined || parsed?.exitCode !== undefined)
                ) {
                  const cmdArg = item.arguments?.command || "";
                  turn.pushExec({
                    command: String(cmdArg),
                    cwd: "PC",
                    exitCode: parsed.exitCode ?? 0,
                    output: [parsed.stdout, parsed.stderr].filter(Boolean).join("\n"),
                  });
                }
              } catch {}
            }
          }
        }
        turn.checkpoint?.();
      } else if (item.type === "imageGeneration") {
        if (item.savedPath) {
          turn.generatedPaths.push(String(item.savedPath));
        } else if (typeof item.result === "string" && item.result.length > 64) {
          try {
            const rawB64 = item.result.replace(/^data:image\/[a-z0-9+.-]+;base64,/i, "").trim();
            const buf = Buffer.from(rawB64, "base64");
            if (buf.length > 64) {
              const ext =
                buf[0] === 0xff && buf[1] === 0xd8 ? ".jpg" :
                buf.subarray(0, 4).toString("ascii") === "RIFF" ? ".webp" : ".png";
              const genDir = path.join(userBase, String(client.owner), "generated");
              fs.mkdirSync(genDir, { recursive: true, mode: 0o700 });
              const outFile = path.join(genDir, `codex-img-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`);
              fs.writeFileSync(outFile, buf, { mode: 0o600 });
              turn.generatedPaths.push(outFile);
            }
          } catch {}
        }
      }
      return;
    }

    if (method === "turn/completed") {
      const t = params.turn || {};
      if (t.id) turn.turnId = t.id;
      const st = String(t.status || "completed");
      if (st === "interrupted" || turn.aborted) {
        turn.finish("aborted");
      } else if (st === "failed") {
        turn.finishWithError(t.error?.message || "Ошибка выполнения Codex");
      } else if (turn.compact && !turn.compactionConfirmed) {
        turn.finishWithError("движок не подтвердил сжатие");
      } else {
        turn.finish("complete");
      }
    }
  }

  function buildThreadConfig(workspaceEnv, opts) {
    return buildCodexThreadConfig(workspaceEnv, opts);
  }

  async function readContextUsage({ session, workspaceEnv }) {
    const client = await ensureClient(session, workspaceEnv);
    const threadId = session.engineThreadId;
    const { thread } = await rpcCall(client, "thread/read", { threadId, includeTurns: false }, 10_000);
    if (thread?.id !== threadId || !thread.path) return null;
    // Codex may append a second UUID after the thread ID in the rollout filename.
    const filename = path.basename(thread.path).replace(/_[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.jsonl$/i, ".jsonl");
    if (!filename.endsWith(`-${threadId}.jsonl`)) return null;
    return readRolloutUsage(thread.path);
  }

  async function ensureThreadLoaded(client, session, workspaceEnv, requireExisting = false) {
    const model = stripModelPrefix(session.model);
    const sandboxMode = session.readOnly ? "read-only" : workspaceEnv?.unsandboxed ? "danger-full-access" : "workspace-write";
    const config = buildThreadConfig(workspaceEnv, { tokenFile: client.authStore?.guestFile || MCP_AUTH_GUEST_FILE });
    const cwd = workspaceEnv.cwd;

    if (session.engineThreadId) {
      if (client.loadedThreads.has(session.engineThreadId)) {
        return session.engineThreadId;
      }
      try {
        const res = await rpcCall(
          client,
          "thread/resume",
          {
            threadId: session.engineThreadId,
            model,
            cwd,
            approvalPolicy: "never",
            sandbox: sandboxMode,
            ...(config ? { config } : {}),
            excludeTurns: true,
          },
          45_000
        );
        const tid = res?.thread?.id || session.engineThreadId;
        client.loadedThreads.add(tid);
        return tid;
      } catch (err) {
        if (requireExisting) throw err;
        if (session.nodeId && session.nodeId !== "nd1") {
          throw new Error("не удалось восстановить сессию на ноде. создай новый чат со ссылкой на этот", { cause: err });
        }
        // Fall through to fresh thread/start if resume fails
      }
    }

    const res = await rpcCall(
      client,
      "thread/start",
      {
        model,
        cwd,
        approvalPolicy: "never",
        sandbox: sandboxMode,
        ...(config ? { config } : {}),
      },
      45_000
    );
    const tid = String(res?.thread?.id || "");
    if (!tid) throw new Error("Codex app-server did not return a threadId");
    client.loadedThreads.add(tid);
    return tid;
  }

  async function runTurn({
    session,
    text,
    attachments = [],
    workspaceEnv,
    onThreadReady,
    previousPromptContext,
    onPromptContext,
    promptTemplates,
    onDelta,
    onStatus,
    onSteps,
    onSubagentEvent,
    onTool,
    onQuestion,
    onTokenUsage,
    onCompaction,
    compact = false,
    onCheckpoint,
  }) {
    const ownerStr = String(session.owner);
    onStatus?.("запуск среды codex…");
    const client = await ensureClient(session, workspaceEnv, true);
    client.authStore?.writeTokens(extractMcpTokens(workspaceEnv));
    let threadId;
    try {
      threadId = await ensureThreadLoaded(client, session, workspaceEnv, compact);
    } catch (err) {
      client.authStore?.clear?.();
      throw err;
    }
    onThreadReady?.({ engineThreadId: threadId, engineCwd: workspaceEnv.cwd });

    const imageAttachments = [];
    const otherAttachments = [];
    for (const att of attachments) {
      if (att?.absPath && /^image\//i.test(String(att.mime || "")) && fs.existsSync(att.absPath)) {
        imageAttachments.push(att);
      } else if (att?.absPath) {
        otherAttachments.push(att);
      }
    }

    const promptText = compact ? "" : formatPromptText({
      text,
      threadId,
      session,
      workspaceEnv,
      previousPromptContext,
      onPromptContext,
      promptTemplates,
      showSteps: Boolean(workspaceEnv.mcpAmadeus), engine: "codex",
      attachmentPaths: otherAttachments,
    });

    const input = [];
    if (promptText) {
      input.push({ type: "text", text: promptText, text_elements: [] });
    }
    for (const img of imageAttachments) {
      input.push({ type: "localImage", path: agentPath(workspaceEnv.mounts, img.absPath) });
    }
    if (!input.length) {
      input.push({ type: "text", text: "Продолжай.", text_elements: [] });
    }

    const model = stripModelPrefix(session.model);
    const effort = normalizeEffort(session.thinkingLevel);

    return new Promise((resolve) => {
      let settled = false;
      let inactivityTimer = null;
      let maxTimer = null;
      let watchdogPaused = false;
      let watchdogHoldCount = 0;
      const limitTracker = createTurnLimitTracker();
      const checkpointThrottle = createCheckpointThrottle(() => {
        onCheckpoint?.({
          text: turnState.text,
          tools: turnState.tools,
          execs: turnState.execs,
          diffs: turnState.diffs,
        });
      });

      const turnState = {
        owner: ownerStr,
        sessionKey: session.key,
        threadId,
        clientKey: client.clientKey,
        turnId: "",
        cwd: workspaceEnv.cwd,
        workspace: session.workspace,
        mounts: workspaceEnv.mounts,
        readOnly: Boolean(session.readOnly),
        aborted: false,
        messageItems: new Map(),
        text: "",
        reasoningSummary: "",
        tools: [],
        toolSet: new Set(),
        execs: [],
        diffs: [],
        generatedPaths: [],
        onDelta,
        onStatus,
        onSteps,
    onSubagentEvent,
        onTool,
        onQuestion,
        onTokenUsage,
        onCompaction,
        onPromptContext,
        contextUsed: session.engineThreadId === threadId ? session.contextUsed : null,
        compaction: compact ? { before: session.contextUsed, after: null } : null,
        compact,
        compactionConfirmed: false,
        pushExec(entry) {
          return limitTracker.pushExec(this.execs, entry);
        },
        rebuildText() {
          this.text = [...this.messageItems.values()].join("\n\n").trim();
          checkpointThrottle.trigger();
        },
        checkpoint() {
          checkpointThrottle.trigger();
        },
        recordTool(name) {
          if (!name || this.toolSet.has(name)) return;
          this.toolSet.add(name);
          this.tools.push(name);
          onTool?.(name);
        },
        touchWatchdog() {
          if (watchdogPaused || settled) return;
          if (inactivityTimer) clearTimeout(inactivityTimer);
          inactivityTimer = setTimeout(() => {
            this.finishWithError("Превышено время ожидания ответа от Codex");
          }, TURN_INACTIVITY_MS);
          inactivityTimer.unref?.();
        },
        pauseWatchdog() {
          watchdogHoldCount++;
          watchdogPaused = true;
          if (inactivityTimer) clearTimeout(inactivityTimer);
        },
        resumeWatchdog() {
          watchdogHoldCount = Math.max(0, watchdogHoldCount - 1);
          if (watchdogHoldCount > 0) return;
          watchdogPaused = false;
          this.touchWatchdog();
        },
        cleanupTimers() {
          checkpointThrottle.cancel();
          if (inactivityTimer) clearTimeout(inactivityTimer);
          if (maxTimer) clearTimeout(maxTimer);
          const pq = pendingQuestions.get(session.key);
          if (pq) {
            pendingQuestions.delete(session.key);
            onQuestion?.(null);
          }
        },
        finish(status) {
          if (settled) return;
          settled = true;
          this.cleanupTimers();
          activeTurns.delete(session.key);
          client.authStore?.clear?.();
          const limitNotices = limitTracker.getNotices();
          resolve({
            status,
            text: this.text,
            engineThreadId: threadId,
            engineTurnId: this.turnId,
            tools: this.tools,
            execs: this.execs,
            diffs: this.diffs,
            generatedPaths: this.generatedPaths,
            ...(limitNotices.length ? { limitNotices } : {}),
          });
        },
        finishWithError(errorMessage) {
          if (settled) return;
          settled = true;
          this.cleanupTimers();
          activeTurns.delete(session.key);
          client.authStore?.clear?.();
          const limitNotices = limitTracker.getNotices();
          resolve({
            status: this.aborted ? "aborted" : "error",
            text: this.text,
            engineThreadId: threadId,
            engineTurnId: this.turnId,
            tools: this.tools,
            execs: this.execs,
            diffs: this.diffs,
            generatedPaths: this.generatedPaths,
            ...(limitNotices.length ? { limitNotices } : {}),
            errorMessage: String(errorMessage || "Ошибка Codex"),
          });
        },
      };

      activeTurns.set(session.key, turnState);
      turnState.touchWatchdog();
      maxTimer = setTimeout(() => {
        turnState.finishWithError(effort === "persistent" ? "Превышена максимальная длительность хода (24ч)" : "Превышена максимальная длительность хода (2ч)");
      }, effort === "persistent" ? TURN_PERSISTENT_MAX_DURATION_MS : TURN_MAX_DURATION_MS);
      maxTimer.unref?.();

      onStatus?.("думает…");
      rpcCall(
        client,
        compact ? "thread/compact/start" : "turn/start",
        compact ? { threadId } : {
          threadId,
          input,
          cwd: workspaceEnv.cwd,
          approvalPolicy: "never",
          model,
          effort,
        },
        45_000
      )
        .then((res) => {
          if (res?.turn?.id) {
            turnState.turnId = res.turn.id;
          }
          if (turnState.aborted && turnState.turnId) {
            rpcCall(client, "turn/interrupt", { threadId, turnId: turnState.turnId }, 10_000).catch(
              () => {}
            );
          }
        })
        .catch((err) => {
          turnState.finishWithError(err?.message || "Не удалось запустить ход Codex");
        });
    });
  }

  async function abortTurn(sessionKey) {
    const turn = activeTurns.get(String(sessionKey));
    if (!turn) return false;
    turn.aborted = true;
    const pq = pendingQuestions.get(String(sessionKey));
    if (pq) {
      pendingQuestions.delete(String(sessionKey));
      try {
        if (pq.kind === "mcp_elicitation") {
          sendRaw(pq.client, { id: pq.rpcId, result: { action: "cancel" } });
        } else {
          sendRaw(pq.client, { id: pq.rpcId, result: { answers: {} } });
        }
      } catch {}
      turn.onQuestion?.(null);
    }
    const client = clients.get(turn.clientKey);
    if (client && !client.closed && turn.turnId) {
      await rpcCall(
        client,
        "turn/interrupt",
        { threadId: turn.threadId, turnId: turn.turnId },
        10_000
      ).catch(() => {});
    }
    setTimeout(() => {
      if (activeTurns.get(String(sessionKey)) === turn) {
        turn.finish("aborted");
      }
    }, 3500).unref?.();
    return true;
  }

  async function answerQuestion(sessionKey, { answers = [], action = "accept" } = {}) {
    const pq = pendingQuestions.get(String(sessionKey));
    if (!pq) return { ok: false, mode: "fallback" };
    pendingQuestions.delete(String(sessionKey));
    pq.turn.resumeWatchdog();
    pq.turn.onQuestion?.(null);

    if (action !== "accept") {
      if (pq.kind === "mcp_elicitation") {
        sendRaw(pq.client, { id: pq.rpcId, result: { action: "cancel" } });
      } else {
        sendRaw(pq.client, { id: pq.rpcId, result: { answers: {} } });
      }
      return { ok: true, mode: "rpc" };
    }

    if (pq.kind === "codex_user_input") {
      const answerMap = {};
      pq.questions.forEach((q, idx) => {
        const a = answers[idx] || {};
        const selected = Array.isArray(a.selected)
          ? a.selected.map(String)
          : a.selected
            ? [String(a.selected)]
            : [];
        if (a.otherChecked && a.otherText) selected.push(String(a.otherText).trim());
        answerMap[q.key] = { answers: selected };
      });
      sendRaw(pq.client, { id: pq.rpcId, result: { answers: answerMap } });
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

  async function forkSession({ sourceSession, lastTurnId = "", workspaceEnv }) {
    if (!sourceSession.engineThreadId) {
      return { engineThreadId: "" };
    }
    const client = await ensureClient(sourceSession, workspaceEnv);
    const config = buildThreadConfig(workspaceEnv, { tokenFile: client.authStore?.guestFile || MCP_AUTH_GUEST_FILE });
    const res = await rpcCall(
      client,
      "thread/fork",
      {
        threadId: sourceSession.engineThreadId,
        ...(lastTurnId ? { lastTurnId } : {}),
        model: stripModelPrefix(sourceSession.model),
        cwd: workspaceEnv.cwd,
        approvalPolicy: "never",
        sandbox: sourceSession.readOnly ? "read-only" : workspaceEnv?.unsandboxed ? "danger-full-access" : "workspace-write",
        ...(config ? { config } : {}),
        excludeTurns: true,
      },
      30_000
    );
    return { engineThreadId: String(res?.thread?.id || "") };
  }

  async function rewindSession({ session, beforeTurnId = "", workspaceEnv }) {
    if (!session.engineThreadId) return { ok: true };
    if (!beforeTurnId) {
      // Rewound before the very first turn — reset engine thread cleanly
      return { ok: true, resetThread: true };
    }
    const client = await ensureClient(session, workspaceEnv);
    await rpcCall(
      client,
      "thread/revert",
      {
        threadId: session.engineThreadId,
        beforeTurnId,
      },
      25_000
    );
    return { ok: true, resetThread: false };
  }

  async function probeSystemRpc(method, params = {}) {
    return new Promise((resolve, reject) => {
      const proc = spawn(codexBin, ["app-server"], {
        stdio: ["pipe", "pipe", "pipe"],
        env: { ...process.env, NO_COLOR: "1" },
      });
      let done = false;
      const finish = (err, val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          proc.kill("SIGTERM");
        } catch {}
        if (err) reject(err);
        else resolve(val);
      };
      const timer = setTimeout(() => finish(new Error(`Codex ${method} timed out`)), 12_000);
      timer.unref?.();
      proc.once("error", (err) => finish(err));
      proc.stdin.on("error", () => {});
      const rl = readline.createInterface({ input: proc.stdout });
      rl.on("line", (line) => {
        try {
          const m = JSON.parse(line);
          if (m.id === 1) {
            if (m.error) return finish(new Error(m.error.message || "init failed"));
            proc.stdin.write(JSON.stringify({ method: "initialized" }) + "\n");
            proc.stdin.write(JSON.stringify({ id: 2, method, params }) + "\n");
          } else if (m.id === 2) {
            if (m.error) return finish(new Error(m.error.message || `${method} failed`));
            finish(null, m.result);
          }
        } catch {}
      });
      proc.stdin.write(
        JSON.stringify({
          id: 1,
          method: "initialize",
          params: {
            clientInfo: { name: "amadeus-probe", version: "3.0.0" },
            capabilities: { experimentalApi: true },
          },
        }) + "\n"
      );
    });
  }

  function formatCodexLimitsFromSnapshot(snap) {
    const windows = [];
    for (const w of [snap?.primary, snap?.secondary]) {
      if (!w || typeof w !== "object") continue;
      const used = Math.max(0, Math.min(100, Math.round(Number(w.usedPercent ?? 0))));
      const resetSec = Number(w.resetsAt || 0);
      windows.push({
        label: formatWindowLabel(w.windowDurationMins),
        usedPercent: used,
        remainingPercent: 100 - used,
        resetAt: resetSec > 1e12 ? resetSec : resetSec > 0 ? resetSec * 1000 : 0,
      });
    }
    return {
      ok: true,
      updatedAt: Date.now(),
      providers: [
        {
          provider: "openai",
          displayName: "Codex",
          plan: String(snap?.planType || ""),
          windows,
        },
      ],
    };
  }

  async function listModels({ force = false } = {}) {
    const FALLBACK_MODELS = [
      {
        id: "openai/gpt-6.3-astra",
        shortId: "gpt-6.3-astra",
        name: "GPT-6.3-Astra",
        provider: "openai",
        engine: "codex",
        reasoning: true,
        thinkingOptions: ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"],
        inputModalities: ["text", "image", "audio"],
        isDefault: true,
      },
    ];
    if (!isAvailable()) return FALLBACK_MODELS;
    const now = Date.now();
    if (!force && modelsCache.list && now - modelsCache.at < 5 * 60 * 1000) {
      return modelsCache.list;
    }
    if (modelsCache.inFlight) return modelsCache.inFlight;

    modelsCache.inFlight = (async () => {
      try {
        // Reuse any live client if available; otherwise run lightweight one-shot probe
        const anyClient = [...clients.values()].find((c) => !c.closed);
        const res = anyClient
          ? await rpcCall(anyClient, "model/list", {}, 10_000)
          : await probeSystemRpc("model/list", {});
        const data = Array.isArray(res?.data) ? res.data : [];
        const hasServerDefault = data.some((m) => m && m.id && !m.hidden && m.isDefault);
        const mapped = data
          .filter((m) => m && m.id && !m.hidden)
          .map((m) => {
            const efforts = Array.isArray(m.supportedReasoningEfforts)
              ? m.supportedReasoningEfforts.map((e) => e.reasoningEffort).filter(Boolean)
              : ["low", "medium", "high", "xhigh"];
            return {
              id: `openai/${m.id}`,
              shortId: m.id,
              name: m.displayName || m.id,
              provider: "openai",
              engine: "codex",
              reasoning: efforts.length > 0,
              thinkingOptions: efforts.length ? efforts : ["low", "medium", "high"],
              inputModalities: Array.isArray(m.inputModalities) ? m.inputModalities.map(String) : ["text", "image"],
              isDefault: Boolean(m.isDefault || (!hasServerDefault && m.id === "gpt-6.3-astra")),
            };
          });
        if (mapped.length > 0) {
          modelsCache = { at: Date.now(), list: mapped, inFlight: null };
          return mapped;
        }
      } catch {}
      modelsCache.inFlight = null;
      return modelsCache.list || FALLBACK_MODELS;
    })();

    return modelsCache.inFlight;
  }

  async function getRateLimits({ force = false } = {}) {
    if (!isAvailable()) {
      return { ok: false, updatedAt: Date.now(), providers: [], error: "codex не установлен" };
    }
    const now = Date.now();
    if (!force && limitsCache.data && now - limitsCache.at < 2 * 60 * 1000) {
      return limitsCache.data;
    }
    if (limitsCache.inFlight) return limitsCache.inFlight;

    limitsCache.inFlight = (async () => {
      try {
        const anyClient = [...clients.values()].find((c) => !c.closed);
        const res = anyClient
          ? await rpcCall(anyClient, "account/rateLimits/read", undefined, 10_000)
          : await probeSystemRpc("account/rateLimits/read", undefined);
        const formatted = formatCodexLimitsFromSnapshot(res?.rateLimits || {});
        limitsCache = { at: Date.now(), data: formatted, inFlight: null };
        return formatted;
      } catch (err) {
        limitsCache.inFlight = null;
        if (limitsCache.data) return limitsCache.data;
        return {
          ok: false,
          updatedAt: Date.now(),
          providers: [],
          error: err?.message || "не удалось получить лимиты codex",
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
    name: "codex",
    pauseWatchdog(sessionKey) {
      activeTurns.get(String(sessionKey))?.pauseWatchdog?.();
    },
    resumeWatchdog(sessionKey) {
      activeTurns.get(String(sessionKey))?.resumeWatchdog?.();
    },
    isAvailable,
    listModels,
    getRateLimits,
    runTurn,
    abortTurn,
    answerQuestion,
    forkSession,
    rewindSession,
    readContextUsage,
    shutdownAll,
  };
}
