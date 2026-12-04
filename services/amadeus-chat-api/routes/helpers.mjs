import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fsp from "node:fs/promises";

export { DESKTOP_LATEST_VERSION } from "../public/modules/desktop-release.js";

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

export async function telegramSend(botToken, payload, fetchImpl = globalThis.fetch) {
  return telegramCall(botToken, "sendMessage", payload, fetchImpl);
}

export async function telegramSendFile(botToken, { chatId, threadId, replyToMessageId, entry }, fetchImpl = globalThis.fetch) {
  if (!botToken || !entry?.realPath) return null;
  try {
    const buf = await fsp.readFile(entry.realPath);
    const isPhoto = entry.kind === "image" && buf.length <= 9 * 1024 * 1024;
    const method = isPhoto ? "sendPhoto" : "sendDocument";
    const field = isPhoto ? "photo" : "document";
    const form = new FormData();
    form.set("chat_id", String(chatId));
    if (threadId) form.set("message_thread_id", String(threadId));
    if (replyToMessageId) form.set("reply_parameters", JSON.stringify({ message_id: replyToMessageId }));
    form.set(field, new Blob([buf], { type: entry.mime || "application/octet-stream" }), entry.name || "file");
    const res = await fetchImpl(`https://api.telegram.org/bot${botToken}/${method}`, {
      method: "POST",
      body: form,
      redirect: "error",
      signal: AbortSignal.timeout(30000),
    });
    const data = await res.json().catch(() => ({}));
    return res.ok && data.ok ? data.result : null;
  } catch {
    return null;
  }
}

export function pilotCall(payload, timeoutMs = 8000) {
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
