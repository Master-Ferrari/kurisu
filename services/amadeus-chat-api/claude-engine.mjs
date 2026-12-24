import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";

import { computeUnifiedDiff, enrichDiffEntries, mergeDiffEntries } from "./diff-utils.mjs";
import { createCheckpointThrottle, createTurnLimitTracker } from "./node-wire.mjs";
import {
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

const DEFAULT_CLAUDE_BIN =
  process.env.AMADEUS_CLAUDE_BIN || path.join(os.homedir(), ".local", "bin", "claude");
const IDLE_SHUTDOWN_MS = 20 * 60 * 1000;
const DIALOG_IDLE_SHUTDOWN_MS = 5 * 60 * 1000;
const RPC_INIT_TIMEOUT_MS = 25_000;
const TURN_INACTIVITY_MS = 12 * 60 * 1000;
const TURN_MAX_DURATION_MS = 2 * 60 * 60 * 1000;
const MAX_INLINE_IMAGE_BYTES = 10 * 1024 * 1024;
const INLINE_IMAGE_MIMES = new Set(["image/png", "image/jpeg", "image/gif", "image/webp"]);
const READ_ONLY_DISALLOWED_TOOLS = ["Bash", "Edit", "Write", "MultiEdit", "NotebookEdit"];
const READ_ONLY_DENIED_SET = new Set(READ_ONLY_DISALLOWED_TOOLS.map((t) => t.toLowerCase()));

const FALLBACK_MODELS = [
  {
    id: "claude/claude-opus-5-6",
    shortId: "claude-opus-5-6",
    name: "Opus",
    provider: "anthropic",
    engine: "claude",
    reasoning: true,
    thinkingOptions: ["low", "medium", "high", "xhigh", "max"],
    inputModalities: ["text", "image"],
    isDefault: true,
  },
  {
    id: "claude/claude-sonnet-5-6",
    shortId: "claude-sonnet-5-6",
    name: "Sonnet",
    provider: "anthropic",
    engine: "claude",
    reasoning: true,
    thinkingOptions: ["low", "medium", "high", "xhigh", "max"],
    inputModalities: ["text", "image"],
    isDefault: false,
  },
  {
    id: "claude/claude-haiku-5-5",
    shortId: "claude-haiku-5-5",
    name: "Haiku",
    provider: "anthropic",
    engine: "claude",
    reasoning: true,
    thinkingOptions: ["low", "medium", "high", "xhigh", "max"],
    inputModalities: ["text", "image"],
    isDefault: false,
  },
];

export function buildClaudeMcpConfig(workspaceEnv, { tokenFile = MCP_AUTH_GUEST_FILE } = {}) {
  const mcpServers = {};
  if (workspaceEnv?.mcpAmadeus) {
    mcpServers[workspaceEnv.mcpAmadeus.name] = {
      type: "stdio",
      command: workspaceEnv.mcpAmadeus.command,
      args: workspaceEnv.mcpAmadeus.args,
      env: sanitizeMcpEnv(workspaceEnv.mcpAmadeus.envMap, {
        tokenFile,
        tokenKey: workspaceEnv.mcpAmadeus.name,
      }),
    };
  }
  if (workspaceEnv?.mcpPc) {
    mcpServers[workspaceEnv.mcpPc.name] = {
      type: "stdio",
      command: workspaceEnv.mcpPc.command,
      args: workspaceEnv.mcpPc.args,
      env: sanitizeMcpEnv(workspaceEnv.mcpPc.envMap, {
        tokenFile,
        tokenKey: workspaceEnv.mcpPc.name,
      }),
    };
  }
  if (Array.isArray(workspaceEnv?.mcpUser)) {
    for (const m of workspaceEnv.mcpUser) {
      if (!m?.name || mcpServers[m.name]) continue;
      mcpServers[m.name] = {
        type: "stdio",
        command: m.command,
        args: m.args,
        env: sanitizeMcpEnv(m.envMap, { tokenFile, tokenKey: m.name }),
      };
    }
  }
  return { mcpServers };
}

export function normalizeClaudeEffort(thinkingLevel) {
  const lv = String(thinkingLevel || "medium").trim().toLowerCase();
  if (lv === "off" || lv === "minimal" || lv === "low") return "low";
  if (lv === "medium") return "medium";
  if (lv === "high") return "high";
  if (lv === "xhigh") return "xhigh";
  if (lv === "max" || lv === "ultra" || lv === "persistent") return "max";
  return "medium";
}

function stripModelPrefix(modelId) {
  const raw = String(modelId || "").trim();
  if (!raw || raw.startsWith("agy/") || raw.startsWith("openai/")) return "";
  return raw.replace(/^(?:claude|anthropic)\//i, "");
}

function parseTimestampMs(raw) {
  if (raw === null || raw === undefined || raw === "") return 0;
  if (typeof raw === "number") {
    if (!Number.isFinite(raw) || raw <= 0) return 0;
    return raw > 1e12 ? Math.round(raw) : Math.round(raw * 1000);
  }
  const s = String(raw).trim();
  if (!s) return 0;
  if (/^\d+(?:\.\d+)?$/.test(s)) {
    const n = Number(s);
    if (!Number.isFinite(n) || n <= 0) return 0;
    return n > 1e12 ? Math.round(n) : Math.round(n * 1000);
  }
  const parsed = Date.parse(s);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
}

function normalizeUtilizationPct(raw) {
  const n = Number(raw);
  if (!Number.isFinite(n)) return null;
  const pct = n >= 0 && n <= 1 ? n * 100 : n;
  return Math.max(0, Math.min(100, Math.round(pct)));
}

function formatRateLimitWindowLabel(rawType) {
  const s = String(rawType || "").trim().toLowerCase();
  if (!s) return "квота";
  if (s === "five_hour" || s === "fivehour" || s === "5h" || s === "session") return "5ч";
  if (s === "seven_day" || s === "sevenday" || s === "7d" || s === "weekly") return "7д";
  if (s === "seven_day_opus" || s === "opus") return "7д opus";
  if (s === "seven_day_sonnet" || s === "sonnet") return "7д sonnet";
  if (s === "seven_day_oauth_apps") return "7д oauth";
  if (s === "overage" || s === "extra_usage") return "сверх лимита";
  return s.replace(/_/g, " ");
}

export function formatClaudeLimitsFromUsage(usageResp, liveWindowsMap = null) {
  const windowsByKey = new Map();
  const pushWindow = (key, entry) => {
    if (!entry || typeof entry !== "object") return;
    const rawUtil =
      entry.utilization ?? entry.usedPercent ?? entry.used_percent ?? entry.percentUsed ?? null;
    const used = normalizeUtilizationPct(rawUtil);
    if (used === null) return;
    const resetAt = parseTimestampMs(
      entry.resets_at ?? entry.resetsAt ?? entry.reset_at ?? entry.resetAt ?? 0
    );
    const k = String(key || entry.rateLimitType || entry.type || entry.label || windowsByKey.size);
    windowsByKey.set(k, {
      label: formatRateLimitWindowLabel(entry.label || entry.rateLimitType || key),
      usedPercent: used,
      remainingPercent: 100 - used,
      resetAt,
    });
  };

  if (liveWindowsMap && typeof liveWindowsMap.entries === "function") {
    for (const [k, v] of liveWindowsMap.entries()) pushWindow(k, v);
  }

  const rl = usageResp?.rate_limits ?? usageResp?.rateLimits ?? null;
  if (Array.isArray(rl)) {
    for (const item of rl) {
      pushWindow(item?.rateLimitType || item?.type || item?.label, item);
    }
  } else if (rl && typeof rl === "object") {
    for (const [k, v] of Object.entries(rl)) {
      if (v && typeof v === "object") pushWindow(k, v);
    }
  }

  const order = ["5ч", "7д", "7д sonnet", "7д opus"];
  const windows = [...windowsByKey.values()].sort((a, b) => {
    const ia = order.indexOf(a.label);
    const ib = order.indexOf(b.label);
    if (ia >= 0 || ib >= 0) return (ia < 0 ? 99 : ia) - (ib < 0 ? 99 : ib);
    return a.label.localeCompare(b.label);
  });

  const plan = String(usageResp?.subscription_type || usageResp?.subscriptionType || "").trim();
  const hasLimits = windows.length > 0;
  if (!hasLimits && usageResp?.rate_limits_available === false) {
    return {
      ok: false,
      updatedAt: Date.now(),
      providers: [],
      error: plan ? `лимиты недоступны (${plan})` : "claude не авторизован или лимиты недоступны",
    };
  }

  return {
    ok: true,
    updatedAt: Date.now(),
    providers: [
      {
        provider: "anthropic",
        displayName: "Claude",
        plan,
        windows,
      },
    ],
  };
}

export function parseClaudeStructuredPatch(hunks) {
  if (!Array.isArray(hunks) || !hunks.length) {
    return { added: 0, removed: 0, lines: [], truncated: false };
  }
  const lines = [];
  let added = 0;
  let removed = 0;
  for (const h of hunks) {
    if (!h || !Array.isArray(h.lines)) continue;
    let oldLine = Number(h.oldStart || 1);
    let newLine = Number(h.newStart || 1);
    for (const raw of h.lines) {
      const l = String(raw ?? "");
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
    if (lines.length >= 260) break;
  }
  return { added, removed, lines, truncated: lines.length >= 260 };
}

export function extractQuestionsFromAskUser(input) {
  const list = Array.isArray(input?.questions) ? input.questions : [];
  return list
    .filter((q) => q && typeof q.question === "string" && q.question.trim())
    .map((q) => {
      const question = q.question.trim();
      const opts = Array.isArray(q.options) ? q.options : [];
      const parsedOpts = opts
        .map((o) => {
          if (typeof o === "string") {
            const label = o.trim();
            return label ? { display: label, value: label } : null;
          }
          const label = String(o?.label || "").trim();
          const desc = String(o?.description || "").trim();
          if (!label) return null;
          const display =
            desc && desc.toLowerCase() !== label.toLowerCase() ? `${label} — ${desc}` : label;
          return { display, value: label };
        })
        .filter(Boolean);
      return {
        key: question,
        question,
        multiSelect: Boolean(q.multiSelect),
        options: parsedOpts.map((o) => o.display),
        optionValues: parsedOpts.map((o) => o.value),
        allowOther: true,
      };
    });
}

function parseMcpToolName(name) {
  const s = String(name || "");
  if (!s.startsWith("mcp__")) return null;
  const rest = s.slice(5);
  const idx = rest.indexOf("__");
  if (idx <= 0) return null;
  return { server: rest.slice(0, idx), tool: rest.slice(idx + 2) };
}

function extractTextFromToolResultContent(content) {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => {
        if (typeof c === "string") return c;
        if (c?.type === "text" && typeof c.text === "string") return c.text;
        return "";
      })
      .filter(Boolean)
      .join("\n");
  }
  return "";
}

function extractTodoSteps(todos) {
  if (!Array.isArray(todos) || !todos.length) return [];
  return todos
    .filter((t) => t && typeof (t.content || t.title || t.subject) === "string")
    .map((t) => {
      const rawStatus = String(t.status || "pending").toLowerCase();
      const status =
        rawStatus === "completed" || rawStatus === "done"
          ? "done"
          : rawStatus === "in_progress" || rawStatus === "inprogress"
            ? "in_progress"
            : rawStatus === "skipped"
              ? "skipped"
              : rawStatus === "failed"
                ? "failed"
                : "pending";
      return {
        title: String(t.content || t.title || t.subject).trim(),
        status,
      };
    })
    .filter((s) => s.title);
}

function mapModelsFromInit(initResp) {
  const list = Array.isArray(initResp?.models) ? initResp.models : [];
  if (!list.length) return [];
  const defaultEntry = list.find((m) => m && m.value === "default");
  const defaultResolved = String(defaultEntry?.resolvedModel || "").trim();
  const seen = new Set();
  const out = [];
  for (const m of list) {
    if (!m || !m.value || m.value === "default") continue;
    const shortId = String(m.resolvedModel || m.value).trim();
    if (!shortId || seen.has(shortId)) continue;
    seen.add(shortId);
    const efforts =
      Array.isArray(m.supportedEffortLevels) && m.supportedEffortLevels.length
        ? m.supportedEffortLevels.map(String)
        : ["low", "medium", "high", "xhigh", "max"];
    out.push({
      id: `claude/${shortId}`,
      shortId,
      name: String(m.displayName || shortId),
      provider: "anthropic",
      engine: "claude",
      reasoning: m.supportsEffort !== false,
      thinkingOptions: efforts,
      inputModalities: ["text", "image"],
      isDefault: Boolean(defaultResolved && shortId === defaultResolved),
    });
  }
  if (out.length && !out.some((m) => m.isDefault)) {
    out[0].isDefault = true;
  }
  return out;
}

function usageContextTokens(usage) {
  if (!usage || typeof usage !== "object") return null;
  const input = Number(usage.input_tokens || 0);
  const cacheCreate = Number(usage.cache_creation_input_tokens || 0);
  const cacheRead = Number(usage.cache_read_input_tokens || 0);
  const total = input + cacheCreate + cacheRead;
  return Number.isSafeInteger(total) && total > 0 ? total : null;
}

function readClaudeTranscriptUsage(sessionId) {
  if (!sessionId || !/^[a-z0-9_-]{8,128}$/i.test(String(sessionId))) return null;
  const projectsDir = path.join(
    process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), ".claude"),
    "projects"
  );
  if (!fs.existsSync(projectsDir)) return null;
  const targetName = `${sessionId}.jsonl`;
  let filePath = "";
  try {
    for (const dir of fs.readdirSync(projectsDir)) {
      const candidate = path.join(projectsDir, dir, targetName);
      if (fs.existsSync(candidate)) {
        filePath = candidate;
        break;
      }
    }
  } catch {
    return null;
  }
  if (!filePath) return null;
  try {
    const stat = fs.statSync(filePath);
    const readSize = Math.min(stat.size, 256 * 1024);
    const buf = Buffer.alloc(readSize);
    const fd = fs.openSync(filePath, "r");
    try {
      fs.readSync(fd, buf, 0, readSize, stat.size - readSize);
    } finally {
      fs.closeSync(fd);
    }
    const lines = buf.toString("utf8").split("\n").reverse();
    for (const line of lines) {
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch {
        continue;
      }
      if (rec?.type === "assistant" && rec?.message?.usage) {
        const used = usageContextTokens(rec.message.usage);
        if (used !== null) {
          return {
            contextUsed: used,
            contextLimit: 200_000,
            reportedAt: Date.parse(rec.timestamp || "") || Date.now(),
          };
        }
      }
    }
  } catch {}
  return null;
}

export function createClaudeEngine({
  claudeBin = DEFAULT_CLAUDE_BIN,
  bwrapBin = DEFAULT_BWRAP_BIN,
  userBase = DEFAULT_USER_BASE,
  onSubagentEvent: onGlobalSubagentEvent = null,
  onSessionTitle = null,
} = {}) {
  /** @type {Map<string, object>} clientKey -> live claude stream-json client */
  const clients = new Map();
  /** @type {Map<string, object>} sessionKey -> active turn state */
  const activeTurns = new Map();
  /** @type {Map<string, object>} sessionKey -> pending AskUserQuestion */
  const pendingQuestions = new Map();

  let modelsCache = { at: 0, list: null, inFlight: null };
  let limitsCache = { at: 0, data: null, inFlight: null };
  const liveRateLimitWindows = new Map();

  function isAvailable() {
    if (claudeBin === "claude") return true;
    try {
      fs.accessSync(claudeBin, fs.constants.X_OK);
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
    client.closed = true;
    client.authStore?.dispose?.();
    if (client.idleTimer) clearTimeout(client.idleTimer);
    for (const [, pending] of client.pendingControl) {
      clearTimeout(pending.timer);
      pending.reject(new Error(`Claude process closed (${reason})`));
    }
    client.pendingControl.clear();
    try {
      client.proc.stdin.end();
    } catch {}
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
    }, client.dialog ? DIALOG_IDLE_SHUTDOWN_MS : IDLE_SHUTDOWN_MS);
    client.idleTimer.unref?.();
  }

  function sendRaw(client, obj) {
    if (client.closed) throw new Error("Claude process is not running");
    client.proc.stdin.write(JSON.stringify(obj) + "\n");
  }

  function sendControlRequest(client, request, timeoutMs = 20_000) {
    return new Promise((resolve, reject) => {
      if (client.closed) return reject(new Error("Claude process is closed"));
      const requestId = `ctrl_${client.nextControlId++}`;
      const timer = setTimeout(() => {
        client.pendingControl.delete(requestId);
        reject(new Error(`Claude control ${request?.subtype || ""} timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      client.pendingControl.set(requestId, { resolve, reject, timer });
      try {
        sendRaw(client, { type: "control_request", request_id: requestId, request });
      } catch (err) {
        clearTimeout(timer);
        client.pendingControl.delete(requestId);
        reject(err);
      }
    });
  }

  function sendControlResponse(client, requestId, responsePayload) {
    try {
      sendRaw(client, {
        type: "control_response",
        response: {
          subtype: "success",
          request_id: requestId,
          response: responsePayload,
        },
      });
    } catch {}
  }

  function findActiveTurnByClient(clientKey) {
    for (const t of activeTurns.values()) {
      if (t.clientKey === clientKey) return t;
    }
    return null;
  }

  function handleControlRequest(client, msg) {
    const requestId = String(msg.request_id || "");
    const req = msg.request || {};
    const subtype = String(req.subtype || "");
    const turn = findActiveTurnByClient(client.clientKey);

    if (subtype === "can_use_tool") {
      const toolName = String(req.tool_name || "");
      const input = req.input && typeof req.input === "object" ? req.input : {};

      if (toolName === "AskUserQuestion" && turn) {
        const questions = extractQuestionsFromAskUser(input);
        if (questions.length > 0) {
          turn.pauseWatchdog();
          const qId = `cld_q_${requestId}`;
          pendingQuestions.set(turn.sessionKey, {
            requestId,
            client,
            turn,
            questionId: qId,
            questions,
            originalInput: input,
          });
          turn.onQuestion?.({ id: qId, isElicitation: true, questions });
          return;
        }
        sendControlResponse(client, requestId, {
          behavior: "allow",
          updatedInput: { ...input, answers: {} },
        });
        return;
      }

      if (turn?.readOnly && READ_ONLY_DENIED_SET.has(toolName.toLowerCase())) {
        sendControlResponse(client, requestId, {
          behavior: "deny",
          message: "Режим только чтения: изменение файлов и выполнение команд отключены.",
        });
        return;
      }

      sendControlResponse(client, requestId, {
        behavior: "allow",
        updatedInput: input,
      });
      return;
    }

    sendRaw(client, {
      type: "control_response",
      response: {
        subtype: "error",
        request_id: requestId,
        error: `Unsupported control request: ${subtype}`,
      },
    });
  }

  function handleStreamMessage(client, msg) {
    touchIdleTimer(client.clientKey);
    if (!msg || typeof msg !== "object") return;

    if (msg.type === "control_response") {
      const resp = msg.response || {};
      const reqId = String(resp.request_id || "");
      const pending = client.pendingControl.get(reqId);
      if (!pending) return;
      clearTimeout(pending.timer);
      client.pendingControl.delete(reqId);
      if (resp.subtype === "error") {
        pending.reject(new Error(String(resp.error || "Claude control error")));
      } else {
        pending.resolve(resp.response || {});
      }
      return;
    }

    if (msg.type === "control_request") {
      handleControlRequest(client, msg);
      return;
    }

    if (msg.type === "rate_limit_event" && msg.rate_limit_info) {
      const info = msg.rate_limit_info;
      const key = String(info.rateLimitType || info.type || "default");
      liveRateLimitWindows.set(key, info);
      limitsCache = {
        at: Date.now(),
        data: formatClaudeLimitsFromUsage(
          { subscription_type: client.subscriptionType || "" },
          liveRateLimitWindows
        ),
        inFlight: null,
      };
      return;
    }

    const turn = findActiveTurnByClient(client.clientKey);
    if (!turn) return;
    turn.touchWatchdog();

    if (typeof msg.session_id === "string" && msg.session_id) {
      if (!turn.sessionId) {
        turn.sessionId = msg.session_id;
        client.sessionId = msg.session_id;
        turn.onThreadReady?.({ engineThreadId: msg.session_id, engineCwd: turn.cwd });
      }
    }

    if (msg.type === "system") {
      const sub = String(msg.subtype || "");
      if (sub === "init") {
        if (msg.session_id) {
          turn.sessionId = msg.session_id;
          client.sessionId = msg.session_id;
          turn.onThreadReady?.({ engineThreadId: msg.session_id, engineCwd: turn.cwd });
        }
        return;
      }
      if (sub === "status") {
        if (msg.status === "compacting") {
          turn.compaction = { before: turn.contextUsed, after: null };
          turn.compactionConfirmed = false;
          turn.onStatus?.("сжатие контекста…");
        }
        return;
      }
      if (sub === "compact_boundary") {
        const preTokens = Number(msg.compact_metadata?.pre_tokens || 0) || turn.contextUsed;
        if (!turn.compactionConfirmed) {
          turn.compactionConfirmed = true;
          turn.onPromptContext?.(null);
          if (!turn.compact) {
            turn.onCompaction?.({ before: preTokens, after: null });
            turn.contextUsed = null;
          }
        }
        turn.compaction = null;
        return;
      }
      if (sub === "task_started" && msg.task_id) {
        const subId = String(msg.task_id);
        turn.onSubagentEvent?.({
          action: "upsert",
          subagent: {
            id: subId,
            externalId: subId,
            parentId: turn.sessionId || "",
            engine: "claude",
            role: String(msg.task_type || "subagent"),
            status: "running",
            statusExact: true,
            taskPreview: String(msg.description || "").trim(),
          },
        });
        return;
      }
      if (sub === "task_notification" && msg.task_id) {
        const subId = String(msg.task_id);
        const st =
          msg.status === "completed"
            ? "done"
            : msg.status === "failed"
              ? "errored"
              : "stopped";
        turn.onSubagentEvent?.({
          action: "upsert",
          subagent: {
            id: subId,
            externalId: subId,
            parentId: turn.sessionId || "",
            engine: "claude",
            status: st,
            statusExact: true,
            ...(msg.summary ? { lastMessage: String(msg.summary) } : {}),
          },
        });
        return;
      }
      return;
    }

    // Ignore subagent stream events for main response text
    if (msg.parent_tool_use_id) {
      return;
    }

    if (msg.type === "stream_event" && msg.event) {
      const ev = msg.event;
      if (ev.type === "message_start" && ev.message) {
        const mid = String(ev.message.id || `seg_${++turn.segmentSeq}`);
        turn.currentMessageId = mid;
        if (ev.message.usage) {
          const used = usageContextTokens(ev.message.usage);
          if (used !== null) {
            turn.contextUsed = used;
            turn.inputTokens += Number(ev.message.usage.input_tokens || 0);
            turn.onTokenUsage?.({
              contextUsed: used,
              contextLimit: turn.contextLimit || 200_000,
              inputTokens: Number(ev.message.usage.input_tokens || 0),
              outputTokens: Number(ev.message.usage.output_tokens || 0),
            });
          }
        }
        return;
      }
      if (ev.type === "content_block_start" && ev.content_block) {
        const cb = ev.content_block;
        if (cb.type === "tool_use" && cb.name) {
          const mcp = parseMcpToolName(cb.name);
          if (mcp) {
            const label = `${mcp.server}:${mcp.tool}`;
            turn.recordTool(label);
            turn.onStatus?.(`инструмент: ${label}`);
          } else if (cb.name === "Bash") {
            turn.recordTool("bash");
            turn.onStatus?.("выполняет команду…");
          } else if (cb.name === "Edit" || cb.name === "Write" || cb.name === "MultiEdit" || cb.name === "NotebookEdit") {
            turn.recordTool(cb.name.toLowerCase());
            turn.onStatus?.("обновляет файлы…");
          } else if (cb.name === "WebSearch" || cb.name === "WebFetch") {
            turn.recordTool(cb.name === "WebSearch" ? "web_search" : "web_fetch");
            turn.onStatus?.("ищет в сети…");
          } else if (cb.name === "Task" || cb.name === "Agent") {
            turn.recordTool("subagent");
            turn.onStatus?.("работает субагент…");
          } else if (cb.name !== "TodoWrite" && cb.name !== "AskUserQuestion") {
            turn.recordTool(cb.name.toLowerCase());
            turn.onStatus?.(`инструмент: ${cb.name}`);
          }
        }
        return;
      }
      if (ev.type === "content_block_delta" && ev.delta) {
        if (ev.delta.type === "text_delta" && typeof ev.delta.text === "string") {
          const mid = turn.currentMessageId || "default";
          const prev = turn.messageItems.get(mid) || "";
          turn.messageItems.set(mid, prev + ev.delta.text);
          turn.rebuildText();
          turn.onDelta?.(turn.text);
        } else if (ev.delta.type === "thinking_delta" && typeof ev.delta.thinking === "string") {
          turn.reasoningSummary = (turn.reasoningSummary + ev.delta.thinking).slice(-300);
          const lastLine = turn.reasoningSummary.split(/\r?\n/).pop()?.trim();
          if (lastLine && !turn.text) {
            turn.onStatus?.(lastLine.slice(0, 120));
          }
        }
        return;
      }
      if (ev.type === "message_delta" && ev.usage) {
        const outTok = Number(ev.usage.output_tokens || 0);
        if (outTok > 0) {
          turn.outputTokens += outTok;
        }
      }
      return;
    }

    if (msg.type === "assistant" && msg.message) {
      const m = msg.message;
      const mid = String(m.id || turn.currentMessageId || `seg_${++turn.segmentSeq}`);
      if (m.usage) {
        const used = usageContextTokens(m.usage);
        if (used !== null) {
          turn.contextUsed = used;
          turn.onTokenUsage?.({
            contextUsed: used,
            contextLimit: turn.contextLimit || 200_000,
            inputTokens: Number(m.usage.input_tokens || 0),
            outputTokens: Number(m.usage.output_tokens || 0),
          });
        }
      }
      const blocks = Array.isArray(m.content) ? m.content : [];
      const textParts = [];
      for (const b of blocks) {
        if (!b || typeof b !== "object") continue;
        if (b.type === "text" && typeof b.text === "string") {
          textParts.push(b.text);
        } else if (b.type === "tool_use" && b.id && b.name) {
          const input = b.input && typeof b.input === "object" ? b.input : {};
          turn.pendingTools.set(String(b.id), { name: String(b.name), input });
          const mcp = parseMcpToolName(b.name);
          if (mcp) {
            const label = `${mcp.server}:${mcp.tool}`;
            turn.recordTool(label);
            turn.onStatus?.(`инструмент: ${label}`);
            if (mcp.server === "amadeus" && mcp.tool === "update_steps" && Array.isArray(input.steps)) {
              turn.onSteps?.(input.steps);
            }
          } else if (b.name === "Bash") {
            turn.recordTool("bash");
            turn.onStatus?.(`выполняет: ${String(input.command || "").trim().slice(0, 72)}`);
          } else if (b.name === "TodoWrite") {
            const steps = extractTodoSteps(input.todos);
            if (steps.length) turn.onSteps?.(steps);
          } else if (b.name === "Task" || b.name === "Agent") {
            turn.recordTool("subagent");
            turn.onStatus?.("работает субагент…");
            turn.onSubagentEvent?.({
              action: "upsert",
              subagent: {
                id: String(b.id),
                externalId: String(b.id),
                parentId: turn.sessionId || "",
                engine: "claude",
                role: String(input.subagent_type || input.name || "agent").trim(),
                typeName: String(input.subagent_type || "").trim(),
                model: String(input.model || "").trim(),
                status: "running",
                statusExact: true,
                taskPreview: String(input.description || input.prompt || "").trim().slice(0, 240),
              },
            });
          } else if (b.name === "Edit" || b.name === "Write" || b.name === "MultiEdit" || b.name === "NotebookEdit") {
            turn.recordTool(b.name.toLowerCase());
            turn.onStatus?.("обновляет файлы…");
          } else if (b.name === "WebSearch" || b.name === "WebFetch") {
            turn.recordTool(b.name === "WebSearch" ? "web_search" : "web_fetch");
            turn.onStatus?.("ищет в сети…");
          } else if (b.name !== "AskUserQuestion") {
            turn.recordTool(b.name.toLowerCase());
          }
        }
      }
      if (textParts.length) {
        const joined = textParts.join("");
        if (joined) {
          turn.messageItems.set(mid, joined);
          turn.rebuildText();
          turn.onDelta?.(turn.text);
        }
      }
      return;
    }

    if (msg.type === "user" && msg.message) {
      const blocks = Array.isArray(msg.message.content) ? msg.message.content : [];
      const tur = msg.tool_use_result && typeof msg.tool_use_result === "object" ? msg.tool_use_result : null;
      let changed = false;
      for (const b of blocks) {
        if (!b || b.type !== "tool_result" || !b.tool_use_id) continue;
        const call = turn.pendingTools.get(String(b.tool_use_id));
        if (!call) continue;
        turn.pendingTools.delete(String(b.tool_use_id));
        const resText = extractTextFromToolResultContent(b.content);

        if (call.name === "Bash") {
          const outText = tur && (tur.stdout !== undefined || tur.stderr !== undefined)
            ? [tur.stdout, tur.stderr].filter(Boolean).join("\n")
            : resText;
          turn.pushExec({
            command: String(call.input.command || ""),
            cwd: turn.cwd || "",
            exitCode: b.is_error ? (Number(tur?.exitCode ?? 1) || 1) : 0,
            output: String(outText || ""),
          });
          changed = true;
        } else if (
          call.name === "Edit" ||
          call.name === "Write" ||
          call.name === "MultiEdit" ||
          call.name === "NotebookEdit"
        ) {
          const filePath = String(
            tur?.filePath || call.input.file_path || call.input.notebook_path || ""
          ).trim();
          if (filePath && !b.is_error) {
            let diffObj;
            if (Array.isArray(tur?.structuredPatch) && tur.structuredPatch.length) {
              diffObj = parseClaudeStructuredPatch(tur.structuredPatch);
            } else if (call.name === "Edit") {
              diffObj = computeUnifiedDiff(
                String(call.input.old_string || ""),
                String(call.input.new_string || "")
              );
            } else if (call.name === "Write") {
              diffObj = computeUnifiedDiff("", String(call.input.content || ""));
            } else {
              diffObj = { added: 0, removed: 0, lines: [], truncated: false };
            }
            const status =
              tur?.type === "create" || (call.name === "Write" && tur?.type !== "update")
                ? "created"
                : "modified";
            const enriched = enrichDiffEntries(
              [{ path: filePath, status, ...diffObj }],
              { owner: client.owner, workspace: turn.workspace, mounts: turn.mounts, userBase }
            );
            turn.diffs = mergeDiffEntries([...turn.diffs, ...enriched]);
            changed = true;
          }
        } else if (call.name === "Task" || call.name === "Agent") {
          turn.onSubagentEvent?.({
            action: "upsert",
            subagent: {
              id: String(b.tool_use_id),
              externalId: String(tur?.agentId || b.tool_use_id),
              parentId: turn.sessionId || "",
              engine: "claude",
              status: b.is_error ? "errored" : "done",
              statusExact: true,
              ...(resText ? { lastMessage: resText.slice(0, 600) } : {}),
            },
          });
        } else {
          const mcp = parseMcpToolName(call.name);
          if (mcp && resText) {
            try {
              const parsed = JSON.parse(resText);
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
                changed = true;
              } else if (
                (mcp.tool === "exec" || mcp.tool === "amadeus_exec") &&
                (parsed?.stdout !== undefined || parsed?.exitCode !== undefined)
              ) {
                turn.pushExec({
                  command: String(call.input.command || ""),
                  cwd: "PC",
                  exitCode: parsed.exitCode ?? 0,
                  output: [parsed.stdout, parsed.stderr].filter(Boolean).join("\n"),
                });
                changed = true;
              }
            } catch {}
          }
        }
      }
      if (changed) turn.checkpoint?.();
      return;
    }

    if (msg.type === "result") {
      if (msg.modelUsage && typeof msg.modelUsage === "object") {
        for (const mu of Object.values(msg.modelUsage)) {
          const cw = Number(mu?.contextWindow || 0);
          if (cw > 0) {
            turn.contextLimit = cw;
            break;
          }
        }
      }
      if (msg.usage) {
        const used = turn.contextUsed ?? usageContextTokens(msg.usage);
        if (used !== null) {
          turn.onTokenUsage?.({
            contextUsed: used,
            contextLimit: turn.contextLimit || 200_000,
            inputTokens: Number(msg.usage.input_tokens || 0),
            outputTokens: Number(msg.usage.output_tokens || 0),
          });
        }
      }
      if (typeof msg.result === "string" && msg.result && !turn.text && !msg.is_error) {
        turn.messageItems.set("result", msg.result);
        turn.rebuildText();
        turn.onDelta?.(turn.text);
      }
      if (turn.aborted || msg.subtype === "interrupted") {
        turn.finish("aborted");
      } else if (msg.is_error) {
        const errDetail =
          (Array.isArray(msg.errors) && msg.errors.filter(Boolean).join("; ")) ||
          (typeof msg.result === "string" && msg.result) ||
          "Ошибка выполнения Claude";
        turn.finishWithError(errDetail);
      } else if (turn.compact && !turn.compactionConfirmed) {
        turn.finishWithError("движок не подтвердил сжатие");
      } else {
        turn.finish("complete");
      }
    }
  }

  let nextClientId = 0;

  async function spawnClient({
    ownerStr,
    session,
    workspaceEnv,
    model,
    effort,
    resumeSessionId = "",
    dialog = null,
    configKey = "",
    mountKey = "",
  }) {
    const { extraBindDirs = [], unsandboxed = false } = workspaceEnv || {};
    const sandboxed = willUseSandbox({
      owner: ownerStr,
      bwrapBin,
      sandboxEnabled: !unsandboxed && process.env.AMADEUS_SANDBOX !== "0",
    });
    const authStore = createMcpAuthStore({ sandboxed });
    const mcpConfig = buildClaudeMcpConfig(workspaceEnv, {
      tokenFile: authStore.guestFile || MCP_AUTH_GUEST_FILE,
    });

    const binArgs = [
      "-p",
      "--input-format",
      "stream-json",
      "--output-format",
      "stream-json",
      "--verbose",
      "--include-partial-messages",
      "--permission-prompt-tool",
      "stdio",
      "--permission-mode",
      "default",
      "--strict-mcp-config",
      "--mcp-config",
      JSON.stringify(mcpConfig),
    ];
    if (model) binArgs.push("--model", model);
    if (effort) binArgs.push("--effort", effort);
    if (resumeSessionId) binArgs.push("--resume", resumeSessionId);
    if (session?.readOnly) {
      binArgs.push("--disallowedTools", READ_ONLY_DISALLOWED_TOOLS.join(","));
    }

    const claudeDir = path.join(os.homedir(), ".claude");
    try {
      fs.mkdirSync(claudeDir, { recursive: true, mode: 0o700 });
    } catch {}

    const chdir = workspaceEnv?.cwd || "/repo";
    const spawnSpec = buildSandboxSpawn({
      owner: ownerStr,
      binPath: claudeBin,
      binArgs,
      authHomeSubdirs: [".claude", ".claude.json"],
      userBase,
      bwrapBin,
      extraBindDirs,
      extraRoBinds: sandboxed ? [{ host: authStore.hostDir, guest: authStore.guestDir }] : [],
      chdir,
      ...(unsandboxed ? { sandboxEnabled: false } : {}),
    });

    const proc = spawn(spawnSpec.command, spawnSpec.args, {
      stdio: ["pipe", "pipe", "pipe"],
      cwd: spawnSpec.sandboxed ? undefined : workspaceEnv?.cwd || undefined,
      env: { ...process.env, NO_COLOR: "1" },
    });

    const clientKey = `cld-${++nextClientId}`;
    const client = {
      owner: ownerStr,
      proc,
      clientKey,
      dialog,
      mountKey,
      configKey,
      sessionId: resumeSessionId || "",
      unsandboxed: Boolean(unsandboxed),
      authStore,
      nextControlId: 1,
      pendingControl: new Map(),
      closed: false,
      stderrTail: "",
      idleTimer: null,
      readyPromise: null,
      subscriptionType: "",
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
      handleStreamMessage(client, msg);
    });

    proc.once("close", (code, signal) => {
      client.closed = true;
      if (clients.get(clientKey) === client) clients.delete(clientKey);
      client.authStore?.dispose?.();
      if (client.idleTimer) clearTimeout(client.idleTimer);
      const detail = client.stderrTail.trim().split("\n").slice(-3).join(" | ").slice(0, 240);
      const errMsg = `Claude CLI exited (code=${code ?? "null"}, signal=${signal ?? "null"})${detail ? `: ${detail}` : ""}`;
      for (const [, p] of client.pendingControl) {
        clearTimeout(p.timer);
        p.reject(new Error(errMsg));
      }
      client.pendingControl.clear();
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
      for (const [, p] of client.pendingControl) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      client.pendingControl.clear();
    });

    clients.set(clientKey, client);
    touchIdleTimer(clientKey);

    client.readyPromise = (async () => {
      const initRes = await sendControlRequest(
        client,
        { subtype: "initialize" },
        RPC_INIT_TIMEOUT_MS
      );
      const mappedModels = mapModelsFromInit(initRes);
      if (mappedModels.length) {
        modelsCache = { at: Date.now(), list: mappedModels, inFlight: null };
      }
      client.initInfo = initRes;
      return initRes;
    })();

    try {
      await client.readyPromise;
    } catch (err) {
      shutdownClient(clientKey, "init-failed");
      throw err;
    }

    return client;
  }

  async function ensureDialogClient(session, workspaceEnv, { model, effort, resumeSessionId = "" }) {
    const ownerStr = String(session.owner);
    const { extraBindDirs = [], unsandboxed = false } = workspaceEnv;
    const mountKey = JSON.stringify([ownerStr, unsandboxed, ...extraBindDirs]);
    const dialog = JSON.stringify([ownerStr, session.key]);
    const configKey = createHash("sha256")
      .update(
        JSON.stringify([
          mountKey,
          workspaceEnv.cwd,
          Boolean(session.readOnly),
          model,
          effort,
          buildClaudeMcpConfig(workspaceEnv),
        ])
      )
      .digest("hex");

    const current = [...clients.values()].find((c) => c.dialog === dialog && !c.closed);
    if (current) {
      if (current.configKey === configKey && (!resumeSessionId || current.sessionId === resumeSessionId)) {
        touchIdleTimer(current.clientKey);
        await current.readyPromise;
        return current;
      }
      if (hasActiveTurnForClient(current.clientKey)) {
        throw new Error("Dialog is already running");
      }
      shutdownClient(current.clientKey, "workspace-changed");
    }

    return spawnClient({
      ownerStr,
      session,
      workspaceEnv,
      model,
      effort,
      resumeSessionId,
      dialog,
      configKey,
      mountKey,
    });
  }

  async function probeControl(subtypes = ["initialize"]) {
    return new Promise((resolve, reject) => {
      const proc = spawn(
        claudeBin,
        [
          "-p",
          "--input-format",
          "stream-json",
          "--output-format",
          "stream-json",
          "--verbose",
          "--permission-prompt-tool",
          "stdio",
          "--strict-mcp-config",
          "--mcp-config",
          '{"mcpServers":{}}',
        ],
        {
          stdio: ["pipe", "pipe", "pipe"],
          env: { ...process.env, NO_COLOR: "1" },
        }
      );
      let done = false;
      const results = {};
      const pending = new Map();
      const finish = (err, val) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        try {
          proc.stdin.end();
        } catch {}
        try {
          proc.kill("SIGTERM");
        } catch {}
        if (err) reject(err);
        else resolve(val);
      };
      const timer = setTimeout(() => finish(new Error("Claude probe timed out")), 15_000);
      timer.unref?.();
      proc.once("error", (err) => finish(err));
      proc.once("close", () => {
        if (!done) finish(new Error("Claude probe closed unexpectedly"));
      });
      proc.stdin.on("error", () => {});
      const rl = readline.createInterface({ input: proc.stdout });
      rl.on("line", (line) => {
        try {
          const m = JSON.parse(line);
          if (m.type !== "control_response") return;
          const resp = m.response || {};
          const sub = pending.get(resp.request_id);
          if (!sub) return;
          pending.delete(resp.request_id);
          results[sub] = resp.subtype === "error" ? { _error: resp.error } : resp.response || {};
          if (pending.size === 0) {
            finish(null, results);
          }
        } catch {}
      });
      subtypes.forEach((sub, idx) => {
        const reqId = `probe_${idx + 1}`;
        pending.set(reqId, sub);
        proc.stdin.write(
          JSON.stringify({
            type: "control_request",
            request_id: reqId,
            request: { subtype: sub },
          }) + "\n"
        );
      });
    });
  }

  async function listModels({ force = false } = {}) {
    if (!isAvailable()) return FALLBACK_MODELS;
    const now = Date.now();
    if (!force && modelsCache.list && now - modelsCache.at < 5 * 60 * 1000) {
      return modelsCache.list;
    }
    if (modelsCache.inFlight) return modelsCache.inFlight;

    modelsCache.inFlight = (async () => {
      try {
        const anyClient = [...clients.values()].find((c) => !c.closed && c.initInfo);
        const initRes = anyClient
          ? anyClient.initInfo
          : (await probeControl(["initialize"])).initialize;
        const mapped = mapModelsFromInit(initRes);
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
      return { ok: false, updatedAt: Date.now(), providers: [], error: "claude не установлен" };
    }
    const now = Date.now();
    if (!force && limitsCache.data && now - limitsCache.at < 2 * 60 * 1000) {
      return limitsCache.data;
    }
    if (limitsCache.inFlight) return limitsCache.inFlight;

    limitsCache.inFlight = (async () => {
      try {
        const anyClient = [...clients.values()].find((c) => !c.closed);
        let usageRes;
        if (anyClient) {
          usageRes = await sendControlRequest(anyClient, { subtype: "get_usage" }, 10_000);
        } else {
          const res = await probeControl(["initialize", "get_usage"]);
          usageRes = res.get_usage || {};
          if (res.initialize?.account?.tokenSource === "none" && !usageRes.rate_limits_available) {
            const unauth = {
              ok: false,
              updatedAt: Date.now(),
              providers: [],
              error: "claude не авторизован",
            };
            limitsCache = { at: Date.now(), data: unauth, inFlight: null };
            return unauth;
          }
        }
        const formatted = formatClaudeLimitsFromUsage(usageRes, liveRateLimitWindows);
        limitsCache = { at: Date.now(), data: formatted, inFlight: null };
        return formatted;
      } catch (err) {
        limitsCache.inFlight = null;
        if (limitsCache.data) return limitsCache.data;
        return {
          ok: false,
          updatedAt: Date.now(),
          providers: [],
          error: err?.message || "не удалось получить лимиты claude",
        };
      }
    })();

    return limitsCache.inFlight;
  }

  async function readContextUsage({ session }) {
    if (!session?.engineThreadId) return null;
    return readClaudeTranscriptUsage(session.engineThreadId);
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
    onStatus?.("запуск среды claude…");

    const model = stripModelPrefix(session.model);
    const effort = normalizeClaudeEffort(session.thinkingLevel);
    const wantedResume = String(session.engineThreadId || "").trim();

    let client;
    try {
      client = await ensureDialogClient(session, workspaceEnv, {
        model,
        effort,
        resumeSessionId: wantedResume,
      });
    } catch (err) {
      if (wantedResume && !compact) {
        if (session.nodeId && session.nodeId !== "nd1") {
          throw new Error(
            "не удалось восстановить сессию на ноде. создай новый чат со ссылкой на этот",
            { cause: err }
          );
        }
        client = await ensureDialogClient(session, workspaceEnv, {
          model,
          effort,
          resumeSessionId: "",
        });
      } else {
        throw err;
      }
    }

    client.authStore?.writeTokens(extractMcpTokens(workspaceEnv));
    const effectiveThreadId = client.sessionId || wantedResume || "";
    if (effectiveThreadId) {
      onThreadReady?.({ engineThreadId: effectiveThreadId, engineCwd: workspaceEnv.cwd });
    }

    const imageAttachments = [];
    const otherAttachments = [];
    for (const att of attachments) {
      const mime = String(att?.mime || "").toLowerCase();
      if (att?.absPath && INLINE_IMAGE_MIMES.has(mime) && fs.existsSync(att.absPath)) {
        try {
          const stat = fs.statSync(att.absPath);
          if (stat.isFile() && stat.size > 0 && stat.size <= MAX_INLINE_IMAGE_BYTES) {
            imageAttachments.push({ ...att, mime });
            continue;
          }
        } catch {}
      }
      if (att?.absPath) otherAttachments.push(att);
    }

    const promptText = compact
      ? "/compact"
      : formatPromptText({
          text,
          threadId: effectiveThreadId || session.key,
          session,
          workspaceEnv,
          previousPromptContext,
          onPromptContext,
          promptTemplates,
          showSteps: false,
          engine: "claude",
          attachmentPaths: otherAttachments,
        });

    const contentBlocks = [];
    if (promptText) {
      contentBlocks.push({ type: "text", text: promptText });
    }
    for (const img of imageAttachments) {
      try {
        const data = fs.readFileSync(img.absPath).toString("base64");
        contentBlocks.push({
          type: "image",
          source: { type: "base64", media_type: img.mime, data },
        });
      } catch {}
    }
    if (!contentBlocks.length) {
      contentBlocks.push({ type: "text", text: "Продолжай." });
    }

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
        sessionId: effectiveThreadId,
        clientKey: client.clientKey,
        cwd: workspaceEnv.cwd,
        workspace: session.workspace,
        mounts: workspaceEnv.mounts,
        readOnly: Boolean(session.readOnly),
        aborted: false,
        segmentSeq: 0,
        currentMessageId: "",
        messageItems: new Map(),
        pendingTools: new Map(),
        text: "",
        reasoningSummary: "",
        tools: [],
        toolSet: new Set(),
        execs: [],
        diffs: [],
        generatedPaths: [],
        inputTokens: 0,
        outputTokens: 0,
        contextUsed: effectiveThreadId && session.engineThreadId === effectiveThreadId ? session.contextUsed : null,
        contextLimit: session.contextLimit || 200_000,
        compaction: compact ? { before: session.contextUsed, after: null } : null,
        compact,
        compactionConfirmed: false,
        onThreadReady,
        onDelta,
        onStatus,
        onSteps,
        onSubagentEvent: (evt) => {
          onSubagentEvent?.(evt);
          if (!onSubagentEvent && onGlobalSubagentEvent) {
            onGlobalSubagentEvent({
              owner: ownerStr,
              parentThreadId: turnState.sessionId,
              ...evt,
            });
          }
        },
        onTool,
        onQuestion,
        onTokenUsage,
        onCompaction,
        onPromptContext,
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
            this.finishWithError("Превышено время ожидания ответа от Claude");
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
            engineThreadId: this.sessionId || effectiveThreadId,
            engineTurnId: "",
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
            engineThreadId: this.sessionId || effectiveThreadId,
            engineTurnId: "",
            tools: this.tools,
            execs: this.execs,
            diffs: this.diffs,
            generatedPaths: this.generatedPaths,
            ...(limitNotices.length ? { limitNotices } : {}),
            errorMessage: String(errorMessage || "Ошибка Claude"),
          });
        },
      };

      activeTurns.set(session.key, turnState);
      turnState.touchWatchdog();
      maxTimer = setTimeout(() => {
        turnState.finishWithError("Превышена максимальная длительность хода (2ч)");
      }, TURN_MAX_DURATION_MS);
      maxTimer.unref?.();

      onStatus?.(compact ? "сжатие контекста…" : "думает…");
      try {
        sendRaw(client, {
          type: "user",
          message: {
            role: "user",
            content: contentBlocks.length === 1 && contentBlocks[0].type === "text"
              ? contentBlocks[0].text
              : contentBlocks,
          },
        });
      } catch (err) {
        turnState.finishWithError(err?.message || "Не удалось отправить сообщение в Claude");
      }
    });
  }

  async function abortTurn(sessionKey) {
    const key = String(sessionKey);
    const turn = activeTurns.get(key);
    if (!turn) return false;
    turn.aborted = true;
    const pq = pendingQuestions.get(key);
    if (pq) {
      pendingQuestions.delete(key);
      sendControlResponse(pq.client, pq.requestId, {
        behavior: "deny",
        message: "Ход прерван пользователем",
      });
      turn.onQuestion?.(null);
    }
    const client = clients.get(turn.clientKey);
    if (client && !client.closed) {
      await sendControlRequest(client, { subtype: "interrupt" }, 5_000).catch(() => {});
    }
    setTimeout(() => {
      if (activeTurns.get(key) === turn) {
        shutdownClient(turn.clientKey, "abort-timeout");
        turn.finish("aborted");
      }
    }, 3500).unref?.();
    return true;
  }

  async function answerQuestion(sessionKey, { answers = [], action = "accept" } = {}) {
    const key = String(sessionKey);
    const pq = pendingQuestions.get(key);
    if (!pq) return { ok: false, mode: "fallback" };
    pendingQuestions.delete(key);
    pq.turn.resumeWatchdog();
    pq.turn.onQuestion?.(null);

    if (action !== "accept") {
      sendControlResponse(pq.client, pq.requestId, {
        behavior: "deny",
        message: "Пользователь отменил вопрос",
      });
      return { ok: true, mode: "rpc" };
    }

    const answerMap = {};
    pq.questions.forEach((q, idx) => {
      const a = answers[idx] || {};
      const selected = Array.isArray(a.selected)
        ? a.selected.map(String).filter(Boolean)
        : a.selected
          ? [String(a.selected)]
          : [];
      if (a.otherChecked && a.otherText) {
        const extra = String(a.otherText).trim();
        if (extra) selected.push(extra);
      }
      answerMap[q.key] = selected.join(", ");
    });

    sendControlResponse(pq.client, pq.requestId, {
      behavior: "allow",
      updatedInput: {
        ...(pq.originalInput || {}),
        answers: answerMap,
      },
    });
    return { ok: true, mode: "rpc" };
  }

  async function forkSession() {
    return { engineThreadId: "" };
  }

  async function rewindSession() {
    return { ok: true, resetThread: false };
  }

  function shutdownAll() {
    for (const key of [...clients.keys()]) {
      shutdownClient(key, "server-stop");
    }
  }

  return {
    name: "claude",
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
