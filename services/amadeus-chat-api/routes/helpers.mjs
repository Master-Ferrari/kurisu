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
