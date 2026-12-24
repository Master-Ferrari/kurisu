import fs from "node:fs";
import path from "node:path";
import { decode } from "./docker/release.mjs";

const DEFAULT_STATE = { good: 0, high: 0, next: 0, trial: 0 };

function saveAtomic(filePath, data, mode = 0o600) {
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, data, { mode });
  fs.renameSync(tmp, filePath);
}

export function readBundledNodeVersion(baseDir) {
  try {
    const src = fs.readFileSync(path.join(baseDir, "services/amadeus-node/node-version.mjs"), "utf8");
    const m = /NODE_VERSION\s*=\s*(\d+)/.exec(src);
    return m ? Number(m[1]) : 0;
  } catch {
    return 0;
  }
}

function copyNativeStaticAssets(baseDir, releaseRoot) {
  const srcApi = path.join(baseDir, "services/amadeus-chat-api");
  const dstApi = path.join(releaseRoot, "amadeus-chat-api");
  const srcPersona = path.join(srcApi, "persona");
  if (fs.existsSync(srcPersona)) {
    fs.cpSync(srcPersona, path.join(dstApi, "persona"), { recursive: true, force: true });
  }
  const srcGuide = path.join(srcApi, "public/framemono-guide.html");
  if (fs.existsSync(srcGuide)) {
    fs.mkdirSync(path.join(dstApi, "public"), { recursive: true });
    fs.copyFileSync(srcGuide, path.join(dstApi, "public/framemono-guide.html"));
  }
}

function extractRelease(version, bytes, { baseDir, releasesDir, publicKey }) {
  const pkg = decode(bytes, publicKey);
  if (pkg.version !== version) throw Error("release mismatch");
  const targetDir = path.join(releasesDir, "v" + version);
  const readyMarker = path.join(targetDir, ".ready");
  if (fs.existsSync(readyMarker)) {
    copyNativeStaticAssets(baseDir, targetDir);
    return targetDir;
  }
  const tmpDir = path.join(releasesDir, `v${version}.tmp-${process.pid}-${Date.now()}`);
  fs.mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
  try {
    for (const [name, source] of Object.entries(pkg.files)) {
      const out = path.join(tmpDir, name);
      fs.mkdirSync(path.dirname(out), { recursive: true });
      fs.writeFileSync(out, source, { flag: "wx", mode: 0o600 });
    }
    copyNativeStaticAssets(baseDir, tmpDir);
    fs.writeFileSync(path.join(tmpDir, ".ready"), String(version) + "\n", { mode: 0o600 });
    fs.rmSync(targetDir, { recursive: true, force: true });
    fs.renameSync(tmpDir, targetDir);
    return targetDir;
  } catch (err) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    throw err;
  }
}

export function createNativeReleaseManager({
  baseDir,
  releasesDir = path.join(baseDir, "releases"),
  publicKey,
}) {
  const stateFile = path.join(releasesDir, "release-state.json");
  const releaseFile = version => path.join(releasesDir, "release-" + version);
  const bundledVersion = readBundledNodeVersion(baseDir);
  let state = { ...DEFAULT_STATE };
  let activeVersion = bundledVersion;
  let staged = 0;

  function persist() {
    fs.mkdirSync(releasesDir, { recursive: true, mode: 0o700 });
    saveAtomic(stateFile, JSON.stringify(state), 0o600);
  }

  function loadState() {
    if (!fs.existsSync(stateFile)) return { ...DEFAULT_STATE };
    try {
      const parsed = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      return {
        good: Number.isSafeInteger(parsed?.good) ? parsed.good : 0,
        high: Number.isSafeInteger(parsed?.high) ? parsed.high : 0,
        next: Number.isSafeInteger(parsed?.next) ? parsed.next : 0,
        trial: Number.isSafeInteger(parsed?.trial) ? parsed.trial : 0,
      };
    } catch {
      return { ...DEFAULT_STATE };
    }
  }

  function cleanupOldReleases(keepVersions) {
    const keepFiles = new Set(keepVersions.filter(v => v > 0).map(v => "release-" + v));
    const keepDirs = new Set(keepVersions.filter(v => v > 0).map(v => "v" + v));
    for (const name of fs.readdirSync(releasesDir)) {
      if (/^release-\d+$/.test(name) && !keepFiles.has(name)) {
        fs.rmSync(path.join(releasesDir, name), { force: true });
      } else if (/^v\d+$/.test(name) && !keepDirs.has(name)) {
        fs.rmSync(path.join(releasesDir, name), { recursive: true, force: true });
      } else if (/^v\d+\.tmp-/.test(name)) {
        fs.rmSync(path.join(releasesDir, name), { recursive: true, force: true });
      }
    }
  }

  function boot() {
    fs.mkdirSync(releasesDir, { recursive: true, mode: 0o700 });
    state = loadState();
    let dirty = false;
    if (state.good > 0 && bundledVersion > 0 && state.good <= bundledVersion) {
      state.good = 0;
      dirty = true;
    }
    if (state.high < bundledVersion) {
      state.high = bundledVersion;
      dirty = true;
    }
    // Restart before Core registration means a failed trial. Roll back and don't loop on it.
    if (state.trial) {
      console.warn("rolling back native node release", state.trial);
      state.trial = 0;
      dirty = true;
    }

    const effectiveGood = state.good > bundledVersion && fs.existsSync(releaseFile(state.good))
      ? state.good : bundledVersion;
    const next = state.next || 0;
    let version = next > bundledVersion && fs.existsSync(releaseFile(next)) ? next : effectiveGood;
    if (version !== effectiveGood) {
      state.next = 0;
      state.trial = version;
      state.high = Math.max(state.high || 0, version);
      dirty = true;
    } else if (state.next) {
      state.next = 0;
      dirty = true;
    }
    if (dirty) persist();

    let runtimeRoot = path.join(baseDir, "services");
    if (version > bundledVersion) {
      try {
        runtimeRoot = extractRelease(version, fs.readFileSync(releaseFile(version)), {
          baseDir, releasesDir, publicKey,
        });
      } catch (err) {
        console.warn("failed to extract native node release", version, err?.message || err);
        if (state.trial === version) state.trial = 0;
        if (state.good === version) state.good = 0;
        version = effectiveGood !== version && effectiveGood > bundledVersion ? effectiveGood : bundledVersion;
        persist();
        if (version > bundledVersion) {
          runtimeRoot = extractRelease(version, fs.readFileSync(releaseFile(version)), {
            baseDir, releasesDir, publicKey,
          });
        }
      }
    }
    activeVersion = version;
    cleanupOldReleases([version, state.good]);
    return { version, bundledVersion, isTrial: Boolean(state.trial), runtimeRoot };
  }

  function markReady(version) {
    if (version > bundledVersion) state.good = version;
    state.trial = 0;
    persist();
    cleanupOldReleases([version, state.good]);
    return version;
  }

  function stage(target, bundleB64) {
    if (!Number.isSafeInteger(target) || target < 1 || typeof bundleB64 !== "string" || !bundleB64) {
      throw Error("invalid stage update");
    }
    if (target <= Math.max(state.high || 0, activeVersion)) {
      return staged === target ? target : 0;
    }
    const bytes = Buffer.from(bundleB64, "base64");
    const pkg = decode(bytes, publicKey);
    if (pkg.version !== target) throw Error("stage version mismatch");
    fs.mkdirSync(releasesDir, { recursive: true, mode: 0o700 });
    saveAtomic(releaseFile(target), bytes, 0o600);
    staged = target;
    return staged;
  }

  function apply(target) {
    if (!staged || target !== staged || !fs.existsSync(releaseFile(staged))) {
      throw Error("no staged update");
    }
    state.next = staged;
    persist();
    return staged;
  }

  return { boot, markReady, stage, apply, bundledVersion };
}
