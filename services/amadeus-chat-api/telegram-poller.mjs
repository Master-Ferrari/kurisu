import { preferredModelId } from "./public/modules/model-selection.js";
import { transferDialog } from "./create-dialog.mjs";
import { execFile } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";

import { ensureOwnerWorkspaceDir, filterAllowedWorkspace, workspaceItems } from "./sandbox.mjs";
import { isValidOwner } from "./user-scope.mjs";
import {
  AMADEUS_PLATFORM_BUTTONS,
  notifyAdminsAccessRequest,
  resolveAccessRequest,
} from "./routes/helpers.mjs";

const execFileAsync = promisify(execFile);

const MAX_DOWNLOAD_BYTES = 20 * 1024 * 1024;
const VALID_THINKING = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max", "ultra", "persistent"]);

const THINK_LABELS = {
  off: "выкл",
  minimal: "минимум",
  low: "низкий",
  medium: "средний",
  high: "высокий",
  xhigh: "макс",
  max: "макс",
  ultra: "ультра",
  persistent: "долгий",
};

const REGEN_BUTTONS = [[{ text: "Перегенерировать код", callback_data: "amadeus:regen" }]];
const REQUEST_ACCESS_BUTTONS = [[{ text: "запросить доступ", callback_data: "amadeus:acc:request" }]];
const AMADEUS_MAC_ARCH_BUTTONS = [
  [
    { text: "Apple Silicon (M1-M4)", callback_data: "amadeus:arm64" },
    { text: "Intel Mac", callback_data: "amadeus:intel" },
  ],
];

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

export function buildThinkPickerPayload(info, { callbackPrefix = "amadeus:think:", backCallback = "" } = {}) {
  const isAgy = info?.engine === "agy";
  const cur = String(info?.thinkingLevel || "medium");
  const opts =
    Array.isArray(info?.thinkingOptions) && info.thinkingOptions.length
      ? info.thinkingOptions
      : isAgy
        ? ["low", "medium", "high", "xhigh"]
        : ["off", "low", "medium", "high", "xhigh"];
  const uniqueOpts = isAgy ? opts : opts.includes("off") ? opts : ["off", ...opts];
  const rows = [];
  for (let i = 0; i < uniqueOpts.length; i += 2) {
    rows.push(
      uniqueOpts.slice(i, i + 2).map((lv) => {
        const lbl = THINK_LABELS[lv] ? `${lv} (${THINK_LABELS[lv]})` : lv;
        return {
          text: lv === cur ? `● ${lbl}` : lbl,
          callback_data: `${callbackPrefix}${lv}`,
        };
      })
    );
  }
  if (backCallback) {
    rows.push([{ text: "← назад", callback_data: backCallback }]);
  }
  const engineLine = info?.engine ? `движок: ${info.engine}\n` : "";
  return {
    text: `${engineLine}уровень размышлений: ${cur}\nвыбери уровень:`,
    buttons: rows,
  };
}

export function buildModelPickerPayload(info, { callbackPrefix = "amadeus:model:", backCallback = "" } = {}) {
  const isAgy = info?.engine === "agy";
  const models = Array.isArray(info?.models) ? info.models : [];
  const cur = String(info?.model || info?.defaultModel || preferredModelId(info?.engine, models));
  const btns = [];
  for (const m of models.slice(0, 20)) {
    const isActive = m.id === cur || m.shortId === cur;
    const label = isAgy
      ? String(m.name || m.shortId || m.id).replace(/^AGY\s*·\s*/i, "").trim()
      : m.shortId || m.name || m.id;
    const cbVal = Buffer.byteLength(`${callbackPrefix}${m.id}`, "utf8") <= 64 ? m.id : m.shortId;
    if (Buffer.byteLength(`${callbackPrefix}${cbVal}`, "utf8") > 64) continue;
    btns.push({
      text: isActive ? `● ${label}` : label,
      callback_data: `${callbackPrefix}${cbVal}`,
    });
  }
  const rows = [];
  for (let i = 0; i < btns.length; i += 2) {
    rows.push(btns.slice(i, i + 2));
  }
  if (backCallback) {
    rows.push([{ text: "← назад", callback_data: backCallback }]);
  }
  const curObj = models.find((m) => m.id === cur || m.shortId === cur);
  const curLabel =
    isAgy && curObj?.name
      ? String(curObj.name).replace(/^AGY\s*·\s*/i, "").trim()
      : cur.includes("/")
        ? cur.split("/").pop()
        : cur;
  const engineLine = info?.engine ? `движок: ${info.engine}\n` : "";
  return {
    text: rows.length > (backCallback ? 1 : 0)
      ? `${engineLine}текущая модель: ${curLabel}\nвыбери модель:`
      : `${engineLine}текущая модель: ${curLabel}\nсписок моделей недоступен.`,
    buttons: rows,
  };
}

function shortModelLabelForSettings(info) {
  const raw = String(info?.model || info?.defaultModel || "").trim();
  if (!raw) return "авто";
  const models = Array.isArray(info?.models) ? info.models : [];
  const matched = models.find((m) => m.id === raw || m.shortId === raw);
  if (info?.engine === "agy" && matched?.name) {
    return String(matched.name).replace(/^AGY\s*·\s*/i, "").trim();
  }
  return raw.includes("/") ? raw.split("/").pop() : raw;
}

function formatTgDefaultLabel(tgDefaults, accessibleNodes = []) {
  const nId = tgDefaults?.nodeId || "auto";
  const eng = tgDefaults?.engine || "auto";
  const nLbl = nId === "auto"
    ? "авто"
    : (accessibleNodes.find((n) => n.id === nId)?.name || nId);
  const eLbl = eng === "auto" ? "авто" : eng;
  return `${nLbl} · ${eLbl}`;
}

export function buildSettingsPayload(info) {
  const nodes = Array.isArray(info?.accessibleNodes) ? info.accessibleNodes : [];
  const nodeLabel = info?.nodeName || info?.nodeId || "авто";
  const engLabel = info?.engine || "авто";
  const modelLabel = shortModelLabelForSettings(info);
  const thinkLabel = String(info?.thinkingLevel || "medium");
  const defSummary = formatTgDefaultLabel(info?.tgDefaults, nodes);
  const statusLine = info?.linked
    ? `нода: ${nodeLabel} · движок: ${engLabel}`
    : `нода: ${info?.tgDefaults?.nodeId === "auto" ? `авто (${nodeLabel})` : nodeLabel} · движок: ${info?.tgDefaults?.engine === "auto" ? `авто (${engLabel})` : engLabel}`;
  return {
    text: [
      "настройки чата",
      statusLine,
      `модель: ${modelLabel} · усердие: ${thinkLabel}`,
      `новые чаты тг: ${defSummary}`,
    ].join("\n"),
    buttons: [
      [
        { text: `нода: ${nodeLabel}`, callback_data: "amadeus:set:node" },
        { text: `движок: ${engLabel}`, callback_data: "amadeus:set:engine" },
      ],
      [
        { text: "модель", callback_data: "amadeus:set:model" },
        { text: `усердие: ${thinkLabel}`, callback_data: "amadeus:set:think" },
      ],
      [
        { text: `новые чаты: ${defSummary}`, callback_data: "amadeus:set:defaults" },
      ],
    ],
  };
}

export function buildNodePickerPayload(info, { forDefaults = false } = {}) {
  const nodes = Array.isArray(info?.accessibleNodes) ? info.accessibleNodes : [];
  const cur = forDefaults ? (info?.tgDefaults?.nodeId || "auto") : (info?.linked ? (info?.nodeId || "") : (info?.tgDefaults?.nodeId || "auto"));
  const prefix = forDefaults ? "amadeus:set:defnode:" : "amadeus:set:node:";
  const backCb = forDefaults ? "amadeus:set:defaults" : "amadeus:set:main";
  const btns = [
    {
      text: cur === "auto" ? "● авто" : "авто",
      callback_data: `${prefix}auto`,
    },
    ...nodes.map((n) => {
      const lbl = (n.name || n.id) + (n.online ? "" : " · офлайн");
      return {
        text: cur === n.id ? `● ${lbl}` : lbl,
        callback_data: `${prefix}${n.id}`,
      };
    }),
  ];
  const rows = [];
  for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));
  rows.push([{ text: "← назад", callback_data: backCb }]);
  const title = forDefaults
    ? `нода для новых чатов тг: ${cur === "auto" ? "авто" : (nodes.find((n) => n.id === cur)?.name || cur)}`
    : `нода текущего чата: ${info?.nodeName || info?.nodeId || "авто"}`;
  return { text: `${title}\nвыбери ноду:`, buttons: rows };
}

export function buildEnginePickerPayload(info, { forDefaults = false } = {}) {
  const engines = Array.isArray(info?.availableEngines) && info.availableEngines.length
    ? info.availableEngines
    : ["codex", "agy", "claude"];
  const cur = forDefaults ? (info?.tgDefaults?.engine || "auto") : (info?.linked ? (info?.engine || "") : (info?.tgDefaults?.engine || "auto"));
  const prefix = forDefaults ? "amadeus:set:defeng:" : "amadeus:set:engine:";
  const backCb = forDefaults ? "amadeus:set:defaults" : "amadeus:set:main";
  const btns = [
    {
      text: cur === "auto" ? "● авто" : "авто",
      callback_data: `${prefix}auto`,
    },
    ...engines.map((e) => ({
      text: cur === e ? `● ${e}` : e,
      callback_data: `${prefix}${e}`,
    })),
  ];
  const rows = [];
  for (let i = 0; i < btns.length; i += 2) rows.push(btns.slice(i, i + 2));
  rows.push([{ text: "← назад", callback_data: backCb }]);
  const title = forDefaults
    ? `движок для новых чатов тг: ${cur === "auto" ? "авто" : cur}`
    : `движок текущего чата: ${info?.engine || "авто"}`;
  return { text: `${title}\nвыбери движок:`, buttons: rows };
}

export function buildTgDefaultsPayload(info) {
  const nodes = Array.isArray(info?.accessibleNodes) ? info.accessibleNodes : [];
  const defs = info?.tgDefaults || { nodeId: "auto", engine: "auto" };
  const nLbl = defs.nodeId === "auto" ? "авто" : (nodes.find((n) => n.id === defs.nodeId)?.name || defs.nodeId);
  const eLbl = defs.engine === "auto" ? "авто" : defs.engine;
  const rows = [
    [
      { text: `нода: ${nLbl}`, callback_data: "amadeus:set:defnode" },
      { text: `движок: ${eLbl}`, callback_data: "amadeus:set:defeng" },
    ],
  ];
  if (defs.nodeId !== "auto" || defs.engine !== "auto") {
    rows.push([{ text: "сбросить на авто", callback_data: "amadeus:set:defreset" }]);
  }
  rows.push([{ text: "← назад", callback_data: "amadeus:set:main" }]);
  return {
    text: `новые чаты тг по умолчанию\nнода: ${nLbl} · движок: ${eLbl}\nвыбери параметр:`,
    buttons: rows,
  };
}

async function defaultTranscribeAudio(absPath) {
  const sttBin = process.env.AMADEUS_STT_BIN || path.join(os.homedir(), ".local", "bin", "kurisu-stt");
  try {
    const { stdout } = await execFileAsync(sttBin, ["--json", absPath], {
      timeout: 90_000,
      maxBuffer: 4 * 1024 * 1024,
    });
    const rawLine = String(stdout || "").trim().split(/\r?\n/).pop() || "";
    try {
      const parsed = JSON.parse(rawLine);
      if (parsed?.rateLimited) {
        return { ok: false, rateLimited: true, error: parsed.error || "голосовое api кончилось — напиши текстом" };
      }
      if (parsed?.ok === false) {
        return { ok: false, error: parsed.error || "не удалось расшифровать голосовое" };
      }
      return { ok: true, text: String(parsed?.text || "").trim() };
    } catch {
      return { ok: true, text: String(stdout || "").trim() };
    }
  } catch (err) {
    return { ok: false, error: err?.message || "ошибка расшифровки голоса" };
  }
}

function sanitizeFileName(raw, fallback = "file") {
  const base = path.basename(String(raw || fallback)).replace(/[^\w.\-а-яА-ЯёЁ ]+/g, "_").trim();
  return base.slice(0, 96) || fallback;
}

export function createTelegramPoller({
  db,
  legacyReader = null,
  telegramBridge = null,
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
  loginCodes,
  accessRequests,
  eventBus,
  pilot,
  userBase,
  distRoot = "/opt/kurisu-connect/dist",
  authAccounts = null,
  getBotToken,
  getBotUsername = () => "",
  resolveOwnerUsername,
  fetchImpl = globalThis.fetch,
  transcribeAudio = defaultTranscribeAudio,
  clock = Date.now,
  denyCooldownMs = 60_000,
  pollTimeoutSec = 25,
  retryDelayMs = 2000,
}) {
  let running = false;
  let stopped = false;
  let loopPromise = null;
  let pollAbort = null;
  let nextOffset = 0;
  const inflightCallbacks = new Set();
  const MAX_DENY_COOLDOWN_ENTRIES = 2000;
  const unauthorizedReplyCooldown = new Map();

  function tryConsumeUnauthorizedReply(chatKey) {
    const key = String(chatKey || "");
    if (!key) return false;
    const now = clock();
    const prevTs = unauthorizedReplyCooldown.get(key);
    if (prevTs !== undefined && now - prevTs < denyCooldownMs) {
      return false;
    }
    if (unauthorizedReplyCooldown.has(key)) {
      unauthorizedReplyCooldown.delete(key);
    } else if (unauthorizedReplyCooldown.size >= MAX_DENY_COOLDOWN_ENTRIES) {
      for (const [k, ts] of unauthorizedReplyCooldown) {
        if (now - ts >= denyCooldownMs) unauthorizedReplyCooldown.delete(k);
        if (unauthorizedReplyCooldown.size < MAX_DENY_COOLDOWN_ENTRIES) break;
      }
      while (unauthorizedReplyCooldown.size >= MAX_DENY_COOLDOWN_ENTRIES) {
        const oldest = unauthorizedReplyCooldown.keys().next().value;
        if (oldest === undefined) break;
        unauthorizedReplyCooldown.delete(oldest);
      }
    }
    unauthorizedReplyCooldown.set(key, now);
    return true;
  }

  function token() {
    return typeof getBotToken === "function" ? String(getBotToken() || "").trim() : String(getBotToken || "").trim();
  }

  function tgChatIdOf(ownerOrTgId) {
    const mapped = authAccounts?.getTelegramIdForUser?.(ownerOrTgId);
    if (mapped) return String(mapped);
    return String(ownerOrTgId || "");
  }

  function ownerOfTelegramId(tgId) {
    return authAccounts?.findUserIdByTelegramId?.(tgId) || String(tgId || "");
  }

  function isOwnerAllowed(owner) {
    const allow = adminService.getAllowList();
    return Array.isArray(allow) && allow.includes(String(owner));
  }

  async function tgPost(method, payload, signal = undefined) {
    const tok = token();
    if (!tok) return null;
    const wirePayload =
      payload && typeof payload === "object" && payload.chat_id !== undefined
        ? { ...payload, chat_id: tgChatIdOf(payload.chat_id) }
        : payload;
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${tok}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(wirePayload),
        redirect: "error",
        signal: signal || AbortSignal.timeout(15_000),
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok || !data?.ok) {
        return { ok: false, status: res.status, description: data?.description || `HTTP ${res.status}` };
      }
      return { ok: true, result: data.result };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  }

  async function sendText(owner, threadId, text, { buttons, parseMode, replyToMessageId } = {}) {
    const payload = {
      chat_id: tgChatIdOf(owner),
      text: String(text || ""),
      ...(Number(threadId) > 0 ? { message_thread_id: Number(threadId) } : {}),
      ...(replyToMessageId ? { reply_parameters: { message_id: Number(replyToMessageId) } } : {}),
      ...(parseMode ? { parse_mode: parseMode } : {}),
      ...(Array.isArray(buttons) && buttons.length ? { reply_markup: { inline_keyboard: buttons } } : {}),
    };
    return tgPost("sendMessage", payload);
  }

  function sendInstallerCard(owner, threadId) {
    return sendText(owner, threadId, "Выбери платформу для Amadeus:", { buttons: AMADEUS_PLATFORM_BUTTONS });
  }

  let cachedPollerBotUsername = "";

  async function resolveWelcomeBotUsername() {
    const fromGetter = String(getBotUsername?.() || "").trim().replace(/^@+/, "");
    if (fromGetter) return fromGetter;
    if (cachedPollerBotUsername) return cachedPollerBotUsername;
    const me = await tgPost("getMe", {}).catch(() => null);
    const uname = String(me?.result?.username || "").trim().replace(/^@+/, "");
    if (uname) {
      cachedPollerBotUsername = uname;
      return uname;
    }
    return "KurisuMakise17Bot";
  }

  async function sendWelcome(owner, threadId) {
    const botUser = await resolveWelcomeBotUsername();
    const linkHtml = botUser
      ? `\n<a href="https://t.me/${botUser}?start=installer">открыть выбор платформы ещё раз</a>`
      : "";
    const welcome = await sendText(owner, threadId,
      `можно общаться здесь или в Amadeus. выбери платформу для установки.${linkHtml}`,
      { parseMode: "HTML", buttons: AMADEUS_PLATFORM_BUTTONS });
    const messageId = welcome?.result?.message_id;
    const pinKey = `installer_link_pin:${owner}`;
    if (threadId || !messageId || db.getTgKv(pinKey)) return;
    const pinned = await tgPost("pinChatMessage", { chat_id: tgChatIdOf(owner), message_id: messageId, disable_notification: true });
    if (pinned?.ok) db.setTgKv(pinKey, String(messageId));
  }

  async function sendDocumentBytes(owner, threadId, file, { caption, parseMode, buttons, replyToMessageId } = {}) {
    const tok = token();
    if (!tok) throw new Error("Bot token missing");
    const form = new FormData();
    form.set("chat_id", tgChatIdOf(owner));
    if (Number(threadId) > 0) form.set("message_thread_id", String(threadId));
    if (replyToMessageId) form.set("reply_parameters", JSON.stringify({ message_id: Number(replyToMessageId) }));
    form.set("document", new Blob([file.bytes]), file.name);
    if (caption) form.set("caption", caption);
    if (parseMode) form.set("parse_mode", parseMode);
    if (Array.isArray(buttons) && buttons.length) {
      form.set("reply_markup", JSON.stringify({ inline_keyboard: buttons }));
    }
    const res = await fetchImpl(`https://api.telegram.org/bot${tok}/sendDocument`, {
      method: "POST",
      body: form,
      redirect: "error",
      signal: AbortSignal.timeout(90_000),
    });
    const parsed = await res.json().catch(() => ({}));
    if (!res.ok || !parsed?.ok) throw new Error(parsed?.description || "Telegram sendDocument failed");
    return parsed.result;
  }

  async function syncCommandsMenu() {
    const commands = [
      { command: "settings", description: "настройки чата" },
      { command: "limits", description: "лимиты и квоты" },
      { command: "new", description: "новый диалог" },
      { command: "stop", description: "остановить ответ" },
      { command: "amadeus", description: "скачать приложение" },
    ];
    for (const body of [
      { commands },
      { commands, scope: { type: "all_private_chats" } },
      { commands, scope: { type: "all_private_chats" }, language_code: "ru" },
    ]) {
      await tgPost("setMyCommands", body).catch(() => {});
    }
  }

  function getTgDefaults(owner) {
    const fallback = { nodeId: "auto", engine: "auto" };
    try {
      const raw = db.getTgKv?.(`tg_defaults:${owner}`);
      if (!raw) return fallback;
      const parsed = JSON.parse(raw);
      const nodeId = typeof parsed?.nodeId === "string" && parsed.nodeId.trim() ? parsed.nodeId.trim().slice(0, 60) : "auto";
      const rawEng = typeof parsed?.engine === "string" ? parsed.engine.trim().toLowerCase() : "";
      const engine = ["auto", "codex", "agy", "claude"].includes(rawEng) ? rawEng : "auto";
      return { nodeId, engine };
    } catch {
      return fallback;
    }
  }

  function setTgDefaults(owner, patch = {}) {
    const prev = getTgDefaults(owner);
    const nextNode = patch.nodeId !== undefined
      ? (String(patch.nodeId || "").trim().slice(0, 60) || "auto")
      : prev.nodeId;
    const rawEng = patch.engine !== undefined ? String(patch.engine || "").trim().toLowerCase() : prev.engine;
    const nextEngine = ["auto", "codex", "agy", "claude"].includes(rawEng) ? rawEng : "auto";
    const next = { nodeId: nextNode, engine: nextEngine };
    try {
      db.setTgKv?.(`tg_defaults:${owner}`, JSON.stringify(next));
    } catch {}
    return next;
  }

  function resolveTgRoute(owner, { nodeId: rawNodeId = "auto", engine: rawEngine = "auto" } = {}) {
    const reqNode = String(rawNodeId || "auto").trim();
    const reqEng = String(rawEngine || "auto").trim().toLowerCase();
    const wantAutoNode = !reqNode || reqNode === "auto";
    const wantAutoEngine = !reqEng || reqEng === "auto";
    const explicitEngine = ["codex", "agy", "claude"].includes(reqEng) ? reqEng : "";

    if ((wantAutoNode || wantAutoEngine) && routing?.resolveRoute) {
      const res = routing.resolveRoute({
        owner,
        nodes,
        nodeLimitHistory,
        fixedNodeId: wantAutoNode ? "" : reqNode,
        fixedEngine: wantAutoEngine ? "" : explicitEngine,
      });
      if (res?.selected?.nodeId && res?.selected?.engine) {
        const info = nodes?.inspect ? nodes.inspect(owner, res.selected.nodeId) : null;
        return {
          nodeId: res.selected.nodeId,
          engine: res.selected.engine,
          nodeInfo: info,
        };
      }
    }

    const nodeInfo = pickNodeForOwner(owner, wantAutoNode ? "" : reqNode);
    const nodeId = nodeInfo?.id || (wantAutoNode ? "nd1" : reqNode) || "nd1";
    const codexAllowed = nodeInfo ? nodeInfo.engines.includes("codex") : (adminService.hasCodexAccess ? adminService.hasCodexAccess(owner) : true);
    const agyAllowed = nodeInfo ? nodeInfo.engines.includes("agy") : adminService.hasAgyAccess(owner);
    const claudeAllowed = nodeInfo ? nodeInfo.engines.includes("claude") : Boolean(adminService.hasClaudeAccess?.(owner));
    const allowedOrder = [
      ...(codexAllowed ? ["codex"] : []),
      ...(agyAllowed ? ["agy"] : []),
      ...(claudeAllowed ? ["claude"] : []),
    ];
    if (!allowedOrder.length) {
      throw Object.assign(new Error("нет доступа ни к одному движку"), { status: 403 });
    }
    const engine = explicitEngine && allowedOrder.includes(explicitEngine) ? explicitEngine : allowedOrder[0];
    return { nodeId, engine, nodeInfo };
  }

  function listAccessibleEnginesForOwner(owner, nodeId = "") {
    const list = nodes?.list ? (nodes.list(owner) || []) : [];
    const targetNode = nodeId && nodeId !== "auto" ? list.find((n) => n.id === nodeId) : null;
    if (targetNode?.engines?.length) {
      return ["codex", "agy", "claude"].filter((e) => targetNode.engines.includes(e));
    }
    if (list.length) {
      const online = list.filter((n) => n.online && n.engines?.length);
      const pool = online.length ? online : list;
      const set = new Set();
      for (const n of pool) {
        for (const e of (n.engines || [])) set.add(e);
      }
      const arr = ["codex", "agy", "claude"].filter((e) => set.has(e));
      if (arr.length) return arr;
    }
    return [
      ...(adminService.hasCodexAccess ? (adminService.hasCodexAccess(owner) ? ["codex"] : []) : ["codex"]),
      ...(adminService.hasAgyAccess?.(owner) ? ["agy"] : []),
      ...(adminService.hasClaudeAccess?.(owner) ? ["claude"] : []),
    ];
  }

  function pickNodeForOwner(owner, preferredNodeId = "") {
    if (!nodes) return null;
    const pref = String(preferredNodeId || "").trim();
    if (pref && nodes.inspect) {
      const info = nodes.inspect(owner, pref);
      if (info && info.online && info.engines?.length) return info;
    }
    const list = nodes.list?.(owner) || [];
    const online = list.filter((n) => n.online && n.engines?.length);
    return (
      online.find((n) => n.mine) ||
      online[0] ||
      list.find((n) => n.mine && n.engines?.length) ||
      list.find((n) => n.engines?.length) ||
      (nodes.inspect ? nodes.inspect(owner, "nd1") : null)
    );
  }

  async function listModelsForOwner(owner, engine, nodeId = "") {
    if (nodes) {
      const targetNodeId = nodeId || pickNodeForOwner(owner)?.id || "nd1";
      try {
        const res = await nodes.models({ owner, nodeId: targetNodeId, engine });
        if (Array.isArray(res)) return res;
      } catch {}
      return [];
    }
    const adapter = engine === "agy" ? agyEngine : engine === "claude" ? claudeEngine : codexEngine;
    if (typeof adapter?.listModels === "function") {
      return adapter.listModels().catch(() => []);
    }
    return [];
  }

  async function getRateLimitsForOwner(owner, engine, nodeId = "") {
    if (nodes) {
      const targetNodeId = nodeId || pickNodeForOwner(owner)?.id || "nd1";
      try {
        const adapter = nodes.resolve({ owner, nodeId: targetNodeId, engine });
        if (typeof adapter?.getRateLimits === "function") {
          return await adapter.getRateLimits({ force: false });
        }
      } catch (err) {
        return { ok: false, error: err?.message || "недоступно" };
      }
      return { ok: false };
    }
    const adapter = engine === "agy" ? agyEngine : engine === "claude" ? claudeEngine : codexEngine;
    if (typeof adapter?.getRateLimits === "function") {
      return adapter.getRateLimits({ force: false }).catch(() => ({ ok: false }));
    }
    return { ok: false };
  }

  async function createSessionForThread(owner, threadId, { title = "", nodeId: overrideNodeId, engine: overrideEngine } = {}) {
    const defs = projectsStore.getUngroupedDefaults(owner) || {};
    const tgDefs = getTgDefaults(owner);
    const { nodeId, engine } = resolveTgRoute(owner, {
      nodeId: overrideNodeId !== undefined ? overrideNodeId : tgDefs.nodeId,
      engine: overrideEngine !== undefined ? overrideEngine : tgDefs.engine,
    });
    const rawEngineModels = await listModelsForOwner(owner, engine, nodeId);
    const engineModels = userLimits ? userLimits.filterModels(owner, engine, rawEngineModels) : rawEngineModels;
    const reqModel = String(defs.model || "").trim();
    const matched = reqModel
      ? engineModels.find((m) => m.id === reqModel || m.shortId === reqModel)
      : null;
    const model = matched?.id || preferredModelId(engine, engineModels);
    const rawThinking = VALID_THINKING.has(String(defs.thinkingLevel || ""))
      ? String(defs.thinkingLevel)
      : "medium";
    const thinkingLevel = userLimits ? userLimits.clampThinking(owner, engine, rawThinking) : rawThinking;
    const rawWs = defs.workspace || { mode: "none" };
    const safeWs = filterAllowedWorkspace(rawWs);

    const cleanTitle =
      String(title || "").trim().slice(0, 120) || (threadId === 0 ? "telegram" : "");

    // A concurrent update may have linked this topic while the model list was loading.
    const linked = db.findSessionByTgThread(owner, threadId);
    if (linked) return linked;

    const sess = db.createSession(owner, {
      nodeId,
      engine,
      title: cleanTitle,
      model,
      thinkingLevel,
      workspace: safeWs,
      mcps: Array.isArray(defs.mcps) ? defs.mcps : [],
      tgThreadId: threadId,
      tgMirrorEnabled: true,
    });
    eventBus.broadcast(owner, "sessions", { action: "created", sessionKey: sess.key });
    return sess;
  }

  async function ensureSessionForThread(owner, threadId, { topicTitle = "" } = {}) {
    let sess = db.findSessionByTgThread(owner, threadId);
    if (sess) {
      if (!sess.tgMirrorEnabled) {
        sess = db.patchSession(sess.key, owner, {
          telegramMirrorEnabled: true,
          touchUpdatedAt: false,
        });
      }
      return sess;
    }
    return createSessionForThread(owner, threadId, { title: topicTitle });
  }

  async function getSessionInfo(owner, threadId) {
    const tgDefs = getTgDefaults(owner);
    const accessibleNodes = nodes?.list ? (nodes.list(owner) || []) : [];
    const linked = db.findSessionByTgThread(owner, threadId);
    if (linked) {
      const nodeId = linked.nodeId || "nd1";
      const nodeMeta = accessibleNodes.find((n) => n.id === nodeId) || (nodes?.inspect ? nodes.inspect(owner, nodeId) : null);
      const engine = linked.engine === "agy" ? "agy" : linked.engine === "claude" ? "claude" : "codex";
      const rawModels = await listModelsForOwner(owner, engine, nodeId);
      const models = userLimits ? userLimits.filterModels(owner, engine, rawModels) : rawModels;
      const defaultModel = preferredModelId(engine, models);
      const current = linked.model || defaultModel;
      const matched = models.find((m) => m.id === current || m.shortId === current);
      const rawThinkOpts = matched?.thinkingOptions || ["low", "medium", "high", "xhigh"];
      const thinkingOptions = userLimits
        ? userLimits.filterThinkingOptions(owner, engine, rawThinkOpts)
        : rawThinkOpts;
      return {
        linked: true,
        nodeId,
        nodeName: nodeMeta?.name || nodeId,
        engine,
        sessionKey: linked.key,
        model: linked.model,
        defaultModel,
        thinkingLevel: linked.thinkingLevel,
        thinkingOptions,
        models,
        tgDefaults: tgDefs,
        accessibleNodes,
        availableEngines: listAccessibleEnginesForOwner(owner, nodeId),
      };
    }
    let nodeId = "nd1";
    let engine = "codex";
    let nodeInfo = null;
    try {
      const resolved = resolveTgRoute(owner, tgDefs);
      nodeId = resolved.nodeId;
      engine = resolved.engine;
      nodeInfo = resolved.nodeInfo;
    } catch {}
    const rawModels = await listModelsForOwner(owner, engine, nodeId);
    const models = userLimits ? userLimits.filterModels(owner, engine, rawModels) : rawModels;
    const defModel = preferredModelId(engine, models);
    const matched = models.find((m) => m.id === defModel || m.shortId === defModel);
    const fallbackThinkList =
      engine === "agy"
        ? ["low", "medium", "high", "xhigh", "max"]
        : ["low", "medium", "high", "xhigh", "max", "ultra", "persistent"];
    const rawThinkOpts = matched?.thinkingOptions || fallbackThinkList;
    const thinkingOptions = userLimits
      ? userLimits.filterThinkingOptions(owner, engine, rawThinkOpts)
      : rawThinkOpts;
    return {
      linked: false,
      nodeId,
      nodeName: nodeInfo?.name || accessibleNodes.find((n) => n.id === nodeId)?.name || nodeId,
      engine,
      sessionKey: "",
      model: defModel,
      defaultModel: defModel,
      thinkingLevel: "medium",
      thinkingOptions,
      models,
      tgDefaults: tgDefs,
      accessibleNodes,
      availableEngines: listAccessibleEnginesForOwner(owner, tgDefs.nodeId),
    };
  }

  async function buildLimitsReport(owner) {
    const v3Usage = db.getOwnerUsageStats(owner);
    if (userLimits?.isRestricted(owner)) {
      return userLimits.formatTelegramLimitsReport(owner, v3Usage);
    }
    const defs = projectsStore.getUngroupedDefaults(owner) || {};
    const nodeInfo = pickNodeForOwner(owner, defs.nodeId);
    const nodeId = nodeInfo?.id || "nd1";
    const codexEnabled = nodeInfo ? nodeInfo.engines.includes("codex") : (adminService.hasCodexAccess ? adminService.hasCodexAccess(owner) : true);
    const agyEnabled = nodeInfo ? nodeInfo.engines.includes("agy") : adminService.hasAgyAccess(owner);
    const claudeEnabled = nodeInfo ? nodeInfo.engines.includes("claude") : Boolean(adminService.hasClaudeAccess?.(owner));
    const [codexRes, agyRes, claudeRes] = await Promise.all([
      codexEnabled ? getRateLimitsForOwner(owner, "codex", nodeId) : Promise.resolve({ ok: false, disabled: true }),
      agyEnabled ? getRateLimitsForOwner(owner, "agy", nodeId) : Promise.resolve({ ok: false, items: [] }),
      claudeEnabled ? getRateLimitsForOwner(owner, "claude", nodeId) : Promise.resolve({ ok: false, disabled: true }),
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
          lines.push(`• ${item.label || item.group}: осталось ${item.remainingPercent}%${rst ? ` (${rst})` : ""}`);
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
    lines.push(`\namadeus v3: ${formatTokensShort(v3Usage.totalTokens)} ток. · ${v3Usage.messagesCount} сообщ.`);
    return lines.join("\n");
  }

  async function downloadTelegramFile(owner, fileId, { filename = "file", mime = "" } = {}) {
    const tok = token();
    if (!tok || !fileId) return null;
    const info = await tgPost("getFile", { file_id: fileId });
    const filePath = info?.ok ? info.result?.file_path : "";
    const fileSize = Number(info?.result?.file_size || 0);
    if (!filePath || fileSize > MAX_DOWNLOAD_BYTES) return null;

    const dlRes = await fetchImpl(`https://api.telegram.org/file/bot${tok}/${filePath}`, {
      redirect: "error",
      signal: AbortSignal.timeout(45_000),
    });
    if (!dlRes.ok) return null;
    const buf = Buffer.from(await dlRes.arrayBuffer());
    if (buf.length > MAX_DOWNLOAD_BYTES) return null;

    const extFromRemote = path.extname(filePath);
    const safeName = sanitizeFileName(
      filename || path.basename(filePath) || `tg_${Date.now()}${extFromRemote}`,
      `tg_${Date.now()}${extFromRemote}`
    );
    const finalName = path.extname(safeName) ? safeName : `${safeName}${extFromRemote}`;
    const dir = path.join(userBase, String(owner), "uploads", "telegram");
    await fsp.mkdir(dir, { recursive: true, mode: 0o700 });
    const uniqueName = `${Date.now()}-${crypto.randomBytes(3).toString("hex")}-${finalName}`;
    const absPath = path.join(dir, uniqueName);
    await fsp.writeFile(absPath, buf, { mode: 0o600 });
    return { absPath, name: finalName, mime };
  }

  async function handleUserAccessRequestCallback(owner, from, cbMsg, tgId = owner) {
    const threadId = Number.isInteger(cbMsg?.message_thread_id) && cbMsg.message_thread_id > 0 ? cbMsg.message_thread_id : 0;
    if (isOwnerAllowed(owner)) {
      if (cbMsg?.message_id) {
        await tgPost("editMessageText", {
          chat_id: tgChatIdOf(owner),
          message_id: cbMsg.message_id,
          text: "доступ открыт",
          reply_markup: { inline_keyboard: [] },
        }).catch(() => {});
      }
      return;
    }

    const username = from?.username ? "@" + String(from.username).replace(/^@+/, "") : "";
    const fullName = [from?.first_name, from?.last_name].filter(Boolean).join(" ").trim();
    const displayFull = username
      ? `${username} (ID: ${tgId})`
      : fullName
        ? `${fullName} (ID: ${tgId})`
        : `ID: ${tgId}`;

    const { request: accReq, reused } = accessRequests.createOrReuse({
      scope: "app",
      rawTarget: username || String(tgId),
      username,
      telegramId: String(tgId),
      display: displayFull,
    });

    if (!reused) {
      await notifyAdminsAccessRequest({
        botToken: token(),
        adminService,
        authAccounts,
        accessRequests,
        accReq,
        fetchImpl,
      });
    }

    const edited = cbMsg?.message_id
      ? await tgPost("editMessageText", {
          chat_id: tgChatIdOf(owner),
          message_id: cbMsg.message_id,
          text: "запрос отправлен",
          reply_markup: { inline_keyboard: [] },
        })
      : null;
    if (!edited?.ok) {
      await sendText(owner, threadId, "запрос отправлен");
    }
  }

  async function handleAccessCallback(actorOwner, decision, reqId, callbackMsg) {
    const res = await resolveAccessRequest({
      reqId,
      decision,
      actorOwner,
      adminService,
      authAccounts,
      accessRequests,
      botToken: token(),
      botUsername: getBotUsername?.() || "",
      fetchImpl,
      resolveOwnerUsername,
      lookupUsernameOwner: (handle) => authAccounts?.findUserIdByHandle?.(handle) || db.findOwnerByTgUsername(handle) || "",
    });
    if (!res.ok) {
      if (res.status === 403) {
        await sendText(actorOwner, 0, "Требуются права администратора.");
      } else if (res.needsStart && res.error) {
        await sendText(actorOwner, callbackMsg?.message_thread_id || 0, res.error);
      }
    }
  }

  async function handleInstallerCallback(owner, threadId, action, cbMsg) {
    const msgId = cbMsg?.message_id;
    if (action === "mac") {
      // Keep the pinned welcome and its installer link intact.
      if (msgId && db.getTgKv(`installer_link_pin:${owner}`) === String(msgId)) {
        await sendText(owner, threadId, "выбери процессор mac", { buttons: AMADEUS_MAC_ARCH_BUTTONS });
        return;
      }
      await tgPost("editMessageText", {
        chat_id: String(owner),
        message_id: msgId,
        text: "Выбери процессор Mac:",
        reply_markup: { inline_keyboard: AMADEUS_MAC_ARCH_BUTTONS },
      });
      return;
    }
    if (action === "regen") {
      const issued = loginCodes.issue(owner, threadId);
      await tgPost("editMessageCaption", {
        chat_id: String(owner),
        message_id: msgId,
        caption: `Код для входа: <code>${issued.code}</code>`,
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: REGEN_BUTTONS },
      });
      return;
    }
    if (!["win", "intel", "arm64", "android", "ios"].includes(action)) return;

    try {
      if (action === "win") {
        const inv = await pilot({ action: "invite", user: owner, topic: threadId }, 10_000);
        if (!inv?.invite) throw new Error("Не удалось создать invite");
        const trailer = Buffer.alloc(128);
        trailer.write(`KURISU-CONNECT/1\n${inv.invite}\n`, "ascii");
        const exeBytes = Buffer.concat([
          await fsp.readFile(path.join(distRoot, "KurisuConnect.exe")),
          trailer,
        ]);
        const boundUser = resolveOwnerUsername ? await resolveOwnerUsername(owner) : owner;
        await sendDocumentBytes(owner, threadId, { name: "Amadeus-Windows.exe", bytes: exeBytes }, {
          replyToMessageId: msgId,
          caption: `Открой Amadeus и выбери рабочую папку.\nПерсональный файл: забинжен на пользователя ${boundUser}`,
        });
      } else if (action === "android") {
        const bytes = await fsp.readFile(path.join(distRoot, "Amadeus-Android.apk"));
        const issued = loginCodes.issue(owner, threadId);
        await sendDocumentBytes(owner, threadId, { name: "Amadeus-Android.apk", bytes }, {
          replyToMessageId: msgId,
          caption: `Код для входа: <code>${issued.code}</code>`,
          parseMode: "HTML",
          buttons: REGEN_BUTTONS,
        });
      } else if (action === "ios") {
        const safariInstructions =
          (process.env.AMADEUS_PUBLIC_URL || "https://amadeus.master-ferrari.com").replace(/\/$/, "") + "/app/\n\nВ Safari нажми «Поделиться» → «На экран Домой» → «Добавить».\n\n" +
          "Для входа введи свой логин Telegram. Бот пришлёт код в личные сообщения.";
        let ipaBytes = null;
        try {
          ipaBytes = await fsp.readFile(path.join(distRoot, "Amadeus-iOS.ipa"));
        } catch {}
        if (ipaBytes) {
          await sendDocumentBytes(owner, threadId, { name: "Amadeus-iOS.ipa", bytes: ipaBytes }, {
            replyToMessageId: msgId,
            caption: "Но, скорее всего, установить этот файл прямо из Telegram не выйдет. Так что перейди по ссылке в Safari.\n\n" + safariInstructions,
          });
        } else {
          await sendText(owner, threadId, safariInstructions, { replyToMessageId: msgId });
        }
      } else {
        const arch = action === "intel" ? "x86_64" : "arm64";
        const filename = `Amadeus-macOS-${arch}.dmg`;
        const bytes = await fsp.readFile(path.join(distRoot, filename));
        const issued = loginCodes.issue(owner, threadId);
        await sendDocumentBytes(owner, threadId, { name: filename, bytes }, {
          replyToMessageId: msgId,
          caption: `Код для входа: <code>${issued.code}</code>`,
          parseMode: "HTML",
          buttons: REGEN_BUTTONS,
        });
      }
      await tgPost("editMessageReplyMarkup", {
        chat_id: String(owner),
        message_id: msgId,
        reply_markup: { inline_keyboard: [] },
      }).catch(() => {});
    } catch {
      await sendText(owner, threadId, "Не удалось отправить файл Amadeus. Попробуй ещё раз.", {
        buttons: AMADEUS_PLATFORM_BUTTONS,
      });
    }
  }

  async function handleCallbackQuery(cb) {
    const cbId = cb?.id;
    const from = cb?.from;
    const msg = cb?.message;
    const chat = msg?.chat;
    const data = String(cb?.data || "");
    if (cbId) {
      await tgPost("answerCallbackQuery", { callback_query_id: cbId }).catch(() => {});
    }
    if (!from || from.is_bot || !chat || chat.type !== "private") return;
    const tgId = String(from.id || "");
    if (!isValidOwner(tgId) || tgId !== String(chat.id)) return;
    db.upsertTgUser(tgId, { username: from.username || "", firstName: from.first_name || "" });
    const owner = ownerOfTelegramId(tgId);
    if (data === "amadeus:acc:request") {
      const key = `acc-req:${tgId}`;
      if (inflightCallbacks.has(key)) return;
      inflightCallbacks.add(key);
      try {
        await handleUserAccessRequestCallback(owner, from, msg, tgId);
      } finally {
        inflightCallbacks.delete(key);
      }
      return;
    }
    if (!isOwnerAllowed(owner)) return;
    if (!data.startsWith("amadeus:")) return;

    const payload = data.slice("amadeus:".length);
    const threadId = Number.isInteger(msg?.message_thread_id) && msg.message_thread_id > 0 ? msg.message_thread_id : 0;

    const editSettingsMsg = async (view) => {
      await tgPost("editMessageText", {
        chat_id: String(owner),
        message_id: msg.message_id,
        text: view.text,
        reply_markup: { inline_keyboard: view.buttons },
      });
    };

    const applyThreadRouteChange = async ({ nodeId: targetNode, engine: targetEngine }) => {
      const linked = db.findSessionByTgThread(owner, threadId);
      if (!linked) {
        await createSessionForThread(owner, threadId, {
          ...(targetNode !== undefined ? { nodeId: targetNode } : {}),
          ...(targetEngine !== undefined ? { engine: targetEngine } : {}),
        });
        return;
      }
      const isAdmin = adminService.isAdmin(owner);
      const allowVm = Boolean(adminService?.getRights?.(owner)?.exec);
      const curNodeOnline = Boolean(nodes?.inspect?.(owner, linked.nodeId)?.online);
      const body = {};
      if (targetNode !== undefined) {
        body.nodeId = targetNode;
        if (targetNode === "auto") body.engine = "auto";
      }
      if (targetEngine !== undefined) {
        body.engine = targetEngine;
        if (targetNode === undefined) {
          body.nodeId = targetEngine === "auto" && !curNodeOnline ? "auto" : linked.nodeId;
        }
      }
      await transferDialog({
        sourceKey: linked.key,
        nodes,
        owner,
        body,
        db,
        legacyReader,
        chatOrchestrator,
        projectsStore,
        adminService,
        userLimits,
        agyEngine,
        codexEngine,
        claudeEngine,
        telegramBridge,
        eventBus,
        routing,
        nodeLimitHistory,
        resolveRequestedWorkspace: async (ws) => filterAllowedWorkspace(ws, { isAdmin, allowVm }),
      });
    };

    if (payload.startsWith("set:")) {
      const sub = payload.slice("set:".length);
      if (sub === "main") {
        await editSettingsMsg(buildSettingsPayload(await getSessionInfo(owner, threadId)));
        return;
      }
      if (sub === "node") {
        await editSettingsMsg(buildNodePickerPayload(await getSessionInfo(owner, threadId), { forDefaults: false }));
        return;
      }
      if (sub.startsWith("node:")) {
        const chosenNode = sub.slice("node:".length).trim();
        if (chosenNode) {
          try {
            await applyThreadRouteChange({ nodeId: chosenNode });
          } catch (err) {
            await sendText(owner, threadId, `⚠️ ${err?.message || "не удалось сменить ноду"}`);
            return;
          }
          await editSettingsMsg(buildNodePickerPayload(await getSessionInfo(owner, threadId), { forDefaults: false }));
        }
        return;
      }
      if (sub === "engine") {
        await editSettingsMsg(buildEnginePickerPayload(await getSessionInfo(owner, threadId), { forDefaults: false }));
        return;
      }
      if (sub.startsWith("engine:")) {
        const chosenEng = sub.slice("engine:".length).trim().toLowerCase();
        if (["auto", "codex", "agy", "claude"].includes(chosenEng)) {
          try {
            await applyThreadRouteChange({ engine: chosenEng });
          } catch (err) {
            await sendText(owner, threadId, `⚠️ ${err?.message || "не удалось сменить движок"}`);
            return;
          }
          await editSettingsMsg(buildEnginePickerPayload(await getSessionInfo(owner, threadId), { forDefaults: false }));
        }
        return;
      }
      if (sub === "model") {
        await editSettingsMsg(buildModelPickerPayload(await getSessionInfo(owner, threadId), { callbackPrefix: "amadeus:smodel:", backCallback: "amadeus:set:main" }));
        return;
      }
      if (sub === "think") {
        await editSettingsMsg(buildThinkPickerPayload(await getSessionInfo(owner, threadId), { callbackPrefix: "amadeus:sthink:", backCallback: "amadeus:set:main" }));
        return;
      }
      if (sub === "defaults") {
        await editSettingsMsg(buildTgDefaultsPayload(await getSessionInfo(owner, threadId)));
        return;
      }
      if (sub === "defreset") {
        setTgDefaults(owner, { nodeId: "auto", engine: "auto" });
        await editSettingsMsg(buildTgDefaultsPayload(await getSessionInfo(owner, threadId)));
        return;
      }
      if (sub === "defnode") {
        await editSettingsMsg(buildNodePickerPayload(await getSessionInfo(owner, threadId), { forDefaults: true }));
        return;
      }
      if (sub.startsWith("defnode:")) {
        const chosenNode = sub.slice("defnode:".length).trim();
        if (chosenNode) {
          setTgDefaults(owner, { nodeId: chosenNode });
          await editSettingsMsg(buildTgDefaultsPayload(await getSessionInfo(owner, threadId)));
        }
        return;
      }
      if (sub === "defeng") {
        await editSettingsMsg(buildEnginePickerPayload(await getSessionInfo(owner, threadId), { forDefaults: true }));
        return;
      }
      if (sub.startsWith("defeng:")) {
        const chosenEng = sub.slice("defeng:".length).trim().toLowerCase();
        if (["auto", "codex", "agy", "claude"].includes(chosenEng)) {
          setTgDefaults(owner, { engine: chosenEng });
          await editSettingsMsg(buildTgDefaultsPayload(await getSessionInfo(owner, threadId)));
        }
        return;
      }
      return;
    }

    if (payload.startsWith("think:") || payload.startsWith("sthink:")) {
      const fromSettings = payload.startsWith("sthink:");
      const lv = payload.slice(fromSettings ? "sthink:".length : "think:".length).trim().toLowerCase();
      if (VALID_THINKING.has(lv)) {
        const sess = await ensureSessionForThread(owner, threadId);
        try {
          userLimits?.assertModelAndThinking(owner, { engine: sess.engine, thinkingLevel: lv });
        } catch (err) {
          await sendText(owner, threadId, `⚠️ ${err?.message || "уровень недоступен"}`);
          return;
        }
        db.patchSession(sess.key, owner, { thinkingLevel: lv, touchUpdatedAt: false });
        eventBus.broadcast(owner, "sessions", { action: "patched", sessionKey: sess.key });
        const picker = buildThinkPickerPayload(
          await getSessionInfo(owner, threadId),
          fromSettings ? { callbackPrefix: "amadeus:sthink:", backCallback: "amadeus:set:main" } : {}
        );
        await editSettingsMsg(picker);
      }
      return;
    }

    if (payload.startsWith("model:") || payload.startsWith("smodel:")) {
      const fromSettings = payload.startsWith("smodel:");
      const chosen = payload.slice(fromSettings ? "smodel:".length : "model:".length).trim();
      if (chosen) {
        const sess = await ensureSessionForThread(owner, threadId);
        const info0 = await getSessionInfo(owner, threadId);
        const matched = (info0.models || []).find((m) => m.id === chosen || m.shortId === chosen);
        const targetModel = matched ? matched.id : chosen;
        try {
          userLimits?.assertModelAndThinking(owner, { engine: sess.engine, model: targetModel, modelMeta: matched || null });
        } catch (err) {
          await sendText(owner, threadId, `⚠️ ${err?.message || "модель недоступна"}`);
          return;
        }
        db.patchSession(sess.key, owner, { model: targetModel, touchUpdatedAt: false });
        eventBus.broadcast(owner, "sessions", { action: "patched", sessionKey: sess.key });
        const picker = buildModelPickerPayload(
          await getSessionInfo(owner, threadId),
          fromSettings ? { callbackPrefix: "amadeus:smodel:", backCallback: "amadeus:set:main" } : {}
        );
        await editSettingsMsg(picker);
      }
      return;
    }

    if (payload.startsWith("mv:")) {
      const shortId = payload.slice("mv:".length).trim();
      if (!shortId) return;
      const lockKey = `mv:${owner}:${shortId}`;
      if (inflightCallbacks.has(lockKey)) return;
      inflightCallbacks.add(lockKey);
      try {
        const src = db
          .listSessionsForOwner(owner)
          .find((s) => s.key === shortId || s.key.endsWith(":" + shortId));
        if (!src) {
          await sendText(owner, threadId, "⚠️ исходный диалог не найден");
          return;
        }
        const isAdmin = adminService.isAdmin(owner);
        const allowVm = Boolean(adminService?.getRights?.(owner)?.exec);
        const transferred = await transferDialog({
          sourceKey: src.key,
          nodes,
          owner,
          body: { nodeId: "auto", engine: "auto" },
          db,
          legacyReader,
          chatOrchestrator,
          projectsStore,
          adminService,
          userLimits,
          agyEngine,
          codexEngine,
          claudeEngine,
          telegramBridge,
          eventBus,
          routing,
          nodeLimitHistory,
          resolveRequestedWorkspace: async (ws) => filterAllowedWorkspace(ws, { isAdmin, allowVm }),
        });

        const noticeLine = `переезд: ${transferred.fromNodeId} · ${transferred.fromEngine} → ${transferred.toNodeId} · ${transferred.toEngine} · можно продолжать писать сюда`;
        if (msg?.message_id) {
          await tgPost("editMessageText", {
            chat_id: String(owner),
            message_id: msg.message_id,
            text: noticeLine,
            reply_markup: { inline_keyboard: [] },
          }).catch(() => {});
        } else {
          await sendText(owner, threadId, noticeLine);
        }
      } catch (err) {
        await sendText(owner, threadId, `⚠️ ${err?.message || "не удалось перенести диалог"}`);
      } finally {
        inflightCallbacks.delete(lockKey);
      }
      return;
    }

    if (payload.startsWith("acc:")) {
      const parts = payload.split(":");
      const decision = parts[1];
      const reqId = parts[2];
      if ((decision === "approve" || decision === "deny") && reqId) {
        const key = `acc:${reqId}`;
        if (inflightCallbacks.has(key)) return;
        inflightCallbacks.add(key);
        try {
          await handleAccessCallback(owner, decision, reqId, msg);
        } finally {
          inflightCallbacks.delete(key);
        }
      }
      return;
    }

    const key = `inst:${owner}:${msg.message_id}:${payload}`;
    if (inflightCallbacks.has(key)) return;
    inflightCallbacks.add(key);
    try {
      await handleInstallerCallback(owner, threadId, payload, msg);
    } finally {
      inflightCallbacks.delete(key);
    }
  }

  async function handleMessage(msg) {
    if (!msg || !msg.from || msg.from.is_bot) return;
    if (!msg.chat || msg.chat.type !== "private") return;
    const tgId = String(msg.from.id || "");
    if (!isValidOwner(tgId) || tgId !== String(msg.chat.id)) return;

    // Always remember username/first_name so admin access approval works even before allowlisting
    db.upsertTgUser(tgId, {
      username: msg.from.username || "",
      firstName: msg.from.first_name || "",
    });
    const owner = ownerOfTelegramId(tgId);

    const threadId = Number.isInteger(msg.message_thread_id) && msg.message_thread_id > 0 ? msg.message_thread_id : 0;
    const messageId = Number(msg.message_id || 0);
    const rawText = String(msg.text || msg.caption || "").trim();

    if (!isOwnerAllowed(owner)) {
      const denyKey = `${owner}:${tgId}`;
      const pending = accessRequests?.findPending?.({
        scope: "app",
        telegramId: tgId,
        username: msg.from.username || "",
      });
      if (pending) {
        if (/^\/start(?:@[a-z0-9_]+)?(?:\s|$)/i.test(rawText) && tryConsumeUnauthorizedReply(denyKey)) {
          await sendText(owner, threadId, "запрос отправлен");
        }
        return;
      }
      if ((/^\/start(?:@[a-z0-9_]+)?(?:\s|$)/i.test(rawText) || rawText) && tryConsumeUnauthorizedReply(denyKey)) {
        await sendText(owner, threadId, "нет доступа", { buttons: REQUEST_ACCESS_BUTTONS });
      }
      return;
    }

    if (msg.forum_topic_created) {
      const topicId = threadId || messageId;
      if (topicId > 0 && !db.findSessionByTgThread(owner, topicId)) {
        const topic = msg.forum_topic_created;
        await createSessionForThread(owner, topicId, { title: topic.is_name_implicit ? "" : topic.name });
      }
      return;
    }

    if (msg.forum_topic_edited?.name && threadId > 0) {
      const linked = db.findSessionByTgThread(owner, threadId);
      if (linked) {
        db.patchSession(linked.key, owner, {
          title: String(msg.forum_topic_edited.name).trim().slice(0, 120),
          touchUpdatedAt: false,
        });
        eventBus.broadcast(owner, "sessions", { action: "patched", sessionKey: linked.key });
      }
      return;
    }
    if (msg.forum_topic_closed || msg.forum_topic_reopened) {
      return;
    }

    // Commands
    if (rawText.startsWith("/")) {
      if (/^\/amadeus(?:@[a-z0-9_]+)?(?:\s|$)/i.test(rawText) || /^\/start(?:@[a-z0-9_]+)?\s+installer$/i.test(rawText)) {
        await sendInstallerCard(owner, threadId);
        return;
      }
      if (/^\/start(?:@[a-z0-9_]+)?(?:\s|$)/i.test(rawText)) {
        await sendWelcome(owner, threadId);
        return;
      }
      if (/^\/(?:limits|status)(?:@[a-z0-9_]+)?(?:\s|$)/i.test(rawText)) {
        const report = await buildLimitsReport(owner);
        await sendText(owner, threadId, report);
        return;
      }
      if (/^\/new(?:@[a-z0-9_]+)?(?:\s|$)/i.test(rawText)) {
        const prev = db.findSessionByTgThread(owner, threadId);
        if (prev) {
          await chatOrchestrator.abortTurn(prev.key, owner).catch(() => {});
          db.patchSession(prev.key, owner, {
            tgThreadId: null,
            telegramMirrorEnabled: false,
            touchUpdatedAt: false,
          });
        }
        try {
          await createSessionForThread(owner, threadId);
          await sendText(owner, threadId, "новый диалог создан.");
        } catch (err) {
          console.error("[telegram-poller] /new failed:", err?.message || err);
          await sendText(owner, threadId, `⚠️ ${err?.message || "не удалось создать диалог"}`);
        }
        return;
      }
      if (/^\/stop(?:@[a-z0-9_]+)?(?:\s|$)/i.test(rawText)) {
        const linked = db.findSessionByTgThread(owner, threadId);
        if (linked) await chatOrchestrator.abortTurn(linked.key, owner).catch(() => {});
        await sendText(owner, threadId, "остановлено.");
        return;
      }
      if (/^\/compact(?:@[a-z0-9_]+)?(?:\s|$)/i.test(rawText)) {
        const linked = db.findSessionByTgThread(owner, threadId);
        if (!linked) {
          await sendText(owner, threadId, "нет активного диалога для сжатия.");
          return;
        }
        try {
          await chatOrchestrator.compactSession(linked.key, owner);
          if (!linked.tgMirrorEnabled) await sendText(owner, threadId, "сжатие запущено · результат появится в Amadeus");
        } catch (err) {
          await sendText(owner, threadId, `⚠️ ${err?.message || "не удалось сжать контекст"}`);
        }
        return;
      }
      if (/^\/settings(?:@[a-z0-9_]+)?(?:\s|$)/i.test(rawText)) {
        const view = buildSettingsPayload(await getSessionInfo(owner, threadId));
        await sendText(owner, threadId, view.text, { buttons: view.buttons });
        return;
      }
      const thinkMatch = rawText.match(/^\/think(?:@[a-z0-9_]+)?(?:\s+(\S+))?$/i);
      if (thinkMatch) {
        const arg = String(thinkMatch[1] || "").trim().toLowerCase();
        if (arg && VALID_THINKING.has(arg)) {
          let sess;
          try {
            sess = await ensureSessionForThread(owner, threadId);
          } catch (err) {
            console.error("[telegram-poller] /think ensureSession failed:", err?.message || err);
            await sendText(owner, threadId, `⚠️ ${err?.message || "не удалось создать диалог"}`);
            return;
          }
          try {
            userLimits?.assertModelAndThinking(owner, { engine: sess.engine, thinkingLevel: arg });
          } catch (err) {
            await sendText(owner, threadId, `⚠️ ${err?.message || "уровень недоступен"}`);
            return;
          }
          db.patchSession(sess.key, owner, { thinkingLevel: arg, touchUpdatedAt: false });
          eventBus.broadcast(owner, "sessions", { action: "patched", sessionKey: sess.key });
        }
        const picker = buildThinkPickerPayload(await getSessionInfo(owner, threadId));
        await sendText(owner, threadId, picker.text, { buttons: picker.buttons });
        return;
      }
      const modelMatch = rawText.match(/^\/models?(?:@[a-z0-9_]+)?(?:\s+(.+))?$/i);
      if (modelMatch) {
        const arg = String(modelMatch[1] || "").trim().toLowerCase();
        const info0 = await getSessionInfo(owner, threadId);
        if (arg && Array.isArray(info0.models)) {
          const matched = info0.models.find(
            (m) =>
              m.id.toLowerCase() === arg ||
              m.shortId.toLowerCase() === arg ||
              m.shortId.toLowerCase().includes(arg) ||
              String(m.name || "").toLowerCase().includes(arg)
          );
          if (matched) {
            let sess;
            try {
              sess = await ensureSessionForThread(owner, threadId);
            } catch (err) {
              console.error("[telegram-poller] /model ensureSession failed:", err?.message || err);
              await sendText(owner, threadId, `⚠️ ${err?.message || "не удалось создать диалог"}`);
              return;
            }
            try {
              userLimits?.assertModelAndThinking(owner, { engine: sess.engine, model: matched.id, modelMeta: matched });
            } catch (err) {
              await sendText(owner, threadId, `⚠️ ${err?.message || "модель недоступна"}`);
              return;
            }
            db.patchSession(sess.key, owner, { model: matched.id, touchUpdatedAt: false });
            eventBus.broadcast(owner, "sessions", { action: "patched", sessionKey: sess.key });
          }
        }
        const picker = buildModelPickerPayload(await getSessionInfo(owner, threadId));
        await sendText(owner, threadId, picker.text, { buttons: picker.buttons });
        return;
      }
    }

    // Deduplicate already-ingested message
    if (messageId > 0 && db.hasTgMessageId(owner, threadId, messageId)) return;

    // Collect media attachments & transcribe voice/audio
    const attachments = [];
    let voiceTranscript = "";

    if (Array.isArray(msg.photo) && msg.photo.length > 0) {
      const largest = msg.photo[msg.photo.length - 1];
      const dl = await downloadTelegramFile(owner, largest.file_id, {
        filename: `photo_${messageId || Date.now()}.jpg`,
        mime: "image/jpeg",
      });
      if (dl) attachments.push(dl);
    }
    if (msg.document?.file_id) {
      const dl = await downloadTelegramFile(owner, msg.document.file_id, {
        filename: msg.document.file_name || `doc_${messageId || Date.now()}`,
        mime: msg.document.mime_type || "",
      });
      if (dl) attachments.push(dl);
    }
    const voiceObj = msg.voice || msg.audio;
    if (voiceObj?.file_id) {
      const dl = await downloadTelegramFile(owner, voiceObj.file_id, {
        filename: voiceObj.file_name || `voice_${messageId || Date.now()}.ogg`,
        mime: voiceObj.mime_type || "audio/ogg",
      });
      if (dl) {
        const stt = await transcribeAudio(dl.absPath);
        if (stt?.ok && stt.text) {
          voiceTranscript = stt.text;
        } else if (stt?.error) {
          await sendText(owner, threadId, `⚠️ ${stt.error}`);
          if (!rawText && !attachments.length) return;
        }
      }
    }

    const combinedText = [rawText, voiceTranscript].filter(Boolean).join("\n\n").trim();
    if (!combinedText && !attachments.length) return;

    const replyBody = String(msg.reply_to_message?.text || msg.reply_to_message?.caption || "").trim();
    const effectiveText = replyBody
      ? `[В ответ на сообщение: ${replyBody.slice(0, 600)}]\n\n${combinedText}`
      : combinedText;

    const topic = msg.reply_to_message?.forum_topic_created;
    const topicTitle = topic?.is_name_implicit ? "" : topic?.name;
    let session;
    try {
      session = await ensureSessionForThread(owner, threadId, { topicTitle });
    } catch (err) {
      console.error("[telegram-poller] ensureSessionForThread failed:", err?.stack || err?.message || err);
      await sendText(owner, threadId, `⚠️ ${err?.message || "Не удалось создать диалог"}`);
      return;
    }

    try {
      chatOrchestrator.startTurn({
        sessionKey: session.key,
        owner,
        text: effectiveText,
        attachments,
        origin: { source: "telegram" },
        inboundTgMessageId: messageId,
      });
    } catch (err) {
      console.error("[telegram-poller] startTurn failed:", err?.message || err);
      const nodeInfo = nodes?.inspect ? nodes.inspect(owner, session.nodeId) : { online: true };
      const canOfferTransfer = Boolean(
        !nodeInfo ||
        !nodeInfo.online ||
        (Array.isArray(nodeInfo.engines) && !nodeInfo.engines.includes(session.engine)) ||
        /нет доступа к ноде|нода .* недоступна|движок недоступен на этой ноде/i.test(String(err?.message || ""))
      );
      const shortId = String(session.key || "").split(":").pop() || "";
      const buttons = canOfferTransfer && shortId
        ? [[{ text: "переместить в новую", callback_data: `amadeus:mv:${shortId}` }]]
        : undefined;
      await sendText(owner, threadId, `⚠️ ${err?.message || "Не удалось запустить ход"}`, { buttons });
    }
  }

  async function processUpdate(update) {
    if (!update || typeof update !== "object") return;
    const uid = Number(update.update_id || 0);
    if (uid > 0 && uid >= nextOffset) {
      nextOffset = uid + 1;
      try {
        db.setTgKv("poller_offset", String(uid));
      } catch {}
    }
    if (update.callback_query) {
      await handleCallbackQuery(update.callback_query);
    } else if (update.message) {
      await handleMessage(update.message);
    }
  }

  async function pollOnce() {
    const tok = token();
    if (!tok) {
      await new Promise((r) => setTimeout(r, retryDelayMs));
      return;
    }
    pollAbort = new AbortController();
    const timeoutSig = AbortSignal.timeout((pollTimeoutSec + 10) * 1000);
    const sig = AbortSignal.any([pollAbort.signal, timeoutSig]);
    const res = await tgPost(
      "getUpdates",
      {
        offset: nextOffset,
        timeout: pollTimeoutSec,
        allowed_updates: ["message", "callback_query"],
      },
      sig
    );
    pollAbort = null;
    if (stopped) return;
    if (!res?.ok) {
      console.error("[telegram-poller] getUpdates failed:", res?.status || "", res?.description || res?.error || "unknown");
      const waitMs = res?.status === 409 ? Math.max(retryDelayMs * 3, 5000) : retryDelayMs;
      await new Promise((r) => setTimeout(r, waitMs));
      return;
    }
    const updates = Array.isArray(res.result) ? res.result : [];
    for (const u of updates) {
      if (stopped) break;
      await processUpdate(u).catch((err) => {
        console.error("[telegram-poller] processUpdate failed:", err?.stack || err?.message || err);
      });
    }
  }

  function start() {
    if (running) return;
    running = true;
    stopped = false;
    const saved = Number(db.getTgKv("poller_offset") || 0);
    nextOffset = Number.isInteger(saved) && saved > 0 ? saved + 1 : 0;
    syncCommandsMenu().catch(() => {});
    loopPromise = (async () => {
      while (!stopped) {
        try {
          await pollOnce();
        } catch (err) {
          if (!stopped) {
            console.error("[telegram-poller] pollOnce failed:", err?.stack || err?.message || err);
            await new Promise((r) => setTimeout(r, retryDelayMs));
          }
        }
      }
      running = false;
    })();
  }

  async function stop() {
    stopped = true;
    try {
      pollAbort?.abort();
    } catch {}
    if (loopPromise) {
      await loopPromise.catch(() => {});
      loopPromise = null;
    }
    running = false;
  }

  return {
    start,
    stop,
    processUpdate,
    syncCommandsMenu,
    isRunning: () => running,
  };
}
