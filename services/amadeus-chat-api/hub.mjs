import fs from "node:fs";
import path from "node:path";
import { createHash, createPublicKey, verify } from "node:crypto";
import { fileURLToPath } from "node:url";
import { gunzipSync } from "node:zlib";
import { WEB_VERSION } from "./public/sdk/version.js";
import { CORE_VERSION } from "./core-version.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LOCAL_WEB_VERSION_PATH = path.join(__dirname, "public/sdk/version.js");

const official = "https://amadeus-hub.master-ferrari.com";
const officialKey = "MCowBQYDK2VwAyEAWm8HgT+HqfSCMC9y7erIcVupYtljtppI37zRsf4ay4w=";
const sha = bytes => createHash("sha256").update(bytes).digest("hex");
const validHash = hash => /^[a-f0-9]{64}$/.test(hash);
const fail = message => { throw Object.assign(Error(message), { status: 400 }); };

export function normalizeAutoUpdate(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "beta") return "beta";
  if (s === "stable") return "stable";
  if (s === "off" || s === "disabled" || s === "none" || s === "false") return "off";
  return null;
}

export function normalizeUpdateMode(raw) {
  const s = String(raw ?? "").trim().toLowerCase();
  if (s === "normal" || s === "fast" || s === "hard") return s;
  return null;
}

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

export function checkIndex({ manifest, signature }, key, floor = 0, expectedChannel = null) {
  const pub = createPublicKey({ key: Buffer.from(key, "base64"), type: "spki", format: "der" });
  if (pub.asymmetricKeyType !== "ed25519" ||
      !verify(null, Buffer.from(JSON.stringify(manifest)), pub, Buffer.from(signature, "base64")))
    fail("invalid hub signature");
  if (manifest.schema !== 1 || !Number.isSafeInteger(manifest.sequence) || manifest.sequence < floor ||
      !Number.isSafeInteger(manifest.web.version) || manifest.web.minCoreProtocol !== 1)
    fail("unsupported or stale hub release");
  if (expectedChannel && manifest.channel !== expectedChannel) {
    fail("hub channel mismatch");
  }
  if (manifest.installers !== undefined && manifest.installers !== null) {
    if (typeof manifest.installers !== "object" || Array.isArray(manifest.installers)) {
      fail("unsupported installer hub release");
    }
    for (const k of ["core", "node", "workspace"]) {
      const inst = manifest.installers[k];
      if (inst !== undefined && inst !== null) {
        if (!validHash(inst.sha256) || !Number.isSafeInteger(inst.size) || inst.size < 1 || inst.size > 4 * 1024 ** 2) {
          fail("unsupported installer hub release");
        }
      }
    }
  }
  if (manifest.core !== undefined && manifest.core !== null) {
    const c = manifest.core;
    if (!Number.isSafeInteger(c.version) || c.version < 1 || c.minContainerProtocol !== 1 ||
        !validHash(c.sha256) || !Number.isSafeInteger(c.size) || c.size < 1 || c.size > 128 * 1024 ** 2)
      fail("unsupported core hub release");
  }
  if (manifest.node !== undefined && manifest.node !== null) {
    const n = manifest.node;
    if (!Number.isSafeInteger(n.version) || n.version < 1 || n.format !== 1 ||
        !validHash(n.sha256) || !Number.isSafeInteger(n.size) || n.size < 1 || n.size > 16 * 1024 ** 2)
      fail("unsupported node hub release");
  }
  if (manifest.workspace !== undefined && manifest.workspace !== null) {
    const w = manifest.workspace;
    if (!Number.isSafeInteger(w.version) || w.version < 1 || w.format !== 1 ||
        !validHash(w.sha256) || !Number.isSafeInteger(w.size) || w.size < 1 || w.size > 16 * 1024 ** 2)
      fail("unsupported workspace hub release");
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

function migrateStoredConfig(saved, fallback) {
  if (!saved || typeof saved !== "object") return { ...fallback };
  let autoUpdate = normalizeAutoUpdate(saved.autoUpdate);
  if (!autoUpdate) {
    if (saved.enabled === false) autoUpdate = "off";
    else autoUpdate = saved.channel === "beta" ? "beta" : "stable";
  }
  const updateMode = normalizeUpdateMode(saved.updateMode) || fallback.updateMode;
  const url = typeof saved.url === "string" && saved.url.trim() ? saved.url.trim() : fallback.url;
  return { url, autoUpdate, updateMode };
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
  const defaultAuto = process.env.AMADEUS_HUB_URL
    ? (normalizeAutoUpdate(process.env.AMADEUS_HUB_CHANNEL) || "stable")
    : "off";
  const defaultConfig = {
    url: process.env.AMADEUS_HUB_URL || official,
    autoUpdate: defaultAuto,
    updateMode: normalizeUpdateMode(process.env.AMADEUS_UPDATE_MODE) || "normal",
  };
  let config = { ...defaultConfig };
  const key = process.env.AMADEUS_HUB_KEY || officialKey;
  let index, controller, error = "", timer, active;
  let preparingCore = false;
  let onUpdate = typeof opts.onUpdate === "function" ? opts.onUpdate : null;
  const file = name => path.join(dir, name);
  function atomic(name, data) {
    fs.writeFileSync(file(name + ".tmp"), data, { mode: 0o600 });
    fs.renameSync(file(name + ".tmp"), file(name));
  }
  function readReleaseState() {
    const defaults = { good: 0, next: 0, trial: 0, previous: 0, lastError: "", lastUpdatedAt: 0, notifiedVersion: 0 };
    if (!releaseStatePath || !fs.existsSync(releaseStatePath)) return defaults;
    try {
      return { ...defaults, ...JSON.parse(fs.readFileSync(releaseStatePath, "utf8")) };
    } catch {
      return defaults;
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
      try {
        config = migrateStoredConfig(JSON.parse(fs.readFileSync(file("config"), "utf8")), defaultConfig);
      } catch {}
    }
    if (key && config.autoUpdate !== "off" && fs.existsSync(file("index"))) {
      try { index = checkIndex(JSON.parse(fs.readFileSync(file("index"))), key, 0, config.autoUpdate); }
      catch (e) { error = e.message; }
    }
  }

  let cachedLocalWeb = { mtimeMs: -1, version: WEB_VERSION };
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
  const enabled = () => Boolean(dir && key && config.autoUpdate !== "off");
  const coreNeedsUpdate = (manifest = index) => Boolean(
    enabled() && isCoreSupported() && manifest?.core && manifest.core.version > currentCoreVersion
  );

  async function get(name, limit, signal) {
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

  function notifyListeners() {
    if (!enabled() || !index || !onUpdate) return;
    const needsCore = coreNeedsUpdate(index);
    const state = readReleaseState();
    const coreVer = needsCore ? index.core.version : null;
    const alreadyNotified = coreVer ? (state.notifiedVersion || 0) >= coreVer : false;
    Promise.resolve(onUpdate({
      channel: config.autoUpdate,
      updateMode: config.updateMode,
      coreNeedsUpdate: needsCore,
      currentCoreVersion,
      availableCoreVersion: coreVer,
      alreadyNotified,
      nodeVersion: !needsCore && index.node ? index.node.version : null,
      workspaceVersion: !needsCore && index.workspace ? index.workspace.version : null,
      webVersion: !needsCore && index.web ? index.web.version : null,
    })).then(sent => {
      if (sent && coreVer && !alreadyNotified) writeReleaseState({ notifiedVersion: coreVer });
    }).catch(() => {});
  }

  async function sync(signal) {
    const channel = config.autoUpdate;
    if (channel === "off") return;
    const indexPath = channel === "beta" ? "beta/index.json" : "index.json";
    const raw = await get(indexPath, 1024 * 1024, signal);
    const next = checkIndex(JSON.parse(raw), key, index?.sequence, channel);
    if (index && next.web.version < index.web.version) fail("web rollback");
    if (index?.core && next.core && next.core.version < index.core.version) fail("core rollback");
    if (index?.node && next.node && next.node.version < index.node.version) fail("node rollback");
    if (index?.workspace && next.workspace && next.workspace.version < index.workspace.version) fail("workspace rollback");
    // Core-first rule: only unpack & serve new web AFTER Core itself matches the bundle's CORE_VERSION.
    const needsCore = isCoreSupported() && next.core && next.core.version > currentCoreVersion;
    const web = next.web;
    if (!needsCore && web.version > readLocalWebVersion() && web.version >= (index?.web.version || 0)) {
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
    atomic("index", raw);
    index = next;
    error = "";
    notifyListeners();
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
    const autoUpdate = normalizeAutoUpdate(input.autoUpdate);
    if (!autoUpdate) fail("invalid autoUpdate setting — expected stable, beta, or off");
    const updateMode = input.updateMode === undefined
      ? config.updateMode
      : normalizeUpdateMode(input.updateMode);
    if (!updateMode) fail("invalid updateMode — expected normal, fast, or hard");
    if (autoUpdate !== "off" && !key) fail("missing AMADEUS_HUB_KEY");

    const next = { url: url.origin, autoUpdate, updateMode };
    const sourceChanged = next.autoUpdate !== config.autoUpdate || next.url !== config.url;
    atomic("config", JSON.stringify(next));
    stop();
    if (sourceChanged) {
      index = null;
      error = "";
      try { fs.rmSync(file("index"), { force: true }); } catch {}
    }
    config = next;
    start();
    if (!sourceChanged && enabled() && index) {
      notifyListeners();
    }
  }

  function webRoot() {
    if (!enabled() || !index || coreNeedsUpdate() || index.web.version <= readLocalWebVersion()) return null;
    const dest = file("web-" + index.web.sha256);
    return fs.existsSync(dest) ? dest : null;
  }
  function catalog() {
    return enabled() ? index?.packages || [] : [];
  }
  async function artifact(name) {
    if (!enabled() || !index) return null;
    if (validHash(name)) {
      const spec = catalog().find(p => p.sha256 === name);
      return spec ? blob(spec, (controller ??= new AbortController()).signal) : null;
    }
    if (coreNeedsUpdate()) return null;
    const spec = Object.hasOwn(index.native || {}, name) && index.native[name];
    return spec ? blob(spec, (controller ??= new AbortController()).signal) : null;
  }
  async function nodeRelease() {
    if (!enabled() || !index || coreNeedsUpdate() || !index.node) return null;
    controller ??= new AbortController();
    const src = await blob(index.node, controller.signal);
    return { version: index.node.version, bytes: fs.readFileSync(src) };
  }
  async function workspaceRelease() {
    if (!enabled() || !index || coreNeedsUpdate() || !index.workspace) return null;
    controller ??= new AbortController();
    const src = await blob(index.workspace, controller.signal);
    return {
      version: index.workspace.version,
      sha256: index.workspace.sha256,
      size: index.workspace.size,
      bytes: fs.readFileSync(src),
    };
  }
  function workspaceVersion() {
    return enabled() ? (index?.workspace?.version ?? null) : null;
  }

  function coreStatus() {
    const state = readReleaseState();
    const latestVersion = enabled() && index?.core ? index.core.version : null;
    const availableVersion = enabled() && latestVersion && latestVersion > currentCoreVersion
      ? latestVersion : null;
    return {
      supported: isCoreSupported(),
      channel: config.autoUpdate,
      updateMode: config.updateMode,
      image,
      commit: index?.commit || null,
      build: Number.isSafeInteger(index?.build) ? index.build : null,
      webVersion: webRoot() ? index.web.version : readLocalWebVersion(),
      currentVersion: currentCoreVersion,
      latestVersion,
      availableVersion,
      nodeVersion: enabled() && index?.node ? index.node.version : null,
      workspaceVersion: enabled() && index?.workspace ? index.workspace.version : null,
      desktopVersion: enabled() && index?.desktop ? index.desktop : null,
      updating: Boolean(preparingCore),
      pendingNext: state.next || 0,
      lastError: state.lastError || "",
      lastUpdatedAt: state.lastUpdatedAt || 0,
    };
  }

  async function prepareCoreUpdate() {
    if (!isCoreSupported()) fail("core self-update is only available in managed Core containers");
    if (!enabled()) fail("hub auto-update is off");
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
  function setUpdateListener(fn) {
    onUpdate = typeof fn === "function" ? fn : null;
    if (enabled() && index) notifyListeners();
  }
  function desktopInstallerMeta(artifactFile) {
    if (!enabled() || !index || coreNeedsUpdate() || !dir || typeof artifactFile !== "string" || !artifactFile) {
      return null;
    }
    try {
      const indexFile = file("index");
      if (!fs.existsSync(indexFile)) return null;
      const parsed = JSON.parse(fs.readFileSync(indexFile, "utf8"));
      if (!parsed || typeof parsed !== "object" || typeof parsed.signature !== "string") return null;
      checkIndex(parsed, key, 0, config.autoUpdate);
      const nativeMap = parsed.manifest?.native;
      if (!nativeMap || typeof nativeMap !== "object" || !Object.hasOwn(nativeMap, artifactFile)) {
        return null;
      }
      const spec = nativeMap[artifactFile];
      if (!spec || !validHash(spec.sha256) || !Number.isSafeInteger(spec.size) || spec.size < 1) {
        return null;
      }
      return {
        mode: "hub",
        manifestRaw: JSON.stringify(parsed.manifest),
        signature: parsed.signature,
        officialKeyUsed: key === officialKey,
        desktopVersion: parsed.manifest.desktop || null,
        artifactName: artifactFile,
        artifact: spec,
      };
    } catch {
      return null;
    }
  }

  return {
    start, stop, configure, webRoot, artifact, catalog, refresh, nodeRelease, workspaceRelease, workspaceVersion,
    coreStatus, coreNeedsUpdate, prepareCoreUpdate, cancelCoreUpdate, requestRestartMarker, setUpdateListener,
    desktopInstallerMeta,
    updateMode: () => config.updateMode,
    autoUpdate: () => config.autoUpdate,
    release: () => enabled() && index && !coreNeedsUpdate()
      ? {
          web: index.web.version,
          core: index.core ? index.core.version : null,
          node: index.node ? index.node.version : null,
          workspace: index.workspace ? index.workspace.version : null,
          desktop: index.desktop || null,
          changelog: index.changelog,
        }
      : null,
    status: () => ({
      url: config.url,
      autoUpdate: config.autoUpdate,
      updateMode: config.updateMode,
      ready: Boolean(dir && key),
      error,
      sequence: index?.sequence,
      coreUpdate: coreStatus(),
    }),
    desktop: () => enabled() && !coreNeedsUpdate() && index?.desktop || null,
  };
}

export const hub = createHub(process.env.AMADEUS_HUB_DIR);
