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

export function buildThinkPickerPayload(info) {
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
          callback_data: `amadeus:think:${lv}`,
        };
      })
    );
  }
  const engineLine = isAgy ? "движок: AGY\n" : "";
  return {
    text: `${engineLine}уровень размышлений: ${cur}\nвыбери уровень:`,
    buttons: rows,
  };
}

export function buildModelPickerPayload(info) {
  const isAgy = info?.engine === "agy";
  const models = Array.isArray(info?.models) ? info.models : [];
  const cur = String(info?.model || info?.defaultModel || preferredModelId(info?.engine, models));
  const btns = [];
  for (const m of models.slice(0, 20)) {
    const isActive = m.id === cur || m.shortId === cur;
    const label = isAgy
      ? String(m.name || m.shortId || m.id).replace(/^AGY\s*·\s*/i, "").trim()
      : m.shortId || m.name || m.id;
    const cbVal = Buffer.byteLength(`amadeus:model:${m.id}`, "utf8") <= 64 ? m.id : m.shortId;
    if (Buffer.byteLength(`amadeus:model:${cbVal}`, "utf8") > 64) continue;
    btns.push({
      text: isActive ? `● ${label}` : label,
      callback_data: `amadeus:model:${cbVal}`,
    });
  }
  const rows = [];
  for (let i = 0; i < btns.length; i += 2) {
    rows.push(btns.slice(i, i + 2));
  }
  const curObj = models.find((m) => m.id === cur || m.shortId === cur);
  const curLabel =
    isAgy && curObj?.name
      ? String(curObj.name).replace(/^AGY\s*·\s*/i, "").trim()
      : cur.includes("/")
        ? cur.split("/").pop()
        : cur;
  const engineLine = isAgy ? "движок: AGY\n" : "";
  return {
    text: rows.length
      ? `${engineLine}текущая модель: ${curLabel}\nвыбери модель:`
      : `${engineLine}текущая модель: ${curLabel}\nсписок моделей недоступен.`,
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
  projectsStore,
  loginCodes,
  accessRequests,
  eventBus,
  pilot,
  userBase,
  distRoot = "/opt/kurisu-connect/dist",
  getBotToken,
  resolveOwnerUsername,
  fetchImpl = globalThis.fetch,
  transcribeAudio = defaultTranscribeAudio,
  pollTimeoutSec = 25,
  retryDelayMs = 2000,
}) {
  let running = false;
  let stopped = false;
  let loopPromise = null;
  let pollAbort = null;
  let nextOffset = 0;
  const inflightCallbacks = new Set();

  function token() {
    return typeof getBotToken === "function" ? String(getBotToken() || "").trim() : String(getBotToken || "").trim();
  }

  function isOwnerAllowed(owner) {
    const allow = adminService.getAllowList();
    return Array.isArray(allow) && allow.includes(String(owner));
  }

  async function tgPost(method, payload, signal = undefined) {
    const tok = token();
    if (!tok) return null;
    try {
      const res = await fetchImpl(`https://api.telegram.org/bot${tok}/${method}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(payload),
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
      chat_id: String(owner),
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

  async function sendWelcome(owner, threadId) {
    const welcome = await sendText(owner, threadId,
      'можно общаться здесь или в Amadeus. выбери платформу для установки.\n<a href="https://t.me/KurisuMakise17Bot?start=installer">открыть выбор платформы ещё раз</a>',
      { parseMode: "HTML", buttons: AMADEUS_PLATFORM_BUTTONS });
    const messageId = welcome?.result?.message_id;
    const pinKey = `installer_link_pin:${owner}`;
    if (threadId || !messageId || db.getTgKv(pinKey)) return;
    const pinned = await tgPost("pinChatMessage", { chat_id: owner, message_id: messageId, disable_notification: true });
    if (pinned?.ok) db.setTgKv(pinKey, String(messageId));
  }

  async function sendDocumentBytes(owner, threadId, file, { caption, parseMode, buttons, replyToMessageId } = {}) {
    const tok = token();
    if (!tok) throw new Error("Bot token missing");
    const form = new FormData();
    form.set("chat_id", String(owner));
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
      { command: "limits", description: "лимиты и квоты" },
      { command: "think", description: "уровень размышлений" },
      { command: "model", description: "выбрать модель" },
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

  async function createSessionForThread(owner, threadId, { title = "" } = {}) {
    const isAdmin = adminService.isAdmin(owner);
    const allowVm = Boolean(adminService?.getRights?.(owner)?.exec);
    const defs = projectsStore.getUngroupedDefaults(owner) || {};
    const nodeInfo = pickNodeForOwner(owner, defs.nodeId);
    const nodeId = nodeInfo?.id || "nd1";
    const codexAllowed = nodeInfo ? nodeInfo.engines.includes("codex") : (adminService.hasCodexAccess ? adminService.hasCodexAccess(owner) : true);
    const agyAllowed = nodeInfo ? nodeInfo.engines.includes("agy") : adminService.hasAgyAccess(owner);
    const claudeAllowed = nodeInfo ? nodeInfo.engines.includes("claude") : Boolean(adminService.hasClaudeAccess?.(owner));
    if (!codexAllowed && !agyAllowed && !claudeAllowed) {
      throw Object.assign(new Error("нет доступа ни к одному движку"), { status: 403 });
    }
    const pref = String(defs.engine || "").toLowerCase();
    const allowedOrder = [
      ...(codexAllowed ? ["codex"] : []),
      ...(agyAllowed ? ["agy"] : []),
      ...(claudeAllowed ? ["claude"] : []),
    ];
    const engine = allowedOrder.includes(pref) ? pref : allowedOrder[0];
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
    const linked = db.findSessionByTgThread(owner, threadId);
    if (linked) {
      const rawModels = await listModelsForOwner(owner, linked.engine, linked.nodeId);
      const models = userLimits ? userLimits.filterModels(owner, linked.engine, rawModels) : rawModels;
      const defaultModel = preferredModelId(linked.engine, models);
      const current = linked.model || defaultModel;
      const matched = models.find((m) => m.id === current || m.shortId === current);
      const rawThinkOpts = matched?.thinkingOptions || ["low", "medium", "high", "xhigh"];
      const thinkingOptions = userLimits
        ? userLimits.filterThinkingOptions(owner, linked.engine, rawThinkOpts)
        : rawThinkOpts;
      return {
        engine: linked.engine === "agy" ? "agy" : linked.engine === "claude" ? "claude" : "codex",
        sessionKey: linked.key,
        model: linked.model,
        defaultModel,
        thinkingLevel: linked.thinkingLevel,
        thinkingOptions,
        models,
      };
    }
    const defs = projectsStore.getUngroupedDefaults(owner) || {};
    const nodeInfo = pickNodeForOwner(owner, defs.nodeId);
    const nodeId = nodeInfo?.id || "nd1";
    const codexAllowed = nodeInfo ? nodeInfo.engines.includes("codex") : (adminService.hasCodexAccess ? adminService.hasCodexAccess(owner) : true);
    const agyAllowed = nodeInfo ? nodeInfo.engines.includes("agy") : adminService.hasAgyAccess(owner);
    const claudeAllowed = nodeInfo ? nodeInfo.engines.includes("claude") : Boolean(adminService.hasClaudeAccess?.(owner));
    const allowedOrder = [
      ...(codexAllowed ? ["codex"] : []),
      ...(agyAllowed ? ["agy"] : []),
      ...(claudeAllowed ? ["claude"] : []),
    ];
    const pref = String(defs.engine || "").toLowerCase();
    const engine = allowedOrder.includes(pref) ? pref : (allowedOrder[0] || "codex");
    const rawModels = allowedOrder.includes(engine)
      ? await listModelsForOwner(owner, engine, nodeId)
      : [];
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
      engine,
      sessionKey: "",
      model: defModel,
      defaultModel: defModel,
      thinkingLevel: "medium",
      thinkingOptions,
      models,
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

  async function handleUserAccessRequestCallback(owner, from, cbMsg) {
    const threadId = Number.isInteger(cbMsg?.message_thread_id) && cbMsg.message_thread_id > 0 ? cbMsg.message_thread_id : 0;
    if (isOwnerAllowed(owner)) {
      if (cbMsg?.message_id) {
        await tgPost("editMessageText", {
          chat_id: String(owner),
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
      ? `${username} (ID: ${owner})`
      : fullName
        ? `${fullName} (ID: ${owner})`
        : `ID: ${owner}`;

    const { request: accReq, reused } = accessRequests.createOrReuse({
      scope: "app",
      rawTarget: username || owner,
      username,
      telegramId: owner,
      display: displayFull,
    });

    if (!reused) {
      await notifyAdminsAccessRequest({
        botToken: token(),
        adminService,
        accessRequests,
        accReq,
        fetchImpl,
      });
    }

    const edited = cbMsg?.message_id
      ? await tgPost("editMessageText", {
          chat_id: String(owner),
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
      accessRequests,
      botToken: token(),
      fetchImpl,
      resolveOwnerUsername,
      lookupUsernameOwner: (handle) => db.findOwnerByTgUsername(handle) || "",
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
    const owner = String(from.id || "");
    if (!isValidOwner(owner) || owner !== String(chat.id)) return;
    db.upsertTgUser(owner, { username: from.username || "", firstName: from.first_name || "" });
    if (data === "amadeus:acc:request") {
      const key = `acc-req:${owner}`;
      if (inflightCallbacks.has(key)) return;
      inflightCallbacks.add(key);
      try {
        await handleUserAccessRequestCallback(owner, from, msg);
      } finally {
        inflightCallbacks.delete(key);
      }
      return;
    }
    if (!isOwnerAllowed(owner)) return;
    if (!data.startsWith("amadeus:")) return;

    const payload = data.slice("amadeus:".length);
    const threadId = Number.isInteger(msg?.message_thread_id) && msg.message_thread_id > 0 ? msg.message_thread_id : 0;

    if (payload.startsWith("think:")) {
      const lv = payload.slice("think:".length).trim().toLowerCase();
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
        const picker = buildThinkPickerPayload(await getSessionInfo(owner, threadId));
        await tgPost("editMessageText", {
          chat_id: String(owner),
          message_id: msg.message_id,
          text: picker.text,
          reply_markup: { inline_keyboard: picker.buttons },
        });
      }
      return;
    }

    if (payload.startsWith("model:")) {
      const chosen = payload.slice("model:".length).trim();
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
        const picker = buildModelPickerPayload(await getSessionInfo(owner, threadId));
        await tgPost("editMessageText", {
          chat_id: String(owner),
          message_id: msg.message_id,
          text: picker.text,
          reply_markup: { inline_keyboard: picker.buttons },
        });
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
          body: {
            mirrorTelegram: threadId > 0,
          },
          db,
          legacyReader,
          projectsStore,
          adminService,
          userLimits,
          agyEngine,
          codexEngine,
          claudeEngine,
          telegramBridge: telegramBridge || {
            async ensureTopicForSession(sessionKey, topicOwner) {
              const sess = db.getSession(sessionKey, topicOwner);
              if (!sess) return null;
              const topicName = String(sess.title || "Amadeus").trim().slice(0, 56) || "Amadeus";
              const createdTopic = await tgPost("createForumTopic", {
                chat_id: String(topicOwner),
                name: topicName,
              });
              const tid = Number(createdTopic?.result?.message_thread_id || 0);
              if (!createdTopic?.ok || !tid) return null;
              return db.patchSession(sessionKey, topicOwner, {
                tgThreadId: tid,
                telegramMirrorEnabled: true,
                touchUpdatedAt: false,
              });
            },
          },
          eventBus,
          resolveRequestedWorkspace: async (ws) => filterAllowedWorkspace(ws, { isAdmin, allowVm }),
        });

        const prevDraft = db.getDraftState(owner, src.key);
        if (prevDraft.text || (Array.isArray(prevDraft.attachments) && prevDraft.attachments.length)) {
          db.setDraftState(owner, transferred.session.key, {
            text: prevDraft.text || "",
            attachments: prevDraft.attachments || [],
          });
          db.clearDraft(owner, src.key);
        }

        let targetSession = transferred.session;
        if (targetSession.tgThreadId === null || targetSession.tgThreadId === undefined) {
          targetSession =
            db.patchSession(targetSession.key, owner, {
              tgThreadId: threadId,
              telegramMirrorEnabled: true,
              touchUpdatedAt: false,
            }) || targetSession;
          eventBus.broadcast(owner, "sessions", { action: "patched", sessionKey: targetSession.key });
        }

        const targetTid = Number(targetSession.tgThreadId ?? threadId) || 0;
        const movedIntoNewTopic = targetTid > 0 && targetTid !== threadId;

        if (msg?.message_id) {
          await tgPost("editMessageText", {
            chat_id: String(owner),
            message_id: msg.message_id,
            text: movedIntoNewTopic
              ? `диалог перенесён в новую тему (${targetSession.nodeId} · ${targetSession.engine})`
              : `диалог перенесён (${targetSession.nodeId} · ${targetSession.engine})`,
            reply_markup: { inline_keyboard: [] },
          }).catch(() => {});
        }

        await sendText(
          owner,
          targetTid,
          `диалог «${transferred.sourceTitle}» перенесён (${targetSession.nodeId} · ${targetSession.engine}) · напиши первое сообщение, чтобы продолжить`
        );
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
    const owner = String(msg.from.id || "");
    if (!isValidOwner(owner) || owner !== String(msg.chat.id)) return;

    // Always remember username/first_name so admin access approval works even before allowlisting
    db.upsertTgUser(owner, {
      username: msg.from.username || "",
      firstName: msg.from.first_name || "",
    });

    const threadId = Number.isInteger(msg.message_thread_id) && msg.message_thread_id > 0 ? msg.message_thread_id : 0;
    const messageId = Number(msg.message_id || 0);
    const rawText = String(msg.text || msg.caption || "").trim();

    if (!isOwnerAllowed(owner)) {
      const pending = accessRequests?.findPending?.({
        scope: "app",
        telegramId: owner,
        username: msg.from.username || "",
      });
      if (pending) {
        if (/^\/start(?:@[a-z0-9_]+)?(?:\s|$)/i.test(rawText)) {
          await sendText(owner, threadId, "запрос отправлен");
        }
        return;
      }
      if (/^\/start(?:@[a-z0-9_]+)?(?:\s|$)/i.test(rawText) || rawText) {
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
