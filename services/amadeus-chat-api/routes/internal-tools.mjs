import { preferredModelId } from "../public/modules/model-selection.js";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { createDialog } from "../create-dialog.mjs";
import { shortDescription } from "../public/modules/mcp-descriptions.js";
import { numberDevices } from "../public/modules/workspace.js";
import { normalizeSessionMcps } from "../sandbox.mjs";
import { buildUnifiedDevicesList } from "./devices.mjs";
import {
  MAX_NATIVE_BIN_BYTES,
  MAX_PLUGIN_ASSET_BYTES,
  MAX_PLUGIN_CODE_BYTES,
  PLUGIN_ID_RE,
  sha256Hex,
  validatePluginName,
  validatePluginDescription,
} from "../plugins-registry.mjs";
import { serializeManifestMeta, validatePluginManifest } from "../public/modules/plugin-manifest.js";
import { MAX_CLIENT_BUILD_BYTES, parseClientChangelog } from "../clients-registry.mjs";
import { readClientChangelogText, readLiveClientVersions } from "./clients.mjs";
import { isValidOwner } from "../user-scope.mjs";
import { readJsonBody, sendJson, telegramSend } from "./helpers.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CLIENT_PUBLIC_DIR = path.resolve(__dirname, "..", "public");
const PERSONA_DIR = path.resolve(__dirname, "..", "persona");
const CLIENT_ALLOWED_EXTS = new Set([".js", ".mjs", ".css", ".html", ".json", ".md", ".svg"]);
const CLIENT_SKIP_DIRS = new Set(["vendor", "assets", "node_modules", ".git"]);
const CLIENT_SKIP_FILES = new Set(["admin.html", "admin.js"]);
const MAX_CLIENT_FILE_BYTES = 2 * 1024 * 1024;
const MAX_CLIENT_READ_LINES = 400;
const MAX_CLIENT_READ_CHARS = 48_000;
const MAX_CLIENT_LIST_FILES = 200;
const MAX_CLIENT_SEARCH_MATCHES = 60;

function getClientPublicRealRoot() {
  try {
    return fs.realpathSync(CLIENT_PUBLIC_DIR);
  } catch {
    return CLIENT_PUBLIC_DIR;
  }
}

function isInsideClientRoot(rootReal, targetReal) {
  const rel = path.relative(rootReal, targetReal);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function isClientRelHidden(relPosix) {
  if (!relPosix || relPosix === ".") return false;
  const parts = relPosix.split("/").filter(Boolean);
  for (let i = 0; i < parts.length; i++) {
    if (CLIENT_SKIP_DIRS.has(parts[i])) return true;
    if (i === parts.length - 1 && CLIENT_SKIP_FILES.has(parts[i])) return true;
  }
  return false;
}

function resolveClientPublicPath(relPath = ".") {
  if (typeof relPath !== "string") {
    return { ok: false, error: "Параметр path должен быть строкой" };
  }
  const normalized = relPath.trim() === "" ? "." : relPath.trim().replace(/\\/g, "/");
  if (normalized.includes("\0")) return { ok: false, error: "Некорректный путь" };
  if (path.isAbsolute(normalized) || /^[A-Za-z]:/.test(normalized)) {
    return { ok: false, error: "Используй относительный путь внутри public/ (например app.js или modules/constants.js)" };
  }
  const rootReal = getClientPublicRealRoot();
  const candidate = path.resolve(rootReal, normalized);
  if (!isInsideClientRoot(rootReal, candidate)) {
    return { ok: false, error: "Доступ разрешён только к исходникам клиента в public/" };
  }
  let targetReal;
  try {
    targetReal = fs.realpathSync(candidate);
  } catch {
    return { ok: false, error: `Файл или папка «${normalized}» не найдены в public/` };
  }
  if (!isInsideClientRoot(rootReal, targetReal)) {
    return { ok: false, error: "Доступ разрешён только к исходникам клиента в public/" };
  }
  const relPosix = path.relative(rootReal, targetReal).replace(/\\/g, "/") || ".";
  if (isClientRelHidden(relPosix)) {
    return { ok: false, error: `Путь «${relPosix}» недоступен` };
  }
  return { ok: true, rootReal, targetReal, relPosix };
}

function listClientSourceFiles(relPath = ".") {
  const resolved = resolveClientPublicPath(relPath);
  if (!resolved.ok) return resolved;
  let st;
  try {
    st = fs.statSync(resolved.targetReal);
  } catch {
    return { ok: false, error: "Путь недоступен" };
  }
  const files = [];
  let truncated = false;
  const pushFile = (fullPath, relPosix, statObj) => {
    if (files.length >= MAX_CLIENT_LIST_FILES) {
      truncated = true;
      return;
    }
    const ext = path.extname(relPosix).toLowerCase();
    if (!CLIENT_ALLOWED_EXTS.has(ext)) return;
    if (isClientRelHidden(relPosix)) return;
    if (statObj.size > MAX_CLIENT_FILE_BYTES) return;
    let lines = 0;
    try {
      lines = fs.readFileSync(fullPath, "utf8").split(/\r?\n/).length;
    } catch {
      return;
    }
    files.push({ path: relPosix, bytes: statObj.size, lines });
  };
  if (st.isFile()) {
    pushFile(resolved.targetReal, resolved.relPosix, st);
  } else if (st.isDirectory()) {
    const walk = (dir) => {
      if (files.length >= MAX_CLIENT_LIST_FILES) {
        truncated = true;
        return;
      }
      let entries;
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        if (files.length >= MAX_CLIENT_LIST_FILES) {
          truncated = true;
          return;
        }
        const full = path.join(dir, entry.name);
        const rel = path.relative(resolved.rootReal, full).replace(/\\/g, "/");
        if (isClientRelHidden(rel)) continue;
        if (entry.isDirectory()) {
          walk(full);
        } else if (entry.isFile()) {
          try {
            const fst = fs.statSync(full);
            pushFile(full, rel, fst);
          } catch {}
        }
      }
    };
    walk(resolved.targetReal);
  }
  return { ok: true, root: resolved.relPosix, files, truncated };
}

function readClientSourceFile(relPath, startLineRaw = 1, endLineRaw = null) {
  if (typeof relPath !== "string" || !relPath.trim()) {
    return { ok: false, error: "Укажи относительный путь path (например app.js)" };
  }
  const resolved = resolveClientPublicPath(relPath);
  if (!resolved.ok) return resolved;
  let st;
  try {
    st = fs.statSync(resolved.targetReal);
  } catch {
    return { ok: false, error: "Файл недоступен" };
  }
  if (!st.isFile()) {
    return { ok: false, error: `«${resolved.relPosix}» — это папка; используй list_client_files` };
  }
  const ext = path.extname(resolved.relPosix).toLowerCase();
  if (!CLIENT_ALLOWED_EXTS.has(ext)) {
    return { ok: false, error: `Чтение файлов типа «${ext || "bin"}» не поддерживается` };
  }
  if (st.size > MAX_CLIENT_FILE_BYTES) {
    return { ok: false, error: "Файл превышает допустимый размер для чтения" };
  }
  const allLines = fs.readFileSync(resolved.targetReal, "utf8").split(/\r?\n/);
  const totalLines = allLines.length;
  const startLine = Math.max(1, Math.min(totalLines, Math.floor(Number(startLineRaw) || 1)));
  const requestedEnd =
    endLineRaw !== undefined && endLineRaw !== null && Number.isFinite(Number(endLineRaw))
      ? Math.floor(Number(endLineRaw))
      : startLine + MAX_CLIENT_READ_LINES - 1;
  const maxEnd = Math.min(totalLines, startLine + MAX_CLIENT_READ_LINES - 1);
  let endLine = Math.max(startLine, Math.min(maxEnd, requestedEnd));

  const outLines = [];
  let charCount = 0;
  let clippedByChars = false;
  for (let i = startLine; i <= endLine; i++) {
    const line = allLines[i - 1];
    if (outLines.length > 0 && charCount + line.length + 1 > MAX_CLIENT_READ_CHARS) {
      endLine = i - 1;
      clippedByChars = true;
      break;
    }
    outLines.push(line);
    charCount += line.length + 1;
  }

  return {
    ok: true,
    path: resolved.relPosix,
    startLine,
    endLine,
    totalLines,
    truncated: endLine < totalLines || clippedByChars,
    content: outLines.join("\n"),
  };
}

function searchClientSourceCode(queryRaw, relPath = ".") {
  const query = typeof queryRaw === "string" ? queryRaw.trim() : "";
  if (!query) return { ok: false, error: "Укажи непустой параметр query" };
  const listed = listClientSourceFiles(typeof relPath === "string" && relPath.trim() ? relPath : ".");
  if (!listed.ok) return listed;
  const rootReal = getClientPublicRealRoot();
  const qLower = query.toLowerCase();
  const matches = [];
  let truncated = false;
  for (const f of listed.files) {
    if (matches.length >= MAX_CLIENT_SEARCH_MATCHES) {
      truncated = true;
      break;
    }
    const full = path.join(rootReal, f.path);
    let lines;
    try {
      lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
    } catch {
      continue;
    }
    for (let i = 0; i < lines.length; i++) {
      if (lines[i].toLowerCase().includes(qLower)) {
        matches.push({ path: f.path, line: i + 1, text: lines[i].slice(0, 220) });
        if (matches.length >= MAX_CLIENT_SEARCH_MATCHES) {
          truncated = true;
          break;
        }
      }
    }
  }
  return { ok: true, query, matches, truncated };
}

const VALID_THINKING = new Set([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
  "ultra",
  "persistent",
]);

function formatTokensShort(n) {
  const v = Number(n || 0);
  if (v >= 1_000_000) return `${(v / 1_000_000).toFixed(1)}M`;
  if (v >= 1_000) return `${(v / 1_000).toFixed(1)}K`;
  return String(Math.round(v));
}

function formatResetShort(resetAt) {
  const ms = Number(resetAt || 0) - Date.now();
  if (!Number.isFinite(ms) || ms <= 0) return "";
  const mins = Math.round(ms / 60_000);
  if (mins < 60) return `сброс через ${mins}м`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `сброс через ${hrs}ч ${mins % 60}м`;
  const days = Math.floor(hrs / 24);
  return `сброс через ${days}д ${hrs % 24}ч`;
}

function extractThreadId(body = {}) {
  const explicit = Number(body.threadId || 0);
  if (Number.isSafeInteger(explicit) && explicit > 0) return explicit;
  const sk = String(body.sessionKey || "").trim();
  const m = sk.match(/:thread:\d+:(\d+)$/);
  return m ? Number(m[1]) || 0 : 0;
}

export async function handleInternalToolsRoutes({
  webArtifacts,
  chatSnapshots = null,
  mcpAccess,
  mcpAdmin = null,
  pilotCache = null,
  req,
  res,
  pathname,
  authenticateInternalKeyOnly,
  db,
  legacyReader = null,
  chatOrchestrator,
  nodes,
  codexEngine,
  agyEngine,
  claudeEngine = null,
  adminService,
  userLimits = null,
  routing = null,
  nodeLimitHistory = null,
  projectsStore,
  pluginsRegistry = null,
  clientsRegistry = null,
  resolveOwnerUsername = null,
  telegramBridge,
  pcWorkspaceProxy,
  botToken,
  fetchImpl,
  eventBus,
  safeRestart = null,
}) {
  // GET /internal/active-runs (deploy safety check)
  if (req.method === "GET" && pathname === "/internal/active-runs") {
    authenticateInternalKeyOnly(req);
    const active = chatOrchestrator.listActiveRuns();
    const restartStatus = safeRestart?.status?.() || null;
    sendJson(res, 200, {
      ok: true,
      activeRuns: active,
      agyRuns: active.filter((r) => (r.engine || (r.sessionKey.startsWith("v3:agy:") ? "agy" : "")) === "agy"),
      claudeRuns: active.filter((r) => (r.engine || (r.sessionKey.startsWith("v3:claude:") ? "claude" : "")) === "claude"),
      codexRuns: active.filter((r) => {
        const eng = r.engine || (r.sessionKey.startsWith("v3:agy:") ? "agy" : r.sessionKey.startsWith("v3:claude:") ? "claude" : "codex");
        return eng !== "agy" && eng !== "claude";
      }),
      totalActive: active.length,
      draining: chatOrchestrator.isDraining?.() || false,
      restartState: restartStatus?.state || "idle",
      restartMode: restartStatus?.mode || null,
    });
    return true;
  }

  // GET /internal/safe-restart (inspect restart state: idle | waiting | draining | restarting)
  if (req.method === "GET" && pathname === "/internal/safe-restart") {
    authenticateInternalKeyOnly(req);
    if (!safeRestart) {
      sendJson(res, 503, { ok: false, error: "Safe restart controller is not configured" });
      return true;
    }
    sendJson(res, 200, safeRestart.status());
    return true;
  }

  // POST /internal/safe-restart (modes: normal | fast | hard)
  if (req.method === "POST" && pathname === "/internal/safe-restart") {
    authenticateInternalKeyOnly(req);
    if (!safeRestart) {
      sendJson(res, 503, { ok: false, error: "Safe restart controller is not configured" });
      return true;
    }
    const body = await readJsonBody(req, 64 * 1024);
    const result = safeRestart.request(body || {});
    sendJson(res, result.ok === false ? (result.status || 400) : 200, result);
    return true;
  }

  // POST /internal/safe-restart/cancel (abort pending drain if restart hasn't started)
  if (req.method === "POST" && pathname === "/internal/safe-restart/cancel") {
    authenticateInternalKeyOnly(req);
    if (!safeRestart) {
      sendJson(res, 503, { ok: false, error: "Safe restart controller is not configured" });
      return true;
    }
    const result = safeRestart.cancel();
    sendJson(res, result.ok === false ? 409 : 200, result);
    return true;
  }

  // POST /internal/pc-tools (scoped bearer-token bridge for sandboxed amadeus-pc-mcp)
  if (req.method === "POST" && pathname === "/internal/pc-tools") {
    if (!pcWorkspaceProxy) {
      sendJson(res, 503, { ok: false, error: "PC workspace proxy is not configured" });
      return true;
    }
    const scope = pcWorkspaceProxy.verifyAuthHeader(req.headers.authorization);
    if (!scope || scope.purpose !== "pc") {
      sendJson(res, 403, { ok: false, error: "Unauthorized PC workspace token" });
      return true;
    }
    const body = await readJsonBody(req, 1024 * 1024);
    const tool = String(body.tool || "").trim();
    const args = body.args && typeof body.args === "object" ? body.args : {};
    const controller = new AbortController();
    const cancel = () => controller.abort();
    res.once("close", cancel);
    try {
      if (res.destroyed) return true;
      const result = await pcWorkspaceProxy.executeTool(scope, tool, args, controller.signal);
      if (!res.destroyed) sendJson(res, 200, result);
    } finally {
      res.off("close", cancel);
    }
    return true;
  }

  const DEFAULT_INLINE_CHAR_BUDGET = 28_000;
  const MAX_AGENT_SEND_HOPS = 2;
  const MAX_WAIT_FOR_CHAT_MS = 2 * 60 * 60 * 1000;

  function formatWaitReply(result, { maxChars = DEFAULT_INLINE_CHAR_BUDGET, chatRef = "" } = {}) {
    if (!result) return null;
    const rawText = String(result.text || "");
    const truncated = rawText.length > maxChars;
    const text = truncated
      ? `${rawText.slice(0, maxChars)}\n…[ответ обрезан до ${maxChars} из ${rawText.length} симв.; полную версию можно прочесть через read_chat(${chatRef || "ref"})]`
      : rawText;
    const changedFiles = Array.isArray(result.changedFiles)
      ? result.changedFiles.filter(Boolean)
      : Array.isArray(result.diffs)
        ? result.diffs.map((d) => d.path).filter(Boolean)
        : [];
    return {
      role: "assistant",
      text,
      status: result.status || "complete",
      ...(result.tools?.length ? { tools: result.tools } : {}),
      ...(changedFiles.length ? { changedFiles } : {}),
      ...(truncated ? { truncated: true } : {}),
    };
  }

  function inspectTargetNode(targetOwner, rawNodeId) {
    const targetNodeId = String(rawNodeId || "nd1");
    if (!nodes?.inspect || !targetOwner) {
      return { nodeId: targetNodeId, nodeInfo: null, isUpdating: false, nodeUnavailable: false };
    }
    const nodeInfo = nodes.inspect(String(targetOwner), targetNodeId);
    const isUpdating =
      Boolean(nodes?.updates?.blocked?.(targetNodeId)) &&
      nodes?.updates?.status?.(targetNodeId)?.phase !== "offline";
    const nodeUnavailable = !nodeInfo || (!nodeInfo.online && !isUpdating);
    return { nodeId: targetNodeId, nodeInfo, isUpdating, nodeUnavailable };
  }

  function buildChatStateSummary(sess, { isLegacy = false, owner = "" } = {}) {
    if (!sess) return null;
    const archived = isLegacy || sess.legacy;
    const defaultModel = archived ? "archived" : (sess.engine === "agy" ? "gemini-4-neon" : sess.engine === "claude" ? "claude/claude-opus-5-6" : "openai/gpt-6.3-astra");
    const activeModel = (sess.model || defaultModel).replace(/^(?:agy|codex|openai-codex|antigravity|claude|anthropic)\//i, "");
    if (archived) {
      return {
        ref: sess.legacyRef || sess.chatRef || "",
        title: sess.title || "архивный диалог",
        activeModel,
        thinkingLevel: sess.thinkingLevel || "medium",
        readOnly: true,
        state: "archived_readonly",
      };
    }
    const { nodeId, nodeUnavailable } = inspectTargetNode(owner || sess.owner, sess.nodeId);
    const liveRun = chatOrchestrator.getActiveRun(sess.key);
    const state = liveRun
      ? liveRun.pendingQuestion
        ? "waiting_for_user_answer"
        : "running"
      : chatOrchestrator.queuedTurns.list(sess.key, sess.owner).length ? "queued" : "idle";
    return {
      ref: sess.chatRef,
      title: sess.title,
      nodeId,
      ...(nodeUnavailable ? { nodeUnavailable: true } : {}),
      activeModel,
      thinkingLevel: sess.thinkingLevel || "medium",
      readOnly: Boolean(sess.readOnly),
      workspaceMode: sess.workspace?.mode || "none",
      state,
      ...(liveRun
        ? {
            activeStatus: (liveRun.status || "выполняется…").replace(/^(запуск среды|ожидание очереди) (?:agy|codex|claude)…$/, "$1…"),
            elapsedSeconds: Math.max(0, Math.round((Date.now() - liveRun.startedAt) / 1000)),
            ...(liveRun.text
              ? { streamingPreview: String(liveRun.text).slice(-600) }
              : {}),
          }
        : {}),
    };
  }

  function parseAgentChatRef(rawRef) {
    const s = String(rawRef || "").trim();
    if (!s) return { raw: "", baseRef: "", messageNum: null, isLegacy: false, isSnapshot: false, snapshotId: "", invalidMessageNum: false };
    const snapParsed = chatSnapshots?.parseRef?.(s);
    if (snapParsed) return snapParsed;
    const uriMatch = s.match(/^amadeus:\/\/(chat|legacy)\/([a-z0-9_-]+)(?:\/([^/?#\s]+))?$/i);
    if (uriMatch) {
      const kind = uriMatch[1].toLowerCase();
      const id = uriMatch[2];
      const tail = uriMatch[3];
      const baseRef = `amadeus://${kind}/${id}`;
      if (tail !== undefined) {
        if (!/^[1-9]\d*$/.test(tail)) {
          return { raw: s, baseRef, messageNum: null, isLegacy: kind === "legacy", invalidMessageNum: true };
        }
        return { raw: s, baseRef, messageNum: Number(tail), isLegacy: kind === "legacy", invalidMessageNum: false };
      }
      return { raw: s, baseRef, messageNum: null, isLegacy: kind === "legacy", invalidMessageNum: false };
    }
    const isLegacy =
      /amadeus:\/\/legacy\//i.test(s) ||
      /^legacy:/i.test(s) ||
      /\bleg_[a-f0-9]{10}\b/i.test(s);
    return { raw: s, baseRef: s, messageNum: null, isLegacy, invalidMessageNum: false };
  }

  function buildSearchSnippet(rawText, lowerQ, maxLen = 180) {
    const clean = String(rawText || "").replace(/\s+/g, " ").trim();
    if (!clean) return "";
    if (clean.length <= maxLen) return clean;
    const pos = lowerQ ? clean.toLowerCase().indexOf(lowerQ) : -1;
    if (pos < 0) return clean.slice(0, maxLen) + "…";
    const lead = Math.max(0, Math.floor((maxLen - lowerQ.length) / 3));
    const start = Math.max(0, pos - lead);
    const end = Math.min(clean.length, start + maxLen);
    return `${start > 0 ? "…" : ""}${clean.slice(start, end)}${end < clean.length ? "…" : ""}`;
  }

  function buildMessageIndexItem(m, chatRef = "") {
    const cleanOneLine = String(m.text || "").replace(/\s+/g, " ").trim();
    return {
      num: m.num,
      ...(chatRef ? { ref: `${chatRef}/${m.num}` } : {}),
      role: m.fromAgentChat ? `user (@kurisu из ${m.fromAgentChat})` : m.role,
      chars: m.chars,
      preview:
        cleanOneLine.length > 140 ? cleanOneLine.slice(0, 140) + "…" : cleanOneLine,
      ...(m.tools?.length ? { toolsCount: m.tools.length } : {}),
      ...(m.changedFiles?.length ? { changedFiles: m.changedFiles } : {}),
    };
  }

  function stripInternalMsgFields(m, singleMsgCap = DEFAULT_INLINE_CHAR_BUDGET, chatRef = "") {
    const txt = String(m.text || "");
    const cappedText =
      txt.length > singleMsgCap
        ? `${txt.slice(0, singleMsgCap)}\n…[сообщение #${m.num} обрезано до ${singleMsgCap} из ${txt.length} симв.]`
        : txt;
    return {
      num: m.num,
      ...(chatRef ? { ref: `${chatRef}/${m.num}` } : {}),
      role: m.role,
      ...(m.fromAgentChat ? { fromAgentChat: m.fromAgentChat } : {}),
      text: cappedText,
      ...(m.tools ? { tools: m.tools } : {}),
      ...(m.execs ? { execs: m.execs } : {}),
      ...(m.changedFiles ? { changedFiles: m.changedFiles } : {}),
      ...(m.files ? { files: m.files } : {}),
      ...(m.artifacts ? { artifacts: m.artifacts } : {}),
      ...(m.timestamp ? { timestamp: m.timestamp } : {}),
    };
  }

  function evaluateStatefulChatRead({
    owner,
    callerKey,
    chatSummary,
    allMessages,
    body = {},
    targetMessageNum = null,
  }) {
    const totalMessages = allMessages.length;
    const targetRef = chatSummary.ref;
    const effectiveCaller = String(callerKey || "__anon__");
    const maxInlineChars = Math.max(
      1000,
      Math.min(
        60_000,
        Number(body._testMaxChars || body.maxChars || DEFAULT_INLINE_CHAR_BUDGET) ||
          DEFAULT_INLINE_CHAR_BUDGET
      )
    );

    const hasExplicitRange =
      (body.fromMessage !== undefined && body.fromMessage !== null) ||
      (body.toMessage !== undefined && body.toMessage !== null);
    const q = String(body.query || "").trim().toLowerCase();

    // 0. Direct message link (amadeus://chat/<id>/<num> or amadeus://legacy/leg_<id>/<num>)
    if (Number.isSafeInteger(targetMessageNum) && targetMessageNum > 0 && !hasExplicitRange && !q) {
      const targetMsg = allMessages.find((m) => m.num === targetMessageNum);
      if (!targetMsg) {
        return {
          ok: false,
          chat: chatSummary,
          totalMessages,
          error: `Сообщение #${targetMessageNum} не найдено в диалоге (всего сообщений: ${totalMessages}).`,
        };
      }
      const aroundFrom = Math.max(1, targetMsg.num - 3);
      const aroundTo = Math.min(Math.max(totalMessages, targetMsg.num), targetMsg.num + 3);
      return {
        ok: true,
        mode: "single_message",
        chat: chatSummary,
        totalMessages,
        messageNum: targetMsg.num,
        messageRef: `${targetRef}/${targetMsg.num}`,
        returnedCount: 1,
        returnedRange: {
          fromMessage: targetMsg.num,
          toMessage: targetMsg.num,
        },
        messages: [stripInternalMsgFields(targetMsg, maxInlineChars, targetRef)],
        hint: `Показано сообщение #${targetMsg.num} из ${totalMessages}. Чтобы прочесть сообщения вокруг, вызови read_chat(ref="${targetRef}", fromMessage=${aroundFrom}, toMessage=${aroundTo}).`,
      };
    }

    // 1. Explicit range or search query requested by the model
    if (hasExplicitRange || q) {
      const maxNum = totalMessages > 0 ? allMessages[totalMessages - 1].num : 0;
      const fromNum =
        body.fromMessage !== undefined && body.fromMessage !== null
          ? Math.max(1, Math.floor(Number(body.fromMessage) || 1))
          : 1;
      const toNum =
        body.toMessage !== undefined && body.toMessage !== null
          ? Math.min(maxNum, Math.max(fromNum, Math.floor(Number(body.toMessage) || maxNum)))
          : maxNum;

      let selected = allMessages.filter((m) => m.num >= fromNum && m.num <= toNum);
      if (q) {
        selected = selected.filter((m) => m.text.toLowerCase().includes(q));
      }

      const packed = [];
      let usedChars = 0;
      let truncatedByBudget = false;
      for (const m of selected) {
        const cost = Math.max(40, m.chars);
        if (packed.length > 0 && usedChars + cost > maxInlineChars) {
          truncatedByBudget = true;
          break;
        }
        packed.push(stripInternalMsgFields(m, maxInlineChars, targetRef));
        usedChars += Math.min(cost, maxInlineChars);
      }

      const lastReturnedNum = packed.length ? packed[packed.length - 1].num : 0;
      if (!q && lastReturnedNum === maxNum && totalMessages > 0) {
        db.setAgentReadCursor(
          owner,
          effectiveCaller,
          targetRef,
          allMessages[totalMessages - 1].cursorVal
        );
      }

      return {
        ok: true,
        mode: "selected_range",
        chat: chatSummary,
        totalMessages,
        returnedCount: packed.length,
        ...(packed.length
          ? {
              returnedRange: {
                fromMessage: packed[0].num,
                toMessage: lastReturnedNum,
              },
            }
          : {}),
        ...(truncatedByBudget
          ? {
              partialSelection: true,
              remainingIndex: selected
                .slice(packed.length)
                .map((m) => buildMessageIndexItem(m, targetRef)),
              hint: `Выбранный диапазон превысил лимит (${maxInlineChars} симв.); возвращены сообщения по #${lastReturnedNum}. Запроси следующие по номерам из remainingIndex.`,
            }
          : {}),
        messages: packed,
      };
    }

    // 2. Stateful cursor mode: 1st call -> full chat; subsequent call -> only new messages since last read!
    const resetCursor = Boolean(body.resetCursor);
    const prevCursor = resetCursor
      ? 0
      : db.getAgentReadCursor(owner, effectiveCaller, targetRef);

    let mode = prevCursor === 0 ? "initial_full" : "incremental_new";
    let candidates = allMessages;
    if (prevCursor > 0) {
      const maxCur = totalMessages > 0 ? allMessages[totalMessages - 1].cursorVal : 0;
      if (totalMessages > 0 && maxCur < prevCursor) {
        mode = "rewound_full";
        candidates = allMessages;
      } else {
        candidates = allMessages.filter((m) => m.cursorVal > prevCursor);
      }
    }

    if (candidates.length === 0) {
      return {
        ok: true,
        mode,
        chat: chatSummary,
        totalMessages,
        newMessagesCount: 0,
        messages: [],
        hint:
          totalMessages > 0
            ? `Новых сообщений с прошлого вызова нет (все ${totalMessages} сообщ. уже прочитаны этим агентом). Чтобы перечитать конкретные сообщения, передай fromMessage и toMessage (1..${totalMessages}) или resetCursor=true.`
            : "В диалоге пока нет завершённых сообщений.",
      };
    }

    const totalCandidateChars = candidates.reduce((acc, m) => acc + m.chars, 0);
    if (totalCandidateChars > maxInlineChars) {
      // Do NOT advance cursor blindly — return compact index so the model chooses which messages to read!
      return {
        ok: true,
        mode,
        tooLarge: true,
        selectionRequired: true,
        chat: chatSummary,
        totalMessages,
        unreadMessagesCount: candidates.length,
        totalChars: totalCandidateChars,
        maxInlineChars,
        messages: [],
        messageIndex: candidates.map((m) => buildMessageIndexItem(m, targetRef)),
        hint: `Объём сообщений (${totalCandidateChars} симв.) превышает лимит одного чтения (${maxInlineChars} симв.). Выбери нужные сообщения из messageIndex и вызови read_chat повторно с параметрами fromMessage и toMessage (например fromMessage=${candidates[0].num}, toMessage=${Math.min(candidates[candidates.length - 1].num, candidates[0].num + 4)}).`,
      };
    }

    const lastCandidate = candidates[candidates.length - 1];
    db.setAgentReadCursor(owner, effectiveCaller, targetRef, lastCandidate.cursorVal);

    return {
      ok: true,
      mode,
      chat: chatSummary,
      totalMessages,
      returnedCount: candidates.length,
      messages: candidates.map((m) => stripInternalMsgFields(m, maxInlineChars, targetRef)),
    };
  }

  // POST /internal/client-build-upload (raw binary build upload from clients MCP tool, no SSH needed)
  if (req.method === "POST" && pathname === "/internal/client-build-upload") {
    const scope = pcWorkspaceProxy?.verifyAuthHeader(req.headers.authorization);
    if (!scope || (scope.purpose !== "legacy-chat" && scope.purpose !== "pc")) {
      sendJson(res, 403, { ok: false, error: "Unauthorized client build upload token" });
      return true;
    }
    if (!scope.clientToolsEnabled) {
      sendJson(res, 200, { ok: false, error: "MCP клиентов не подключён в этом диалоге" });
      return true;
    }
    if (!clientsRegistry?.saveBuild) {
      sendJson(res, 200, { ok: false, error: "Реестр клиентов недоступен" });
      return true;
    }
    const callerKey = String(scope.sessionKey || "").trim();
    const callerSession = callerKey ? db.getSession(callerKey, scope.owner) : null;
    if (callerSession?.readOnly) {
      sendJson(res, 200, { ok: false, error: "Диалог находится в режиме только чтения" });
      return true;
    }
    const parsedUrl = new URL(req.url || pathname, "http://127.0.0.1");
    const id = String(parsedUrl.searchParams.get("id") || "").trim().toLowerCase();
    const target = String(parsedUrl.searchParams.get("target") || "").trim().toLowerCase();
    const uploadScope = String(parsedUrl.searchParams.get("scope") || "draft").trim().toLowerCase();
    try {
      const bytes = await new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let settled = false;
        const failRead = (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        req.on("data", (chunk) => {
          if (settled) return;
          total += chunk.length;
          if (total > MAX_CLIENT_BUILD_BYTES) {
            failRead(Object.assign(new Error("размер сборки превышает 128 МиБ"), { status: 413 }));
            req.resume?.();
            return;
          }
          chunks.push(chunk);
        });
        req.on("end", () => {
          if (settled) return;
          settled = true;
          resolve(Buffer.concat(chunks, total));
        });
        req.on("error", failRead);
      });
      const isAdmin = Boolean(adminService?.isAdmin?.(scope.owner));
      const saved = clientsRegistry.saveBuild({
        id,
        target,
        bytes,
        owner: scope.owner,
        scope: uploadScope === "catalog" ? "catalog" : "draft",
        isAdmin,
      });
      if (saved.scope === "catalog") {
        eventBus.broadcastAll?.("clients", { action: "catalog_changed", id: saved.id });
      } else {
        eventBus.broadcast(scope.owner, "clients", { action: "draft_changed", id: saved.id });
      }
      sendJson(res, 200, {
        ok: true,
        build: saved,
        downloadUrl: `/app/api/clients/build?id=${encodeURIComponent(saved.id)}&target=${encodeURIComponent(saved.target)}&source=${saved.scope}`,
      });
    } catch (err) {
      sendJson(res, 200, { ok: false, error: err?.message || "Не удалось загрузить сборку клиента" });
    }
    return true;
  }

  // POST /internal/plugin-native-upload (raw binary upload from plugins MCP tool, no SSH needed)
  if (req.method === "POST" && pathname === "/internal/plugin-native-upload") {
    const scope = pcWorkspaceProxy?.verifyAuthHeader(req.headers.authorization);
    if (!scope || (scope.purpose !== "legacy-chat" && scope.purpose !== "pc")) {
      sendJson(res, 403, { ok: false, error: "Unauthorized plugin upload token" });
      return true;
    }
    if (!scope.pluginToolsEnabled) {
      sendJson(res, 200, { ok: false, error: "MCP плагинов не подключён в этом диалоге" });
      return true;
    }
    if (!pluginsRegistry?.saveNativeBinary) {
      sendJson(res, 200, { ok: false, error: "Реестр плагинов недоступен" });
      return true;
    }
    const callerKey = String(scope.sessionKey || "").trim();
    const callerSession = callerKey ? db.getSession(callerKey, scope.owner) : null;
    if (callerSession?.readOnly) {
      sendJson(res, 200, { ok: false, error: "Диалог находится в режиме только чтения" });
      return true;
    }
    const parsedUrl = new URL(req.url || pathname, "http://127.0.0.1");
    const id = String(parsedUrl.searchParams.get("id") || "").trim().toLowerCase();
    const target = String(parsedUrl.searchParams.get("target") || "").trim().toLowerCase();
    const uploadScope = String(parsedUrl.searchParams.get("scope") || "local").trim().toLowerCase();
    try {
      const bytes = await new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let settled = false;
        const fail = (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        req.on("data", (chunk) => {
          if (settled) return;
          total += chunk.length;
          if (total > MAX_NATIVE_BIN_BYTES) {
            fail(Object.assign(new Error("размер файла превышает 32 МиБ"), { status: 413 }));
            req.resume?.();
            return;
          }
          chunks.push(chunk);
        });
        req.on("end", () => {
          if (settled) return;
          settled = true;
          resolve(Buffer.concat(chunks, total));
        });
        req.on("error", fail);
      });
      const isAdmin = Boolean(adminService?.isAdmin?.(scope.owner));
      const saved = pluginsRegistry.saveNativeBinary({
        id,
        target,
        bytes,
        owner: scope.owner,
        scope: uploadScope,
        isAdmin,
      });
      if (saved.scope === "catalog") {
        eventBus.broadcastAll?.("plugins", { action: "catalog_changed" });
      }
      sendJson(res, 200, { ok: true, binary: saved });
    } catch (err) {
      sendJson(res, 200, { ok: false, error: err?.message || "Не удалось загрузить нативный файл" });
    }
    return true;
  }

  // POST /internal/plugin-asset-upload (raw binary upload of a static plugin asset from plugins MCP tool, no SSH needed)
  if (req.method === "POST" && pathname === "/internal/plugin-asset-upload") {
    const scope = pcWorkspaceProxy?.verifyAuthHeader(req.headers.authorization);
    if (!scope || (scope.purpose !== "legacy-chat" && scope.purpose !== "pc")) {
      sendJson(res, 403, { ok: false, error: "Unauthorized plugin asset upload token" });
      return true;
    }
    if (!scope.pluginToolsEnabled) {
      sendJson(res, 200, { ok: false, error: "MCP плагинов не подключён в этом диалоге" });
      return true;
    }
    if (!pluginsRegistry?.saveAsset) {
      sendJson(res, 200, { ok: false, error: "Реестр плагинов недоступен" });
      return true;
    }
    const callerKey = String(scope.sessionKey || "").trim();
    const callerSession = callerKey ? db.getSession(callerKey, scope.owner) : null;
    if (callerSession?.readOnly) {
      sendJson(res, 200, { ok: false, error: "Диалог находится в режиме только чтения" });
      return true;
    }
    const parsedUrl = new URL(req.url || pathname, "http://127.0.0.1");
    const id = String(parsedUrl.searchParams.get("id") || "").trim().toLowerCase();
    const assetPath = String(parsedUrl.searchParams.get("path") || "").trim();
    const uploadScope = String(parsedUrl.searchParams.get("scope") || "local").trim().toLowerCase();
    const mime = String(parsedUrl.searchParams.get("mime") || "").trim();
    try {
      const bytes = await new Promise((resolve, reject) => {
        const chunks = [];
        let total = 0;
        let settled = false;
        const fail = (err) => {
          if (settled) return;
          settled = true;
          reject(err);
        };
        req.on("data", (chunk) => {
          if (settled) return;
          total += chunk.length;
          if (total > MAX_PLUGIN_ASSET_BYTES) {
            fail(Object.assign(new Error("размер ассета превышает 32 МиБ"), { status: 413 }));
            req.resume?.();
            return;
          }
          chunks.push(chunk);
        });
        req.on("end", () => {
          if (settled) return;
          settled = true;
          resolve(Buffer.concat(chunks, total));
        });
        req.on("error", fail);
      });
      const isAdmin = Boolean(adminService?.isAdmin?.(scope.owner));
      const saved = pluginsRegistry.saveAsset({
        id,
        assetPath,
        bytes,
        mime,
        owner: scope.owner,
        scope: uploadScope,
        isAdmin,
      });
      if (saved.scope === "catalog") {
        eventBus.broadcastAll?.("plugins", { action: "catalog_changed" });
      }
      sendJson(res, 200, { ok: true, asset: saved });
    } catch (err) {
      sendJson(res, 200, { ok: false, error: err?.message || "Не удалось загрузить ассет плагина" });
    }
    return true;
  }

  // POST /internal/legacy-chat (scoped bearer-token bridge for agent read_chat & send_to_chat MCP tools)
  if (req.method === "POST" && pathname === "/internal/legacy-chat") {
    const scope = pcWorkspaceProxy?.verifyAuthHeader(req.headers.authorization);
    if (!scope || (scope.purpose !== "legacy-chat" && scope.purpose !== "pc")) {
      sendJson(res, 403, { ok: false, error: "Unauthorized chat-reference token" });
      return true;
    }
    const body = (await readJsonBody(req, 10 * 1024 * 1024)) || {};
    const action = String(body.action || "read").trim().toLowerCase();
    let rawRef = String(body.ref || "").trim();
    const callerKey = String(scope.sessionKey || "").trim();

    const callerSession = callerKey ? db.getSession(callerKey, scope.owner) : null;
    const callerRun = callerKey ? chatOrchestrator.getActiveRun(callerKey) : null;
    const targetClientId = String(callerRun?.clientId || "");

    if (action === "read_persona") {
      try {
        const text = await fs.promises.readFile(path.join(PERSONA_DIR, "kurisu.md"), "utf8");
        sendJson(res, 200, { ok: true, text });
      } catch {
        sendJson(res, 200, { ok: false, error: "Файл persona/kurisu.md недоступен" });
      }
      return true;
    }

    if (
      [
        "read_mcp_guide",
        "list_local_mcps",
        "save_local_mcp",
        "delete_local_mcp",
        "toggle_local_mcp",
        "import_mcp_json",
        "export_mcp_json",
        "test_local_mcp",
        "reload_chat_mcps",
      ].includes(action)
    ) {
      if (!scope.mcpToolsEnabled) {
        sendJson(res, 200, { ok: false, error: "Штатный MCP настройки локальных MCP (mcp) не подключён в этом диалоге" });
        return true;
      }
      if (action === "read_mcp_guide") {
        try {
          const text = await fs.promises.readFile(path.join(PERSONA_DIR, "mcp.md"), "utf8");
          sendJson(res, 200, { ok: true, text });
        } catch {
          sendJson(res, 200, { ok: false, error: "Файл persona/mcp.md недоступен" });
        }
        return true;
      }
      const isMutation = !["list_local_mcps", "export_mcp_json", "test_local_mcp"].includes(action);
      if (!callerSession || scope.purpose !== "legacy-chat" || (callerSession.readOnly && isMutation)) {
        sendJson(res, 403, { ok: false, error: "доступ запрещён" });
        return true;
      }
      if (!mcpAdmin) {
        sendJson(res, 200, { ok: false, error: "Служба управления локальными MCP недоступна" });
        return true;
      }

      const UUID_RE = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
      const MCP_NAME_RE = /^[a-z0-9][a-z0-9_-]{0,31}$/;
      const RESERVED_MCP_NAMES = new Set(["amadeus", "pc"]);
      const controller = new AbortController();
      res.once("close", () => controller.abort());

      const getNumberedDevices = async (force = true) => {
        if (!pilotCache) return [];
        const snap = await pilotCache.get(scope.owner, { force }).catch(() => null);
        if (!snap) return [];
        const unified = buildUnifiedDevicesList(snap.d, snap.b);
        return numberDevices(unified.devices, unified.pairedDevices);
      };

      const findDeviceMeta = (numbered, bridge) => {
        if (!bridge) return null;
        return (
          numbered.find((d) => bridge.bindingId && d.bindingId === bridge.bindingId) ||
          numbered.find((d) => bridge.deviceId && d.deviceId === bridge.deviceId) ||
          numbered.find(
            (d) => bridge.deviceLabel && d.label && d.label.toLowerCase() === bridge.deviceLabel.toLowerCase()
          ) ||
          null
        );
      };

      const describeBridgeTarget = (numbered, bridge) => {
        const meta = findDeviceMeta(numbered, bridge);
        return {
          number: meta?.number || null,
          tag: meta?.number ? `пк${meta.number}` : bridge.deviceLabel || "пк",
          label: meta?.label || bridge.deviceLabel || "ПК",
          bindingId: meta?.bindingId || bridge.bindingId || "",
          deviceId: meta?.deviceId || bridge.deviceId || "",
          clientId: bridge.clientId,
          platform: bridge.platform || "",
        };
      };

      const savedDescriptions = db.getMcpDescriptions?.(scope.owner) || {};
      const descFor = (source, name) => {
        if (!source || !name) return "";
        return savedDescriptions[`${source}/${name}`] || "";
      };

      if (action === "list_local_mcps") {
        const numbered = await getNumberedDevices(true);
        const bridges = mcpAdmin.listBridges(scope.owner);
        const filterDevice = typeof body.device === "string" ? body.device.trim() : "";

        const matchBridgeForDev = (dev) =>
          bridges.find((b) => dev.bindingId && b.bindingId === dev.bindingId) ||
          bridges.find((b) => dev.deviceId && b.deviceId === dev.deviceId) ||
          bridges.find((b) => dev.label && b.deviceLabel && b.deviceLabel.toLowerCase() === dev.label.toLowerCase()) ||
          null;

        const usedBridgeClients = new Set();
        const devicesOut = [];
        for (const dev of numbered) {
          const bridge = matchBridgeForDev(dev);
          if (bridge) usedBridgeClients.add(bridge.clientId);
          const tag = dev.number ? `пк${dev.number}` : dev.label || "пк";
          if (filterDevice) {
            const low = filterDevice.toLowerCase();
            const matchesFilter =
              tag.toLowerCase() === low ||
              (dev.number && `pc${dev.number}` === low) ||
              (dev.bindingId && dev.bindingId.toLowerCase() === low) ||
              (dev.deviceId && dev.deviceId.toLowerCase() === low) ||
              (dev.label && dev.label.toLowerCase().includes(low)) ||
              (bridge && bridge.clientId === filterDevice);
            if (!matchesFilter) continue;
          }
          const sourceId = dev.bindingId || dev.deviceId || "";
          let servers = (Array.isArray(dev.mcps) ? dev.mcps : []).map((m) => ({
            name: m.name,
            transport: m.transport || "stdio",
            enabled: true,
            description: descFor(sourceId, m.name) || m.description || "",
          }));
          let detailed = false;
          if (bridge) {
            const resBridge = mcpAdmin.resolveBridge(scope.owner, {
              device: bridge.clientId,
              numberedDevices: numbered,
            });
            if (resBridge.ok) {
              const live = await mcpAdmin.invoke(resBridge.bridge, "list", {}, { timeoutMs: 12_000, signal: controller.signal });
              if (live.ok && Array.isArray(live.data?.servers)) {
                detailed = true;
                servers = live.data.servers.map((srv) => ({
                  ...srv,
                  description: descFor(sourceId, srv.name) || descFor(bridge.deviceId, srv.name) || "",
                }));
              }
            }
          }
          devicesOut.push({
            tag,
            number: dev.number || null,
            label: dev.label || "ПК",
            bindingId: dev.bindingId || "",
            deviceId: dev.deviceId || "",
            online: Boolean(dev.online || dev.mcpOnline),
            adminBridgeOnline: Boolean(bridge),
            isCurrentClient: Boolean(bridge && targetClientId && bridge.clientId === targetClientId),
            platform: bridge?.platform || "",
            detailed,
            servers,
          });
        }

        // Include any desktop bridge not yet paired/numbered in relay
        for (const bridge of bridges) {
          if (usedBridgeClients.has(bridge.clientId)) continue;
          if (filterDevice) {
            const low = filterDevice.toLowerCase();
            const matchesFilter =
              bridge.clientId === filterDevice ||
              (bridge.bindingId && bridge.bindingId.toLowerCase() === low) ||
              (bridge.deviceId && bridge.deviceId.toLowerCase() === low) ||
              (bridge.deviceLabel && bridge.deviceLabel.toLowerCase().includes(low));
            if (!matchesFilter) continue;
          }
          let servers = [];
          const resBridge = mcpAdmin.resolveBridge(scope.owner, { device: bridge.clientId });
          if (resBridge.ok) {
            const live = await mcpAdmin.invoke(resBridge.bridge, "list", {}, { timeoutMs: 12_000, signal: controller.signal });
            if (live.ok && Array.isArray(live.data?.servers)) {
              const src = bridge.bindingId || bridge.deviceId || "";
              servers = live.data.servers.map((srv) => ({
                ...srv,
                description: descFor(src, srv.name) || "",
              }));
            }
          }
          devicesOut.push({
            tag: bridge.deviceLabel || "этот пк",
            number: null,
            label: bridge.deviceLabel || "этот пк",
            bindingId: bridge.bindingId || "",
            deviceId: bridge.deviceId || "",
            online: true,
            adminBridgeOnline: true,
            isCurrentClient: Boolean(targetClientId && bridge.clientId === targetClientId),
            platform: bridge.platform || "",
            detailed: true,
            servers,
          });
        }

        sendJson(res, 200, {
          ok: true,
          devices: devicesOut,
          chatMcps: normalizeSessionMcps(callerSession.mcps),
        });
        return true;
      }

      if (action === "reload_chat_mcps") {
        const numbered = await getNumberedDevices(true);
        const defaultDevice = typeof body.device === "string" ? body.device.trim() : "";
        const connectRaw = Array.isArray(body.connect) ? body.connect : [];
        const disconnectRaw = Array.isArray(body.disconnect) ? body.disconnect : [];
        const restartTurn = body.restartTurn !== false;
        const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 240) : "";

        const parseEntry = (raw) => {
          if (typeof raw === "string") return { name: raw.trim().toLowerCase(), device: defaultDevice };
          if (raw && typeof raw === "object") {
            return {
              name: String(raw.name || "").trim().toLowerCase(),
              device: String(raw.device || defaultDevice || "").trim(),
            };
          }
          return { name: "", device: "" };
        };

        const resolveDeviceSpec = (spec, availableList) => {
          if (spec) {
            const low = spec.toLowerCase();
            const numMatch = /^(?:пк|pc)\s*(\d+)$/i.exec(low);
            if (numMatch) {
              const dev = numbered.find((d) => Number(d.number) === Number(numMatch[1]));
              if (dev) return dev;
            }
            const byMeta = numbered.find(
              (d) =>
                (d.bindingId && d.bindingId.toLowerCase() === low) ||
                (d.deviceId && d.deviceId.toLowerCase() === low) ||
                (d.label && d.label.toLowerCase() === low)
            );
            if (byMeta) return byMeta;
          }
          // Try preferred desktop bridge
          const bridgeRes = mcpAdmin.resolveBridge(scope.owner, {
            device: spec,
            preferredClientId: targetClientId,
            numberedDevices: numbered,
          });
          if (bridgeRes.ok) {
            const meta = findDeviceMeta(numbered, bridgeRes.bridge);
            if (meta) return meta;
            return {
              bindingId: bridgeRes.bridge.bindingId,
              deviceId: bridgeRes.bridge.deviceId,
              label: bridgeRes.bridge.deviceLabel || "ПК",
            };
          }
          if (Array.isArray(availableList) && availableList.length === 1) {
            return {
              bindingId: availableList[0].bindingId,
              deviceId: availableList[0].deviceId,
              label: availableList[0].deviceLabel || "ПК",
            };
          }
          return null;
        };

        const matchesTargetDevice = (mcpItem, dev) => {
          if (!dev) return true;
          if (dev.bindingId && mcpItem.bindingId) return dev.bindingId === mcpItem.bindingId;
          if (dev.deviceId && mcpItem.deviceId) return dev.deviceId === mcpItem.deviceId;
          if (dev.label && mcpItem.deviceLabel) return dev.label.toLowerCase() === mcpItem.deviceLabel.toLowerCase();
          return false;
        };

        // Wait briefly for relay sync if a freshly saved local MCP is being connected.
        let available = (await pcWorkspaceProxy?.listAvailableMcps?.(scope.owner, { forceRefresh: true })) || [];
        const connectEntries = connectRaw.map(parseEntry).filter((e) => e.name);
        if (connectEntries.length > 0 && pcWorkspaceProxy?.listAvailableMcps) {
          const allFound = () =>
            connectEntries.every((entry) => {
              const dev = resolveDeviceSpec(entry.device, null);
              return available.some((a) => a.name === entry.name && (!dev || matchesTargetDevice(a, dev)));
            });
          for (let attempt = 0; attempt < 6 && !allFound() && !controller.signal.aborted; attempt++) {
            await new Promise((r) => setTimeout(r, 450));
            pilotCache?.invalidate?.(scope.owner);
            available = await pcWorkspaceProxy.listAvailableMcps(scope.owner, { forceRefresh: true });
          }
        }

        const latestSession = db.getSession(callerKey, scope.owner);
        if (!latestSession || latestSession.readOnly) {
          sendJson(res, 200, { ok: false, error: "Диалог недоступен для изменения" });
          return true;
        }

        let nextMcps = normalizeSessionMcps(latestSession.mcps);
        const connectedNames = [];
        const disconnectedNames = [];
        const notFound = [];

        for (const entry of disconnectRaw.map(parseEntry).filter((e) => e.name)) {
          const dev = entry.device ? resolveDeviceSpec(entry.device, null) : null;
          const before = nextMcps.length;
          nextMcps = nextMcps.filter((m) => {
            if (m.name !== entry.name) return true;
            if (m.builtin || m.bindingId === "amadeus") return true;
            if (dev && !matchesTargetDevice(m, dev)) return true;
            return false;
          });
          if (nextMcps.length < before) disconnectedNames.push(entry.name);
        }

        for (const entry of connectEntries) {
          if (!MCP_NAME_RE.test(entry.name) || RESERVED_MCP_NAMES.has(entry.name)) {
            notFound.push({ name: entry.name, error: "недопустимое имя MCP" });
            continue;
          }
          const dev = resolveDeviceSpec(entry.device, null);
          const candidates = available.filter(
            (a) => a.name === entry.name && (!dev || matchesTargetDevice(a, dev))
          );
          if (candidates.length === 1) {
            const pick = candidates[0];
            nextMcps = normalizeSessionMcps([...nextMcps, pick]);
            connectedNames.push(pick.name);
          } else if (candidates.length > 1) {
            notFound.push({ name: entry.name, error: "сервер с таким именем есть на нескольких ПК — укажи device" });
          } else if (dev && (dev.bindingId || dev.deviceId || dev.label)) {
            // Even if relay hasn't reported it yet or it's disabled/reconnecting, attach the device reference if user explicitly asked, or warn
            notFound.push({
              name: entry.name,
              error: `MCP «${entry.name}» не виден онлайн на устройстве (${dev.label || entry.device || "пк"}). Убедись, что сервер включён (enabled: true) и десктоп-клиент подключён.`,
            });
          } else {
            notFound.push({
              name: entry.name,
              error: `MCP «${entry.name}» не найден онлайн среди локальных серверов. Проверь list_local_mcps и enabled: true.`,
            });
          }
        }

        const updated = db.patchSession(callerKey, scope.owner, { mcps: nextMcps, touchUpdatedAt: false });
        eventBus.broadcast(scope.owner, "sessions", { action: "mcps", sessionKey: callerKey, mcps: updated.mcps });

        let autoRestart = false;
        if (restartTurn && typeof callerRun?.scheduleMcpReload === "function") {
          const reloadLabels = connectedNames.length
            ? connectedNames
            : disconnectedNames.length
              ? disconnectedNames
              : ["local-mcp"];
          for (const lbl of reloadLabels) {
            if (callerRun.scheduleMcpReload(lbl, reason ? { note: reason } : null)) {
              autoRestart = true;
            }
          }
        }

        sendJson(res, 200, {
          ok: notFound.length === 0 || connectedNames.length > 0 || disconnectedNames.length > 0 || autoRestart,
          connected: connectedNames,
          disconnected: disconnectedNames,
          ...(notFound.length ? { notFound } : {}),
          mcps: updated.mcps,
          autoRestart,
          availableFrom: autoRestart ? "auto_restart" : "next_turn",
          ...(autoRestart
            ? {
                instruction:
                  "Обновлённые MCP запланированы к перезагрузке. Кратко заверши текущий шаг без просьб написать «продолжай» — Amadeus автоматически перезапустит ход с обновлёнными инструментами для проверки.",
              }
            : {}),
        });
        return true;
      }

      // Remaining actions require an online Amadeus Desktop admin bridge
      const numbered = await getNumberedDevices(false);
      const resolved = mcpAdmin.resolveBridge(scope.owner, {
        device: typeof body.device === "string" ? body.device : "",
        preferredClientId: targetClientId,
        numberedDevices: numbered,
      });
      if (!resolved.ok) {
        sendJson(res, 200, { ok: false, error: resolved.error, bridges: resolved.bridges });
        return true;
      }
      const bridge = resolved.bridge;
      const targetInfo = describeBridgeTarget(numbered, bridge);
      const sourceId = targetInfo.bindingId || targetInfo.deviceId || "";

      if (action === "export_mcp_json") {
        const resRpc = await mcpAdmin.invoke(bridge, "export_json", {}, { timeoutMs: 15_000, signal: controller.signal });
        if (!resRpc.ok) {
          sendJson(res, 200, { ok: false, error: resRpc.error, device: targetInfo });
          return true;
        }
        sendJson(res, 200, { ok: true, device: targetInfo, json: resRpc.data?.json || "" });
        return true;
      }

      if (action === "import_mcp_json") {
        const rawJson = typeof body.json === "string" ? body.json : "";
        if (!rawJson.trim()) {
          sendJson(res, 200, { ok: false, error: "Передай непустую строку json" });
          return true;
        }
        const resRpc = await mcpAdmin.invoke(bridge, "import_json", { json: rawJson }, { timeoutMs: 20_000, signal: controller.signal });
        if (!resRpc.ok) {
          sendJson(res, 200, { ok: false, error: resRpc.error, device: targetInfo });
          return true;
        }
        pilotCache?.invalidate?.(scope.owner);
        sendJson(res, 200, { ok: true, device: targetInfo, servers: resRpc.data?.servers || [] });
        return true;
      }

      if (action === "save_local_mcp") {
        const name = String(body.name || "").trim().toLowerCase();
        const previousName = String(body.previousName || "").trim().toLowerCase();
        if (!MCP_NAME_RE.test(name) || RESERVED_MCP_NAMES.has(name)) {
          sendJson(res, 200, { ok: false, error: "Неверное имя MCP (латиница, цифры, - и _, 1..32 симв., кроме amadeus и pc)" });
          return true;
        }
        if (previousName && (!MCP_NAME_RE.test(previousName) || RESERVED_MCP_NAMES.has(previousName))) {
          sendJson(res, 200, { ok: false, error: "Неверное previousName" });
          return true;
        }
        let cleanDesc;
        if (body.description !== undefined) {
          const rawDesc = String(body.description || "").trim();
          if (rawDesc === "") {
            cleanDesc = "";
          } else {
            cleanDesc = shortDescription(rawDesc);
            if (!cleanDesc) {
              sendJson(res, 200, { ok: false, error: "Описание MCP — до 30 слов и 240 символов (или пустая строка для очистки)" });
              return true;
            }
          }
        }
        const transport = body.transport === "http" ? "http" : "stdio";
        const cfg = {
          name,
          transport,
          enabled: body.enabled !== false,
        };
        if (transport === "http") {
          cfg.url = String(body.url || "").trim();
          if (!cfg.url) {
            sendJson(res, 200, { ok: false, error: "Для transport='http' требуется url" });
            return true;
          }
          if (body.headers && typeof body.headers === "object" && !Array.isArray(body.headers)) {
            cfg.headers = Object.fromEntries(
              Object.entries(body.headers)
                .filter(([k]) => String(k || "").trim())
                .map(([k, v]) => [String(k).trim(), String(v ?? "")])
            );
          }
        } else {
          cfg.command = String(body.command || "").trim();
          if (!cfg.command) {
            sendJson(res, 200, { ok: false, error: "Для transport='stdio' требуется command" });
            return true;
          }
          if (Array.isArray(body.args)) {
            cfg.args = body.args.map((a) => String(a ?? ""));
          }
          if (typeof body.cwd === "string" && body.cwd.trim()) {
            cfg.cwd = body.cwd.trim();
          }
          if (body.env && typeof body.env === "object" && !Array.isArray(body.env)) {
            cfg.env = Object.fromEntries(
              Object.entries(body.env)
                .filter(([k]) => String(k || "").trim())
                .map(([k, v]) => [String(k).trim(), String(v ?? "")])
            );
          }
        }
        const resRpc = await mcpAdmin.invoke(
          bridge,
          "save",
          { config: cfg, previousName },
          { timeoutMs: 20_000, signal: controller.signal }
        );
        if (!resRpc.ok) {
          sendJson(res, 200, { ok: false, error: resRpc.error, device: targetInfo });
          return true;
        }
        if (cleanDesc !== undefined && UUID_RE.test(sourceId)) {
          db.saveMcpDescription?.(scope.owner, sourceId, name, cleanDesc, previousName);
        }
        pilotCache?.invalidate?.(scope.owner);
        sendJson(res, 200, {
          ok: true,
          device: targetInfo,
          server: cfg,
          ...(cleanDesc !== undefined ? { description: cleanDesc } : {}),
          servers: resRpc.data?.servers || [],
        });
        return true;
      }

      if (action === "delete_local_mcp") {
        const name = String(body.name || "").trim().toLowerCase();
        if (!MCP_NAME_RE.test(name) || RESERVED_MCP_NAMES.has(name)) {
          sendJson(res, 200, { ok: false, error: "Неверное имя MCP" });
          return true;
        }
        const resRpc = await mcpAdmin.invoke(bridge, "delete", { name }, { timeoutMs: 20_000, signal: controller.signal });
        if (!resRpc.ok) {
          sendJson(res, 200, { ok: false, error: resRpc.error, device: targetInfo });
          return true;
        }
        if (UUID_RE.test(sourceId)) {
          db.saveMcpDescription?.(scope.owner, sourceId, name, "");
        }
        pilotCache?.invalidate?.(scope.owner);
        sendJson(res, 200, { ok: true, device: targetInfo, deleted: name, servers: resRpc.data?.servers || [] });
        return true;
      }

      if (action === "toggle_local_mcp") {
        const name = String(body.name || "").trim().toLowerCase();
        if (!MCP_NAME_RE.test(name) || RESERVED_MCP_NAMES.has(name)) {
          sendJson(res, 200, { ok: false, error: "Неверное имя MCP" });
          return true;
        }
        const enabled = Boolean(body.enabled);
        const resRpc = await mcpAdmin.invoke(bridge, "toggle", { name, enabled }, { timeoutMs: 20_000, signal: controller.signal });
        if (!resRpc.ok) {
          sendJson(res, 200, { ok: false, error: resRpc.error, device: targetInfo });
          return true;
        }
        pilotCache?.invalidate?.(scope.owner);
        sendJson(res, 200, { ok: true, device: targetInfo, name, enabled, servers: resRpc.data?.servers || [] });
        return true;
      }

      if (action === "test_local_mcp") {
        let cfg = body.config && typeof body.config === "object" && !Array.isArray(body.config) ? body.config : null;
        if (!cfg) {
          const name = String(body.name || "").trim().toLowerCase();
          if (!name) {
            sendJson(res, 200, { ok: false, error: "Укажи name существующего MCP или объект config для проверки" });
            return true;
          }
          const listRes = await mcpAdmin.invoke(bridge, "list", {}, { timeoutMs: 12_000, signal: controller.signal });
          if (!listRes.ok) {
            sendJson(res, 200, { ok: false, error: listRes.error, device: targetInfo });
            return true;
          }
          cfg = (listRes.data?.servers || []).find((s) => String(s?.name || "").toLowerCase() === name) || null;
          if (!cfg) {
            sendJson(res, 200, { ok: false, error: `Локальный MCP «${name}» не найден на ${targetInfo.tag}`, device: targetInfo });
            return true;
          }
        }
        const testRes = await mcpAdmin.invoke(bridge, "test", { config: cfg }, { timeoutMs: 25_000, signal: controller.signal });
        if (!testRes.ok) {
          sendJson(res, 200, { ok: false, error: testRes.error, device: targetInfo });
          return true;
        }
        sendJson(res, 200, { ...(testRes.data || {}), device: targetInfo });
        return true;
      }
    }

    if (
      [
        "read_pages_guide",
        "list_pages",
        "read_page",
        "publish_page",
        "update_page",
        "unpublish_page",
        "delete_page",
        "page_sql",
        "page_rpc",
        "list_page_assets",
        "upload_page_asset",
        "page_asset_upload_init",
        "page_asset_upload_chunk",
        "page_asset_upload_finish",
        "delete_page_asset",
      ].includes(action)
    ) {
      if (!scope.pageToolsEnabled) {
        sendJson(res, 200, { ok: false, error: "MCP пейджес (pages) не подключён в этом диалоге" });
        return true;
      }
      if (action === "read_pages_guide") {
        try {
          const text = await fs.promises.readFile(path.join(PERSONA_DIR, "pages.md"), "utf8");
          sendJson(res, 200, { ok: true, text });
        } catch {
          sendJson(res, 200, { ok: false, error: "Файл persona/pages.md недоступен" });
        }
        return true;
      }
      const isMutation = !["list_pages", "read_page", "list_page_assets"].includes(action);
      if (!callerSession || scope.purpose !== "legacy-chat" || (callerSession.readOnly && isMutation)) {
        sendJson(res, 403, { ok: false, error: "доступ запрещён" });
        return true;
      }
      const opMap = {
        list_pages: "list",
        read_page: "read",
        publish_page: "publish",
        update_page: "update",
        unpublish_page: "unpublish",
        delete_page: "delete",
        page_sql: "sql",
        page_rpc: "rpc",
        list_page_assets: "assets_list",
        upload_page_asset: "asset_put",
        page_asset_upload_init: "asset_upload_init",
        page_asset_upload_chunk: "asset_upload_chunk",
        page_asset_upload_finish: "asset_upload_finish",
        delete_page_asset: "asset_delete",
      };
      sendJson(res, 200, await webArtifacts.manage(scope.owner, { ...body, operation: opMap[action] }));
      return true;
    }

    if (action === "suggest_chat_title") {
      const applied = scope.purpose === "legacy-chat" && !!callerSession &&
        chatOrchestrator.handleSuggestedTitle(scope.owner, callerKey, body.title);
      sendJson(res, 200, { ok: true, applied });
      return true;
    }

    if (
      [
        "read_client_guide",
        "read_client_changelog",
        "list_clients",
        "install_local_client",
        "apply_client",
        "publish_client",
        "remove_client",
        "list_sdk_files",
        "read_sdk_file",
      ].includes(action) ||
      (action === "search_client_code" && scope.clientToolsEnabled)
    ) {
      if (!scope.clientToolsEnabled) {
        sendJson(res, 200, { ok: false, error: "MCP клиентов не подключён в этом диалоге" });
        return true;
      }
      if (action === "read_client_guide") {
        const [guide, changelog, ver] = await Promise.all([
          fs.promises.readFile(path.join(PERSONA_DIR, "clients.md"), "utf8").catch(() => ""),
          readClientChangelogText().catch(() => ""),
          readLiveClientVersions(),
        ]);
        const header = `Репозиторий Amadeus: https://github.com/Master-Ferrari/kurisu\nТекущая официальная версия Amadeus: v${ver.clientVersion}/${ver.webVersion} (клиент v${ver.clientVersion}, веб ${ver.webVersion}) · SDK v${ver.sdkVersion}`;
        const text = [
          header,
          guide.trim(),
          changelog.trim() ? `# История изменений (CLIENT_CHANGELOG.md)\n\n${changelog.trim()}` : "",
        ]
          .filter(Boolean)
          .join("\n\n---\n\n");
        sendJson(res, 200, { ok: true, text });
        return true;
      }
      if (action === "list_sdk_files") {
        const sub = typeof body.path === "string" && body.path.trim() ? body.path : "sdk";
        sendJson(res, 200, listClientSourceFiles(sub));
        return true;
      }
      if (action === "read_sdk_file") {
        const targetPath = typeof body.path === "string" ? body.path.trim() : "";
        let resRead = readClientSourceFile(targetPath, body.startLine, body.endLine);
        if (!resRead.ok && targetPath && !targetPath.startsWith("sdk/")) {
          const alt = readClientSourceFile(`sdk/${targetPath}`, body.startLine, body.endLine);
          if (alt.ok) resRead = alt;
        }
        sendJson(res, 200, resRead);
        return true;
      }
      if (action === "search_client_code") {
        sendJson(res, 200, searchClientSourceCode(body.query, typeof body.path === "string" ? body.path : "."));
        return true;
      }
      if (action === "read_client_changelog") {
        const [raw, ver] = await Promise.all([readClientChangelogText(), readLiveClientVersions()]);
        const sinceVersion = typeof body.sinceVersion === "string" ? body.sinceVersion.trim() : "";
        const parsed = parseClientChangelog(raw, sinceVersion);
        sendJson(res, 200, {
          ok: true,
          clientVersion: ver.clientVersion,
            webVersion: ver.webVersion,
            officialVersion: ver.officialVersion,
          sdkVersion: ver.sdkVersion,
          sinceVersion: sinceVersion || null,
          entries: parsed.entries,
          markdown: parsed.markdown,
        });
        return true;
      }
      if (!clientsRegistry) {
        sendJson(res, 200, { ok: false, error: "Реестр клиентов недоступен" });
        return true;
      }
      if (action === "list_clients") {
        const ver = await readLiveClientVersions();
        const reqId = typeof body.id === "string" ? body.id.trim().toLowerCase() : "";
        const reqSource = typeof body.source === "string" ? body.source.trim().toLowerCase() : "";
        if (reqId) {
          let found = null;
          let foundSource = null;
          if (reqSource === "draft") {
            found = clientsRegistry.getDraft(scope.owner, reqId);
            foundSource = "draft";
          } else if (reqSource === "catalog") {
            found = clientsRegistry.get(reqId);
            foundSource = "catalog";
          } else {
            found = clientsRegistry.getDraft(scope.owner, reqId);
            if (found) foundSource = "draft";
            else {
              found = clientsRegistry.get(reqId);
              if (found) foundSource = "catalog";
            }
          }
          if (!found) {
            sendJson(res, 200, { ok: false, error: `Клиент «${reqId}» не найден` });
            return true;
          }
          sendJson(res, 200, {
            ok: true,
            source: foundSource,
            clientVersion: ver.clientVersion,
            webVersion: ver.webVersion,
            officialVersion: ver.officialVersion,
            sdkVersion: ver.sdkVersion,
            client: found,
          });
          return true;
        }
        sendJson(res, 200, {
          ok: true,
          clientVersion: ver.clientVersion,
            webVersion: ver.webVersion,
            officialVersion: ver.officialVersion,
          sdkVersion: ver.sdkVersion,
          catalog: clientsRegistry.list(),
          drafts: clientsRegistry.listDrafts(scope.owner),
        });
        return true;
      }
      if (callerSession?.readOnly) {
        sendJson(res, 200, { ok: false, error: "Диалог находится в режиме только чтения" });
        return true;
      }
      const isAdmin = Boolean(adminService?.isAdmin?.(scope.owner));
      const authorName = (await resolveOwnerUsername?.(scope.owner)) || scope.owner;

      if (action === "install_local_client") {
        try {
          const saved = clientsRegistry.saveDraft({
            owner: scope.owner,
            authorName,
            id: body.id,
            kind: body.kind,
            name: body.name,
            version: body.version,
            targetCoreVersion: body.targetCoreVersion,
            description: body.description,
            changelog: body.changelog,
            icon: body.icon,
            files: body.files,
          });
          eventBus.broadcast(scope.owner, "clients", {
            action: "draft_saved",
            targetClientId,
            activate: Boolean(body.activate),
            client: saved.draft,
            url: `/app/clients/draft/${encodeURIComponent(saved.draft.id)}/`,
          });
          sendJson(res, 200, {
            ok: true,
            isUpdate: saved.isUpdate,
            url: `/app/clients/draft/${encodeURIComponent(saved.draft.id)}/`,
            draft: saved.draft,
            hint: "Черновик сохранён (виден только тебе). Открой меню версии в шапке Amadeus → «локальные черновики» или перейди по url.",
          });
        } catch (err) {
          sendJson(res, 200, { ok: false, error: err?.message || "Не удалось сохранить черновик клиента" });
        }
        return true;
      }

      if (action === "apply_client") {
        const cleanId = String(body.id || "").trim().toLowerCase();
        const source = body.source === "draft" ? "draft" : "catalog";
        const found = source === "draft"
          ? clientsRegistry.getDraft(scope.owner, cleanId)
          : clientsRegistry.get(cleanId);
        if (!found) {
          sendJson(res, 200, { ok: false, error: `Клиент «${cleanId}» не найден (${source})` });
          return true;
        }
        const url = source === "draft"
          ? `/app/clients/draft/${encodeURIComponent(found.id)}/`
          : `/app/clients/${encodeURIComponent(found.id)}/`;
        eventBus.broadcast(scope.owner, "clients", {
          action: "apply",
          source,
          targetClientId,
          activate: Boolean(body.activate),
          client: { ...found, files: undefined },
          url,
        });
        sendJson(res, 200, { ok: true, source, url, client: { ...found, files: undefined } });
        return true;
      }

      if (action === "publish_client") {
        try {
          const published = clientsRegistry.publish({
            id: body.id,
            kind: body.kind,
            name: body.name,
            version: body.version,
            targetCoreVersion: body.targetCoreVersion,
            description: body.description,
            changelog: body.changelog,
            icon: body.icon,
            files: body.files,
            fromDraft: body.fromDraft !== false && !body.files,
            owner: scope.owner,
            authorName,
            isAdmin,
          });
          eventBus.broadcastAll?.("clients", {
            action: "catalog_changed",
            id: published.client.id,
            version: published.client.version,
          });
          sendJson(res, 200, {
            ok: true,
            isUpdate: published.isUpdate,
            url: `/app/clients/${encodeURIComponent(published.client.id)}/`,
            client: published.client,
          });
        } catch (err) {
          sendJson(res, 200, { ok: false, error: err?.message || "Не удалось опубликовать клиент" });
        }
        return true;
      }

      if (action === "remove_client") {
        const cleanId = String(body.id || "").trim().toLowerCase();
        if (!cleanId) {
          sendJson(res, 200, { ok: false, error: "Укажи id клиента" });
          return true;
        }
        const removeScope = ["draft", "catalog", "both"].includes(body.scope) ? body.scope : "draft";
        try {
          if (removeScope === "catalog" || removeScope === "both") {
            clientsRegistry.remove(cleanId, { owner: scope.owner, isAdmin });
            eventBus.broadcastAll?.("clients", { action: "catalog_changed", id: cleanId });
          }
          if (removeScope === "draft" || removeScope === "both") {
            clientsRegistry.removeDraft(scope.owner, cleanId);
            eventBus.broadcast(scope.owner, "clients", { action: "draft_changed", id: cleanId });
          }
          sendJson(res, 200, { ok: true, id: cleanId, scope: removeScope });
        } catch (err) {
          sendJson(res, 200, { ok: false, error: err?.message || "Не удалось удалить клиент" });
        }
        return true;
      }
    }

    if (action === "list_mcps" || action === "request_mcp") {
      if (action === "request_mcp") {
        req.setTimeout(0);
        res.setTimeout(0);
      }
      const controller = new AbortController();
      const cancel = () => controller.abort();
      res.once("close", cancel);
      try {
        const reply = await mcpAccess(scope, { ...body, action }, controller.signal);
        if (!res.destroyed) sendJson(res, 200, reply);
      } finally {
        res.off("close", cancel);
      }
      return true;
    }

    if (
      [
        "read_plugin_guide",
        "list_plugins",
        "apply_plugin",
        "install_local_plugin",
        "publish_plugin",
        "remove_plugin",
        "list_plugin_assets",
        "delete_plugin_asset",
        "list_client_files",
        "read_client_file",
        "search_client_code",
      ].includes(action)
    ) {
      if (!scope.pluginToolsEnabled) {
        sendJson(res, 200, { ok: false, error: "MCP плагинов не подключён в этом диалоге" });
        return true;
      }
      if (action === "read_plugin_guide") {
        const [guideHtml, apiGuide, refMenu, refObamify] = await Promise.all([
          fs.promises.readFile(path.join(CLIENT_PUBLIC_DIR, "framemono-guide.html"), "utf8").catch(() => ""),
          fs.promises.readFile(path.join(PERSONA_DIR, "plugins.md"), "utf8").catch(() => ""),
          fs.promises.readFile(path.join(PERSONA_DIR, "plugin-cover-refs", "better-plugin-menu.webp")).catch(() => null),
          fs.promises.readFile(path.join(PERSONA_DIR, "plugin-cover-refs", "obamify.webp")).catch(() => null),
        ]);
        const refs = [];
        if (refMenu?.length) {
          refs.push({ id: "better-plugin-menu", label: "витрина плагинов", mimeType: "image/webp", base64: refMenu.toString("base64") });
        }
        if (refObamify?.length) {
          refs.push({ id: "obamify", label: "обамафикация", mimeType: "image/webp", base64: refObamify.toString("base64") });
        }
        sendJson(res, 200, { ok: true, guideHtml, apiGuide, refs });
        return true;
      }
      if (action === "list_client_files") {
        sendJson(res, 200, listClientSourceFiles(typeof body.path === "string" ? body.path : "."));
        return true;
      }
      if (action === "read_client_file") {
        sendJson(res, 200, readClientSourceFile(body.path, body.startLine, body.endLine));
        return true;
      }
      if (action === "search_client_code") {
        sendJson(res, 200, searchClientSourceCode(body.query, typeof body.path === "string" ? body.path : "."));
        return true;
      }
      if (!pluginsRegistry) {
        sendJson(res, 200, { ok: false, error: "Реестр плагинов недоступен" });
        return true;
      }
      if (action === "list_plugins") {
        const reqId = typeof body.id === "string" ? body.id.trim().toLowerCase() : "";
        const listScope = ["all", "catalog", "drafts"].includes(body.scope) ? body.scope : "all";
        const includeCode = body.includeCode !== false;
        const currentAuthorName = (await resolveOwnerUsername?.(scope.owner)) || scope.owner;
        if (reqId) {
          const found = pluginsRegistry.getForOwner
            ? pluginsRegistry.getForOwner(scope.owner, reqId, { scope: listScope, includeCode })
            : pluginsRegistry.get(reqId);
          if (!found) {
            sendJson(res, 200, { ok: false, error: `Плагин «${reqId}» не найден` });
            return true;
          }
          sendJson(res, 200, { ok: true, plugin: found });
          return true;
        }
        const mineOnly = Boolean(body.mine);
        const plugins = pluginsRegistry.listForOwner
          ? pluginsRegistry.listForOwner(scope.owner, { mine: mineOnly, scope: listScope })
          : pluginsRegistry.list();
        sendJson(res, 200, {
          ok: true,
          currentAuthor: { owner: String(scope.owner), name: currentAuthorName },
          mine: mineOnly,
          scope: listScope,
          plugins,
        });
        return true;
      }
      if (action === "list_plugin_assets") {
        const reqId = typeof body.id === "string" ? body.id.trim().toLowerCase() : "";
        if (!PLUGIN_ID_RE.test(reqId)) {
          sendJson(res, 200, { ok: false, error: "укажи корректный id плагина" });
          return true;
        }
        const source = ["all", "auto", "catalog", "local"].includes(body.scope)
          ? (body.scope === "all" ? "auto" : body.scope)
          : "auto";
        const listed = pluginsRegistry.listAssets
          ? pluginsRegistry.listAssets(reqId, { owner: scope.owner, source })
          : { assets: [], totalBytes: 0, maxTotalBytes: 0, maxCount: 0 };
        sendJson(res, 200, { ok: true, id: reqId, source, ...listed });
        return true;
      }
      if (callerSession?.readOnly) {
        sendJson(res, 200, { ok: false, error: "Диалог находится в режиме только чтения" });
        return true;
      }
      const isAdmin = Boolean(adminService?.isAdmin?.(scope.owner));
      const authorName = (await resolveOwnerUsername?.(scope.owner)) || scope.owner;

      if (action === "delete_plugin_asset") {
        try {
          const deleted = pluginsRegistry.deleteAsset({
            id: body.id,
            assetPath: body.path,
            owner: scope.owner,
            scope: body.scope === "catalog" ? "catalog" : "local",
            isAdmin,
          });
          if (deleted.scope === "catalog") {
            eventBus.broadcastAll?.("plugins", { action: "catalog_changed" });
          }
          sendJson(res, 200, { ok: true, ...deleted });
        } catch (err) {
          sendJson(res, 200, { ok: false, error: err?.message || "Не удалось удалить ассет плагина" });
        }
        return true;
      }

      const MAX_SSE_INLINE_PLUGIN_BYTES = 256 * 1024;
      const toSseApplyPlugin = (bundle) => {
        const codeBytes = typeof bundle?.code === "string" ? Buffer.byteLength(bundle.code, "utf8") : 0;
        if (codeBytes > MAX_SSE_INLINE_PLUGIN_BYTES) {
          const { code: _code, agentsMd: _agentsMd, ...meta } = bundle;
          return { ...meta, codeOmitted: true };
        }
        return bundle;
      };

      if (action === "apply_plugin" || action === "install_local_plugin") {
        if (action === "install_local_plugin" && (!targetClientId || callerRun?.owner !== scope.owner ||
            chatOrchestrator.getActiveRun(callerKey) !== callerRun)) {
          sendJson(res, 200, { ok: false, error: "для локальной установки запусти запрос с нужного устройства Amadeus" });
          return true;
        }
        const cleanId = String(body.id || "").trim().toLowerCase();
        if (!PLUGIN_ID_RE.test(cleanId)) {
          sendJson(res, 200, { ok: false, error: "id плагина должен состоять из 2..40 символов a-z, 0-9, - или _" });
          return true;
        }
        const enabled = body.enabled !== false;
        const hasCode = typeof body.code === "string" && body.code.trim().length > 0;
        if (!hasCode && action === "install_local_plugin") {
          sendJson(res, 200, { ok: false, error: "для локальной установки нужен код плагина" });
          return true;
        }
        if (hasCode) {
          let saved;
          try {
            saved = pluginsRegistry.saveDraft({
              id: cleanId,
              name: body.name,
              description: body.description,
              icon: body.icon,
              code: body.code,
              agentsMd: body.agentsMd,
              owner: scope.owner,
              authorName,
            });
          } catch (err) {
            sendJson(res, 200, { ok: false, error: err?.message || "Не удалось сохранить черновик плагина" });
            return true;
          }
          const bundle = {
            ...saved.plugin,
            ...(body.description !== undefined || saved.plugin.description ? { description: saved.plugin.description } : {}),
            code: saved.code,
            agentsMd: saved.agentsMd,
            enabled,
            localDraft: true,
          };
          eventBus.broadcast(scope.owner, "plugins", {
            action: "apply",
            targetClientId,
            plugin: toSseApplyPlugin(bundle),
          });
          sendJson(res, 200, {
            ok: true,
            ...(action === "install_local_plugin" ? {
              dispatched: true, readiness: "unconfirmed",
              hint: "Код отправлен на устройство. Проверь готовность в панели плагинов. Для новых разрешений или нативной программы может потребоваться подтверждение в модалке установки.",
            } : { applied: true }),
            targetedClient: Boolean(targetClientId),
            plugin: {
              ...saved.plugin,
              enabled,
            },
          });
          return true;
        }

        const fromCatalog = pluginsRegistry.get(cleanId);
        if (!fromCatalog) {
          sendJson(res, 200, {
            ok: false,
            error: `Плагин «${cleanId}» не найден в каталоге (передай code для установки нового модуля)`,
          });
          return true;
        }
        eventBus.broadcast(scope.owner, "plugins", {
          action: "apply",
          targetClientId,
          plugin: toSseApplyPlugin({ ...fromCatalog, enabled }),
        });
        sendJson(res, 200, {
          ok: true,
          applied: true,
          fromCatalog: true,
          targetedClient: Boolean(targetClientId),
          plugin: {
            id: fromCatalog.id,
            name: fromCatalog.name,
            description: fromCatalog.description,
            authorName: fromCatalog.authorName,
            updatedAt: fromCatalog.updatedAt,
            enabled,
          },
        });
        return true;
      }

      if (action === "publish_plugin") {
        try {
          const published = pluginsRegistry.publish({
            id: body.id,
            name: body.name,
            description: body.description,
            icon: body.icon,
            code: body.code,
            agentsMd: body.agentsMd,
            owner: scope.owner,
            authorName,
            isAdmin,
          });
          eventBus.broadcastAll?.("plugins", { action: "catalog_changed" });
          const shouldApply = body.apply !== false;
          if (shouldApply) {
            const normalizedCode = String(body.code).replace(/\r\n/g, "\n");
            eventBus.broadcast(scope.owner, "plugins", {
              action: "apply",
              targetClientId,
              plugin: toSseApplyPlugin({ ...published.plugin, code: normalizedCode, agentsMd: published.agentsMd, enabled: true }),
            });
          }
          sendJson(res, 200, {
            ok: true,
            isUpdate: published.isUpdate,
            applied: shouldApply,
            plugin: published.plugin,
          });
        } catch (err) {
          sendJson(res, 200, { ok: false, error: err?.message || "Не удалось опубликовать плагин" });
        }
        return true;
      }

      if (action === "remove_plugin") {
        const cleanId = String(body.id || "").trim().toLowerCase();
        if (!cleanId) {
          sendJson(res, 200, { ok: false, error: "Укажи id плагина" });
          return true;
        }
        const removeScope = ["local", "catalog", "both"].includes(body.scope) ? body.scope : "local";
        try {
          if (removeScope === "catalog" || removeScope === "both") {
            pluginsRegistry.remove(cleanId, { owner: scope.owner, isAdmin });
            eventBus.broadcastAll?.("plugins", { action: "catalog_changed" });
          }
          if (removeScope === "local" || removeScope === "both") {
            pluginsRegistry.deleteOwnerNativeBinaries?.(scope.owner, cleanId);
            pluginsRegistry.deleteOwnerAssets?.(scope.owner, cleanId);
            pluginsRegistry.removeDraft?.(scope.owner, cleanId);
            eventBus.broadcast(scope.owner, "plugins", {
              action: "remove_local",
              targetClientId,
              id: cleanId,
            });
          }
          sendJson(res, 200, { ok: true, id: cleanId, scope: removeScope });
        } catch (err) {
          sendJson(res, 200, { ok: false, error: err?.message || "Не удалось убрать плагин" });
        }
        return true;
      }
    }

    let created = null;
    if (
      ["create_chat", "list_models", "set_timer", "cancel_wait", "create_event", "update_event", "delete_event", "list_events"].includes(action) &&
      !callerSession
    ) {
      sendJson(res, 403, { ok: false, error: "Вызывающий диалог не найден" });
      return true;
    }
    if (action === "get_chat_info" && !callerSession && !rawRef) {
      sendJson(res, 403, { ok: false, error: "Вызывающий диалог не найден" });
      return true;
    }
    if (action === "get_chat_info") {
      const targetSess = rawRef ? db.resolveSessionByAgentRef(scope.owner, parseAgentChatRef(rawRef).baseRef) : callerSession;
      if (!targetSess) {
        sendJson(res, 200, { ok: false, error: `Диалог "${rawRef}" не найден или принадлежит другому пользователю.` });
        return true;
      }
      const project = targetSess.projectId && projectsStore.getForOwner(targetSess.projectId, scope.owner);
      const summary = buildChatStateSummary(targetSess, { owner: scope.owner });
      sendJson(res, 200, {
        ok: true,
        nodeId: summary.nodeId,
        ...(summary.nodeUnavailable ? { nodeUnavailable: true } : {}),
        chat: {
          ref: summary.ref, title: summary.title, nodeId: summary.nodeId,
          ...(summary.nodeUnavailable ? { nodeUnavailable: true } : {}),
          model: summary.activeModel,
          projectId: project?.id || null, projectName: project?.name || null,
          thinkingLevel: summary.thinkingLevel, state: summary.state, workspaceMode: summary.workspaceMode,
          readOnly: summary.readOnly, autoApprove: targetSess.autoApprove, pinned: targetSess.pinned,
          mirrorTelegram: targetSess.tgMirrorEnabled,
          contextUsed: targetSess.contextUsed, contextLimit: targetSess.contextLimit,
          waits: chatOrchestrator.chatWaits.list(targetSess.key, scope.owner),
          events: chatOrchestrator.chatEvents.list(targetSess.key, scope.owner),
          defaultTimezone: chatOrchestrator.chatEvents.getOwnerTimezone(scope.owner),
        },
      });
      return true;
    }
    if (action === "list_events") {
      sendJson(res, 200, {
        ok: true,
        defaultTimezone: chatOrchestrator.chatEvents.getOwnerTimezone(scope.owner),
        events: chatOrchestrator.chatEvents.list(callerSession.key, scope.owner),
      });
      return true;
    }
    if (action === "create_event") {
      const callerRun = chatOrchestrator.getActiveRun(callerSession.key);
      const reg = chatOrchestrator.chatEvents.createEvent({
        owner: scope.owner,
        callerKey: callerSession.key,
        schedule: body.schedule,
        at: body.at,
        timezone: body.timezone,
        recurring: body.recurring,
        prompt: body.prompt,
        label: body.label,
        enabled: body.enabled,
        clientId: callerRun?.owner === scope.owner ? callerRun.clientId : "",
        mcpApprovalClient: callerRun?.owner === scope.owner ? callerRun.mcpApprovalClient : "",
      });
      if (!reg.ok) {
        sendJson(res, 200, { ok: false, error: reg.error });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        eventId: reg.event.id,
        event: reg.event,
        events: chatOrchestrator.chatEvents.list(callerSession.key, scope.owner),
      });
      return true;
    }
    if (action === "update_event") {
      const upd = chatOrchestrator.chatEvents.updateEvent(callerSession.key, scope.owner, body.eventId, {
        schedule: body.schedule,
        at: body.at,
        timezone: body.timezone,
        recurring: body.recurring,
        prompt: body.prompt,
        label: body.label,
        enabled: body.enabled,
      });
      if (!upd.ok) {
        sendJson(res, 200, { ok: false, error: upd.error });
        return true;
      }
      sendJson(res, 200, {
        ok: true,
        eventId: upd.event.id,
        event: upd.event,
        events: chatOrchestrator.chatEvents.list(callerSession.key, scope.owner),
      });
      return true;
    }
    if (action === "delete_event") {
      const del = chatOrchestrator.chatEvents.deleteEvent(callerSession.key, scope.owner, {
        eventId: body.eventId,
        all: Boolean(body.all),
      });
      sendJson(res, 200, {
        ...del,
        events: chatOrchestrator.chatEvents.list(callerSession.key, scope.owner),
      });
      return true;
    }
    if (action === "set_timer") {
      const callerRun = chatOrchestrator.getActiveRun(callerSession.key);
      let fireAt = 0;
      if (body.at !== undefined && body.at !== null && body.at !== "") {
        const parsed = typeof body.at === "number" ? body.at : Date.parse(String(body.at));
        if (!Number.isFinite(parsed) || parsed <= Date.now()) {
          sendJson(res, 200, { ok: false, error: "Параметр at должен указывать время в будущем (ISO-8601 или unix ms)." });
          return true;
        }
        fireAt = Math.round(parsed);
      }
      const delaySeconds = body.delaySeconds ?? body.durationSeconds;
      const reg = chatOrchestrator.chatWaits.registerTimer({
        owner: scope.owner,
        callerKey: callerSession.key,
        delaySeconds,
        fireAt,
        prompt: body.prompt,
        label: body.label,
        clientId: callerRun?.owner === scope.owner ? callerRun.clientId : "",
        mcpApprovalClient: callerRun?.owner === scope.owner ? callerRun.mcpApprovalClient : "",
      });
      if (!reg.ok) {
        sendJson(res, 200, { ok: false, error: reg.error });
        return true;
      }
      if (callerRun) callerRun.registeredWait = true;
      sendJson(res, 200, {
        ok: true,
        waiting: true,
        waitId: reg.wait.id,
        wait: reg.wait,
        fireAt: reg.wait.fireAt,
        delaySeconds: reg.wait.delaySeconds,
        instruction: "Таймер зарегистрирован как фоновое событие. Заверши текущий ход — когда время выйдет, Amadeus автоматически разбудит этот диалог.",
      });
      return true;
    }
    if (action === "cancel_wait") {
      const resCancel = chatOrchestrator.chatWaits.cancel(callerSession.key, scope.owner, {
        waitId: body.waitId,
        all: Boolean(body.all),
      });
      sendJson(res, 200, {
        ...resCancel,
        waits: chatOrchestrator.chatWaits.list(callerSession.key, scope.owner),
      });
      return true;
    }
    if (action === "list_models") {
      const { engines } = nodes.lookup(scope.owner, callerSession.nodeId);
      const codexAllowed = engines.includes("codex");
      const agyAllowed = engines.includes("agy");
      const claudeAllowed = engines.includes("claude");
      const engine = body.engine ?? callerSession.engine;
      if (
        !["codex", "agy", "claude"].includes(engine) ||
        (engine === "agy" && !agyAllowed) ||
        (engine === "claude" && !claudeAllowed) ||
        (engine === "codex" && !codexAllowed)
      ) {
        sendJson(res, 200, { ok: false, error: "Движок недоступен" });
        return true;
      }
      const query = String(body.query || "").trim().toLowerCase();
      const offset = Number.isSafeInteger(body.offset) && body.offset > 0 ? body.offset : 0;
      const rawModels = await nodes.models({ ...callerSession, engine });
      const models = userLimits ? userLimits.filterModels(scope.owner, engine, rawModels) : rawModels;
      const matches = models.filter((m) => [m.id, m.shortId, m.name].some((s) => s?.toLowerCase().includes(query)));
      const page = matches.slice(offset, offset + 10).map(({ id, name }) => ({ id, name }));
      const next = offset + page.length;
      sendJson(res, 200, { ok: true, engine, models: page, ...(next < matches.length ? { nextOffset: next } : {}) });
      return true;
    }
    if (action === "create_chat") {
      const { title, projectId, engine, model, message, waitForReply } = body;
      if ((message !== undefined && (typeof message !== "string" || !message.trim())) || (waitForReply && !message)) {
        sendJson(res, 200, { ok: false, error: "Для запуска хода требуется непустое сообщение" });
        return true;
      }
      try {
        ({ session: created } = await createDialog({
          owner: scope.owner, body: { title, projectId, engine, model }, caller: callerSession,
          nodes, db, projectsStore, adminService, userLimits, agyEngine, codexEngine, claudeEngine, telegramBridge, eventBus,
          routing, nodeLimitHistory,
        }));
      } catch (err) {
        sendJson(res, 200, { ok: false, error: err.message });
        return true;
      }
      if (!message) {
        sendJson(res, 200, { ok: true, chat: buildChatStateSummary(created), sent: false });
        return true;
      }
      rawRef = created.chatRef;
    }

    if (action === "send" || created) {
      const cleanMessage = String(body.message || "").trim();
      if (!rawRef) {
        sendJson(res, 200, { ok: false, error: "Параметр ref обязателен (например amadeus://chat/<id>)." });
        return true;
      }
      if (!cleanMessage) {
        sendJson(res, 200, { ok: false, error: "Текст сообщения (message) не может быть пустым." });
        return true;
      }
      if (
        /amadeus:\/\/legacy\//i.test(rawRef) ||
        /^legacy:/i.test(rawRef) ||
        /\bleg_[a-f0-9]{10}\b/i.test(rawRef)
      ) {
        sendJson(res, 200, {
          ok: false,
          error: "Это архивный диалог v2 (только чтение) — отправить сообщение в него нельзя.",
        });
        return true;
      }

      if (!created && chatSnapshots?.parseRef?.(rawRef)) {
        sendJson(res, 200, {
          ok: false,
          error: "Это снапшот диалога (только чтение) — отправить сообщение в него нельзя.",
        });
        return true;
      }
      const targetSession = created || db.resolveSessionByAgentRef(scope.owner, rawRef);
      if (!targetSession) {
        sendJson(res, 200, {
          ok: false,
          error: `Целевой диалог "${rawRef}" не найден или принадлежит другому пользователю.`,
        });
        return true;
      }
      if (callerKey && targetSession.key === callerKey) {
        sendJson(res, 200, {
          ok: false,
          error: "Нельзя отправить сообщение в собственный диалог.",
        });
        return true;
      }

      const targetNodeState = inspectTargetNode(scope.owner, targetSession.nodeId);
      if (targetNodeState.nodeUnavailable) {
        sendJson(res, 503, {
          ok: false,
          nodeId: targetNodeState.nodeId,
          nodeUnavailable: true,
          chat: buildChatStateSummary(targetSession, { owner: scope.owner }),
          error: "Нода целевого диалога недоступна — диалог открыт только для просмотра (используй read_chat).",
        });
        return true;
      }

      const callerRun = callerKey ? chatOrchestrator.getActiveRun(callerKey) : null;
      const callerHopDepth = Number(callerRun?.agentHopDepth || 0);
      const callerChain = Array.isArray(callerRun?.agentChain)
        ? callerRun.agentChain
        : callerKey
          ? [callerKey]
          : [];

      if (callerChain.includes(targetSession.key)) {
        sendJson(res, 200, {
          ok: false,
          error: "Отправка заблокирована: обнаружен цикл взаимных вызовов между диалогами.",
        });
        return true;
      }
      if (callerHopDepth >= MAX_AGENT_SEND_HOPS) {
        sendJson(res, 200, {
          ok: false,
          ...(created ? { chat: buildChatStateSummary(created) } : {}),
          error: `Достигнут лимит вложенных пересылок между диалогами без участия пользователя (максимум ${MAX_AGENT_SEND_HOPS}).`,
        });
        return true;
      }

      if (chatOrchestrator.getActiveRun(targetSession.key)) {
        sendJson(res, 200, {
          ok: false,
          busy: true,
          chat: buildChatStateSummary(targetSession),
          error: "В целевом диалоге сейчас уже выполняется ход. Дождись его завершения или проверь статус через read_chat.",
        });
        return true;
      }

      const waitForReply = Boolean(body.waitForReply ?? body.wait);
      let started;
      try {
        started = chatOrchestrator.startTurn({
          sessionKey: targetSession.key,
          owner: scope.owner,
          text: cleanMessage,
          origin: {
            source: "agent",
            sessionKey: callerSession?.key || callerKey || "",
            sessionTitle: callerSession?.title || "",
            chatRef: callerSession?.chatRef || "",
          },
          waitForReply,
          mcpApprovalClient: callerRun?.owner === scope.owner ? callerRun.mcpApprovalClient : "",
          clientId: callerRun?.owner === scope.owner ? callerRun.clientId : "",
          agentHopDepth: callerHopDepth + 1,
          agentChain: [...callerChain, targetSession.key],
        });
      } catch (err) {
        sendJson(res, 200, {
          ok: false,
          chat: buildChatStateSummary(targetSession),
          error: err?.message || "Не удалось запустить ход в целевом диалоге.",
        });
        return true;
      }

      if (callerKey && started.userMessage?.seq) {
        db.setAgentReadCursor(
          scope.owner,
          callerKey,
          targetSession.chatRef,
          started.userMessage.seq
        );
      }

      if (!waitForReply) {
        const freshTarget = db.getSession(targetSession.key, scope.owner) || targetSession;
        sendJson(res, 200, {
          ok: true,
          sent: true,
          waiting: false,
          waited: false,
          runId: started.runId,
          chat: buildChatStateSummary(freshTarget),
          hint: started.queued
            ? "Сообщение в очереди. Ход начнётся, когда освободится слот. Подписаться на ответ можно через wait_for_chat или проверить через read_chat."
            : "Сообщение доставлено, ход запущен в фоне. Подписаться на ответ можно через wait_for_chat или проверить через read_chat.",
        });
        return true;
      }

      const freshTarget = db.getSession(targetSession.key, scope.owner) || targetSession;
      if (!callerKey) {
        sendJson(res, 200, {
          ok: false,
          sent: true,
          waiting: false,
          chat: buildChatStateSummary(freshTarget),
          error: "Для подписки на ответ нужен вызывающий диалог.",
        });
        return true;
      }
      const targetMsgNum = started.userMessage?.entryId
        ? db.getMessageNum(freshTarget.key, started.userMessage.entryId)
        : db.getAgentMessagesForSession(freshTarget.key).length;
      const targetMessageRef = targetMsgNum > 0 ? `${freshTarget.chatRef}/${targetMsgNum}` : freshTarget.chatRef;
      const reg = chatOrchestrator.chatWaits.registerChatsWait({
        owner: scope.owner,
        callerKey,
        targets: [
          {
            ref: freshTarget.chatRef,
            messageRef: targetMessageRef,
            sessionKey: freshTarget.key,
            title: freshTarget.title || "диалог",
            done: false,
          },
        ],
        mode: "all",
        reason: "",
        agentHopDepth: callerHopDepth,
        agentChain: callerChain,
        clientId: callerRun?.owner === scope.owner ? callerRun.clientId : "",
        mcpApprovalClient: callerRun?.owner === scope.owner ? callerRun.mcpApprovalClient : "",
      });
      if (!reg.ok) {
        sendJson(res, 200, {
          ok: false,
          sent: true,
          waiting: false,
          chat: buildChatStateSummary(freshTarget),
          error: reg.error || "Не удалось зарегистрировать ожидание ответа.",
        });
        return true;
      }
      if (callerRun) callerRun.registeredWait = true;
      sendJson(res, 200, {
        ok: true,
        sent: true,
        waiting: true,
        waited: false,
        completed: false,
        waitId: reg.wait.id,
        wait: reg.wait,
        runId: started.runId,
        chat: buildChatStateSummary(freshTarget),
        instruction: "Сообщение отправлено, ожидание ответа зарегистрировано как фоновое событие. Заверши текущий ход (без повторного wait_for_chat и без поллинга read_chat) — когда диалог завершится, Amadeus автоматически разбудит этот чат с его ответом.",
      });
      return true;
    }

    if (action === "wait") {
      const batch = body.refs !== undefined;
      const inputs = batch ? body.refs : [body.ref];
      if (
        (batch && body.ref !== undefined) ||
        !Array.isArray(inputs) || !inputs.length || inputs.length > 16 ||
        inputs.some((ref) => typeof ref !== "string" || !ref.trim())
      ) {
        sendJson(res, 200, { ok: false, error: "укажи одну ссылку ref или список refs от 1 до 16 ссылок" });
        return true;
      }
      const refs = inputs.map((ref) => ref.trim());
      if (new Set(refs).size !== refs.length) {
        sendJson(res, 200, { ok: false, error: "ссылки в refs должны быть уникальными" });
        return true;
      }
      const mode = body.mode === "any" ? "any" : "all";
      const reason = typeof body.reason === "string" ? body.reason.trim().slice(0, 120) : "";
      const maxChars = Math.floor(DEFAULT_INLINE_CHAR_BUDGET / refs.length);

      const resolved = [];
      for (const ref of refs) {
        if (
          /amadeus:\/\/legacy\//i.test(ref) ||
          /^legacy:/i.test(ref) ||
          /\bleg_[a-f0-9]{10}\b/i.test(ref)
        ) {
          resolved.push({ ref, error: "Это архивный диалог v2 (только чтение) — ждать ответ в нём нельзя." });
          continue;
        }
        if (chatSnapshots?.parseRef?.(ref)) {
          resolved.push({ ref, error: "Это снапшот диалога (только чтение) — ждать ответ в нём нельзя." });
          continue;
        }
        const targetSession = db.resolveSessionByAgentRef(scope.owner, ref);
        if (!targetSession) {
          resolved.push({ ref, error: `Целевой диалог "${ref}" не найден или принадлежит другому пользователю.` });
          continue;
        }
        if (callerKey && targetSession.key === callerKey) {
          resolved.push({ ref, error: "Нельзя ждать собственный диалог." });
          continue;
        }
        const isBusy = Boolean(
          chatOrchestrator.getActiveRun(targetSession.key) ||
          chatOrchestrator.queuedTurns.getPending(targetSession.key, scope.owner).length ||
          chatOrchestrator.chatWaits.hasPending(targetSession.key, scope.owner)
        );
        const targetMsgs = db.getAgentMessagesForSession(targetSession.key);
        const msgNum = targetMsgs.length;
        const messageRef = msgNum > 0 ? `${targetSession.chatRef}/${msgNum}` : targetSession.chatRef;
        resolved.push({ ref, messageRef, session: targetSession, isBusy });
      }

      const firstErr = resolved.find((r) => r.error);
      if (firstErr) {
        if (batch) {
          sendJson(res, 200, {
            ok: false,
            completed: false,
            error: firstErr.error,
            results: resolved.map((r) =>
              r.error
                ? { ref: r.ref, ok: false, error: r.error }
                : { ref: r.ref, ok: true, chat: buildChatStateSummary(r.session) }
            ),
          });
        } else {
          sendJson(res, 200, { ok: false, error: firstErr.error });
        }
        return true;
      }

      function readIdleTarget(targetSession) {
        const failedQueued = chatOrchestrator.queuedTurns
          .list(targetSession.key, scope.owner)
          .find((q) => q.error);
        if (failedQueued) {
          return {
            ok: true,
            waiting: false,
            waited: false,
            completed: true,
            chat: buildChatStateSummary(targetSession),
            reply: {
              role: "assistant",
              text: `⚠️ ${failedQueued.error}`,
              status: "error",
            },
          };
        }
        const allMessages = db.getAgentMessagesForSession(targetSession.key);
        const prevCursor = callerKey
          ? db.getAgentReadCursor(scope.owner, callerKey, targetSession.chatRef)
          : 0;
        const unread = allMessages.filter((m) => m.cursorVal > prevCursor);
        if (callerKey && allMessages.length > 0) {
          const lastCur = allMessages[allMessages.length - 1].cursorVal;
          if (lastCur > prevCursor) {
            db.setAgentReadCursor(scope.owner, callerKey, targetSession.chatRef, lastCur);
          }
        }
        const unreadAssistant = [...unread].reverse().find((m) => m.role === "assistant") || null;
        const fallbackAssistant = unreadAssistant
          ? null
          : [...allMessages].reverse().find((m) => m.role === "assistant") || null;
        const latestReply = unreadAssistant || fallbackAssistant;
        return {
          ok: true,
          waiting: false,
          waited: false,
          completed: true,
          ...(fallbackAssistant ? { alreadyRead: true } : {}),
          chat: buildChatStateSummary(targetSession),
          reply: formatWaitReply(latestReply, { maxChars, chatRef: targetSession.chatRef }),
          ...(!latestReply
            ? { hint: "Диалог сейчас не выполняется и в нём пока нет ответов ассистента." }
            : {}),
        };
      }

      const anyBusy = resolved.some((r) => r.isBusy);
      if (!anyBusy) {
        const idleResults = resolved.map((r) => readIdleTarget(r.session));
        sendJson(res, 200, batch ? {
          ok: idleResults.every((r) => r.ok),
          waiting: false,
          completed: true,
          results: idleResults.map((r, i) => ({ ref: refs[i], ...r })),
        } : idleResults[0]);
        return true;
      }

      if (!callerKey) {
        sendJson(res, 200, { ok: false, error: "Для подписки на ожидание нужен вызывающий диалог." });
        return true;
      }
      const callerRun = chatOrchestrator.getActiveRun(callerKey);
      const reg = chatOrchestrator.chatWaits.registerChatsWait({
        owner: scope.owner,
        callerKey,
        targets: resolved.map((r) => ({
          ref: r.session.chatRef,
          messageRef: r.messageRef || r.session.chatRef,
          sessionKey: r.session.key,
          title: r.session.title || "диалог",
          done: !r.isBusy,
          status: r.isBusy ? "" : "complete",
        })),
        mode,
        reason,
        agentHopDepth: Number(callerRun?.agentHopDepth || 0),
        agentChain: Array.isArray(callerRun?.agentChain) ? callerRun.agentChain : [callerKey],
        clientId: callerRun?.owner === scope.owner ? callerRun.clientId : "",
        mcpApprovalClient: callerRun?.owner === scope.owner ? callerRun.mcpApprovalClient : "",
      });
      if (!reg.ok) {
        sendJson(res, 200, { ok: false, error: reg.error || "Не удалось зарегистрировать ожидание." });
        return true;
      }
      if (callerRun) callerRun.registeredWait = true;
      sendJson(res, 200, {
        ok: true,
        waiting: true,
        waited: false,
        completed: false,
        waitId: reg.wait.id,
        wait: reg.wait,
        mode: reg.wait.mode,
        targets: reg.wait.targets,
        instruction: "Ожидание зарегистрировано как фоновое событие. Заверши текущий ход (без повторного вызова wait_for_chat и без поллинга read_chat) — когда диалоги завершатся, Amadeus автоматически разбудит этот чат с их ответами.",
      });
      return true;
    }

    if (action === "search_messages") {
      const query = String(body.query || "").trim();
      if (!query) {
        sendJson(res, 200, { ok: false, error: "Укажи непустой параметр query для поиска сообщений." });
        return true;
      }
      const lowerQ = query.toLowerCase();
      const roleFilter = body.role === "user" || body.role === "assistant" ? body.role : "";
      const limit = Math.max(1, Math.min(50, Math.floor(Number(body.limit) || 15)));

      if (rawRef) {
        const parsed = parseAgentChatRef(rawRef);
        if (parsed.isSnapshot) {
          const snapData = chatSnapshots?.loadForAgent?.(parsed.snapshotId);
          if (!snapData) {
            sendJson(res, 200, {
              ok: false,
              error: `Снапшот "${rawRef}" не найден или был отозван автором.`,
            });
            return true;
          }
          const { chatSummary, allMessages: snapMsgs } = snapData;
          const totalMessages = snapMsgs.length;
          const allHits = [];
          for (const m of snapMsgs) {
            if (roleFilter && m.role !== roleFilter) continue;
            if (!m.text || !m.text.toLowerCase().includes(lowerQ)) continue;
            allHits.push({
              ref: `${chatSummary.ref}/${m.num}`,
              chatRef: chatSummary.ref,
              chatTitle: chatSummary.title,
              num: m.num,
              totalMessages,
              role: m.role,
              snippet: buildSearchSnippet(m.text, lowerQ),
              chars: m.chars,
              ...(m.timestamp ? { timestamp: m.timestamp } : {}),
              snapshot: true,
            });
          }
          const sliced = allHits.slice(0, limit);
          sendJson(res, 200, {
            ok: true,
            query,
            chat: chatSummary,
            totalMessages,
            totalMatches: allHits.length,
            returnedCount: sliced.length,
            ...(allHits.length > sliced.length ? { truncated: true } : {}),
            matches: sliced,
            hint: sliced.length
              ? `Чтобы прочесть сообщения вокруг совпадения, вызови read_chat(ref="${chatSummary.ref}", fromMessage=num-2, toMessage=num+2).`
              : "Совпадений в этом снапшоте не найдено.",
          });
          return true;
        }
        if (parsed.isLegacy) {
          if (!legacyReader) {
            sendJson(res, 503, { ok: false, error: "Legacy chat archive is unavailable" });
            return true;
          }
          const legData = legacyReader.getSessionAndMessages(scope.owner, parsed.baseRef, {
            limit: 5000,
            overridesMap: db.getLegacyOverridesMap(scope.owner),
          });
          if (!legData) {
            sendJson(res, 200, {
              ok: false,
              error: `Архивный диалог "${rawRef}" не найден или принадлежит другому пользователю.`,
            });
            return true;
          }
          const chatSummary = buildChatStateSummary(legData.session, { isLegacy: true });
          const allMsgs = legData.allMessages || [];
          const totalMessages = allMsgs.length;
          const allHits = [];
          for (let i = 0; i < allMsgs.length; i++) {
            const m = allMsgs[i];
            if (roleFilter && m.role !== roleFilter) continue;
            const txt = String(m.text || "").trim();
            if (!txt || !txt.toLowerCase().includes(lowerQ)) continue;
            const num = m.num || i + 1;
            allHits.push({
              ref: `${chatSummary.ref}/${num}`,
              chatRef: chatSummary.ref,
              chatTitle: chatSummary.title,
              num,
              totalMessages,
              role: m.role,
              snippet: buildSearchSnippet(txt, lowerQ),
              chars: txt.length,
              ...(m.timestamp ? { timestamp: Number(m.timestamp) } : {}),
              archived: true,
            });
          }
          const sliced = allHits.slice(0, limit);
          sendJson(res, 200, {
            ok: true,
            query,
            chat: chatSummary,
            totalMessages,
            totalMatches: allHits.length,
            returnedCount: sliced.length,
            ...(allHits.length > sliced.length ? { truncated: true } : {}),
            matches: sliced,
            hint: sliced.length
              ? `Чтобы прочесть сообщения вокруг совпадения, вызови read_chat(ref="${chatSummary.ref}", fromMessage=num-2, toMessage=num+2).`
              : "Совпадений в этом диалоге не найдено.",
          });
          return true;
        }

        const v3Sess = db.resolveSessionByAgentRef(scope.owner, parsed.baseRef);
        if (!v3Sess) {
          sendJson(res, 200, {
            ok: false,
            error: `Диалог "${rawRef}" не найден или принадлежит другому пользователю.`,
          });
          return true;
        }
        const chatSummary = buildChatStateSummary(v3Sess);
        const allMsgs = db.getAgentMessagesForSession(v3Sess.key);
        const totalMessages = allMsgs.length;
        const allHits = [];
        for (const m of allMsgs) {
          if (roleFilter && m.role !== roleFilter) continue;
          if (!m.text || !m.text.toLowerCase().includes(lowerQ)) continue;
          allHits.push({
            ref: `${chatSummary.ref}/${m.num}`,
            chatRef: chatSummary.ref,
            chatTitle: chatSummary.title,
            num: m.num,
            totalMessages,
            role: m.role,
            ...(m.fromAgentChat ? { fromAgentChat: m.fromAgentChat } : {}),
            snippet: buildSearchSnippet(m.text, lowerQ),
            chars: m.chars,
            ...(m.timestamp ? { timestamp: m.timestamp } : {}),
          });
        }
        const sliced = allHits.slice(0, limit);
        sendJson(res, 200, {
          ok: true,
          query,
          chat: chatSummary,
          totalMessages,
          totalMatches: allHits.length,
          returnedCount: sliced.length,
          ...(allHits.length > sliced.length ? { truncated: true } : {}),
          matches: sliced,
          hint: sliced.length
            ? `Чтобы прочесть сообщения вокруг совпадения, вызови read_chat(ref="${chatSummary.ref}", fromMessage=num-2, toMessage=num+2).`
            : "Совпадений в этом диалоге не найдено.",
        });
        return true;
      }

      // Cross-dialog search across all v3 + archived dialogs of this owner
      const v3Search = db.searchMessagesForOwner(scope.owner, query, { role: roleFilter, limit });
      const legSearch = legacyReader
        ? legacyReader.searchMessages(scope.owner, query, {
            role: roleFilter,
            limit,
            overridesMap: db.getLegacyOverridesMap(scope.owner),
          })
        : { matches: [], totalMatches: 0 };
      const combined = [...v3Search.matches, ...legSearch.matches]
        .sort((a, b) => Number(b.timestamp || 0) - Number(a.timestamp || 0) || b.num - a.num)
        .slice(0, limit)
        .map(({ text, ...rest }) => ({
          ...rest,
          snippet: buildSearchSnippet(text, lowerQ),
        }));
      const totalMatches = Number(v3Search.totalMatches || 0) + Number(legSearch.totalMatches || 0);
      sendJson(res, 200, {
        ok: true,
        query,
        totalMatches,
        returnedCount: combined.length,
        ...(totalMatches > combined.length ? { truncated: true } : {}),
        matches: combined,
        hint: combined.length
          ? "Чтобы прочесть сообщения вокруг совпадения, вызови read_chat(ref=match.chatRef, fromMessage=match.num-2, toMessage=match.num+2)."
          : "Совпадений не найдено.",
      });
      return true;
    }

    // --- Action: READ dialog (stateful per-caller cursor + budget-aware messageIndex + live chat status) ---
    if (!rawRef) {
      const v3List = db
        .listSessionsForOwner(scope.owner)
        .filter((s) => s.key !== callerKey)
        .slice(0, 50)
        .map((s) => buildChatStateSummary(s));
      const legList = legacyReader
        ? legacyReader
            .listSessionsForOwner(scope.owner, {
              overridesMap: db.getLegacyOverridesMap(scope.owner),
            })
            .slice(0, 50)
            .map((s) => buildChatStateSummary(s, { isLegacy: true }))
        : [];
      sendJson(res, 200, {
        ok: true,
        dialogs: v3List,
        archivedDialogs: legList,
      });
      return true;
    }

    const parsedRef = parseAgentChatRef(rawRef);
    if (parsedRef.invalidMessageNum) {
      sendJson(res, 200, {
        ok: false,
        error: `Некорректный номер сообщения в ссылке "${rawRef}" (ожидается положительное целое число).`,
      });
      return true;
    }

    if (parsedRef.isSnapshot) {
      const snapData = chatSnapshots?.loadForAgent?.(parsedRef.snapshotId);
      if (!snapData) {
        sendJson(res, 200, {
          ok: false,
          error: `Снапшот "${rawRef}" не найден или был отозван автором.`,
        });
        return true;
      }
      const out = evaluateStatefulChatRead({
        owner: scope.owner,
        callerKey,
        chatSummary: snapData.chatSummary,
        allMessages: snapData.allMessages,
        body,
        targetMessageNum: parsedRef.messageNum,
      });
      sendJson(res, 200, out);
      return true;
    }
    if (parsedRef.isLegacy) {
      if (!legacyReader) {
        sendJson(res, 503, { ok: false, error: "Legacy chat archive is unavailable" });
        return true;
      }
      const legData = legacyReader.getSessionAndMessages(scope.owner, parsedRef.baseRef, {
        limit: 5000,
        overridesMap: db.getLegacyOverridesMap(scope.owner),
      });
      if (!legData) {
        sendJson(res, 200, {
          ok: false,
          error: `Архивный диалог "${rawRef}" не найден или принадлежит другому пользователю.`,
        });
        return true;
      }
      const legMessages = (legData.allMessages || []).map((m, i) => {
        const txt = String(m.text || "").trim();
        const num = m.num || i + 1;
        return {
          num,
          cursorVal: num,
          role: m.role,
          text: txt,
          chars: txt.length,
          ...(m.tools?.length ? { tools: m.tools } : {}),
          ...(m.execs?.length
            ? {
                execs: m.execs.slice(0, 10).map((e) => ({
                  cmd: e.cmd || e.command || "",
                  exitCode: e.exitCode ?? 0,
                })),
              }
            : {}),
          ...(m.diffs?.length
            ? { changedFiles: m.diffs.map((d) => d.path).filter(Boolean) }
            : {}),
          timestamp: Number(m.timestamp || 0),
        };
      });
      const out = evaluateStatefulChatRead({
        owner: scope.owner,
        callerKey,
        chatSummary: buildChatStateSummary(legData.session, { isLegacy: true }),
        allMessages: legMessages,
        body,
        targetMessageNum: parsedRef.messageNum,
      });
      sendJson(res, 200, out);
      return true;
    }

    const v3Sess = db.resolveSessionByAgentRef(scope.owner, parsedRef.baseRef);
    if (!v3Sess) {
      sendJson(res, 200, {
        ok: false,
        error: `Диалог "${rawRef}" не найден или принадлежит другому пользователю.`,
      });
      return true;
    }

    const v3Messages = db.getAgentMessagesForSession(v3Sess.key);
    const v3Summary = buildChatStateSummary(v3Sess, { owner: scope.owner });
    const out = evaluateStatefulChatRead({
      owner: scope.owner,
      callerKey,
      chatSummary: v3Summary,
      allMessages: v3Messages,
      body,
      targetMessageNum: parsedRef.messageNum,
    });
    sendJson(res, 200, {
      ...out,
      nodeId: v3Summary.nodeId,
      ...(v3Summary.nodeUnavailable ? { nodeUnavailable: true } : {}),
    });
    return true;
  }

  // POST /internal/telegram/limits (compact limits-only report for Telegram /limits)
  if (req.method === "POST" && pathname === "/internal/telegram/limits") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const owner = String(body.owner || "").trim();
    if (!isValidOwner(owner)) {
      sendJson(res, 400, { ok: false, error: "Invalid owner" });
      return true;
    }
    const v3Usage = db.getOwnerUsageStats(owner);
    if (userLimits?.isRestricted(owner)) {
      sendJson(res, 200, { ok: true, text: userLimits.formatTelegramLimitsReport(owner, v3Usage) });
      return true;
    }
    const pickTelegramNode = () => {
      if (!nodes) return null;
      const nd1 = nodes.inspect?.(owner, "nd1");
      if (nd1 && nd1.online && nd1.engines?.length) return nd1;
      const list = nodes.list?.(owner) || [];
      return list.find((n) => n.online && n.engines?.length) || list.find((n) => n.engines?.length) || null;
    };
    const nodeInfo = pickTelegramNode();
    const nodeId = nodeInfo?.id || "nd1";
    const codexEnabled = nodeInfo ? nodeInfo.engines.includes("codex") : (adminService.hasCodexAccess ? adminService.hasCodexAccess(owner) : true);
    const agyEnabled = nodeInfo ? nodeInfo.engines.includes("agy") : adminService.hasAgyAccess(owner);
    const claudeEnabled = nodeInfo ? nodeInfo.engines.includes("claude") : Boolean(adminService.hasClaudeAccess?.(owner));
    const fetchLimits = async (engine, fallback) => {
      if (nodes) {
        try {
          const adapter = nodes.resolve({ owner, nodeId, engine });
          if (typeof adapter?.getRateLimits === "function") {
            return await adapter.getRateLimits({ force: false });
          }
        } catch (err) {
          return { ...fallback, error: err?.message || "недоступно" };
        }
        return fallback;
      }
      const adapter = engine === "agy" ? agyEngine : engine === "claude" ? claudeEngine : codexEngine;
      if (typeof adapter?.getRateLimits === "function") {
        return adapter.getRateLimits({ force: false }).catch(() => fallback);
      }
      return fallback;
    };
    const [codexRes, agyRes, claudeRes] = await Promise.all([
      codexEnabled ? fetchLimits("codex", { ok: false }) : Promise.resolve({ ok: false, disabled: true }),
      agyEnabled ? fetchLimits("agy", { ok: false, items: [] }) : Promise.resolve({ ok: false, items: [] }),
      claudeEnabled ? fetchLimits("claude", { ok: false }) : Promise.resolve({ ok: false, disabled: true }),
    ]);

    const lines = ["📊 лимиты"];
    if (codexEnabled) {
      if (codexRes?.ok && Array.isArray(codexRes.providers) && codexRes.providers.length) {
        for (const p of codexRes.providers) {
          const plan = p.plan ? ` (${p.plan})` : "";
          lines.push(`\n${p.displayName || "Codex"}${plan}:`);
          for (const w of p.windows || []) {
            const rst = formatResetShort(w.resetAt);
            lines.push(
              `• ${w.label || "квота"}: осталось ${w.remainingPercent ?? 100 - (w.usedPercent || 0)}%${rst ? ` (${rst})` : ""}`
            );
          }
        }
      } else {
        lines.push(`\ncodex: ${codexRes?.error || "нет данных"}`);
      }
    }

    if (agyEnabled) {
      if (agyRes?.ok && Array.isArray(agyRes.items) && agyRes.items.length) {
        lines.push("\nAGY:");
        for (const item of agyRes.items.slice(0, 6)) {
          const rst = formatResetShort(item.resetAt);
          lines.push(
            `• ${item.label || item.group}: осталось ${item.remainingPercent}%${rst ? ` (${rst})` : ""}`
          );
        }
      } else if (agyRes?.error) {
        lines.push(`\nAGY: ${agyRes.error}`);
      }
    }

    if (claudeEnabled) {
      if (claudeRes?.ok && Array.isArray(claudeRes.providers) && claudeRes.providers.length) {
        for (const p of claudeRes.providers) {
          const plan = p.plan ? ` (${p.plan})` : "";
          lines.push(`\n${p.displayName || "Claude"}${plan}:`);
          for (const w of p.windows || []) {
            const rst = formatResetShort(w.resetAt);
            lines.push(
              `• ${w.label || "квота"}: осталось ${w.remainingPercent ?? 100 - (w.usedPercent || 0)}%${rst ? ` (${rst})` : ""}`
            );
          }
        }
      } else if (claudeRes?.error) {
        lines.push(`\nclaude: ${claudeRes.error}`);
      }
    }

    lines.push(
      `\namadeus v3: ${formatTokensShort(v3Usage.totalTokens)} ток. · ${v3Usage.messagesCount} сообщ.`
    );
    sendJson(res, 200, { ok: true, text: lines.join("\n") });
    return true;
  }

  // POST /internal/telegram/session-info (for Telegram /think & /model pickers)
  if (req.method === "POST" && pathname === "/internal/telegram/session-info") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const owner = String(body.owner || "").trim();
    if (!isValidOwner(owner)) {
      sendJson(res, 400, { ok: false, error: "Invalid owner" });
      return true;
    }
    const tid = extractThreadId(body);
    const linked = tid > 0 ? db.findSessionByTgThread(owner, tid) : null;

    if (linked && linked.tgMirrorEnabled) {
      const rawModels = await nodes.models(linked).catch(() => []);
      const models = userLimits ? userLimits.filterModels(owner, linked.engine, rawModels) : rawModels;
      const defaultModel = preferredModelId(linked.engine, models);
      const current = linked.model || defaultModel;
      const matched = models.find((m) => m.id === current || m.shortId === current);
      const rawThinkOpts = matched?.thinkingOptions || ["low", "medium", "high", "xhigh"];
      const thinkingOptions = userLimits
        ? userLimits.filterThinkingOptions(owner, linked.engine, rawThinkOpts)
        : rawThinkOpts;
      sendJson(res, 200, {
        ok: true,
        engine: linked.engine === "agy" ? "agy" : linked.engine === "claude" ? "claude" : "codex",
        sessionKey: linked.key,
        model: linked.model,
        defaultModel,
        thinkingLevel: linked.thinkingLevel,
        thinkingOptions,
        models,
      });
      return true;
    }

    // Fallback metadata for unlinked native Kurisu chats
    const fallbackNode = (() => {
      if (!nodes) return null;
      const nd1 = nodes.inspect?.(owner, "nd1");
      if (nd1 && nd1.online && nd1.engines?.length) return nd1;
      const list = nodes.list?.(owner) || [];
      return list.find((n) => n.online && n.engines?.length) || list.find((n) => n.engines?.length) || null;
    })();
    const fallbackNodeId = fallbackNode?.id || "nd1";
    const rawCodexModels = nodes
      ? await nodes.models({ owner, nodeId: fallbackNodeId, engine: "codex" }).catch(() => [])
      : (typeof codexEngine?.listModels === "function" ? await codexEngine.listModels().catch(() => []) : []);
    const codexModels = userLimits ? userLimits.filterModels(owner, "codex", rawCodexModels) : rawCodexModels;
    const defModel = preferredModelId("codex", codexModels);
    const fallbackThinkOpts = userLimits
      ? userLimits.filterThinkingOptions(owner, "codex", ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"])
      : ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
    sendJson(res, 200, {
      ok: true,
      engine: "codex",
      sessionKey: String(body.sessionKey || ""),
      model: defModel,
      defaultModel: defModel,
      thinkingLevel: "medium",
      thinkingOptions: fallbackThinkOpts,
      models: codexModels,
    });
    return true;
  }

  // POST /internal/telegram/session-patch (switch model or thinkingLevel from Telegram inline buttons)
  if (req.method === "POST" && pathname === "/internal/telegram/session-patch") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const owner = String(body.owner || "").trim();
    if (!isValidOwner(owner)) {
      sendJson(res, 400, { ok: false, error: "Invalid owner" });
      return true;
    }
    const tid = extractThreadId(body);
    const linked = tid > 0 ? db.findSessionByTgThread(owner, tid) : null;
    if (!linked || !linked.tgMirrorEnabled) {
      sendJson(res, 200, { ok: true, claimed: false });
      return true;
    }

    const patch = { touchUpdatedAt: false };
    if (typeof body.thinkingLevel === "string" && VALID_THINKING.has(body.thinkingLevel.trim())) {
      const nextThink = body.thinkingLevel.trim();
      if (userLimits) {
        userLimits.assertModelAndThinking(owner, { engine: linked.engine, thinkingLevel: nextThink });
      }
      patch.thinkingLevel = nextThink;
    }
    if (typeof body.model === "string" && body.model.trim()) {
      const nextModel = body.model.trim().slice(0, 120);
      if (userLimits) {
        userLimits.assertModelAndThinking(owner, { engine: linked.engine, model: nextModel });
      }
      patch.model = nextModel;
    }
    const updated = db.patchSession(linked.key, owner, patch);
    eventBus.broadcast(owner, "sessions", { action: "patched", sessionKey: linked.key });
    sendJson(res, 200, {
      ok: true,
      engine: updated.engine === "agy" ? "agy" : updated.engine === "claude" ? "claude" : "codex",
      sessionKey: updated.key,
      model: updated.model,
      thinkingLevel: updated.thinkingLevel,
    });
    return true;
  }

  // POST /internal/telegram/inbound (route messages from linked Telegram topics into Amadeus v3)
  if (req.method === "POST" && pathname === "/internal/telegram/inbound") {
    authenticateInternalKeyOnly(req);
    const body = await readJsonBody(req);
    const owner = String(body.owner || "").trim();
    if (!isValidOwner(owner)) {
      sendJson(res, 400, { ok: false, error: "Invalid owner" });
      return true;
    }

    const threadId = extractThreadId(body);
    if (threadId <= 0) {
      sendJson(res, 200, { ok: true, claimed: false });
      return true;
    }

    const linked = db.findSessionByTgThread(owner, threadId);
    if (!linked || !linked.tgMirrorEnabled) {
      sendJson(res, 200, { ok: true, claimed: false });
      return true;
    }

    const rawText = String(body.text || "").trim();
    const messageId = Number(body.messageId || 0);
    const replyToBody = String(body.replyToBody || "").trim();
    const rawMediaPaths = Array.isArray(body.mediaPaths) ? body.mediaPaths : [];

    // Deduplicate already processed inbound Telegram messages
    if (messageId > 0 && db.hasTgMessageId(owner, threadId, messageId)) {
      sendJson(res, 200, { ok: true, claimed: true, deduplicated: true });
      return true;
    }

    const replyTg = async (text) => {
      if (!botToken || !text) return;
      await telegramSend(
        botToken,
        {
          chat_id: owner,
          message_thread_id: threadId,
          text,
        },
        fetchImpl
      ).catch(() => {});
    };

    if (/^\/stop(?:@[a-z0-9_]+)?(?:\s|$)/i.test(rawText)) {
      await chatOrchestrator.abortTurn(linked.key, owner);
      await replyTg("остановлено.");
      sendJson(res, 200, { ok: true, claimed: true, engine: linked.engine, command: "stop" });
      return true;
    }

    if (/^\/compact(?:@[a-z0-9_]+)?(?:\s|$)/i.test(rawText)) {
      try {
        await chatOrchestrator.compactSession(linked.key, owner);
      } catch (err) {
        await replyTg(`⚠️ ${err?.message || "не удалось сжать контекст"}`);
      }
      sendJson(res, 200, { ok: true, claimed: true, engine: linked.engine, command: "compact" });
      return true;
    }

    const attachments = rawMediaPaths
      .filter((p) => typeof p === "string" && p.trim())
      .map((p) => ({ absPath: p.trim() }));

    if (!rawText && !attachments.length) {
      sendJson(res, 200, { ok: true, claimed: true, engine: linked.engine });
      return true;
    }

    const effectiveText = replyToBody
      ? `[В ответ на сообщение: ${replyToBody.slice(0, 600)}]\n\n${rawText}`
      : rawText;

    const linkedNodeState = inspectTargetNode(owner, linked.nodeId);
    if (linkedNodeState.nodeUnavailable) {
      const errMsg = "нода диалога недоступна (доступен только просмотр)";
      await replyTg(`⚠️ ${errMsg}`);
      sendJson(res, 200, {
        ok: true,
        claimed: true,
        engine: linked.engine,
        error: errMsg,
      });
      return true;
    }

    try {
      const started = chatOrchestrator.startTurn({
        sessionKey: linked.key,
        owner,
        text: effectiveText,
        attachments,
        origin: { source: "telegram" },
        inboundTgMessageId: messageId,
      });
      sendJson(res, 200, {
        ok: true,
        claimed: true,
        engine: linked.engine,
        sessionKey: linked.key,
        runId: started.runId,
      });
      return true;
    } catch (err) {
      await replyTg(`⚠️ ${err?.message || "Не удалось запустить ход"}`);
      sendJson(res, 200, {
        ok: true,
        claimed: true,
        engine: linked.engine,
        error: err?.message || String(err),
      });
      return true;
    }
  }

  return false;
}
