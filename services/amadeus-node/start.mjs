import fs from "node:fs";
import tls from "node:tls";
import { once } from "node:events";
import { createAgyEngine } from "../amadeus-chat-api/agy-engine.mjs";
import { createCodexEngine } from "../amadeus-chat-api/codex-engine.mjs";
import { createClaudeEngine } from "../amadeus-chat-api/claude-engine.mjs";
import { credentials } from "../amadeus-chat-api/node-wire.mjs";
import { DEFAULT_BWRAP_BIN } from "../amadeus-chat-api/sandbox.mjs";
import { serveNode } from "./worker.mjs";

const config = JSON.parse(fs.readFileSync(process.argv[2], "utf8"));
if (process.env.AMADEUS_SANDBOX === "0" || process.env.AMADEUS_SANDBOX_EXEMPT_OWNERS ||
    !fs.existsSync(DEFAULT_BWRAP_BIN) || !config.userBase?.startsWith("/") || !config.engines.length) {
  throw new Error("Node requires bwrap, absolute userBase and at least one engine");
}
if (config.trustedNative && (config.id !== "nd1" || config.shared !== true)) {
  throw new Error("trustedNative requires id=nd1 and shared=true");
}
const titles = new Map();
const engines = {};
for (const name of config.engines) {
  const create = name === "agy" ? createAgyEngine : name === "codex" ? createCodexEngine : name === "claude" ? createClaudeEngine : null;
  if (!create) throw new Error("invalid engine");
  engines[name] = create({ userBase: config.userBase, onSessionTitle(owner, thread, title) {
    titles.get(JSON.stringify([name, String(owner), thread]))?.(title);
  } });
  if (!engines[name].isAvailable()) throw new Error("missing CLI: " + name);
}

const socket = tls.connect({ ...credentials(config), host: config.host, port: config.port ?? 24786,
  servername: config.servername || config.host });
let stopping = false;
async function stop(code) {
  if (stopping) return;
  stopping = true;
  socket.destroy();
  setTimeout(() => process.exit(code), 5000).unref();
  await Promise.allSettled(Object.values(engines).map(engine => engine.shutdownAll()));
  process.exit(code);
}
process.once("SIGTERM", () => stop(0));
process.once("SIGINT", () => stop(0));
await once(socket, "secureConnect");
await serveNode(socket, { ...config, engines, titles, closed: () => stop(1) });
console.log("connected", config.id);
