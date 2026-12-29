import { hub } from "../hub.mjs";
import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import fsp from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { DESKTOP_LATEST_VERSION as INITIAL_DESKTOP_LATEST_VERSION } from "../public/modules/desktop-release.js";

export const DESKTOP_LATEST_VERSION = INITIAL_DESKTOP_LATEST_VERSION;

const DESKTOP_RELEASE_PATH = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../public/modules/desktop-release.js"
);
let cachedDesktopRelease = { mtimeMs: -1, version: INITIAL_DESKTOP_LATEST_VERSION };

export function getDesktopLatestVersion(releasePath = DESKTOP_RELEASE_PATH) {
  if (releasePath === DESKTOP_RELEASE_PATH && hub.desktop()) return hub.desktop();
  try {
    const st = fs.statSync(releasePath);
    if (releasePath === DESKTOP_RELEASE_PATH && st.mtimeMs === cachedDesktopRelease.mtimeMs) {
      return cachedDesktopRelease.version;
    }
    const text = fs.readFileSync(releasePath, "utf8");
    const m = text.match(/DESKTOP_LATEST_VERSION\s*=\s*["']([^"']+)["']/);
    const ver = m ? m[1].trim() : INITIAL_DESKTOP_LATEST_VERSION;
    if (releasePath === DESKTOP_RELEASE_PATH) {
      cachedDesktopRelease = { mtimeMs: st.mtimeMs, version: ver };
    }
    return ver;
  } catch {
    return INITIAL_DESKTOP_LATEST_VERSION;
  }
}

export function digest(str) {
  return crypto.createHash("sha256").update(str).digest();
}

export function escapeTgHtml(s) {
  return String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function extractEventText(message) {
  if (!message) return "";
  if (typeof message === "string") return message;
  if (typeof message.text === "string") return message.text;
  if (Array.isArray(message.content)) {
    return message.content
      .filter((b) => b && b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n")
      .trim();
  }
  return "";
}

export async function telegramCall(botToken, method, payload, fetchImpl = globalThis.fetch) {
  if (!botToken) return null;
  const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    redirect: "error",
    signal: AbortSignal.timeout(15000),
  });
  const data = await res.json().catch(() => ({}));
  return res.ok && data.ok ? data.result : null;
}

export const AMADEUS_PLATFORM_BUTTONS = [
  [
    { text: "Windows", callback_data: "amadeus:win" },
    { text: "macOS", callback_data: "amadeus:mac" },
  ],
  [
    { text: "Android", callback_data: "amadeus:android" },
    { text: "iOS", callback_data: "amadeus:ios" },
  ],
];

export function sendAccessApproval(token, owner, scope, fetchImpl) {
  const admin = scope === "admin";
  return telegramSend(token, {
    chat_id: owner,
    text: admin
      ? "права администратора Kurisu одобрены. запроси код на экране входа."
      : "доступ к Amadeus одобрен. выбери платформу для установки или запроси код в приложении, если оно уже установлено.",
    ...(!admin ? { reply_markup: { inline_keyboard: AMADEUS_PLATFORM_BUTTONS } } : {}),
  }, fetchImpl);
}

export async function notifyAdminsAccessRequest({
  botToken,
  adminService,
  accessRequests,
  accReq,
  getTelegramId = (id) => (String(id || "").length <= 13 ? String(id) : ""),
  fetchImpl = globalThis.fetch,
}) {
  if (!botToken || !accReq || !adminService) return [];
  const admins = adminService.getAdminOwners();
  const scopeLabel = accReq.scope === "admin" ? "Kurisu Admin (права администратора)" : "Amadeus";
  const text =
    `🔔 <b>Запрос доступа в ${escapeTgHtml(scopeLabel)}</b>\n` +
    `Пользователь: <code>${escapeTgHtml(accReq.display)}</code>`;
  const replyMarkup = {
    inline_keyboard: [
      [
        { text: "✅ Одобрить", callback_data: `amadeus:acc:approve:${accReq.id}` },
        { text: "❌ Отклонить", callback_data: `amadeus:acc:deny:${accReq.id}` },
      ],
    ],
  };
  const sentMsgs = [];
  for (const adminId of admins) {
    const chatId = getTelegramId(adminId);
    if (!chatId) continue;
    const sent = await telegramSend(
      botToken,
      { chat_id: chatId, text, parse_mode: "HTML", reply_markup: replyMarkup },
      fetchImpl
    ).catch(() => null);
    if (sent?.message_id) {
      sentMsgs.push({ chatId: String(chatId), messageId: sent.message_id });
    }
  }
  if (sentMsgs.length && accessRequests) {
    const prev = Array.isArray(accReq.adminMessages) ? accReq.adminMessages : [];
    accessRequests.setAdminMessages(accReq.id, [...prev, ...sentMsgs]);
  }
  return sentMsgs;
}

export async function updateAccessRequestAdminMessages({
  botToken,
  accReq,
  status,
  actorLabel,
  targetId = "",
  fetchImpl = globalThis.fetch,
}) {
  if (!botToken || !Array.isArray(accReq?.adminMessages) || !accReq.adminMessages.length) return;
  const scopeLabel = accReq.scope === "admin" ? "Kurisu Admin" : "Amadeus";
  let finalText = "";
  if (status === "denied") {
    finalText =
      `❌ <b>Запрос доступа в ${escapeTgHtml(scopeLabel)} отклонён</b>\n` +
      `Пользователь: <code>${escapeTgHtml(accReq.display)}</code>\n` +
      `Решение: ${escapeTgHtml(actorLabel)}`;
  } else {
    const resolvedId = targetId || accReq.telegramId || "";
    const finalDisplay =
      accReq.username && resolvedId
        ? `${accReq.username} (ID: ${resolvedId})`
        : resolvedId
          ? `ID: ${resolvedId}`
          : accReq.display;
    finalText =
      `✅ <b>Доступ в ${escapeTgHtml(scopeLabel)} одобрен</b>\n` +
      `Пользователь: <code>${escapeTgHtml(finalDisplay)}</code>\n` +
      `Одобрил: ${escapeTgHtml(actorLabel)}`;
  }
  for (const m of accReq.adminMessages) {
    await telegramCall(
      botToken,
      "editMessageText",
      {
        chat_id: m.chatId,
        message_id: m.messageId,
        text: finalText,
        parse_mode: "HTML",
        reply_markup: { inline_keyboard: [] },
      },
      fetchImpl
    ).catch(() => {});
  }
}

export async function resolveAccessRequest({
  reqId,
  decision,
  actorOwner,
  adminService,
  accessRequests,
  authAccounts = null,
  inviteOrigin = "",
  issueInvite = false,
  botToken,
  botUsername = "",
  fetchImpl = globalThis.fetch,
  resolveOwnerUsername = null,
  lookupUsernameOwner = null,
}) {
  if (!adminService.isAdmin(actorOwner)) {
    return { ok: false, status: 403, error: "Требуются права администратора" };
  }
  if (decision !== "approve" && decision !== "deny") {
    return { ok: false, status: 400, error: "Invalid decision" };
  }
  const accReq = accessRequests?.get?.(reqId);
  if (!accReq) {
    return { ok: false, status: 404, error: "Запрос не найден или устарел" };
  }
  if (accReq.status !== "pending") {
    return { ok: true, alreadyResolved: true, status: accReq.status };
  }
  const actorLabel = resolveOwnerUsername ? await resolveOwnerUsername(actorOwner) : String(actorOwner);

  if (decision === "deny") {
    accessRequests.markResolved(accReq.id, { status: "denied", resolvedBy: actorOwner });
    await updateAccessRequestAdminMessages({
      botToken,
      accReq,
      status: "denied",
      actorLabel,
      fetchImpl,
    });
    return { ok: true, status: "denied" };
  }

  let targetId = accReq.telegramId;
  if (!targetId && accReq.username) {
    targetId = lookupUsernameOwner?.(accReq.username) || "";
  }
  if ((!targetId || issueInvite || !botToken) && authAccounts) {
    const issued = authAccounts.issueInvite({
      actorOwner,
      preset: {
        admin: accReq.scope === "admin",
        note: accReq.username || accReq.rawTarget || "",
      },
    });
    accessRequests.markResolved(accReq.id, { status: "approved", resolvedBy: actorOwner });
    await updateAccessRequestAdminMessages({
      botToken,
      accReq,
      status: "approved",
      actorLabel,
      fetchImpl,
    });
    const base = String(inviteOrigin || "").replace(/\/+$/, "");
    const invitation = base ? `${base}/app/#${issued.token}` : issued.token;
    return {
      ok: true,
      status: "approved",
      viaInvite: true,
      inviteId: issued.inviteId,
      token: issued.token,
      expiresAt: issued.expiresAt,
      invitation,
    };
  }
  if (!targetId) {
    const cleanBot = String(botUsername || "").trim().replace(/^@+/, "");
    const botLabel = cleanBot ? `@${cleanBot}` : "боту Core";
    return {
      ok: false,
      status: 409,
      needsStart: true,
      error: `ID для ${accReq.username || accReq.rawTarget} пока не найден — пользователь ещё не писал /start ${botLabel}. Выдай ему ссылку-приглашение или дождись /start.`,
    };
  }

  await adminService.addOrUpdateUser(actorOwner, {
    id: targetId,
    username: accReq.username || "",
    allowed: true,
    ...(accReq.scope === "admin" ? { admin: true } : {}),
  });
  authAccounts?.syncLegacyTelegramUsers?.({
    allowList: adminService.getAllowList(),
    getSavedUsername: adminService.getSavedUsername,
  });
  accessRequests.markResolved(accReq.id, { status: "approved", resolvedBy: actorOwner, telegramId: targetId });
  await updateAccessRequestAdminMessages({
    botToken,
    accReq,
    status: "approved",
    actorLabel,
    targetId,
    fetchImpl,
  });
  if (botToken) {
    await sendAccessApproval(botToken, targetId, accReq.scope, fetchImpl).catch(() => {});
  }
  return { ok: true, status: "approved", owner: targetId };
}

export async function telegramSend(botToken, payload, fetchImpl = globalThis.fetch) {
  return telegramCall(botToken, "sendMessage", payload, fetchImpl);
}

export async function telegramSendFile(botToken, { chatId, threadId, replyToMessageId, entry }, fetchImpl = globalThis.fetch) {
  if (!botToken || !entry?.realPath) return null;
  try {
    const buf = await fsp.readFile(entry.realPath);
    if (!buf.length || buf.length > 49 * 1024 * 1024) return null;
    const name = entry.name || "file";
    const lowerName = name.toLowerCase();
    const lowerMime = String(entry.mime || "").toLowerCase();
    const isGif = lowerName.endsWith(".gif") || lowerMime === "image/gif";
    const isVideo =
      entry.kind === "video" ||
      /\.(?:mp4|mov|webm|mkv)$/i.test(lowerName) ||
      lowerMime.startsWith("video/");
    const isPhoto = !isGif && entry.kind === "image" && buf.length <= 9 * 1024 * 1024;

    const sendWith = async (method, field, extraFields = {}) => {
      const form = new FormData();
      form.set("chat_id", String(chatId));
      if (threadId) form.set("message_thread_id", String(threadId));
      if (replyToMessageId) form.set("reply_parameters", JSON.stringify({ message_id: replyToMessageId }));
      for (const [k, v] of Object.entries(extraFields)) form.set(k, String(v));
      form.set(field, new Blob([buf], { type: entry.mime || "application/octet-stream" }), name);
      const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/${method}`, {
        method: "POST",
        body: form,
        redirect: "error",
        signal: AbortSignal.timeout(60000),
      });
      const data = await res.json().catch(() => ({}));
      return res.ok && data.ok ? data.result : null;
    };

    if (isGif) {
      const anim = await sendWith("sendAnimation", "animation");
      if (anim) return anim;
      return await sendWith("sendDocument", "document");
    }
    if (isVideo) {
      const vid = await sendWith("sendVideo", "video", { supports_streaming: "true" });
      if (vid) return vid;
      return await sendWith("sendDocument", "document");
    }
    if (isPhoto) {
      const pic = await sendWith("sendPhoto", "photo");
      if (pic) return pic;
      return await sendWith("sendDocument", "document");
    }
    return await sendWith("sendDocument", "document");
  } catch {
    return null;
  }
}

async function relayControl({ action, user, topic, id }, timeoutMs) {
  if (!["devices", "pending", "invite", "bindings", "sent", "approve", "deny", "unpair"].includes(action))
    throw new Error("invalid control action");
  const route = action === "devices" ? action : "enroll/" + action;
  const signal = AbortSignal.timeout(timeoutMs);
  const until = Date.now() + 20000;
  for (;;) {
    const response = await fetch("http://127.0.0.1:24782/" + route, {
      method: "POST", redirect: "error", signal,
      headers: { authorization: "Bearer " + process.env.KURISU_CONTROL_KEY, "content-type": "application/json" },
      body: JSON.stringify({ user, topic, id }),
    });
    if (!response.ok) return { error: ({400:"invalid",404:"unavailable",429:"busy"})[response.status] || "relay" };
    const result = await response.json();
    if (action !== "pending" || result.requests?.length || Date.now() >= until) return result;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
}

export function pilotCall(payload, timeoutMs = 8000) {
  if (process.env.AMADEUS_CORE_ONLY === "1") return relayControl(payload, timeoutMs);
  return new Promise((resolve, reject) => {
    const child = spawn("sudo", ["-n", "/opt/kurisu-connect/pilot-files"], {
      timeout: timeoutMs,
      stdio: ["pipe", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (c) => (stdout += c));
    child.stderr.setEncoding("utf8").on("data", (c) => (stderr += c));
    child.once("error", reject);
    child.stdin.on("error", () => {});
    child.once("close", (code) => {
      if (code !== 0) return reject(new Error(stderr.trim() || `pilot-files exit ${code}`));
      try {
        resolve(JSON.parse(stdout));
      } catch (e) {
        reject(e);
      }
    });
    child.stdin.end(JSON.stringify(payload));
  });
}

export async function readRawBody(req, maxBytes = 10 * 1024 * 1024) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw Object.assign(new Error("Payload too large"), { status: 413 });
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

export async function readJsonBody(req, maxBytes = 256 * 1024) {
  const ct = String(req?.headers?.["content-type"] || "").trim().toLowerCase();
  const isProxied = req?.headers?.["x-amadeus-proxied"] === "1";
  if (
    isProxied &&
    (ct.startsWith("application/x-www-form-urlencoded") || ct.startsWith("multipart/form-data"))
  ) {
    throw Object.assign(new Error("Expected application/json"), { status: 415 });
  }
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > maxBytes) throw Object.assign(new Error("Payload too large"), { status: 413 });
    chunks.push(chunk);
  }
  if (!chunks.length) return {};
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw Object.assign(new Error("Invalid JSON"), { status: 400 });
  }
}

export function sendJson(res, status, data) {
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Cache-Control": "no-store",
  });
  res.end(JSON.stringify(data));
}
