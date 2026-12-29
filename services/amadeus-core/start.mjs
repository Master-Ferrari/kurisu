import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import {
  isLanEnabled,
  isLanNodesEnabled,
  isValidDomain,
  normalizeLanAddress,
  publicOrigin,
} from "./api/public-origin.mjs";

if (process.env.AMADEUS_ADMIN_ID === undefined && !process.env.AMADEUS_PUBLIC_URL && !process.env.AMADEUS_LISTEN_PORT) {
  throw Error("missing Core settings");
}
if (process.env.AMADEUS_PUBLIC_URL) {
  publicOrigin(process.env);
}
const DATA_DIR = "/data";
const BUNDLED_ROOT = "/srv";
const STATE_FILE = process.env.AMADEUS_CORE_RELEASE_STATE || path.join(DATA_DIR, "core-release.json");
const RELEASES_DIR = process.env.AMADEUS_CORE_RELEASES_DIR || path.join(DATA_DIR, "core-releases");
const SETTINGS_FILE = process.env.AMADEUS_CORE_SETTINGS_PATH || path.join(DATA_DIR, "core-settings.json");
const TOKEN_FILE = process.env.AMADEUS_TELEGRAM_TOKEN_PATH || path.join(DATA_DIR, "telegram.token");
const LOG_FILE = process.env.AMADEUS_CORE_LOG_PATH || path.join(DATA_DIR, "core.log");
const CADDY_CONFIG_PATH =
  process.env.AMADEUS_CADDY_CONFIG_PATH !== undefined
    ? String(process.env.AMADEUS_CADDY_CONFIG_PATH).trim()
    : "/caddy-cfg/Caddyfile";

function secret(file) {
  if (!fs.existsSync(file)) fs.writeFileSync(file, randomBytes(32).toString("hex"), { mode: 0o600, flag: "wx" });
  return fs.readFileSync(file, "utf8").trim();
}
secret(path.join(DATA_DIR, "chat_api_key"));
process.env.KURISU_CONTROL_KEY = secret(path.join(DATA_DIR, "control_key"));
const proxyToken = secret(path.join(DATA_DIR, "proxy_token"));
process.env.AMADEUS_PROXY_TOKEN = proxyToken;
const rawAdminId = String(process.env.AMADEUS_ADMIN_ID || "").trim();
process.env.KURISU_TELEGRAM_USERS = /^[1-9]\d{0,18}$/.test(rawAdminId) ? rawAdminId : "";
process.env.AMADEUS_CORE_RELEASE_STATE = STATE_FILE;
process.env.AMADEUS_CORE_RELEASES_DIR = RELEASES_DIR;
process.env.AMADEUS_CORE_SETTINGS_PATH = SETTINGS_FILE;
process.env.AMADEUS_TELEGRAM_TOKEN_PATH = TOKEN_FILE;
process.env.AMADEUS_CORE_LOG_PATH = LOG_FILE;
process.env.AMADEUS_CADDY_CONFIG_PATH = CADDY_CONFIG_PATH;

function parseDomainList(raw) {
  const items = Array.isArray(raw) ? raw : String(raw || "").split(",");
  const out = [];
  const seen = new Set();
  for (const item of items) {
    const d = String(item || "").trim().toLowerCase();
    if (!d || !isValidDomain(d) || seen.has(d)) continue;
    seen.add(d);
    out.push(d);
  }
  return out;
}

function safeListenPort(raw) {
  const s = String(raw || "").trim();
  if (/^[1-9]\d{0,4}$/.test(s) && Number(s) <= 65535) return s;
  return "24881";
}

function safeNormalizeLan(raw) {
  const s = String(raw || "").trim();
  if (!s) return "";
  try {
    return normalizeLanAddress(s);
  } catch {
    return "";
  }
}

const basePublicUrl = String(process.env.AMADEUS_PUBLIC_URL || "").trim();
const baseDomainsEnv = parseDomainList(process.env.AMADEUS_DOMAINS || "");
const baseExtraOriginsEnv = String(process.env.AMADEUS_EXTRA_ORIGINS || "").trim();
const baseLanEnabledEnv = process.env.AMADEUS_LAN_ENABLED;
const baseLanOriginEnv = safeNormalizeLan(process.env.AMADEUS_LAN_ORIGIN || "");
const baseLanNodesEnv = process.env.AMADEUS_LAN_NODES;
const baseListenPort = safeListenPort(process.env.AMADEUS_LISTEN_PORT);
const basePoll = process.env.AMADEUS_TG_POLLER || "0";
const baseBotToken = process.env.AMADEUS_TELEGRAM_BOT_TOKEN || "";

function computeBaseConfig() {
  const domains = [...baseDomainsEnv];
  const seen = new Set(domains);
  const addDomain = (d) => {
    const norm = String(d || "").trim().toLowerCase();
    if (norm && isValidDomain(norm) && !seen.has(norm)) {
      seen.add(norm);
      domains.push(norm);
    }
  };

  let lanAddress = baseLanOriginEnv;
  let customHttpsPublicUrl = "";

  if (basePublicUrl) {
    try {
      const u = new URL(basePublicUrl);
      if (u.protocol === "https:") {
        if (!u.port && isValidDomain(u.hostname)) {
          if (domains.length === 0) addDomain(u.hostname);
        } else {
          customHttpsPublicUrl = u.origin;
        }
      } else if (u.protocol === "http:" && !lanAddress) {
        lanAddress = safeNormalizeLan(basePublicUrl);
      }
    } catch {}
  }

  if (baseDomainsEnv.length === 0 && baseExtraOriginsEnv) {
    for (const part of baseExtraOriginsEnv.split(",")) {
      const item = part.trim();
      if (!item) continue;
      try {
        const u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(item) ? item : `https://${item}`);
        if (u.protocol === "https:" && !u.port && isValidDomain(u.hostname)) {
          addDomain(u.hostname);
        } else if (u.protocol === "http:" && !lanAddress) {
          lanAddress = safeNormalizeLan(u.origin);
        }
      } catch {}
    }
  }

  const baseEnvView = {
    AMADEUS_CORE_ONLY: process.env.AMADEUS_CORE_ONLY,
    AMADEUS_LAN_ENABLED: baseLanEnabledEnv,
    AMADEUS_LAN_NODES: baseLanNodesEnv,
  };
  return {
    domains,
    lanEnabled: isLanEnabled(baseEnvView),
    lanAddress,
    lanNodes: isLanNodesEnabled(baseEnvView),
    customHttpsPublicUrl,
  };
}

function loadRuntimeEnv() {
  const base = computeBaseConfig();
  let domains = [...base.domains];
  let lanEnabled = base.lanEnabled;
  let lanAddress = base.lanAddress;
  let lanNodes = base.lanNodes;
  let poll = basePoll === "1";
  let hasSavedDomains = false;

  if (fs.existsSync(SETTINGS_FILE)) {
    try {
      const saved = JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")) || {};
      if (Array.isArray(saved.domains)) {
        domains = parseDomainList(saved.domains);
        hasSavedDomains = true;
      } else if (typeof saved.domain === "string") {
        const d = saved.domain.trim().toLowerCase();
        if (d && isValidDomain(d)) {
          domains = [d];
          hasSavedDomains = true;
        }
      }
      if (typeof saved.lanEnabled === "boolean") {
        lanEnabled = saved.lanEnabled;
      }
      if (typeof saved.lanAddress === "string") {
        const trimmed = saved.lanAddress.trim();
        if (!trimmed) {
          lanAddress = "";
        } else {
          const norm = safeNormalizeLan(trimmed);
          if (norm) lanAddress = norm;
        }
      }
      if (typeof saved.lanNodes === "boolean") {
        lanNodes = saved.lanNodes;
      }
      if (typeof saved.poll === "boolean") {
        poll = saved.poll;
      }
    } catch {}
  }

  const hasHttpsOrigin = domains.length > 0 || (!hasSavedDomains && Boolean(base.customHttpsPublicUrl));
  if (!hasHttpsOrigin) {
    lanEnabled = true;
  }
  if (!lanEnabled) {
    lanNodes = false;
  }

  const fallbackLocalOrigin = `http://127.0.0.1:${baseListenPort}`;
  const env = {
    ...process.env,
    AMADEUS_PROXY_TOKEN: proxyToken,
    AMADEUS_LISTEN_PORT: baseListenPort,
    AMADEUS_LAN_ENABLED: lanEnabled ? "1" : "0",
    AMADEUS_LAN_ORIGIN: lanAddress,
    AMADEUS_LAN_NODES: lanNodes ? "1" : "0",
    AMADEUS_TG_POLLER: poll ? "1" : "0",
  };

  if (domains.length > 0) {
    env.AMADEUS_PUBLIC_URL = `https://${domains[0]}`;
    env.AMADEUS_DOMAINS = domains.join(",");
    const extra = domains.slice(1).map((d) => `https://${d}`);
    if (lanEnabled && lanAddress) extra.push(lanAddress);
    env.AMADEUS_EXTRA_ORIGINS = extra.join(",");
  } else if (!hasSavedDomains && base.customHttpsPublicUrl) {
    env.AMADEUS_PUBLIC_URL = base.customHttpsPublicUrl;
    env.AMADEUS_DOMAINS = "";
    env.AMADEUS_EXTRA_ORIGINS = lanEnabled && lanAddress ? lanAddress : "";
  } else {
    env.AMADEUS_PUBLIC_URL = lanAddress || fallbackLocalOrigin;
    env.AMADEUS_DOMAINS = "";
    env.AMADEUS_EXTRA_ORIGINS = "";
  }

  if (fs.existsSync(TOKEN_FILE)) {
    try {
      const tok = fs.readFileSync(TOKEN_FILE, "utf8").trim();
      if (tok) env.AMADEUS_TELEGRAM_BOT_TOKEN = tok;
    } catch {}
  } else if (baseBotToken) {
    env.AMADEUS_TELEGRAM_BOT_TOKEN = baseBotToken;
  }

  publicOrigin(env);
  return { env, domains };
}

function activeOrigin(env) {
  try {
    return publicOrigin(env);
  } catch {
    return `http://127.0.0.1:${env?.AMADEUS_LISTEN_PORT || baseListenPort}`;
  }
}

function safeUpstream(raw) {
  const s = String(raw || "").trim();
  const m = /^([a-zA-Z0-9._-]+):([1-9][0-9]{0,4})$/.exec(s);
  if (!m) return "amadeus-core:24781";
  const port = Number(m[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return "amadeus-core:24781";
  return `${m[1]}:${port}`;
}

function syncCaddyfile(env, domains) {
  if (!CADDY_CONFIG_PATH) return;
  const dir = path.dirname(CADDY_CONFIG_PATH);
  try {
    fs.accessSync(dir, fs.constants.W_OK);
  } catch {
    return;
  }
  const safeDomains = parseDomainList(domains);
  const upstream = safeUpstream(env.AMADEUS_CORE_UPSTREAM);
  const globalBlock = ["{", "    admin off", "}"];
  const content =
    safeDomains.length > 0
      ? [
          ...globalBlock,
          "",
          `${safeDomains.join(", ")} {`,
          `    reverse_proxy ${upstream} {`,
          "        flush_interval -1",
          `        header_up X-Amadeus-Proxy-Token ${proxyToken}`,
          "    }",
          "}",
          "",
        ].join("\n")
      : [...globalBlock, ""].join("\n");
  try {
    if (fs.existsSync(CADDY_CONFIG_PATH)) {
      const current = fs.readFileSync(CADDY_CONFIG_PATH, "utf8");
      if (current === content) return;
    }
    const tmp = `${CADDY_CONFIG_PATH}.tmp.${process.pid}`;
    fs.writeFileSync(tmp, content, { mode: 0o600 });
    fs.renameSync(tmp, CADDY_CONFIG_PATH);
  } catch (err) {
    const msg = `core caddyfile sync failed: ${err?.message || "write error"}\n`;
    process.stderr.write(msg);
    appendLog(Buffer.from(msg));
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
    const { env, domains } = loadRuntimeEnv();
    syncCaddyfile(env, domains);
    const origin = activeOrigin(env);
    const state = readState();
    lastRestartHandledAt = Math.max(lastRestartHandledAt, state.restartRequestedAt || 0);

    if (state.good > 0 && bundledVersion > 0 && state.good <= bundledVersion) {
      state.good = 0;
      writeState(state);
      pruneReleases([state.next, state.previous]);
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
