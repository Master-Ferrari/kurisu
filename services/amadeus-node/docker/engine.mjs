import fs from "node:fs";
import net from "node:net";
import { spawnSync } from "node:child_process";
import { buildSandboxSpawn, DEFAULT_BWRAP_BIN } from "../../amadeus-chat-api/sandbox.mjs";
import { setTimeout as delay } from "node:timers/promises";
import { once } from "node:events";
import { createAgyEngine } from "../../amadeus-chat-api/agy-engine.mjs";
import { createClaudeEngine } from "../../amadeus-chat-api/claude-engine.mjs";
import { createCodexEngine } from "../../amadeus-chat-api/codex-engine.mjs";
import { isValidOwner } from "../../amadeus-chat-api/user-scope.mjs";
import { serveNode } from "../worker.mjs";

export async function start(version, request) {
  // The owner keeps the original volume. Guest workspaces require a working sandbox.
  // The node key and all Core connection settings live with the link user.
  process.umask(0o077);
  if (process.getuid() === 0 || process.cwd() !== fs.realpathSync("/repo")) throw new Error("use the non-root Docker Compose engine service");
  const selected = () => ["agy", "codex", "claude"].filter(name => fs.existsSync("/home/node/.enabled-" + name));
  while (!fs.existsSync("/channel/binding.json") || !selected().length) await delay(500);
  const { id, owner } = JSON.parse(fs.readFileSync("/channel/binding.json", "utf8"));
  if (!isValidOwner(owner)) throw new Error("invalid account");
  const binding = JSON.stringify([id, owner]);
  for (const file of ["/home/node/.amadeus-binding", "/repo/.amadeus-binding", "/workspaces/.amadeus-binding"]) {
    if (!fs.existsSync(file)) fs.writeFileSync(file, binding, { flag: "wx" });
    if (fs.readFileSync(file, "utf8") !== binding) throw new Error("volume already assigned to another node or owner");
  }
  const userBase = "/workspaces";
  const ownerPath = userBase + "/" + owner;
  if (!fs.existsSync(ownerPath)) fs.symlinkSync("/repo", ownerPath);
  if (fs.realpathSync(ownerPath) !== fs.realpathSync("/repo")) throw new Error("invalid owner workspace");

  // Docker hosts vary in their support for unprivileged namespaces. Probe the
  // actual mount layout before advertising guest support, even after a reboot.
  function canShare() {
    if (process.env.AMADEUS_SANDBOX_EXEMPT_OWNERS) return false;
    const spec = buildSandboxSpawn({
      owner: ".probe", userBase, binPath: "/bin/sh",
      binArgs: ["-ec", "test -w /repo && test -L /proc/self/exe && test ! -e /repo/.amadeus-binding && test ! -e /channel && test ! -e /workspaces && test ! -e /identity && test ! -e /data"],
    });
    if (!spec.sandboxed) return false;
    const result = spawnSync(spec.command, spec.args, { timeout: 5000, encoding: "utf8" });
    if (result.status !== 0) console.warn("guest isolation probe failed:", result.error?.message || result.stderr.trim() || result.status);
    return result.status === 0;
  }
  const shared = canShare();
  if (!shared && process.env.AMADEUS_REQUIRE_GUESTS === "1") throw Error("guest isolation required");
  const sharedMarker = userBase + "/.isolated";
  if (shared) fs.writeFileSync(sharedMarker, "1");
  else if (fs.existsSync(sharedMarker)) throw new Error("restore bubblewrap isolation before starting this shared node");
  else console.warn("owner only: bubblewrap namespaces unavailable");
  const engines = {};
  const titles = new Map();
  for (const name of selected()) {
    const create = name === "agy" ? createAgyEngine : name === "codex" ? createCodexEngine : name === "claude" ? createClaudeEngine : null;

    engines[name] = create({ userBase, bwrapBin: shared ? DEFAULT_BWRAP_BIN : "", onSessionTitle(owner, thread, title) {
      titles.get(JSON.stringify([name, String(owner), thread]))?.(title);
    } });
    if (!engines[name].isAvailable()) throw new Error("reinstall " + name);
  }
  let active = 0;
  let switching = false;
  async function withActivity(run) {
    if (switching) throw Error("node updating");
    active++;
    try { return await run(); }
    finally { active--; }
  }
  async function stageBundle(target, bundle, allowForce) {
    if (allowForce) {
      try {
        return await request("stage-force " + target + " " + bundle);
      } catch {
        // Older immutable bootstrap.mjs does not know stage-force; fall back to stage.
      }
    }
    return request("stage " + target + " " + bundle);
  }
  async function update({ action, target, bundle, force, forceStage }) {
    if (action === "stage") {
      if (!Number.isSafeInteger(target) || typeof bundle !== "string" || !bundle || switching) {
        throw Error("invalid stage update");
      }
      return stageBundle(target, bundle, force === true || forceStage === true);
    }
    if (action !== "apply" || !Number.isSafeInteger(target) || switching) throw Error("invalid update");
    if (active && force !== true) return "busy";
    switching = true;
    try {
      if (typeof bundle === "string" && bundle) {
        const staged = await stageBundle(target, bundle, forceStage === true);
        if (staged !== target) throw Error("stage rejected");
      }
      await request("apply " + target);
      // Allow the reply to flush. Closing link also interrupts stuck RPCs.
      setTimeout(() => stop(0), 300);
      return "switching";
    } catch (err) {
      switching = false;
      throw err;
    }
  }
  let currentSocket = null;
  let closing = false;
  async function stop(code) {
    if (closing) return;
    closing = true;
    fs.rmSync("/tmp/registered", { force: true });
    currentSocket?.destroy();
    setTimeout(() => process.exit(code), 5000).unref();
    await Promise.allSettled(Object.values(engines).map(e => e.shutdownAll()));
    process.exit(code);
  }
  process.once("SIGTERM", () => stop(0));
  process.once("SIGINT", () => stop(0));

  let markedReady = false;
  while (!closing) {
    const socket = net.connect("/channel/node.sock");
    currentSocket = socket;
    let disconnectResolve;
    const disconnected = new Promise(resolve => { disconnectResolve = resolve; });
    let wasConnected = false;
    try {
      await once(socket, "connect");
      await serveNode(socket, {
        id, shared, withActivity, version, update, engines, titles, userBase,
        closed: () => {
          fs.rmSync("/tmp/registered", { force: true });
          disconnectResolve();
          if (!closing && !switching && wasConnected && active > 0) {
            void stop(1);
          }
        },
      }, owner);
      wasConnected = true;
      fs.writeFileSync("/tmp/registered", id);
      if (!markedReady) {
        await request("ready " + version);
        markedReady = true;
      }
      console.log("connected", id, Object.keys(engines).join(","));
      await disconnected;
    } catch {
      fs.rmSync("/tmp/registered", { force: true });
      socket.destroy();
    } finally {
      if (currentSocket === socket) currentSocket = null;
    }
    if (!closing) await delay(1200);
  }
}
