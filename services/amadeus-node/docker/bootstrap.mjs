// Immutable entrypoint. Only link can write the shared volume. Each role
// verifies the bundle independently and extracts it into its own tmpfs.
import fs from "node:fs";
import net from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { decode, download, install } from "./release.mjs";

process.umask(0o077);
const socket = "/channel/update.sock";
const stateFile = "/channel/release-state.json";
const file = version => "/channel/release-" + version;
function save(name, data) {
  fs.writeFileSync(name + ".tmp", data);
  if (name !== stateFile) fs.chmodSync(name + ".tmp", 0o640);
  fs.renameSync(name + ".tmp", name);
}

async function serve() {
  const state = fs.existsSync(stateFile) ? JSON.parse(fs.readFileSync(stateFile)) : { good: 0, high: 0 };
  const persist = () => save(stateFile, JSON.stringify(state));
  // A container restart also covers a crash of just one role.
  // Restart before registration means a failed trial. Don't loop on it.
  if (state.trial) {
    console.warn("rolling back node release", state.trial);
    state.trial = 0;
    persist();
  }
  let staged = 0;
  let checking;
  async function check() {
    if (checking) return checking;
    checking = (async () => {
      const bytes = await download();
      const { version } = decode(bytes);
      if (version > state.high && version > staged) {
        save(file(version), bytes);
        staged = version;
      }
      return staged;
    })().finally(() => { checking = null; });
    return checking;
  }

  const next = state.next;
  if (!next) await check().catch(err => console.warn("startup check", err.message));
  const version = next || staged || state.good;
  staged = 0;
  if (version !== state.good) {
    state.next = 0;
    state.trial = state.high = version;
    persist();
  }
  for (const name of fs.readdirSync("/channel")) {
    if (/^release-\d+$/.test(name) && ![file(version), file(state.good)].includes("/channel/" + name)) {
      fs.rmSync("/channel/" + name);
    }
  }
  let watchdog;
  let first = true;
  let exiting = false;
  async function command(cmd) {
    if (exiting) throw Error("restarting");
    if (cmd === "ready " + version) {
      clearTimeout(watchdog);
      state.good = version;
      state.trial = 0;
      persist();
      return version;
    }
    if (cmd === "check") return check();
    if (cmd === "boot") {
      // A fresh engine after a crash requests another check before loading.
      if (!first && !state.trial) await check().catch(err => console.warn("engine check", err.message));
      first = false;
      if (state.trial && !watchdog && fs.existsSync("/channel/binding.json")) {
        watchdog = setTimeout(() => process.exit(1), 90000);
      }
      if (!staged) return version;
    } else if (!staged || cmd !== "apply " + staged) throw Error("no staged update");
    state.next = staged;
    persist();
    exiting = true;
    setTimeout(() => process.exit(0), 500);
    return -1;
  }

  await import(install(version, "link"));
  fs.rmSync(socket, { force: true });
  net.createServer(client => {
    client.on("error", () => client.destroy());
    client.setTimeout(20000, () => client.destroy());
    let line = "";
    client.on("data", chunk => {
      line += chunk;
      if (line.length > 64) return client.destroy();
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
    conn.setTimeout(20000, () => conn.destroy(Error("update timed out")));
    let data = "";
    conn.on("data", chunk => { data += chunk; });
    conn.once("error", reject);
    conn.on("end", () => /^-?\d+\n$/.test(data) ? resolve(Number(data)) : reject(Error("node update failed")));
  });
}

if (process.argv[2] === "link") await serve();
else {
  let version;
  for (let i = 0; i < 100; i++) {
    version = await request("boot").catch(() => -1);
    if (version >= 0) break;
    await delay(500);
  }
  if (version < 0) throw Error("link unavailable");
  const { start } = await import(install(version, "engine"));
  await start(version, request);
}
