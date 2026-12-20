import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { publicOrigin } from "./api/public-origin.mjs";

if (!process.env.AMADEUS_PUBLIC_URL || !process.env.AMADEUS_ADMIN_ID) throw Error("missing Core settings");
const origin = publicOrigin();
const DATA_DIR = "/data";
const BUNDLED_ROOT = "/srv";
const STATE_FILE = process.env.AMADEUS_CORE_RELEASE_STATE || path.join(DATA_DIR, "core-release.json");
const RELEASES_DIR = process.env.AMADEUS_CORE_RELEASES_DIR || path.join(DATA_DIR, "core-releases");

function secret(file) {
  if (!fs.existsSync(file)) fs.writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
  return fs.readFileSync(file, "utf8").trim();
}
const botPath = path.join(DATA_DIR, "telegram.token");
if (!process.env.AMADEUS_TELEGRAM_BOT_TOKEN && fs.existsSync(botPath)) {
  process.env.AMADEUS_TELEGRAM_BOT_TOKEN = fs.readFileSync(botPath, "utf8").trim();
}
secret(path.join(DATA_DIR, "chat_api_key"));
process.env.KURISU_CONTROL_KEY = secret(path.join(DATA_DIR, "control_key"));
process.env.KURISU_TELEGRAM_USERS = process.env.AMADEUS_ADMIN_ID;
process.env.AMADEUS_CORE_RELEASE_STATE = STATE_FILE;
process.env.AMADEUS_CORE_RELEASES_DIR = RELEASES_DIR;

function readBundledVersion() {
  try {
    const src = fs.readFileSync(path.join(BUNDLED_ROOT, "api/core-version.mjs"), "utf8");
    const m = /CORE_VERSION = (\d+)/.exec(src);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

function readState() {
  const defaults = { good: 0, next: 0, trial: 0, previous: 0, lastError: "", lastUpdatedAt: 0, notifiedVersion: 0 };
  if (!fs.existsSync(STATE_FILE)) return defaults;
  try {
    return { ...defaults, ...JSON.parse(fs.readFileSync(STATE_FILE, "utf8")) };
  } catch {
    return defaults;
  }
}

function writeState(next) {
  fs.writeFileSync(STATE_FILE + ".tmp", JSON.stringify(next), { mode: 0o600 });
  fs.renameSync(STATE_FILE + ".tmp", STATE_FILE);
}

function releaseRoot(version) {
  if (!version || version < 1) return BUNDLED_ROOT;
  const dir = path.join(RELEASES_DIR, "v" + version);
  if (fs.existsSync(path.join(dir, "api/server.mjs")) && fs.existsSync(path.join(dir, "relay/relay.mjs"))) {
    return dir;
  }
  return BUNDLED_ROOT;
}

function pruneReleases(keepVersions) {
  if (!fs.existsSync(RELEASES_DIR)) return;
  const keep = new Set(keepVersions.filter(v => v > 0).map(v => "v" + v));
  for (const name of fs.readdirSync(RELEASES_DIR)) {
    if (/^v\d+$/.test(name) && !keep.has(name)) {
      fs.rmSync(path.join(RELEASES_DIR, name), { recursive: true, force: true });
    }
  }
}

async function sendAdminTelegram(text) {
  const token = String(process.env.AMADEUS_TELEGRAM_BOT_TOKEN || "").trim();
  const chatId = String(process.env.AMADEUS_ADMIN_ID || "").trim();
  if (!token || !chatId) return false;
  try {
    const res = await fetch(`https://api.telegram.org/bot${token}/sendMessage`, {
      method: "POST",
      redirect: "error",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        chat_id: chatId,
        text,
        disable_web_page_preview: true,
      }),
      signal: AbortSignal.timeout(10000),
    });
    const data = await res.json().catch(() => null);
    if (res.ok && data?.ok) return true;
    console.error(`core telegram alert failed: ${data?.description || `HTTP ${res.status}`}`);
    return false;
  } catch (err) {
    console.error(`core telegram alert failed: ${err?.cause?.code || err?.name || "network error"}`);
    return false;
  }
}

async function notifyWelcomeOnce() {
  const marker = path.join(DATA_DIR, ".welcome_sent");
  if (fs.existsSync(marker)) return;
  const ok = await sendAdminTelegram([
    "Amadeus Core is installed and running.",
    "",
    "Next step — set up a Node:",
    "https://github.com/Master-Ferrari/kurisu/blob/main/services/amadeus-node/docker/README.md",
    "",
    `Admin panel: ${origin}/app/admin/`,
  ].join("\n"));
  if (ok) fs.writeFileSync(marker, `${new Date().toISOString()}\n`, { mode: 0o600 });
}

let stopping = false;
let currentChildren = [];

async function stopChildren(children) {
  if (!children.length) return;
  const exits = children.map(child =>
    child.exitCode !== null || child.signalCode !== null
      ? Promise.resolve()
      : new Promise(resolve => child.once("exit", resolve))
  );
  for (const child of children) {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
  }
  const killTimer = setTimeout(() => {
    for (const child of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }
  }, 6000);
  killTimer.unref();
  await Promise.all(exits);
  clearTimeout(killTimer);
}

process.on("SIGTERM", () => {
  if (stopping) return;
  stopping = true;
  void stopChildren(currentChildren).finally(() => process.exit(0));
});
process.on("SIGINT", () => {
  if (stopping) return;
  stopping = true;
  void stopChildren(currentChildren).finally(() => process.exit(0));
});

async function waitReady(isAborted) {
  for (let i = 0; i < 30 && !stopping && !isAborted(); i++) {
    try {
      const res = await fetch("http://127.0.0.1:24781/app/", { signal: AbortSignal.timeout(2000) });
      if (res.ok) return true;
    } catch {}
    await new Promise(r => setTimeout(r, 1000).unref());
  }
  return false;
}

const bundledVersion = readBundledVersion();

async function supervise() {
  while (!stopping) {
    const state = readState();
    if (state.good > 0 && bundledVersion > 0 && state.good <= bundledVersion) {
      state.good = 0;
      writeState(state);
    }
    if (state.trial > 0) {
      const failed = state.trial;
      state.trial = 0;
      state.next = 0;
      state.lastError = `v${failed} failed health check, rolled back`;
      writeState(state);
      void sendAdminTelegram([
        `Amadeus Core update to v${failed} failed — rolled back to previous version.`,
        "",
        `Admin panel: ${origin}/app/admin/`,
      ].join("\n"));
    }

    let activeVersion = state.good;
    let isTrial = false;
    if (state.next > 0) {
      const targetRoot = releaseRoot(state.next);
      if (targetRoot !== BUNDLED_ROOT) {
        state.previous = state.good;
        state.trial = state.next;
        activeVersion = state.next;
        state.next = 0;
        state.lastError = "";
        writeState(state);
        isTrial = true;
      } else {
        state.next = 0;
        state.lastError = "staged release files missing";
        writeState(state);
      }
    }

    const root = releaseRoot(activeVersion);
    let exitedEarly = false;
    let resolveChildExit;
    const childExited = new Promise(resolve => { resolveChildExit = resolve; });

    const children = ["api/server.mjs", "relay/relay.mjs"].map(file => {
      const child = spawn(process.execPath, [file], { cwd: root, stdio: "inherit" });
      child.once("exit", (code, signal) => {
        exitedEarly = true;
        resolveChildExit({ file, code, signal });
      });
      return child;
    });
    currentChildren = children;

    const ready = await waitReady(() => exitedEarly);
    if (stopping) {
      await stopChildren(children);
      return;
    }

    if (isTrial) {
      if (ready && !exitedEarly) {
        const latest = readState();
        latest.good = activeVersion;
        latest.trial = 0;
        latest.lastError = "";
        latest.lastUpdatedAt = Date.now();
        writeState(latest);
        pruneReleases([latest.good, latest.previous]);
        void sendAdminTelegram([
          `Amadeus Core update completed: now running v${activeVersion}.`,
          "",
          `Admin panel: ${origin}/app/admin/`,
        ].join("\n"));
      } else {
        await stopChildren(children);
        const latest = readState();
        latest.trial = 0;
        latest.lastError = `v${activeVersion} failed to start, rolled back`;
        writeState(latest);
        await sendAdminTelegram([
          `Amadeus Core update to v${activeVersion} failed — rolled back to previous version.`,
          "",
          `Admin panel: ${origin}/app/admin/`,
        ].join("\n"));
        continue;
      }
    } else if (ready) {
      void notifyWelcomeOnce();
    }

    const firstExit = await childExited;
    await stopChildren(children);
    if (stopping) return;

    const latest = readState();
    if (latest.next > 0 && firstExit.file === "api/server.mjs" && firstExit.code === 0) {
      continue;
    }
    process.exit(1);
  }
}

void supervise();
