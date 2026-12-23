import fs from "node:fs";
import path from "node:path";
import { createHash, createPublicKey, verify } from "node:crypto";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { WEB_VERSION } from "./public/sdk/version.js";
import { DESKTOP_LATEST_VERSION } from "./public/modules/desktop-release.js";
import { CORE_VERSION } from "./core-version.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_WEB_VERSION_PATH = path.join(__dirname, "public/sdk/version.js");
const LOCAL_DESKTOP_RELEASE_PATH = path.join(__dirname, "public/modules/desktop-release.js");

const official = "https://amadeus-hub.master-ferrari.com";
const officialKey = "MCowBQYDK2VwAyEAWm8HgT+HqfSCMC9y7erIcVupYtljtppI37zRsf4ay4w=";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const validHash = hash => /^[a-f0-9]{64}$/.test(hash);
const fail = message => { throw Object.assign(Error(message), { status: 400 }); };

export function compareDesktopVersion(a, b) {
  const pa = String(a || "").trim().replace(/^v/i, "").split(".").map(n => Number.parseInt(n, 10) || 0);
  const pb = String(b || "").trim().replace(/^v/i, "").split(".").map(n => Number.parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length, 3);
  for (let i = 0; i < len; i++) {
    const da = pa[i] || 0;
    const db = pb[i] || 0;
    if (da !== db) return da - db;
  }
  return 0;
}

export function normalizeHubChannel(raw) {
  return String(raw || "").trim().toLowerCase() === "beta" ? "beta" : "stable";
}

export function checkIndex({ manifest, signature }, key, floor = 0, expectedChannel = null) {
  const pub = createPublicKey({ key: Buffer.from(key, "base64"), type: "spki", format: "der" });
  if (pub.asymmetricKeyType !== "ed25519" ||
      !verify(null, Buffer.from(JSON.stringify(manifest)), pub, Buffer.from(signature, "base64")))
    fail("invalid hub signature");
  if (manifest.schema !== 1 || !Number.isSafeInteger(manifest.sequence) || manifest.sequence < floor ||
      !Number.isSafeInteger(manifest.web.version) || manifest.web.minCoreProtocol !== 1)
    fail("unsupported or stale hub release");
  if (expectedChannel && manifest.channel !== undefined && manifest.channel !== null) {
    if (manifest.channel !== expectedChannel) fail("hub channel mismatch");
  }
  if (manifest.core !== undefined && manifest.core !== null) {
    const c = manifest.core;
    if (!Number.isSafeInteger(c.version) || c.version < 1 || c.minContainerProtocol !== 1 ||
        !validHash(c.sha256) || !Number.isSafeInteger(c.size) || c.size < 1 || c.size > 128 * 1024 ** 2)
      fail("unsupported core hub release");
  }
  return manifest;
}

// Read the image baseline even when the running code comes from /data.
export function readImage(root = "/srv") {
  let meta = {};
  try { meta = JSON.parse(fs.readFileSync(path.join(root, "image.json"), "utf8")); } catch {}
  function version(file, pattern) {
    try { return Number(pattern.exec(fs.readFileSync(path.join(root, file), "utf8"))?.[1]) || null; }
    catch { return null; }
  }
  return {
    commit: /^[a-f0-9]{40}$/.test(meta?.commit) ? meta.commit : null,
    build: /^[1-9]\d*$/.test(meta?.build) ? Number(meta.build) : null,
    core: version("api/core-version.mjs", /CORE_VERSION\s*=\s*(\d+)/),
    web: version("api/public/sdk/version.js", /WEB_VERSION\s*=\s*(\d+)/),
  };
}

export async function checkImageRelease(request = fetch) {
  try {
    const res = await request("https://raw.githubusercontent.com/Master-Ferrari/kurisu/amadeus-core-releases/image.txt",
      { signal: AbortSignal.timeout(4000), redirect: "error" });
    if (!res.ok) return null;
    const [commit, build] = (await res.text()).trim().split(/\s+/);
    if (/^[a-f0-9]{40}$/.test(commit) && /^[1-9]\d*$/.test(build)) return { commit, build: Number(build) };
  } catch {}
  return null;
}

export function createHub(dir, transport = fetch, opts = {}) {
  const currentCoreVersion = opts.currentCoreVersion ?? CORE_VERSION;
  const releaseStatePath = opts.releaseStatePath ?? process.env.AMADEUS_CORE_RELEASE_STATE ??
    (dir ? path.join(path.dirname(dir), "core-release.json") : null);
  const releasesDir = opts.releasesDir ?? process.env.AMADEUS_CORE_RELEASES_DIR ??
    (dir ? path.join(path.dirname(dir), "core-releases") : null);
  const isCoreSupported = () => Boolean(
    (opts.coreSupported ?? (process.env.AMADEUS_CORE_ONLY === "1")) && releasesDir && releaseStatePath
  );

  const image = isCoreSupported() ? readImage(opts.imageRoot) : null;
  let config = {
    url: process.env.AMADEUS_HUB_URL || official,
    channel: normalizeHubChannel(process.env.AMADEUS_HUB_CHANNEL),
    enabled: !!process.env.AMADEUS_HUB_URL, web: true, core: true, autoCore: false, native: true, catalog: true,
  };
  const key = process.env.AMADEUS_HUB_KEY || officialKey;
  let index, controller, error = "", timer, active;
  let preparingCore = false;
  let onCoreUpdateAvailable = typeof opts.onCoreUpdateAvailable === "function" ? opts.onCoreUpdateAvailable : null;
  const file = name => path.join(dir, name);
  function atomic(name, data) {
    fs.writeFileSync(file(name + ".tmp"), data, { mode: 0o600 });
    fs.renameSync(file(name + ".tmp"), file(name));
  }
  function readReleaseState() {
    if (!releaseStatePath || !fs.existsSync(releaseStatePath)) {
      return { good: 0, next: 0, trial: 0, previous: 0, lastError: "", lastUpdatedAt: 0, notifiedVersion: 0 };
    }
    try {
      return {
        good: 0, next: 0, trial: 0, previous: 0, lastError: "", lastUpdatedAt: 0, notifiedVersion: 0,
        ...JSON.parse(fs.readFileSync(releaseStatePath, "utf8")),
      };
    } catch {
      return { good: 0, next: 0, trial: 0, previous: 0, lastError: "", lastUpdatedAt: 0, notifiedVersion: 0 };
    }
  }
  function writeReleaseState(patch) {
    if (!releaseStatePath) return;
    const nextState = { ...readReleaseState(), ...patch };
    fs.mkdirSync(path.dirname(releaseStatePath), { recursive: true, mode: 0o700 });
    fs.writeFileSync(releaseStatePath + ".tmp", JSON.stringify(nextState), { mode: 0o600 });
    fs.renameSync(releaseStatePath + ".tmp", releaseStatePath);
    return nextState;
  }
  if (dir) {
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    if (fs.existsSync(file("config"))) {
      const saved = JSON.parse(fs.readFileSync(file("config")));
      config = {
        core: true,
        autoCore: false,
        ...saved,
        channel: normalizeHubChannel(saved?.channel ?? process.env.AMADEUS_HUB_CHANNEL),
      };
    }
    if (key && fs.existsSync(file("index"))) {
      try { index = checkIndex(JSON.parse(fs.readFileSync(file("index"))), key, 0, config.channel); }
      catch (e) { error = e.message; }
    }
  }
  let cachedLocalWeb = { mtimeMs: -1, version: WEB_VERSION };
  let cachedLocalDesktop = { mtimeMs: -1, version: DESKTOP_LATEST_VERSION };
  function readLocalWebVersion() {
    if (opts.localWebVersion !== undefined) return opts.localWebVersion;
    try {
      const st = fs.statSync(LOCAL_WEB_VERSION_PATH);
      if (st.mtimeMs === cachedLocalWeb.mtimeMs) return cachedLocalWeb.version;
      const text = fs.readFileSync(LOCAL_WEB_VERSION_PATH, "utf8");
      const m = /WEB_VERSION\s*=\s*(\d+)/.exec(text);
      const ver = m ? Number(m[1]) : WEB_VERSION;
      cachedLocalWeb = { mtimeMs: st.mtimeMs, version: ver };
      return ver;
    } catch {
      return WEB_VERSION;
    }
  }
  function readLocalDesktopVersion() {
    if (opts.localDesktopVersion !== undefined) return opts.localDesktopVersion;
    try {
      const st = fs.statSync(LOCAL_DESKTOP_RELEASE_PATH);
      if (st.mtimeMs === cachedLocalDesktop.mtimeMs) return cachedLocalDesktop.version;
      const text = fs.readFileSync(LOCAL_DESKTOP_RELEASE_PATH, "utf8");
      const m = /DESKTOP_LATEST_VERSION\s*=\s*["']([^"']+)["']/.exec(text);
      const ver = m ? m[1].trim() : DESKTOP_LATEST_VERSION;
      cachedLocalDesktop = { mtimeMs: st.mtimeMs, version: ver };
      return ver;
    } catch {
      return DESKTOP_LATEST_VERSION;
    }
  }
  function isHubDesktopStale() {
    return Boolean(index?.desktop && compareDesktopVersion(index.desktop, readLocalDesktopVersion()) < 0);
  }
  const enabled = () => Boolean(dir && key && config.enabled);
  async function get(name, limit, signal) {
    // Only the operator can configure an internal mirror. Signatures remain mandatory.
    const origin = config.url === official && process.env.AMADEUS_HUB_MIRROR || config.url;
    const response = await transport(origin + "/v1/" + name, {
      redirect: "error", signal: AbortSignal.any([signal, AbortSignal.timeout(90000)]),
    });
    if (!response.ok) fail("hub HTTP " + response.status);
    const chunks = [];
    let total = 0;
    for await (const chunk of response.body) {
      total += chunk.length;
      if (total > limit) fail("hub response too large");
      chunks.push(chunk);
    }
    signal.throwIfAborted();
    return Buffer.concat(chunks);
  }
  const pending = new Map();
  async function blob(spec, signal) {
    const { sha256, size } = spec;
    if (!validHash(sha256) || !Number.isSafeInteger(size) || size < 1 || size > 256 * 1024 ** 2)
      fail("invalid hub artifact");
    const dest = file(sha256);
    if (fs.existsSync(dest) && sha(fs.readFileSync(dest)) === sha256) return dest;
    if (!pending.has(dest)) pending.set(dest, get(sha256, size, signal).then(bytes => {
      signal.throwIfAborted();
      if (bytes.length !== size || sha(bytes) !== sha256) fail("invalid hub checksum");
      atomic(sha256, bytes);
      return dest;
    }).finally(() => pending.delete(dest)));
    return pending.get(dest);
  }
  function maybeNotifyCoreAvailable(nextCore) {
    if (!isCoreSupported() || !config.core || !nextCore || nextCore.version <= currentCoreVersion || !onCoreUpdateAvailable) {
      return;
    }
    const state = readReleaseState();
    const alreadyNotified = (state.notifiedVersion || 0) >= nextCore.version;
    if (alreadyNotified && !config.autoCore) return;
    Promise.resolve(onCoreUpdateAvailable({
      currentVersion: currentCoreVersion,
      availableVersion: nextCore.version,
      autoCore: Boolean(config.autoCore),
      alreadyNotified,
    })).then(sent => {
      if (sent && !alreadyNotified) writeReleaseState({ notifiedVersion: nextCore.version });
    }).catch(() => {});
  }
  async function sync(signal) {
    const channel = normalizeHubChannel(config.channel);
    const indexPath = channel === "beta" ? "beta/index.json" : "index.json";
    const raw = await get(indexPath, 1024 * 1024, signal);
    const next = checkIndex(JSON.parse(raw), key, index?.sequence, channel);
    const web = next.web;
    if (config.web && web.version > readLocalWebVersion() && web.version >= (index?.web.version || 0)) {
      const dest = file("web-" + web.sha256);
      if (!validHash(web.sha256)) fail("invalid web digest");
      if (!fs.existsSync(dest)) {
        const src = await blob(web, signal);
        const files = JSON.parse(gunzipSync(fs.readFileSync(src), { maxOutputLength: 64 * 1024 ** 2 }));
        if (!files["index.html"] || !files["app.js"] ||
            !Buffer.from(files["sdk/version.js"], "base64").toString().includes("WEB_VERSION = " + web.version + ";"))
          fail("inconsistent web release");
        const tmp = fs.mkdtempSync(file("staging-"));
        try {
          for (const [name, data] of Object.entries(files)) {
            if (!name.split("/").every(part => /^[a-zA-Z0-9_][\w.-]*$/.test(part))) fail("invalid web path");
            const out = path.join(tmp, name);
            fs.mkdirSync(path.dirname(out), { recursive: true });
            fs.writeFileSync(out, Buffer.from(data, "base64"));
          }
          fs.renameSync(tmp, dest);
        } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
      }
    }
    signal.throwIfAborted();
    if (index && next.web.version < index.web.version) fail("web rollback");
    if (index?.core && next.core && next.core.version < index.core.version) fail("core rollback");
    atomic("index", raw);
    index = next;
    error = "";
    maybeNotifyCoreAvailable(next.core);
  }
  function refresh() {
    if (!enabled() || active) return active;
    controller ??= new AbortController();
    const signal = controller.signal;
    active = sync(signal).catch(e => { if (!signal.aborted) error = e.message; })
      .finally(() => { if (!signal.aborted) active = null; });
    return active;
  }
  function stop() {
    clearInterval(timer);
    controller?.abort();
    controller = active = null;
  }
  function start() {
    if (!enabled()) return;
    refresh();
    timer = setInterval(refresh, 15 * 60_000);
    timer.unref();
  }
  function configure(input) {
    if (!dir) fail("hub storage unavailable");
    const url = URL.parse(input.url);
    if (!url || url.protocol !== "https:" || url.href !== url.origin + "/") fail("expected HTTPS origin");
    if (input.enabled && !key) fail("missing AMADEUS_HUB_KEY");
    const next = { url: url.origin };
    for (const k of ["enabled", "web", "native", "catalog"]) {
      if (typeof input[k] !== "boolean") fail("invalid hub settings");
      next[k] = input[k];
    }
    if (input.core !== undefined && typeof input.core !== "boolean") fail("invalid hub settings");
    if (input.autoCore !== undefined && typeof input.autoCore !== "boolean") fail("invalid hub settings");
    if (input.channel !== undefined && input.channel !== "stable" && input.channel !== "beta") {
      fail("invalid hub channel");
    }
    next.core = input.core === undefined ? Boolean(config.core ?? true) : input.core;
    next.autoCore = input.autoCore === undefined ? Boolean(config.autoCore ?? false) : input.autoCore;
    next.channel = input.channel === undefined ? normalizeHubChannel(config.channel) : input.channel;
    const sourceChanged = next.channel !== normalizeHubChannel(config.channel) || next.url !== config.url;
    atomic("config", JSON.stringify(next));
    stop();
    if (sourceChanged) {
      index = null;
      error = "";
      try { fs.rmSync(file("index"), { force: true }); } catch {}
    }
    config = next;
    start();
  }
  function webRoot() {
    if (!enabled() || !config.web || !index || index.web.version <= readLocalWebVersion()) return null;
    const dest = file("web-" + index.web.sha256);
    return fs.existsSync(dest) ? dest : null;
  }
  function catalog() {
    return enabled() && config.catalog ? index?.packages || [] : [];
  }
  async function artifact(name) {
    if (!enabled() || !index) return null;
    const spec = validHash(name) ? catalog().find(p => p.sha256 === name) :
      config.native && !isHubDesktopStale() && Object.hasOwn(index.native, name) && index.native[name];
    return spec ? blob(spec, controller.signal) : null;
  }
  function coreStatus() {
    const state = readReleaseState();
    const latestVersion = enabled() && index?.core ? index.core.version : null;
    const availableVersion = enabled() && config.core && latestVersion && latestVersion > currentCoreVersion
      ? latestVersion : null;
    return {
      supported: isCoreSupported(),
      channel: normalizeHubChannel(config.channel),
      image,
      commit: index?.commit || null,
      build: Number.isSafeInteger(index?.build) ? index.build : null,
      webVersion: webRoot() ? index.web.version : readLocalWebVersion(),
      currentVersion: currentCoreVersion,
      latestVersion,
      availableVersion,
      updating: Boolean(preparingCore),
      pendingNext: state.next || 0,
      lastError: state.lastError || "",
      lastUpdatedAt: state.lastUpdatedAt || 0,
    };
  }
  async function prepareCoreUpdate() {
    if (!isCoreSupported()) fail("core self-update is only available in managed Core containers");
    if (!enabled()) fail("hub is disabled");
    if (!config.core) fail("core updates are disabled in hub settings");
    if (preparingCore) fail("core update is already in progress");
    preparingCore = true;
    try {
      controller ??= new AbortController();
      const signal = controller.signal;
      if (!index?.core || index.core.version <= currentCoreVersion) {
        await refresh();
      }
      const spec = index?.core;
      if (!spec || spec.version <= currentCoreVersion) fail("core is already up to date");
      if (spec.minContainerProtocol !== 1) fail("core update requires a newer container image");
      const dest = path.join(releasesDir, "v" + spec.version);
      const currentState = readReleaseState();
      if (currentState.next === spec.version &&
          fs.existsSync(path.join(dest, "api/server.mjs")) &&
          fs.existsSync(path.join(dest, "relay/relay.mjs"))) {
        return { ok: true, currentVersion: currentCoreVersion, targetVersion: spec.version, alreadyStaged: true };
      }
      const src = await blob(spec, signal);
      const files = JSON.parse(gunzipSync(fs.readFileSync(src), { maxOutputLength: 128 * 1024 ** 2 }));
      if (!files["api/server.mjs"] || !files["relay/relay.mjs"] || !files["api/core-version.mjs"] ||
          !Buffer.from(files["api/core-version.mjs"], "base64").toString().includes("CORE_VERSION = " + spec.version + ";")) {
        fail("inconsistent core release");
      }
      fs.mkdirSync(releasesDir, { recursive: true, mode: 0o700 });
      const tmp = fs.mkdtempSync(path.join(releasesDir, "staging-"));
      try {
        for (const [name, data] of Object.entries(files)) {
          const parts = name.split("/");
          if (!["api", "relay"].includes(parts[0]) || parts.length < 2 ||
              !parts.every(part => /^[a-zA-Z0-9_][\w.-]*$/.test(part))) {
            fail("invalid core path");
          }
          const out = path.join(tmp, name);
          fs.mkdirSync(path.dirname(out), { recursive: true });
          fs.writeFileSync(out, Buffer.from(data, "base64"));
        }
        fs.rmSync(dest, { recursive: true, force: true });
        fs.renameSync(tmp, dest);
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true });
      }
      writeReleaseState({ next: spec.version, lastError: "" });
      return { ok: true, currentVersion: currentCoreVersion, targetVersion: spec.version };
    } finally {
      preparingCore = false;
    }
  }
  function cancelCoreUpdate() {
    if (!isCoreSupported()) return null;
    const state = readReleaseState();
    if (!state.next) return state;
    return writeReleaseState({ next: 0 });
  }
  function requestRestartMarker() {
    if (!isCoreSupported()) return null;
    return writeReleaseState({ restartRequestedAt: Date.now() });
  }
  function setCoreUpdateListener(fn) {
    onCoreUpdateAvailable = typeof fn === "function" ? fn : null;
    if (index?.core) maybeNotifyCoreAvailable(index.core);
  }
  return {
    start, stop, configure, webRoot, artifact, catalog, refresh,
    coreStatus, prepareCoreUpdate, cancelCoreUpdate, requestRestartMarker, setCoreUpdateListener,
    release: () => enabled() && index ? { web: config.web ? index.web.version : null,
      core: config.core && index.core ? index.core.version : null,
      desktop: config.native ? index.desktop : null, changelog: index.changelog } : null,
    status: () => ({ ...config, ready: Boolean(dir && key), error, sequence: index?.sequence, coreUpdate: coreStatus() }),
    desktop: () => enabled() && config.native && !isHubDesktopStale() && index?.desktop || null,
  };
}

export const hub = createHub(process.env.AMADEUS_HUB_DIR);
