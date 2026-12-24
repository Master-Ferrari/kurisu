import fs from "node:fs";
import path from "node:path";
import tls from "node:tls";
import { once } from "node:events";
import { fileURLToPath, pathToFileURL } from "node:url";
import { createNativeReleaseManager } from "./native-release.mjs";

process.umask(0o077);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const baseDir = path.resolve(__dirname, "../..");
const releases = createNativeReleaseManager({
  baseDir,
  releasesDir: process.env.AMADEUS_NODE_RELEASES_DIR || path.join(baseDir, "releases"),
});
const boot = releases.boot();
let trialWatchdog = boot.isTrial
  ? setTimeout(() => {
      console.error("native node trial timed out", boot.version);
      process.exit(1);
    }, 90_000)
  : null;
trialWatchdog?.unref?.();

const loadFromRelease = rel => import(pathToFileURL(path.join(boot.runtimeRoot, rel)).href);
const [{ createAgyEngine }, { createCodexEngine }, { createClaudeEngine }, { credentials }, { DEFAULT_BWRAP_BIN }, { serveNode }] = await Promise.all([
  loadFromRelease("amadeus-chat-api/agy-engine.mjs"),
  loadFromRelease("amadeus-chat-api/codex-engine.mjs"),
  loadFromRelease("amadeus-chat-api/claude-engine.mjs"),
  loadFromRelease("amadeus-chat-api/node-wire.mjs"),
  loadFromRelease("amadeus-chat-api/sandbox.mjs"),
  loadFromRelease("amadeus-node/worker.mjs"),
]);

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

let active = 0;
let switching = false;
async function withActivity(run) {
  if (switching) throw Error("node updating");
  active++;
  try { return await run(); }
  finally { active--; }
}

async function update({ action, target, bundle, force }) {
  if (action === "stage") {
    if (switching) throw Error("invalid stage update");
    return releases.stage(target, bundle);
  }
  if (action !== "apply" || !Number.isSafeInteger(target) || switching) throw Error("invalid update");
  if (active && force !== true) return "busy";
  switching = true;
  try {
    if (typeof bundle === "string" && bundle) {
      const staged = releases.stage(target, bundle);
      if (staged !== target) throw Error("stage rejected");
    }
    releases.apply(target);
    setTimeout(() => stop(0), 300);
    return "switching";
  } catch (err) {
    switching = false;
    throw err;
  }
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
await serveNode(socket, {
  ...config,
  version: boot.version || undefined,
  withActivity,
  update,
  engines,
  titles,
  closed: () => stop(1),
});
if (trialWatchdog) {
  clearTimeout(trialWatchdog);
  trialWatchdog = null;
}
releases.markReady(boot.version);
console.log("connected", config.id, boot.version ? "v" + boot.version : "");
