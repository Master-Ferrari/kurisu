import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { publicOrigin } from "./api/public-origin.mjs";

if (!process.env.AMADEUS_PUBLIC_URL || !process.env.AMADEUS_ADMIN_ID) throw Error("missing Core settings");
publicOrigin();
const DATA_DIR = "/data";
const BUNDLED_ROOT = "/srv";
const STATE_FILE = process.env.AMADEUS_CORE_RELEASE_STATE || path.join(DATA_DIR, "core-release.json");
const RELEASES_DIR = process.env.AMADEUS_CORE_RELEASES_DIR || path.join(DATA_DIR, "core-releases");
const SETTINGS_FILE = process.env.AMADEUS_CORE_SETTINGS_PATH || path.join(DATA_DIR, "core-settings.json");
const TOKEN_FILE = process.env.AMADEUS_TELEGRAM_TOKEN_PATH || path.join(DATA_DIR, "telegram.token");
const LOG_FILE = process.env.AMADEUS_CORE_LOG_PATH || path.join(DATA_DIR, "core.log");
const DOMAIN_RE = /^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+([a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;

function secret(file) {
  if (!fs.existsSync(file)) fs.writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
  return fs.readFileSync(file, "utf8").trim();
}
secret(path.join(DATA_DIR, "chat_api_key"));
process.env.KURISU_CONTROL_KEY = secret(path.join(DATA_DIR, "control_key"));
process.env.KURISU_TELEGRAM_USERS = process.env.AMADEUS_ADMIN_ID;
process.env.AMADEUS_CORE_RELEASE_STATE = STATE_FILE;
process.env.AMADEUS_CORE_RELEASES_DIR = RELEASES_DIR;
process.env.AMADEUS_CORE_SETTINGS_PATH = SETTINGS_FILE;
process.env.AMADEUS_TELEGRAM_TOKEN_PATH = TOKEN_FILE;
process.env.AMADEUS_CORE_LOG_PATH = LOG_FILE;

const basePublicUrl = process.env.AMADEUS_PUBLIC_URL;
const basePoll = process.env.AMADEUS_TG_POLLER || "0";
const baseBotToken = process.env.AMADEUS_TELEGRAM_BOT_TOKEN || "";

function loadRuntimeEnv() {
  const env = { ...process.env, AMADEUS_PUBLIC_URL: basePublicUrl, AMADEUS_TG_POLLER: basePoll };
  if (fs.existsSync(SETTINGS_FILE)) {
    try {
      const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")) || {};
      const domain = String(saved.domain || "").trim().toLowerCase();
      if (domain && domain.length <= 253 && DOMAIN_RE.test(domain)) {
        env.AMADEUS_PUBLIC_URL = `https://${domain}`;
      }
      if (typeof saved.poll === "boolean") {
        env.AMADEUS_TG_POLLER = saved.poll ? "1" : "0";
      }
    } catch {}
  }
  if (fs.existsSync(TOKEN_FILE)) {
    try {
      const tok = fs.readFileSync(TOKEN_FILE, "utf8").trim();
      if (tok) env.AMADEUS_TELEGRAM_BOT_TOKEN = tok;
    } catch {}
  } else if (baseBotToken) {
    env.AMADEUS_TELEGRAM_BOT_TOKEN = baseBotToken;
  }
  return env;
}

function activeOrigin(env) {
  try {
    return new URL(env.AMADEUS_PUBLIC_URL).origin;
  } catch {
    return publicOrigin();
  }
}

let logBytes = fs.existsSync(LOG_FILE) ? fs.statSync(LOG_FILE).size : 0;
function appendLog(chunk) {
  try {
    fs.appendFileSync(LOG_FILE, chunk, { mode: 0o600 });
    logBytes += chunk.length;
    if (logBytes > 262144) {
      const tail = fs.readFileSync(LOG_FILE).subarray(-131072);
      fs.writeFileSync(LOG_FILE + ".tmp", tail, { mode: 0o600 });
      fs.renameSync(LOG_FILE + ".tmp", LOG_FILE);
      logBytes = tail.length;
    }
  } catch {}
}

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
  const defaults = { good: 0, next: 0, trial: 0, previous: 0, lastError: "", lastUpdatedAt: 0, notifiedVersion: 0, restartRequestedAt: 0 };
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

async function sendAdminTelegram(env, text) {
  const token = String(env.AMADEUS_TELEGRAM_BOT_TOKEN || "").trim();
  const chatId = String(env.AMADEUS_ADMIN_ID || "").trim();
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
    const msg = `core telegram alert failed: ${data?.description || `HTTP ${res.status}`}\n`;
    process.stderr.write(msg);
    appendLog(Buffer.from(msg));
    return false;
  } catch (err) {
    const msg = `core telegram alert failed: ${err?.cause?.code || err?.name || "network error"}\n`;
    process.stderr.write(msg);
    appendLog(Buffer.from(msg));
    return false;
  }
}

async function notifyWelcomeOnce(env) {
  const marker = path.join(DATA_DIR, ".welcome_sent");
  if (fs.existsSync(marker)) return;
  const origin = activeOrigin(env);
  const ok = await sendAdminTelegram(env, [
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
let lastRestartHandledAt = readState().restartRequestedAt || 0;

async function supervise() {
  while (!stopping) {
    const env = loadRuntimeEnv();
    const origin = activeOrigin(env);
    const state = readState();
    lastRestartHandledAt = Math.max(lastRestartHandledAt, state.restartRequestedAt || 0);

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
      void sendAdminTelegram(env, [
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
      const child = spawn(process.execPath, [file], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
      child.stdout?.on("data", chunk => {
        process.stdout.write(chunk);
        appendLog(chunk);
      });
      child.stderr?.on("data", chunk => {
        process.stderr.write(chunk);
        appendLog(chunk);
      });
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
        void sendAdminTelegram(env, [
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
        await sendAdminTelegram(env, [
          `Amadeus Core update to v${activeVersion} failed — rolled back to previous version.`,
          "",
          `Admin panel: ${origin}/app/admin/`,
        ].join("\n"));
        continue;
      }
    } else if (ready) {
      void notifyWelcomeOnce(env);
    }

    const firstExit = await childExited;
    await stopChildren(children);
    if (stopping) return;

    const latest = readState();
    const shouldRecycle =
      firstExit.file === "api/server.mjs" &&
      firstExit.code === 0 &&
      (latest.next > 0 || (latest.restartRequestedAt || 0) > lastRestartHandledAt);
    if (shouldRecycle) {
      lastRestartHandledAt = Math.max(lastRestartHandledAt, latest.restartRequestedAt || 0);
      continue;
    }
    process.exit(1);
  }
}

void supervise();
