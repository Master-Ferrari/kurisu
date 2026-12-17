import fs from "node:fs";

const [, , id, flag, ...extra] = process.argv;
if (!/^nd[1-9]\d{0,5}$/.test(id) || id === "nd1" || extra.length || ![undefined, "--force", "--status"].includes(flag)) {
  console.error("usage: node node-update.mjs nd2 [--status | --force]");
  process.exit(2);
}
const host = process.env.AMADEUS_CHAT_HOST || "127.0.0.1";
const port = process.env.AMADEUS_CHAT_PORT || 24785;
const base = process.env.AMADEUS_CHAT_URL || "http://" + host + ":" + port;
const path = process.env.AMADEUS_CHAT_KEY_PATH || "/home/nv1c56f5f39540/.config/amadeus-chat-api.key";
const res = await fetch(base.replace(/\/+$/, "") + "/internal/node-update", {
  method: "POST", redirect: "error", signal: AbortSignal.timeout(10000),
  headers: { "content-type": "application/json", "x-amadeus-internal-key": fs.readFileSync(path, "utf8").trim() },
  body: JSON.stringify({ id, action: flag?.slice(2) || "safe" }),
});
console.log(await res.text());
if (!res.ok) process.exitCode = 1;
