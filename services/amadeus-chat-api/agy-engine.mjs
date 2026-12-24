import { AgyProcessQueue, runAgyCommand } from "./agy-process-queue.mjs";
import fs from "node:fs";
import { readUsageOnLoad } from "./context-usage.mjs";
import path from "node:path";
import readline from "node:readline";

import { buildCreatedFileDiff, computeUnifiedDiff, enrichDiffEntries, mergeDiffEntries } from "./diff-utils.mjs";
import { createCheckpointThrottle, createTurnLimitTracker } from "./node-wire.mjs";
import {
  hostFilePath,
  buildSandboxSpawn,
  createMcpAuthStore,
  extractMcpTokens,
  sanitizeMcpEnv,
  willUseSandbox,
  DEFAULT_BWRAP_BIN,
  DEFAULT_USER_BASE,
  formatPromptText,
} from "./sandbox.mjs";

const DEFAULT_AGY_BIN =
  process.env.AMADEUS_AGY_BIN || "/home/nv1c56f5f39540/.local/bin/agy";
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

function readSmallFileSafe(filePath, mounts) {
  try {
    filePath = hostFilePath(mounts, filePath, true);
    if (!filePath) return null;
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size > 128 * 1024) return null;
    return fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }
}

function formatAgySubagentModel(rawModel, parentModel = "", parentThinking = "") {
  const m = String(rawModel || "").trim();
  if (!m || m.toLowerCase() === "inherit") {
    const cleanParent = String(parentModel || "").trim().replace(/^agy\//i, "");
    const lv = String(parentThinking || "").trim().toLowerCase();
    if (!cleanParent) return "";
    return lv ? `${cleanParent} · ${lv}` : cleanParent;
  }
  return m;
}

function extractAgyConversationIdFromOutput(outStr) {
  if (!outStr || typeof outStr !== "string") return "";
  const m = outStr.match(/"conversationId"\s*:\s*"([a-f0-9-]{8,})"/i);
  return m ? m[1] : "";
}

export function extractAgySubagentEventsFromUpdate(
  update,
  { model = "", thinkingLevel = "", seenCalls = null, outStr = "" } = {}
) {
  if (!update || typeof update !== "object") return [];
  const kind = update.sessionUpdate;
  if (kind !== "tool_call" && kind !== "tool_call_update") return [];
  const rawName = String(update.name || update.title || "").trim();
  const args = update.args || update.rawInput || {};
  const callId = String(update.toolCallId || "").trim();
  const events = [];

  if (rawName === "invoke_subagent") {
    const id = callId || `agy_sub_${Date.now()}_${seenCalls ? seenCalls.size : 0}`;
    const externalId = extractAgyConversationIdFromOutput(outStr);
    const seenKey = `invoke:${id}`;
    const alreadySeen = seenCalls ? seenCalls.has(seenKey) : false;
    if (!alreadySeen || externalId) {
      if (seenCalls) seenCalls.add(seenKey);
      const role = String(args.Role || args.role || "").trim();
      const typeName = String(args.TypeName || args.typeName || "").trim();
      events.push({
        action: "upsert",
        subagent: {
          id,
          externalId,
          engine: "agy",
          role: role || typeName || "subagent",
          typeName,
          model: formatAgySubagentModel(args.Model || args.model, model, thinkingLevel),
          status: "running",
          statusExact: false,
          taskPreview: String(args.Prompt || args.prompt || "").trim(),
        },
      });
    }
    return events;
  }

  if (rawName === "manage_subagents") {
    const action = String(args.Action || args.action || "").trim().toLowerCase();
    const seenKey = `manage:${callId || action}:${JSON.stringify(args.ConversationIds || [])}`;
    if (seenCalls && seenCalls.has(seenKey)) return [];
    if (action === "kill_all") {
      if (seenCalls) seenCalls.add(seenKey);
      events.push({ action: "settle_all", engine: "agy", status: "stopped" });
    } else if (action === "kill") {
      const rawIds = args.ConversationIds || args.conversationIds;
      const ids = Array.isArray(rawIds) ? rawIds.map((x) => String(x || "").trim()).filter(Boolean) : [];
      if (ids.length) {
        if (seenCalls) seenCalls.add(seenKey);
        events.push({ action: "kill_ids", engine: "agy", ids });
      }
    }
    return events;
  }

  if (rawName === "send_message") {
    const recipient = String(args.Recipient || args.recipient || "").trim();
    const seenKey = `msg:${callId || recipient}`;
    if (!recipient || (seenCalls && seenCalls.has(seenKey))) return [];
    if (seenCalls) seenCalls.add(seenKey);
    events.push({
      action: "send_message",
      engine: "agy",
      recipient,
      message: String(args.Message || args.message || "").trim(),
    });
    return events;
  }

  return events;
}

export function createAgyEngine({
  agyBin = DEFAULT_AGY_BIN,
  lockPath,
  bwrapBin = DEFAULT_BWRAP_BIN,
  userBase = DEFAULT_USER_BASE,
  onBackgroundTurn = null,
  onBackgroundUsage = null,
  onSessionTitle = null,
} = {}) {
  const queue = new AgyProcessQueue(lockPath, 3);
  const usageQueue = new AgyProcessQueue(queue.lockPath + ".usage");
  const turnRequests = new Map();
  const activeClients = new Set();
  /** @type {Map<string, object>} sessionKey -> active foreground turn */
  const activeTurns = new Map();
  /** @type {Map<string, object>} sessionKey -> pending elicitation question */
  const pendingQuestions = new Map();

  const modelsCache = { at: 0, list: null, inFlight: null };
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

  function cleanupClientResources(client) {
    client.authStore?.dispose?.();
    if (Array.isArray(client.cleanupCallbacks) && client.cleanupCallbacks.length) {
      const cbs = client.cleanupCallbacks.splice(0);
      for (const cb of cbs) {
        try { cb(); } catch {}
      }
    }
  }

  async function startClient(slot, owner, extraBindDirs = [], { unsandboxed = false } = {}) {
    const ownerStr = String(owner);
    const sandboxed = willUseSandbox({
      owner: ownerStr,
      bwrapBin,
      sandboxEnabled: !unsandboxed && process.env.AMADEUS_SANDBOX !== "0",
    });
    const authStore = createMcpAuthStore({ sandboxed });

    let proc;
    try {
      const spawnSpec = buildSandboxSpawn({
        owner: ownerStr,
        binPath: agyBin,
        binArgs: ["acp", "--stdio", "--dangerously-skip-permissions"],
        authHomeSubdirs: [".gemini", ".config/antigravity"],
        userBase,
        bwrapBin,
        extraBindDirs,
        extraRoBinds: sandboxed ? [{ host: authStore.hostDir, guest: authStore.guestDir }] : [],
        ...(unsandboxed ? { sandboxEnabled: false } : {}),
      });

      proc = slot.spawn(spawnSpec.command, spawnSpec.args);
    } catch (err) {
      authStore.dispose();
      throw err;
    }

    const client = {
      owner: ownerStr,
      proc,
      slot,
      authStore,
      cleanupCallbacks: [],
      bgTurns: new Map(),
      nextId: 1,
      pendingRpc: new Map(),
      usageReaders: new Map(),
      loadedSessions: new Map(),
      closed: false,
      stderrTail: "",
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
      activeClients.delete(client);
      cleanupClientResources(client);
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
        if (turn.client === client) {
          turn.finishWithError(errMsg);
          activeTurns.delete(sk);
        }
      }
    });

    proc.once("error", (err) => {
      client.closed = true;
      activeClients.delete(client);
      cleanupClientResources(client);
      for (const [, p] of client.pendingRpc) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      client.pendingRpc.clear();
    });

    activeClients.add(client);
    try {
      await rpcCall(
        client,
        "initialize",
        {
          protocolVersion: 1,
          clientCapabilities: { elicitation: { form: {} } },
          clientInfo: { name: "amadeus", version: "3.0.0" },
        },
        RPC_INIT_TIMEOUT_MS
      );
    } catch (err) {
      cleanupClientResources(client);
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

  function findForegroundTurnByAcpId(client, acpSid) {
    for (const t of activeTurns.values()) {
      if (t.client === client && t.acpSessionId === acpSid) return t;
    }
    return null;
  }

  function handleIncomingMessage(client, msg) {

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
        const turn = findForegroundTurnByAcpId(client, params.sessionId);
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
      if (!loaded || !update || !activeClients.has(client)) return;
      if (update.sessionUpdate === "usage_update" && Number.isSafeInteger(update.used) && update.used >= 0) {
        loaded.usage = { contextUsed: update.used, contextLimit: update.size };
        const reader = client.usageReaders.get(acpSid);
        if (reader) reader(loaded.usage);
        else if (!loaded.loading) {
          const turn = findForegroundTurnByAcpId(client, acpSid);
          if (turn) turn.onTokenUsage?.(loaded.usage);
          else onBackgroundUsage?.(client.owner, loaded.sessionKey, acpSid, loaded.usage);
        }
        return;
      }
      if (update.sessionUpdate === "session_info_update") {
        if (!loaded.loading) onSessionTitle?.(client.owner, acpSid, update.title);
        return;
      }
      if (loaded.loading) return;

      const fgTurn = findForegroundTurnByAcpId(client, acpSid);
      if (fgTurn) {
        fgTurn.touchWatchdog();
        applyUpdateToCollector(client, fgTurn, update);
        return;
      }

      // Unsolicited background wakeup (e.g. `schedule` timer firing)
      if (typeof onBackgroundTurn === "function") {
        const { bgTurns } = client;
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
              mounts: client.mounts,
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
        client.slot.keepAliveUntil = Math.max(
          client.slot.keepAliveUntil,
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
        collector.preFileCache.set(filePath, readSmallFileSafe(filePath, client.mounts));
      }

      const isDone = status === "completed" || status === "done";
      if (isDone && filePath && path.isAbsolute(filePath) && /write_file|edit_file/i.test(rawName)) {
        const before = collector.preFileCache.get(filePath) ?? null;
        const after = readSmallFileSafe(filePath, client.mounts);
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
              { owner: client.owner, workspace: collector.workspace, mounts: client.mounts, userBase }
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

      if (collector.onSubagentEvent) {
        const subEvents = extractAgySubagentEventsFromUpdate(update, {
          model: collector.model,
          thinkingLevel: collector.thinkingLevel,
          seenCalls: collector.seenSubagentCalls,
          outStr,
        });
        for (const evt of subEvents) {
          collector.onSubagentEvent(evt);
        }
      }

      if (isDone && outStr) {
        if (/run_command|bash|exec/i.test(rawName)) {
          const cmd = String(args.CommandLine || args.command || rawName);
          collector.pushExec({
            command: cmd,
            cwd: collector.cwd || "",
            exitCode: 0,
            output: outStr,
          });
          collector.maybeCheckpoint?.();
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

  function resolveVariantModelId(modelId, thinkingLevel, models) {
    const cleanModel = String(modelId || "").trim().replace(/^agy\//i, "");
    const lv = String(thinkingLevel || "medium").trim().toLowerCase();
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

  function readContextUsage({ session, workspaceEnv }) {
    return queue.submit(async slot => {
      const client = await startClient(slot, session.owner, workspaceEnv.extraBindDirs, { unsandboxed: Boolean(workspaceEnv.unsandboxed) });
      try {
        await ensureSessionLoaded(client, session, workspaceEnv, [], true, 10_000);
        return client.loadedSessions.get(session.engineThreadId)?.usage ?? null;
      } finally {
        client.authStore?.clear?.();
      }
    }, undefined, session.key);
  }

  async function ensureSessionLoaded(client, session, workspaceEnv, recentMessages = [], requireExisting = false, loadTimeout = SESSION_LOAD_TIMEOUT_MS) {
    client.mounts = workspaceEnv.mounts;
    client.authStore?.writeTokens(extractMcpTokens(workspaceEnv));
    const tokenFile = client.authStore?.guestFile || "";
    const toAcpMcp = (m) => {
      const rawMap = m.envMap || (Array.isArray(m.envList)
        ? Object.fromEntries(m.envList.map((e) => [e.name, e.value]))
        : {});
      const cleanMap = sanitizeMcpEnv(rawMap, { tokenFile, tokenKey: m.name });
      return {
        name: m.name,
        command: m.command,
        args: m.args,
        env: Object.entries(cleanMap).map(([name, value]) => ({ name, value })),
      };
    };
    const mcpServers = [];
    if (workspaceEnv.mcpAmadeus) {
      mcpServers.push(toAcpMcp(workspaceEnv.mcpAmadeus));
    }
    if (workspaceEnv.mcpPc) {
      mcpServers.push(toAcpMcp(workspaceEnv.mcpPc));
    }


    // Register on the RPC reply itself: a live update may follow in the same stdout read.
    if (Array.isArray(workspaceEnv.mcpUser)) {
      for (const m of workspaceEnv.mcpUser) {
        if (!m?.name || mcpServers.some((x) => x.name === m.name)) continue;
        mcpServers.push(toAcpMcp(m));
      }
    }
    const registerSession = (sid) => {
      if (sid) client.loadedSessions.set(sid, { sessionKey: session.key });
    };
    if (session.engineThreadId) {

      // ACP replays history as session/update notifications before session/load completes.
      const loading = { sessionKey: session.key, loading: true };
      client.loadedSessions.set(session.engineThreadId, loading);
      try {
        const load = () => rpcCall(
          client,
          "session/load",
          {
            sessionId: session.engineThreadId,
            cwd: workspaceEnv.cwd,
            mcpServers,
          },
          loadTimeout,
          { onResult: () => { loading.loading = false; } }
        );
        if (requireExisting) await readUsageOnLoad(client, session.engineThreadId, load);
        else await load();
        return { acpSessionId: session.engineThreadId, rehydrated: false };
      } catch (err) {
        client.loadedSessions.delete(session.engineThreadId);
        if (requireExisting) throw err;
        if (session.nodeId && session.nodeId !== "nd1") {
          throw new Error("не удалось восстановить сессию на ноде. создай новый чат со ссылкой на этот", { cause: err });
        }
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

  async function runTurn(options, reservation) {
    const key = options.session.key;
    const controller = reservation?.controller || new AbortController();
    turnRequests.set(key, controller);
    try {
      if (reservation) return await executeTurn(reservation.slot, options);
      options.onStatus?.("ожидание очереди agy…");
      return await queue.submit(slot => executeTurn(slot, options), controller.signal, key, options.poolReserved === true);
    } catch (err) {
      if (!controller.signal.aborted) throw err;
      return { status: "aborted", text: "", engineThreadId: options.session.engineThreadId || "",
        tools: [], execs: [], diffs: [], generatedPaths: [] };
    } finally {
      if (turnRequests.get(key) === controller) turnRequests.delete(key);
    }
  }

  async function executeTurn(slot, {
    session,
    text,
    attachments = [],
    recentMessages = [],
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
    onContextBefore,
    compact = text === "/compact" && !attachments.length,
    onCheckpoint,
  }) {
    const ownerStr = String(session.owner);
    onStatus?.("запуск среды agy…");
    await slot.stop?.();
    const models = await refreshModels(slot);
    const variantId = resolveVariantModelId(session.model, session.thinkingLevel, models);
    const client = await startClient(slot, ownerStr, workspaceEnv.extraBindDirs, { unsandboxed: Boolean(workspaceEnv.unsandboxed) });
    const { acpSessionId, rehydrated } = await ensureSessionLoaded(
      client,
      session,
      workspaceEnv,
      recentMessages,
      compact
    );
    onThreadReady?.({ engineThreadId: acpSessionId, engineCwd: workspaceEnv.cwd });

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
      engine: "agy",
      workspaceEnv,
      previousPromptContext,
      onPromptContext,
      promptTemplates,
      attachmentPaths: attachments,
    });
    const fullPrompt = rehydrated
      ? `${buildContextHandoffPrefix(recentMessages)}\n\n${basePrompt}`
      : basePrompt;

    const activityHook = { touch: null, pause: null, resume: null };
    let watchdogHoldCount = 0;
    const limitTracker = createTurnLimitTracker();
    const checkpointThrottle = createCheckpointThrottle(() => {
      onCheckpoint?.({
        text: collector.text,
        tools: collector.tools,
        execs: collector.execs,
        diffs: collector.diffs,
      });
    });

    const collector = {
      owner: ownerStr,
      sessionKey: session.key,
      client,
      acpSessionId,
      cwd: workspaceEnv.cwd,
      workspace: session.workspace,
      model: session.model || "",
      thinkingLevel: session.thinkingLevel || "",
      seenSubagentCalls: new Set(),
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
    onSubagentEvent,
      onTool,
      onQuestion,
      onTokenUsage,
      pushExec(entry) {
        return limitTracker.pushExec(this.execs, entry);
      },
      touchWatchdog() {
        activityHook.touch?.();
      },
      pauseWatchdog() {
        watchdogHoldCount++;
        activityHook.pause?.();
      },
      resumeWatchdog() {
        watchdogHoldCount = Math.max(0, watchdogHoldCount - 1);
        if (watchdogHoldCount === 0) activityHook.resume?.();
      },
      maybeCheckpoint() {
        checkpointThrottle.trigger();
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
      const limitNotices = limitTracker.getNotices();
      return {
        status: isCancelled ? "aborted" : "complete",
        text: collector.text.trim(),
        engineThreadId: acpSessionId,
        engineTurnId: "",
        tools: collector.tools,
        execs: collector.execs,
        diffs: collector.diffs,
        generatedPaths: [],
        ...(limitNotices.length ? { limitNotices } : {}),
      };
    } catch (err) {
      const limitNotices = limitTracker.getNotices();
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
          ...(limitNotices.length ? { limitNotices } : {}),
        };
      }
      if (/timed out/i.test(String(err?.message))) {
        try {
          sendRaw(client, { method: "session/cancel", params: { sessionId: acpSessionId } });
        } catch {}
        client.slot.keepAliveUntil = 0;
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
        ...(limitNotices.length ? { limitNotices } : {}),
        errorMessage: collector._fatalError || err?.message || "Ошибка AGY",
      };
    } finally {
      checkpointThrottle.cancel();
      clearTimeout(maxTimer);
      activeTurns.delete(session.key);
      if (pendingQuestions.has(session.key)) {
        pendingQuestions.delete(session.key);
        onQuestion?.(null);
      }
      if ((client.slot?.keepAliveUntil || 0) <= Date.now()) {
        client.authStore?.clear?.();
      }
    }
  }

  async function abortTurn(sessionKey) {
    const turn = activeTurns.get(String(sessionKey));
    const request = turnRequests.get(String(sessionKey));
    if (!request) return false;
    if (!turn) {
      request.abort();
      return true;
    }
    turn.aborted = true;
    turn.client.slot.keepAliveUntil = 0;
    const pq = pendingQuestions.get(String(sessionKey));
    if (pq) {
      pendingQuestions.delete(String(sessionKey));
      try {
        sendRaw(pq.client, { id: pq.rpcId, result: { action: "cancel" } });
      } catch {}
      turn.onQuestion?.(null);
    }
    const { client } = turn;
    if (client && !client.closed && turn.acpSessionId) {
      try {
        sendRaw(client, { method: "session/cancel", params: { sessionId: turn.acpSessionId } });
        const timer = setTimeout(() => {
          if (activeTurns.get(turn.sessionKey) === turn) request.abort();
        }, 2000);
        timer.unref?.();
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

  async function refreshModels(slot, force = false) {
    if (!force && modelsCache.list && Date.now() - modelsCache.at < 600_000) return modelsCache.list;
    try {
      const parsed = parseAgyModelsOutput(await runAgyCommand(slot, agyBin, ["models"], 12_000));
      if (parsed.length) {
        modelsCache.list = parsed;
        modelsCache.at = Date.now();
      }
    } catch {}
    return modelsCache.list || [];
  }

  async function listModels({ force = false } = {}) {
    if (!isAvailable()) return [];
    // An agent can ask for the catalog from its own prompt. It was fetched before ACP started.
    if (!force && (activeClients.size || (modelsCache.list && Date.now() - modelsCache.at < 600_000))) return modelsCache.list || [];
    return modelsCache.inFlight ??= queue.submit(slot => refreshModels(slot, force))
      .finally(() => { modelsCache.inFlight = null; });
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
        const stdout = await usageQueue.submit(slot => runAgyCommand(slot, agyBin, ["-p", "/usage"], 15_000));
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

  function findKeepAliveClient(sessionKey) {
    const key = String(sessionKey || "");
    if (!key) return null;
    const now = Date.now();
    for (const client of activeClients) {
      if (client.closed) continue;
      if ((client.slot?.keepAliveUntil || 0) <= now) continue;
      for (const loaded of client.loadedSessions.values()) {
        if (loaded?.sessionKey === key) return client;
      }
    }
    return null;
  }

  function hasActiveSession(sessionKey) {
    const key = String(sessionKey || "");
    if (!key) return false;
    return activeTurns.has(key) || Boolean(findKeepAliveClient(key));
  }

  function deferTurnCleanup(sessionKey, fn) {
    if (typeof fn !== "function") return false;
    const client = findKeepAliveClient(sessionKey);
    if (!client) return false;
    client.cleanupCallbacks.push(fn);
    return true;
  }

  function shutdownAll() {
    return Promise.all([queue.shutdown(), usageQueue.shutdown()]);
  }

  return {
    name: "agy",
    maxConcurrency: queue.paths.length,
    flexibleAgy: true,
    pauseWatchdog(sessionKey) {
      activeTurns.get(String(sessionKey))?.pauseWatchdog?.();
    },
    resumeWatchdog(sessionKey) {
      activeTurns.get(String(sessionKey))?.resumeWatchdog?.();
    },
    reserveTurn(controller, work, sessionKey, poolReserved = false) {
      return queue.submit(slot => work({ slot, controller }), controller.signal, sessionKey, poolReserved);
    },
    isAvailable,
    listModels,
    getRateLimits,
    runTurn,
    abortTurn,
    answerQuestion,
    readContextUsage,
    hasActiveSession,
    deferTurnCleanup,
    shutdownAll,
  };
}
