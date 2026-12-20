import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { publicOrigin } from "./api/public-origin.mjs";

if (!process.env.AMADEUS_PUBLIC_URL || !process.env.AMADEUS_ADMIN_ID) throw Error("missing Core settings");
const origin = publicOrigin();
function secret(file) {
  if (!fs.existsSync(file)) fs.writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
  return fs.readFileSync(file, "utf8").trim();
}
const botPath = "/data/telegram.token";
if (!process.env.AMADEUS_TELEGRAM_BOT_TOKEN && fs.existsSync(botPath)) {
  process.env.AMADEUS_TELEGRAM_BOT_TOKEN = fs.readFileSync(botPath, "utf8").trim();
}
secret("/data/chat_api_key");
process.env.KURISU_CONTROL_KEY = secret("/data/control_key");
process.env.KURISU_TELEGRAM_USERS = process.env.AMADEUS_ADMIN_ID;
const children = ["api/server.mjs", "relay/relay.mjs"].map(file =>
  spawn(process.execPath, [file], { stdio: "inherit" }));
let stopping = false;
function stop(code) {
  if (stopping) return;
  stopping = true;
  process.exitCode = code;
  for (const child of children) child.kill();
  setTimeout(() => children.forEach(child => child.kill("SIGKILL")), 6000).unref();
}
for (const child of children) child.on("exit", () => stop(1));
process.on("SIGTERM", () => stop(0));
process.on("SIGINT", () => stop(0));

async function notifyAdminInstalled() {
  const marker = "/data/.welcome_sent";
  const token = String(process.env.AMADEUS_TELEGRAM_BOT_TOKEN || "").trim();
  if (!token || fs.existsSync(marker)) return;
  for (let i = 0; i < 30 && !stopping; i++) {
    try {
      const res = await fetch("http://127.0.0.1:24781/app/", { signal: AbortSignal.timeout(2000) });
      if (res.ok) break;
    } catch {}
    if (i === 29) return;
    await new Promise(r => setTimeout(r, 1000).unref());
  }
  if (stopping || fs.existsSync(marker)) return;
  const text = [
    "Amadeus Core is installed and running.",
    "",
    "Next step — set up a Node:",
    "https://github.com/Master-Ferrari/kurisu/blob/main/services/amadeus-node/docker/README.md",
    "",
    `Admin panel: ${origin}/app/admin/`,
  ].join("\n");
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: process.env.AMADEUS_ADMIN_ID,
        text,
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok) {
      fs.writeFileSync(marker, `${new Date().toISOString()}\n`, { mode: 0o600 });
    } else {
      console.error(`core welcome message failed: ${data?.description || `HTTP ${res.status}`}`);
    }
  } catch (err) {
    console.error(`core welcome message failed: ${err?.cause?.code || err?.name || "network error"}`);
  }
}

void notifyAdminInstalled();
