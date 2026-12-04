import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const endpoint = "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-tts:generateContent";
const error = (status, message) => Object.assign(new Error(message), { status });

let lastQuotaNotice = null;

export function getTtsQuotaNotice() {
  return lastQuotaNotice;
}

async function recordQuotaNotice(response) {
  const observedAt = Date.now();
  const body = await response.json().catch(() => null);
  if (lastQuotaNotice?.observedAt > observedAt) return;
  const limits = [];
  let retryAt = 0;
  const header = response.headers.get("retry-after");
  if (header) {
    retryAt = /^\d+$/.test(header) ? observedAt + Number(header) * 1000 : Date.parse(header);
  }
  const details = body?.error?.details;
  for (const detail of Array.isArray(details) ? details : []) {
    if (detail?.["@type"] === "type.googleapis.com/google.rpc.RetryInfo") {
      const delay = /^(\d+(?:\.\d+)?)s$/.exec(detail.retryDelay);
      if (delay) retryAt = Math.max(retryAt || 0, observedAt + Math.ceil(Number(delay[1]) * 1000));
    }
    if (detail?.["@type"] !== "type.googleapis.com/google.rpc.QuotaFailure") continue;
    for (const v of Array.isArray(detail.violations) ? detail.violations : []) {
      const id = String(v?.quotaId || "");
      const period = /perminute/i.test(id) ? "мин" : /perday/i.test(id) ? "сутки" : "";
      const metric = id + " " + (v?.quotaMetric || "");
      const unit = /token/i.test(metric) ? "токены" : /request/i.test(metric) ? "запросы" : "";
      if (!unit || !period) continue;
      const amount = /^\d{1,15}$/.test(v.quotaValue) ? Number(v.quotaValue) : null;
      limits.push({ unit, period, amount });
    }
  }
  lastQuotaNotice = { observedAt, limits, retryAt: Number.isFinite(retryAt) ? retryAt : 0 };
}

function pcmToWav(pcm, rate) {
  const header = Buffer.alloc(44);
  header.write("RIFF"); header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVEfmt ", 8); header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20); header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24); header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32); header.writeUInt16LE(16, 34);
  header.write("data", 36); header.writeUInt32LE(pcm.length, 40);
  return Buffer.concat([header, pcm]);
}

export async function synthesizeSpeech(text, signal) {
  if (typeof text !== "string" || !text.trim() || text.length > 1800) {
    throw error(400, "недопустимая длина фрагмента");
  }
  const key = process.env.AMADEUS_GOOGLE_TTS_KEY ||
    await readFile(path.join(os.homedir(), ".config", "amadeus-google-tts.key"), "utf8").catch(() => "");
  if (!key.trim()) throw error(503, "ключ озвучки не настроен");
  const response = await fetch(endpoint, {
    method: "POST", signal: AbortSignal.any([signal, AbortSignal.timeout(85000)]),
    headers: { "Content-Type": "application/json", "x-goog-api-key": key.trim() },
    body: JSON.stringify({
      contents: [{ parts: [{ text }] }],
      generationConfig: { responseModalities: ["AUDIO"], speechConfig: {
        voiceConfig: { prebuiltVoiceConfig: { voiceName: "Nika" } },
      } },
    }),
  });
  if (response.status === 429) {
    await recordQuotaNotice(response);
    throw error(429, "исчерпан лимит озвучки google, попробуй позже");
  }
  if (!response.ok) throw error(502, "сервис озвучки google недоступен");
  const data = await response.json();
  const clip = data.candidates?.[0]?.content?.parts?.find(p => p.inlineData?.data)?.inlineData;
  if (clip) {
    const bytes = Buffer.from(clip.data, "base64");
    if (bytes.length > 44 && bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WAVE") return bytes;
    if (/^audio\/(L16|pcm)\b/i.test(clip.mimeType) && bytes.length && bytes.length % 2 === 0) {
      const rate = Number(/rate=(\d+)/i.exec(clip.mimeType)?.[1] || 24000);
      if (rate >= 8000 && rate <= 96000) return pcmToWav(bytes, rate);
    }
  }
  throw error(502, "google не вернул аудио");
}
