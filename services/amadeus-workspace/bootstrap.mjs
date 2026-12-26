// Immutable entrypoint. Only wslink can write /channel and /identity. Each role
// verifies the Core-delivered Hub bundle independently and extracts it into its own tmpfs.
import fs from "node:fs";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { decode, install } from "./release.mjs";

process.umask(0o077);
const socket = "/channel/update.sock";
const stateFile = "/channel/release-state.json";
const file = version => "/channel/release-" + version;
const MAX_CMD_BYTES = 12 * 1024 * 1024;

function save(name, data) {
  fs.writeFileSync(name + ".tmp", data);
  if (name !== stateFile) fs.chmodSync(name + ".tmp", 0o640);
  fs.renameSync(name + ".tmp", name);
}

function readBundledVersion() {
  try {
    const src = fs.readFileSync("/opt/amadeus/amadeus-workspace/workspace-version.mjs", "utf8");
    const m = /WORKSPACE_VERSION\s*=\s*(\d+)/.exec(src);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

async function serve() {
  const bundledVersion = readBundledVersion();
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile, "utf8")) : { good: 0, high: 0 };
  const persist = () => save(stateFile, JSON.stringify(state));

  if (state.good > 0 && bundledVersion > 0 && state.good <= bundledVersion) {
    state.good = 0;
    persist();
  }
  if (state.high < bundledVersion) {
    state.high = bundledVersion;
    persist();
  }
  // Restart before registration means a failed trial. Roll back and don't loop on it.
  if (state.trial) {
    console.warn("rolling back workspace release", state.trial);
    state.trial = 0;
    persist();
  }

  let staged = 0;
  const next = state.next || 0;
  const effectiveGood = state.good > bundledVersion && fs.existsSync(file(state.good)) ? state.good : bundledVersion;
  const version = next > bundledVersion && fs.existsSync(file(next)) ? next : effectiveGood;
  if (version !== effectiveGood) {
    state.next = 0;
    state.trial = version;
    state.high = Math.max(state.high || 0, version);
    persist();
  } else if (state.next) {
    state.next = 0;
    persist();
  }

  for (const name of fs.readdirSync("/channel")) {
    if (/^release-\d+$/.test(name) && ![file(version), file(state.good)].includes("/channel/" + name)) {
      fs.rmSync("/channel/" + name, { force: true });
    }
  }

  let watchdog;
  let exiting = false;
  async function command(cmd) {
    if (exiting) throw Error("restarting");
    if (cmd === "ready " + version) {
      clearTimeout(watchdog);
      if (version > bundledVersion) state.good = version;
      state.trial = 0;
      persist();
      return version;
    }
    if (cmd === "boot") {
      if (state.trial && !watchdog && fs.existsSync("/channel/binding.json")) {
        watchdog = setTimeout(() => process.exit(1), 90000);
      }
      return version;
    }
    if (cmd.startsWith("stage ") || cmd.startsWith("stage-force ")) {
      const forceStage = cmd.startsWith("stage-force ");
      const rest = cmd.slice(forceStage ? 12 : 6);
      const sp = rest.indexOf(" ");
      if (sp < 1) throw Error("invalid stage command");
      const target = Number(rest.slice(0, sp));
      const b64 = rest.slice(sp + 1);
      if (!Number.isSafeInteger(target) || target < 1 || !b64) throw Error("invalid stage payload");
      const floor = forceStage ? version : Math.max(state.high || 0, version);
      if (target <= floor) {
        return staged === target ? target : 0;
      }
      const bytes = Buffer.from(b64, "base64");
      const pkg = decode(bytes);
      if (pkg.version !== target) throw Error("stage version mismatch");
      save(file(target), bytes);
      staged = target;
      return staged;
    }
    if (cmd.startsWith("apply ")) {
      const target = Number(cmd.slice(6));
      if (!staged || target !== staged || !fs.existsSync(file(staged))) throw Error("no staged update");
      state.next = staged;
      persist();
      exiting = true;
      setTimeout(() => process.exit(0), 500);
      return -1;
    }
    throw Error("unknown update command");
  }

  await import(install(version, "link", bundledVersion));
  fs.rmSync(socket, { force: true });
  net.createServer(client => {
    client.on("error", () => client.destroy());
    client.setTimeout(30000, () => client.destroy());
    let line = "";
    client.on("data", chunk => {
      line += chunk;
      if (line.length > MAX_CMD_BYTES) return client.destroy();
      if (!line.endsWith("\n")) return;
      client.pause();
      command(line.trim()).then(n => client.end(n + "\n"), err => {
        console.warn("update request", err.message);
        client.end("error\n");
      });
    });
  }).listen(socket, () => fs.chmodSync(socket, 0o660));
}

function request(cmd) {
  return new Promise((resolve, reject) => {
    const conn = net.connect(socket, () => conn.write(cmd + "\n"));
    conn.setTimeout(30000, () => conn.destroy(Error("update timed out")));
    let data = "";
    conn.on("data", chunk => { data += chunk; });
    conn.once("error", reject);
    conn.on("end", () => /^-?\d+\n$/.test(data) ? resolve(Number(data)) : reject(Error("workspace update failed")));
  });
}

if (process.argv[2] === "link") await serve();
else {
  const bundledVersion = readBundledVersion();
  let version = -1;
  for (let i = 0; i < 100; i++) {
    version = await request("boot").catch(() => -1);
    if (version >= 0) break;
    await delay(500);
  }
  if (version < 0) throw Error("link unavailable");
  const { start } = await import(install(version, "worker", bundledVersion));
  await start(version, request);
}
