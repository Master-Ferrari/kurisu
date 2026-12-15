import fs from "node:fs";
import net from "node:net";
import { once } from "node:events";
import { createAgyEngine } from "../../amadeus-chat-api/agy-engine.mjs";
import { createCodexEngine } from "../../amadeus-chat-api/codex-engine.mjs";
import { isValidOwner } from "../../amadeus-chat-api/user-scope.mjs";
import { serveNode } from "../worker.mjs";

// Docker only. One user, one profile and one local project volume.
// The mTLS key and all Core connection settings live in the link container.
process.umask(0o077);
const { NODE_ID: id, OWNER_ID: owner, ENGINES: enabled } = process.env;
if (!isValidOwner(owner)) throw new Error("set OWNER_ID to the numeric Amadeus account id");
if (process.getuid() === 0 || process.cwd() !== "/repo" || !fs.statSync("/channel/node.sock").isSocket()) {
  throw new Error("use the non-root Docker Compose engine service");
}
const binding = JSON.stringify([id, owner]);
for (const file of ["/home/node/.amadeus-binding", "/repo/.amadeus-binding"]) {
  if (!fs.existsSync(file)) fs.writeFileSync(file, binding, { flag: "wx" });
  if (fs.readFileSync(file, "utf8") !== binding) throw new Error("volume already assigned to another node or owner");
}
const userBase = fs.mkdtempSync("/tmp/owners-");
fs.symlinkSync("/repo", userBase + "/" + owner);
const engines = {};
const titles = new Map();
for (const name of enabled.split(",")) {
  const create = name === "agy" ? createAgyEngine : name === "codex" ? createCodexEngine : null;
  if (!create || engines[name]) throw new Error("invalid ENGINES");
  engines[name] = create({ userBase, bwrapBin: "", onSessionTitle(owner, thread, title) {
    titles.get(JSON.stringify([name, String(owner), thread]))?.(title);
  } });
  if (!engines[name].isAvailable()) throw new Error("rebuild image for " + name);
}
const socket = net.connect("/channel/node.sock");
let closing = false;
async function stop(code) {
  if (closing) return;
  closing = true;
  fs.rmSync("/tmp/registered", { force: true });
  socket.destroy();
  setTimeout(() => process.exit(code), 5000).unref();
  await Promise.allSettled(Object.values(engines).map(e => e.shutdownAll()));
  process.exit(code);
}
process.once("SIGTERM", () => stop(0));
process.once("SIGINT", () => stop(0));
await once(socket, "connect");
await serveNode(socket, { id, engines, titles, userBase, closed: () => stop(1) }, owner);
fs.writeFileSync("/tmp/registered", id);
console.log("connected", id, Object.keys(engines).join(","));
