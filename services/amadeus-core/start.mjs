import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import { publicOrigin } from "./api/public-origin.mjs";

if (!process.env.AMADEUS_PUBLIC_URL || !process.env.AMADEUS_ADMIN_ID) throw Error("missing Core settings");
publicOrigin();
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
